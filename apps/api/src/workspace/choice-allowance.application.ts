import { ChoiceAllowanceError, ChoiceAllowanceRepository, PracticeAccessError, choiceAllowanceCommandV1, choiceUuid, choiceVersionFinished,
  type ChoiceAllowanceCommand, type ChoiceAllowanceFact, type ChoiceAllowanceVersion, type ChoiceOutcome } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";
import { VariationApplication } from "../variation/variation.application.js";

export { ChoiceAllowanceError, choiceAllowanceCommandV1, type ChoiceAllowanceCommand,
  type ChoiceAllowanceReceipt } from "@jobguard/db";

type Variations = Pick<VariationApplication, "get" | "command">;
type Workspace = Awaited<ReturnType<VariationApplication["get"]>>;
type Variation = Workspace["variations"][number];

export const CHOICE_AGREED_WARNING = "The extra you approved no longer matches this choice. Check if you need to give a credit.";
export const CHOICE_REVIVED_WARNING = "An old extra for this choice was taken back, then approved at a new price. Check you only charge once.";

export type ChoiceAllowanceView = {
  factId: string; latestVersion: number; question: string; neededBy: string; factStatus: string;
  late: "overdue" | "chosen_late" | null;
  allowance: { version: number; basis: "per_unit" | "total"; amount: string; quantity: string; unit: string; decideBy: string } | null;
  chosen: { item: string; amount: string } | null;
  draft: { variationId: string; revisionId: string | null; state: "being_drafted" | "awaiting_approval" | "approved" | "rejected";
    amount: string | null } | null;
  withdrawn: { variationId: string; rejectionId: string; reason: "superseded_by_choice_change"; outcome: ChoiceOutcome }[];
  warning: string | null;
  unfinished: string | null;
};

