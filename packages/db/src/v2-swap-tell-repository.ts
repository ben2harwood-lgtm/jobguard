import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { appendAuditBatch, type AuditEventInput } from "./audit.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";
import { CrewBriefRepository, lockCustomerPage } from "./v2-crew-brief-repository.js";
import { FactReplyError, FactReplyRepository } from "./v2-fact-reply-repository.js";
import { captureV2Delivery } from "./v2-local-catcher.js";
import { OpenFactRepository } from "./v2-open-fact-repository.js";
import { WorkPlanError, WorkPlanRepository, type WorkPlanEdit } from "./v2-work-plan-repository.js";

/** What one applied swap told: ids, versions and counts only (the table stores exactly this). */
export type SwapTellOutcome = {
  edits: { commandId: string; version: number }[];
  // Each affected trade's brief, made again once. A trade with no brief, or one that no longer rebuilds, is left.
  briefs: { trade: string; version: number }[];
  briefsLeft: number;
  // "sending_off": the V2 pilot never asks; the builder tells the customer and crew themselves.
  access: { factId: string; requestId: string | null; asked: boolean; notAsked?: "customer_address_missing" | "sending_off" };
};
export type SwapTellReceipt = { commandId: string; replayed: boolean; workday: string; outcome: SwapTellOutcome; replyPath?: string };

/** The checked swap, as the afternoon check proposed it: the two edits, and the task brought forward to the workday. */
export type SwapTellPlan = {
  commandId: string;
  digest: string;
  quoteRevisionId: string;
  planVersion: number;
  edits: readonly WorkPlanEdit[];
  trades: readonly string[];
  broughtForward: { scopeItemId: string; taskKey: string; title: string; date: string };
  /** False in the V2 pilot: no reply request is made, so nothing is sent to anyone. */
  tell: boolean;
};

export class SwapTellError extends Error {
  constructor(readonly code: "SWAP_TELL_COMMAND_CONFLICT") { super(code); }
}

type Row = { jobId: string; requestDigest: string; actor: string; workday: string; outcome: SwapTellOutcome };

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

type Held = { database: TenantTransaction; mark: () => number; drop: (mark: number) => void; events: AuditEventInput[] };
/**
 * Audit-last across the parts (desktop Codex P1 on #1297): the plan, brief, fact and reply repositories each append
 * their audit event as they go. Given this database, those appends are held, already checked by appendAuditBatch,
 * and the caller appends them once after every domain write and lock, so the tenant's audit head row stays the
 * transaction's final lock. Every other statement goes straight to the transaction's own client.
 */
function holdAudits(database: TenantTransaction): Held {
  const events: AuditEventInput[] = [];
  const client = database.$client;
  const query = (...args: unknown[]) => {
    const [sql, params] = args as [unknown, unknown[] | undefined];
    if (typeof sql === "string" && sql.includes("FROM app.append_audit($1::jsonb)")) {
      events.push(...JSON.parse(String(params?.[0])) as AuditEventInput[]);
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    return (client.query as (...a: unknown[]) => unknown)(...args);
  };
  const heldClient = new Proxy(client, { get: (target, key) => key === "query" ? query
    : (value => typeof value === "function" ? value.bind(target) : value)(Reflect.get(target, key)) });
  const held = new Proxy(database, { get: (target, key) => key === "$client" ? heldClient : Reflect.get(target, key) });
  return { database: held, events, mark: () => events.length, drop: mark => { events.length = mark; } };
}
// "Friday 11 December 2026", built from parts: ICU versions differ on the comma after the weekday.
const longDate = (date: string) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric",
    month: "long", year: "numeric" }).formatToParts(new Date(`${date}T00:00:00Z`)).map(part => [part.type, part.value]));
  return `${parts.weekday} ${parts.day} ${parts.month} ${parts.year}`;
};
/** The customer's question: the day and the task, nothing priced. */
export const accessQuestion = (date: string, title: string) =>
  `We now plan ${title.trim().slice(0, 200)} on ${longDate(date)}. How can we get in that day?`;

/**
 * V2-E6, V2 only: apply an afternoon-check swap and tell the people it affects, in one transaction. The two plan
 * edits, each affected trade's brief (made again once), an access open fact for the customer and its reply link
 * all commit together with the swap record, or none do. The link goes to the local catcher after commit.
 */
export class SwapTellRepository {
  private readonly plans: WorkPlanRepository;
  private readonly briefRepository: CrewBriefRepository;
  private readonly facts: OpenFactRepository;
  private readonly replies: FactReplyRepository;

  constructor(private readonly pool: Pool) {
    this.plans = new WorkPlanRepository(pool);
    this.briefRepository = new CrewBriefRepository(pool);
    this.facts = new OpenFactRepository(pool);
    this.replies = new FactReplyRepository(pool);
  }

  /** An exact replay's stored receipt, or null for a new command. Read before the swap is checked again. */
  replay(context: VerifiedTenantContext, jobId: string, sessionId: string, commandId: string, digest: string) {
    return withTenant(this.pool, context, async ({ $client }) => {
      const actor = await this.editor($client, sessionId);
      if (!actor) throw new WorkPlanError("WORK_PLAN_EDITOR_REQUIRED");
      return this.prior($client, context.tenantId, jobId, actor, commandId, digest);
    });
  }