/** Exact pounds string from integer pence, for example 3600 -> "36.00". */
const pounds = (pence: number) => {
  const value = BigInt(pence), sign = value < 0n ? "-" : "", abs = value < 0n ? -value : value;
  return `${sign}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
};

const approved = (variation: Variation) => variation.state === "approved" || variation.revisions.some(revision => revision.approved);
// Withdrawn only while the revision shown now is the rejected one; a re-priced revision is approvable again.
const withdrawnNow = (variation: Variation) => variation.state === "rejected" &&
  variation.revisions.some(revision => revision.id === variation.currentRevisionId && revision.rejected);
// The badge follows the revision it shows: an earlier approval does not make a re-priced revision approved.
const revisionApproved = (variation: Variation, revisionId: string | undefined) =>
  variation.revisions.some(revision => revision.id === revisionId && revision.approved);
// An extra E9 withdrew that the builder re-priced in Extras and has not yet approved: the next resume withdraws it again.
const revivedLive = (fact: ChoiceAllowanceFact, workspace: Workspace) => fact.versions.some(version => {
  if (!version.withdrawVariationId || version.steps.find(step => step.step === "current")?.outcome !== "withdrawn") return false;
  const variation = workspace.variations.find(item => item.id === version.withdrawVariationId);
  const live = variation?.revisions.find(revision => revision.id === variation.currentRevisionId);
  return !!live && !live.rejected && !live.approved;
});
// An extra E9 withdrew that the builder later re-priced and approved in Extras.
const revived = (fact: ChoiceAllowanceFact, workspace: Workspace) => fact.versions.some(version => {
  if (!version.withdrawVariationId || version.steps.find(step => step.step === "current")?.outcome !== "withdrawn") return false;
  const variation = workspace.variations.find(item => item.id === version.withdrawVariationId);
  return !!variation?.revisions.some(revision => revision.approved);
});
const errorCode = (error: unknown) => (error as { code?: string })?.code ?? (error instanceof Error ? error.message : "UNKNOWN");

// V2-E9. Main's variation command is called exactly as it is; this file never prices through propose,
// never approves, and never changes an approved variation.
export class ChoiceAllowanceApplication {
  private readonly access: PracticeAccess;
  private readonly choices: ChoiceAllowanceRepository;

  constructor(pool: Pool, private readonly sessionId?: string, private readonly variations: Variations = new VariationApplication(pool, sessionId)) {
    this.access = new PracticeAccess(pool, sessionId);
    this.choices = new ChoiceAllowanceRepository(pool);
  }

  /** Shows each customer choice with its allowance. A read never changes anything: unfinished work is flagged for resume(). */
  async read(jobId: string): Promise<ChoiceAllowanceView[]> {
    const { context } = await this.authorize(jobId);
    return this.view(await this.choices.read(context, jobId), await this.extras(jobId), new Map(),
      await this.choices.jobLive(context, jobId));
  }

  /** Finishes any unfinished choice change and re-withdraws revived extras (an origin-checked POST), then shows the choices. */
  async resume(jobId: string): Promise<ChoiceAllowanceView[]> {
    const { context } = await this.authorize(jobId);
    const unfinished = await this.reconcile(context, jobId);
    return this.view(await this.choices.read(context, jobId), await this.extras(jobId), unfinished,
      await this.choices.jobLive(context, jobId));
  }

  async command(jobId: string, command: ChoiceAllowanceCommand) {
    // A malformed save changes nothing, not even another choice's unfinished work.
    const parsed = choiceAllowanceCommandV1.safeParse(command);
    if (!parsed.success) throw new ChoiceAllowanceError("CHOICE_ALLOWANCE_INVALID_COMMAND");
    const { context } = await this.authorize(jobId);
    // An exact replay is read-only even if an earlier save was interrupted. Only resume can finish it on retry.
    const prior = await this.choices.priorReceipt(context, jobId, this.sessionId!, parsed.data);
    if (prior) return { receipt: prior, choices: await this.read(jobId) };
    // Another choice that can't be finished never blocks this one; this choice's own failure is reported.
    const target = parsed.data.factId;
    await this.reconcile(context, jobId, target);
    // A withdrawn extra the builder re-approved in Extras counts as agreed: never draft a second charge beside it.
    const fact = (await this.choices.read(context, jobId)).find(item => item.factId === target);
    const agreedOutside = !!fact && revived(fact, await this.extras(jobId));
    const receipt = await this.choices.set(context, jobId, this.sessionId!, command, agreedOutside);
    const unfinished = await this.reconcile(context, jobId, receipt.factId);
    return { receipt, choices: this.view(await this.choices.read(context, jobId), await this.extras(jobId), unfinished,
      await this.choices.jobLive(context, jobId)) };
  }

  /** Extras for showing choices. Before switch-live there are none, and main's read refuses the job, so a quoting job's
   * choices still load and save; drafting an extra keeps main's own activation checks (set() refuses it while not live). */
  private async extras(jobId: string): Promise<Workspace> {
    try { return await this.variations.get(jobId); }
    catch (error) {
      if (!["ACTIVATION_REQUIRED", "SCOPE_REQUIRED"].includes(errorCode(error))) throw error;
      return { variations: [] } as unknown as Workspace;
    }
  }

  private async reconcile(context: Parameters<ChoiceAllowanceRepository["read"]>[0], jobId: string, strictFor: unknown = null) {
    const unfinished = new Map<string, string>();
    // Once the job's extras are shut (invoiced, site work closed, or final account locked), recovery changes nothing in
    // Extras: main's own commands check only job.status, so finish() checks before each Extras command and the
    // revived sweep is skipped. A step that needs no Extras command (a carried draft) still finishes.
    const live = await this.choices.jobLive(context, jobId);
    for (const fact of await this.choices.read(context, jobId)) {
      const latest = fact.versions.at(-1);
      if (!latest || choiceVersionFinished(latest)) continue;
      try { await this.finish(context, jobId, fact, latest); }
      catch (error) {
        // A job that left live mid-change can't finish it: that is final, and a correction that needs no extra may replace it.
        if (!(await this.choices.jobLive(context, jobId))) { unfinished.set(fact.factId, "JOB_CLOSED"); continue; }
        if (typeof strictFor === "string" && strictFor.toLowerCase() === fact.factId) throw error;
        unfinished.set(fact.factId, errorCode(error));
      }
    }
    if (live) await this.sweepRevived(context, jobId, unfinished);
    return unfinished;
  }

  // Main's Extras can re-price an extra E9 withdrew, which makes it approvable again beside its replacement.
  // Each resume or new save withdraws any such revived revision again, under an id derived from it. One the builder
  // has already approved is left as it is (E9 never changes an approved variation); the choice shows a warning.
  private async sweepRevived(context: Parameters<ChoiceAllowanceRepository["read"]>[0], jobId: string, unfinished: Map<string, string>) {
    const facts = await this.choices.read(context, jobId);
    const withdrawn = facts.flatMap(fact => fact.versions.flatMap(version => version.withdrawVariationId && version.rejectionId &&
      version.steps.find(step => step.step === "current")?.outcome === "withdrawn"
      ? [{ factId: fact.factId, variationId: version.withdrawVariationId, rejectionId: version.rejectionId }] : []));
    if (!withdrawn.length) return;
    const workspace = await this.variations.get(jobId);
    for (const entry of withdrawn) {
      const variation = workspace.variations.find(item => item.id === entry.variationId);
      const live = variation?.revisions.find(revision => revision.id === variation.currentRevisionId);
      if (!variation || !live || live.rejected || live.approved) continue;
      if (!(await this.choices.jobLive(context, jobId))) return;
      try {
        await this.variations.command(jobId, { version: "variation-command.v1", action: "reject", variationId: variation.id,
          revisionId: live.id, rejectionId: choiceUuid(entry.rejectionId, `revived:${live.id}`) });
      } catch (error) {
        const after = (await this.variations.get(jobId)).variations.find(item => item.id === entry.variationId);
        const now = after?.revisions.find(revision => revision.id === after.currentRevisionId);
        if (!now?.rejected && !now?.approved && !unfinished.has(entry.factId)) unfinished.set(entry.factId, errorCode(error));
      }
    }
  }

  // Each step repeats safely with the same ids: reject is idempotent on its rejection id, propose replays on
  // its proposal id, and an exact committed revise returns early. A step row is written only after its effect.
  private async finish(context: Parameters<ChoiceAllowanceRepository["read"]>[0], jobId: string,
    fact: ChoiceAllowanceFact, version: ChoiceAllowanceVersion) {
    const sessionId = this.sessionId!;
    const open = async () => {
      if (!(await this.choices.jobLive(context, jobId))) throw new ChoiceAllowanceError("CHOICE_ALLOWANCE_JOB_CLOSED");
    };
    const step = (name: "current" | "proposed" | "priced", outcome: ChoiceOutcome | null = null) =>
      this.choices.step(context, jobId, sessionId, { factId: fact.factId, version: version.version, step: name, outcome });
    let outcome = version.steps.find(entry => entry.step === "current")?.outcome ?? null;
    if (!version.steps.some(entry => entry.step === "current")) {
      // Withdraw first, so an old excess can't stay approvable once the new choice is current.
      outcome = version.withdrawVariationId ? await this.withdraw(jobId, version.withdrawVariationId, version.rejectionId!, open) : null;
      await step("current", outcome);
    }
    if (version.draftKind !== "new" || outcome === "kept_agreed") return;
    const proposalId = version.proposalId!, revisionId = version.revisionId!;
    const description = `Over allowance: ${fact.question}`.slice(0, 500);
    if (!version.steps.some(entry => entry.step === "proposed")) {
      await open();
      const rate = version.basis === "per_unit" ? ` per ${version.unit}` : "";
      await this.variations.command(jobId, { version: "variation-command.v1", action: "propose", proposalId,
        scopeItemId: choiceUuid(proposalId, "scope"), existingScopeItemId: null, lineageParentScopeItemId: null, description,
        captureText: `Customer chose ${version.chosenItem} at £${pounds(version.chosenPence!)}${rate} against an allowance of ` +
          `£${pounds(version.allowancePence)}${rate}${version.basis === "per_unit" ? `, ${version.quantity} ${version.unit}` : ""}.`,
        price: null });
      await step("proposed");
    }
    const current = async () => (await this.variations.get(jobId)).variations.find(item => item.id === proposalId)?.currentRevisionId;
    const before = await current();
    // If the builder priced the draft in Extras before E9 could, their revision stands: E9 never overwrites it.
    if (before === null || before === undefined) {
      await open();
      try {
        await this.variations.command(jobId, { version: "variation-command.v1", action: "revise", variationId: proposalId, revisionId,
          expectedRevisionId: null, description, price: { quantity: version.quantity, unit: version.unit,
            unitRatePence: version.excessRatePence!, direction: "addition" } });
      } catch (error) {
        // A racing twin, or the builder, may have priced it first.
        const after = await current();
        if (after === null || after === undefined) throw error;
      }
    }
    await step("priced");
  }

  private async withdraw(jobId: string, variationId: string, rejectionId: string, open: () => Promise<void>): Promise<ChoiceOutcome> {
    const find = async () => {
      const variation = (await this.variations.get(jobId)).variations.find(item => item.id === variationId);
      if (!variation) throw new PracticeAccessError("NOT_FOUND");
      return variation;
    };
    const before = await find();
    if (approved(before)) return "kept_agreed";
    if (withdrawnNow(before)) return "withdrawn";
    // The variation's current revision is read back, never assumed.
    const reject = async (revisionId: string | null, id: string) => {
      await open();
      return this.variations.command(jobId, { version: "variation-command.v1", action: "reject", variationId, revisionId, rejectionId: id });
    };
    try {
      await reject(before.currentRevisionId, rejectionId);
    } catch (error) {
      const after = await find();
      if (approved(after)) return "kept_agreed";
      if (withdrawnNow(after)) return "withdrawn";
      // This rejection id is E9's own. A conflict on it means the withdrawal committed earlier on another revision
      // and the builder has since re-priced the extra in Extras. That re-priced revision is still approvable, so
      // it is withdrawn too, under an id derived from it (a replay derives the same id); only then is it done.
      if (errorCode(error) !== "VARIATION_COMMAND_CONFLICT" || !after.revisions.some(revision => revision.rejected)) throw error;
      try {
        await reject(after.currentRevisionId, choiceUuid(rejectionId, `repriced:${after.currentRevisionId}`));
      } catch (again) {
        const last = await find();
        if (approved(last)) return "kept_agreed";
        if (!withdrawnNow(last)) throw again;
      }
    }
    return "withdrawn";
  }

  private view(facts: ChoiceAllowanceFact[], workspace: Workspace, unfinished: Map<string, string>, live: boolean): ChoiceAllowanceView[] {
    return facts.map(fact => {
      const current = [...fact.versions].reverse().find(version => version.steps.some(step => step.step === "current")) ?? null;
      const kept = fact.versions.some(version => version.steps.some(step => step.outcome === "kept_agreed"));
      const draftVersion = current && current.proposalId &&
        current.steps.find(step => step.step === "current")?.outcome !== "kept_agreed" ? current : null;
      const variation = draftVersion ? workspace.variations.find(item => item.id === draftVersion.proposalId) : undefined;
      const revision = variation?.revisions.find(item => item.id === variation.currentRevisionId);
      return {
        factId: fact.factId, latestVersion: fact.versions.at(-1)?.version ?? 0, question: fact.question, neededBy: fact.neededBy, factStatus: fact.factStatus,
        late: fact.overdue ? "overdue" : current?.chosenLate ? "chosen_late" : null,
        allowance: current && { version: current.version, basis: current.basis, amount: pounds(current.allowancePence),
          quantity: current.quantity, unit: current.unit, decideBy: current.decideBy },
        chosen: current?.chosenItem ? { item: current.chosenItem, amount: pounds(current.chosenPence!) } : null,
        draft: draftVersion ? { variationId: draftVersion.proposalId!, revisionId: revision?.id ?? null,
          state: !variation || !revision ? "being_drafted" : revisionApproved(variation, revision.id) ? "approved" : revision.rejected ? "rejected" : "awaiting_approval",
          amount: revision ? pounds(revision.signedDeltaPence) : null } : null,
        withdrawn: fact.versions.flatMap(version => {
          const outcome = version.steps.find(step => step.step === "current")?.outcome;
          return version.withdrawVariationId && outcome ? [{ variationId: version.withdrawVariationId, rejectionId: version.rejectionId!,
            reason: version.rejectionReason!, outcome }] : [];
        }),
        warning: kept ? CHOICE_AGREED_WARNING : revived(fact, workspace) ? CHOICE_REVIVED_WARNING : null,
        unfinished: unfinished.get(fact.factId) ?? (fact.versions.at(-1) && !choiceVersionFinished(fact.versions.at(-1)!)
          ? (live ? "UNFINISHED" : "JOB_CLOSED") : live && revivedLive(fact, workspace) ? "UNFINISHED" : null),
      };
    });
  }

  private authorize(jobId: string) {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.access.job(jobId);
  }
}