  async apply(context: VerifiedTenantContext, jobId: string, sessionId: string, plan: SwapTellPlan): Promise<SwapTellReceipt> {
    let sent: { token: string; to: string } | undefined;
    const receipt = await withTenant(this.pool, context, async database => {
      const { $client } = database;
      const actor = await this.editor($client, sessionId);
      if (!actor) throw new WorkPlanError("WORK_PLAN_EDITOR_REQUIRED");
      // Two exact retries racing: the second waits here, then finds the first one's record.
      await $client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 2177))", [`${context.tenantId}:${plan.commandId}`]);
      const prior = await this.prior($client, context.tenantId, jobId, actor, plan.commandId, plan.digest);
      if (prior) return prior;
      // Every part's audit event is held and appended last, after the request, the record and their job-row FK locks.
      const held = holdAudits(database);
      const done = await (async (): Promise<{ result: SwapTellReceipt; last: AuditEventInput[] }> => {
        const tx = held.database;
        // Desktop Codex P2 on #1358: the brief refresh below locks the job and then its draft, so take the customer
        // quote page's lock before the plan edit takes any job lock, in the page's own order.
        if (plan.trades.length) await lockCustomerPage(tx.$client, context.tenantId, jobId);
        const edits = await this.plans.editTogetherIn(tx, context.tenantId, jobId, sessionId, plan.edits);
        const briefs: SwapTellOutcome["briefs"] = [];
        for (const trade of plan.trades) {
          const brief = await this.briefRepository.refreshIn(tx, context, jobId, sessionId, trade, randomUUID());
          if (brief) briefs.push({ trade, version: brief.version });
        }
        const ask = plan.broughtForward;
        const fact = await this.facts.commandIn(tx, context, jobId, sessionId, { version: "v2-open-fact-command.v1",
          action: "log", commandId: randomUUID(), scopeItemId: ask.scopeItemId,
          planTask: { quoteRevisionId: plan.quoteRevisionId, taskKey: ask.taskKey }, owner: { kind: "customer" },
          neededBy: ask.date, detail: { kind: "access", need: accessQuestion(ask.date, ask.title) } });
        const access: SwapTellOutcome["access"] = { factId: fact.factId, requestId: null, asked: false };
        // The question goes through E2's own request: the job's customer record, practice addresses only. A job with no
        // such address keeps the open fact for the builder to chase; the swap and briefs still stand.
        if (!plan.tell) access.notAsked = "sending_off";
        else {
          const beforeAsk = held.mark();
          await $client.query("SAVEPOINT v2_swap_tell_ask");
          try {
            const requested = await this.replies.commandIn(tx, context, jobId, sessionId, {
              version: "v2-fact-reply-command.v1", action: "request", commandId: randomUUID(), factId: fact.factId,
              expectedFactVersion: fact.version, recipient: { kind: "customer" }, options: null, allowOther: false,
              expiresInDays: 3 });
            await $client.query("RELEASE SAVEPOINT v2_swap_tell_ask");
            sent = requested.sent;
            Object.assign(access, { requestId: requested.receipt.id, asked: true });
          } catch (error) {
            await $client.query("ROLLBACK TO SAVEPOINT v2_swap_tell_ask");
            held.drop(beforeAsk);
            const missing = error instanceof FactReplyError
              && (error.code === "REPLY_RECIPIENT_INVALID" || error.code === "REPLY_RECIPIENT_MISMATCH");
            if (!missing) throw error;
            access.notAsked = "customer_address_missing";
          }
        }

        const outcome: SwapTellOutcome = { edits: edits.map(edit => ({ commandId: edit.commandId, version: edit.version })),
          briefs, briefsLeft: plan.trades.length - briefs.length, access };
        await $client.query(`INSERT INTO app.v2_swap_tell (tenant_id, job_id, command_id, request_digest, quote_revision_id,
          plan_version, workday, outcome, actor_membership_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
        [context.tenantId, jobId, plan.commandId, plan.digest, plan.quoteRevisionId, plan.planVersion, ask.date,
          JSON.stringify(outcome), actor]);
        // Ids and counts only: no question, title, trade name or address enters the chain.
        return { result: { commandId: plan.commandId, replayed: false, workday: ask.date, outcome }, last: [{ id: randomUUID(),
          version: "audit.v1", actorRef: `membership:${actor}`,
          eventType: "v2_swap_tell.applied", subjectType: "job", subjectRef: jobId.toLowerCase(), payload: {
            references: { commandId: plan.commandId, quoteRevisionId: plan.quoteRevisionId, planVersion: String(plan.planVersion),
              briefCount: String(briefs.length), briefsLeft: String(outcome.briefsLeft), factId: fact.factId,
              asked: String(access.asked), ...(access.requestId && { requestId: access.requestId }) },
            hashes: { request: plan.digest }, classifications: { action: "operational" } } }] };
      })();
      await appendAuditBatch(database, [...held.events, ...done.last]);
      return done.result;
    });
    // After commit, once: the reply link's metadata to the local catcher, and the path to the builder's screen only.
    if (!sent) return receipt;
    captureV2Delivery("v2_fact_reply_request", sent.to);
    return { ...receipt, replyPath: `/reply/${sent.token}` };
  }

  private async editor(client: PoolClient, sessionId: string) {
    const { rows: [row] } = await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [sha256(sessionId)]);
    return row?.id ?? null;
  }

  private async prior(client: PoolClient, tenantId: string, jobId: string, actor: string, commandId: string,
    digest: string): Promise<SwapTellReceipt | null> {
    const { rows: [row] } = await client.query<Row>(`SELECT job_id::text AS "jobId", request_digest AS "requestDigest",
      actor_membership_id::text AS actor, workday::text AS workday, outcome FROM app.v2_swap_tell
      WHERE (tenant_id, command_id) = ($1, $2)`, [tenantId, commandId]);
    if (!row) return null;
    if (row.jobId !== jobId.toLowerCase() || row.requestDigest !== digest || row.actor !== actor) {
      throw new SwapTellError("SWAP_TELL_COMMAND_CONFLICT");
    }
    return { commandId, replayed: true, workday: row.workday, outcome: row.outcome };
  }
}
