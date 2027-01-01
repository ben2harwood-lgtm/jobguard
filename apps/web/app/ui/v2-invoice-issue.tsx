"use client";
import * as React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { normaliseVatNumber } from "@jobguard/core";
import { practiceInvoiceResponseV1 } from "@jobguard/api/customer-invoice-contracts";
import { INVOICE_CHANGED_EVENT, notifyInvoiceChanged } from "./customer-payment-status";
import { jobPageFetch } from "./job-page-fetch";
import { PilotStageReceipts } from "./pilot-receipts";

/**
 * Q133/Q150, V2 only: the Money screen's way to issue the final invoice. On V2 an invoice is issued only through the
 * VAT check (main's lock-bound issue button is refused there), so this panel collects what the check needs: the
 * firm's VAT registration, its invoice number run and the builder's standard-rated answers, then sends one
 * v2-final-invoice.issue.v1 command. Outside V2 the registration route answers 404 and the panel shows nothing.
 * C13: the VAT answers start unanswered and Issue stays off until each is given; whether the invoice is issued comes
 * from the saved invoice history, so it survives a reload.
 * G1 walk fault 9: once a job has an issued invoice, the next one on that job (the final after a deposit, say) starts from
 * the answers that invoice was given, in the same VAT mode, and says so; each answer can still be changed before Issue.
 * CW-11b: the builder says once whether they are VAT-registered. A builder who isn't issues the same invoice with no
 * VAT and no VAT number (Q152's 2324 does the sums); nothing is asked again unless they register later.
 * PILOT-INVOICE (pilot only): the builder confirms where the bill goes, the site address or another they type, because a
 * full VAT invoice shows the customer's address and Complete Works keeps none for the customer. Rehearsal asks nothing new.
 * PILOT-STAGE-ISSUE (pilot only): with a stage, the same panel issues that deposit or stage draft as an invoice, asking the
 * same questions, through the stage-invoices route. Outside the pilot it shows nothing there (stage invoices stay as they were).
 * SUPP-INV: with `extra` (a final account newer than the locked one, holding extras agreed since), once the final invoice
 * is issued the same panel issues an invoice for that extra work ('supplementary', 2368): the same questions, the next
 * number of the same run, its own VAT. Before the final invoice is issued it shows nothing.
 */
type Registration = { revision: number; registered: boolean; vatNumber: string | null } | null;
type Run = { prefix: string; nextNumber: number; highestIssued: number; revision: number } | null;
type Answers = { customer: "private" | "business" | "landlord_or_developer";
  property: "existing_home" | "new_build" | "empty_two_years" | "conversion" | "not_a_home"; energySavingInstall: boolean; retentionHeld: boolean };
/** The builder's answers as given so far: null until chosen. Nothing is pre-filled. */
export type DraftAnswers = { [K in keyof Answers]: Answers[K] | null };
export const UNANSWERED: DraftAnswers = { customer: null, property: null, energySavingInstall: null, retentionHeld: null };
/** True while no answer has been given. */
export function answeredNothing(draft: DraftAnswers): boolean {
  return draft.customer === null && draft.property === null && draft.energySavingInstall === null && draft.retentionHeld === null;
}
/** Every answer given, or null while any is still unanswered. */
export function answered(draft: DraftAnswers): Answers | null {
  const { customer, property, energySavingInstall, retentionHeld } = draft;
  return customer === null || property === null || energySavingInstall === null || retentionHeld === null ? null
    : { customer, property, energySavingInstall, retentionHeld };
}
type Issued = { number: string; id?: string } | null;
/** G1 walk fault 9: the answers this job's last issued invoice was given (the registration route's lastAnswers). */
export type LastAnswers = Answers & { adaptationOrMobilityWork?: boolean; registered: boolean; invoiceNumber: string | null };
/**
 * The answers the next invoice on a job starts from: the last issued invoice's, when it was issued in the same VAT mode
 * the firm is in now. Otherwise nothing is filled in (C13), and every question is asked.
 */
export function startingAnswers(last: LastAnswers | null | undefined, registered: boolean | undefined): { draft: DraftAnswers; adaptation: boolean | null } | null {
  if (!last || registered === undefined || last.registered !== registered) return null;
  const { customer, property, energySavingInstall, retentionHeld, adaptationOrMobilityWork } = last;
  return { draft: { customer, property, energySavingInstall, retentionHeld }, adaptation: adaptationOrMobilityWork ?? null };
}
/** What carried answers are tied to: the job, the invoice being issued, and the firm's VAT mode (Codex Z10 P1). */
export function prefillBinding(jobId: string, target: string, registered: boolean | undefined) {
  return `${jobId}|${target}|${registered === undefined ? "unanswered" : registered ? "registered" : "not_registered"}`;
}
/** The line above prefilled answers: which invoice they came from, and that each can still be changed. */
export function startingNote(last: LastAnswers) {
  return `These answers are from ${last.invoiceNumber ? `invoice ${last.invoiceNumber}` : "this job's last invoice"}. Change any that's different for this invoice.`;
}
export type LockedRevision = { id: string; sourceHash: string };

const REGISTRATION = "/api/v2-backend/firm/vat-registration";
const RUN = "/api/v2-backend/firm/invoice-number-run";
const tap = { minHeight: 44, minWidth: 44 } as const;
const today = () => new Date().toISOString().slice(0, 10);
export const V2_ISSUED_NUMBER_PENDING = "The invoice was issued, but its number isn't showing yet. Check again in a moment.";
/** G1 walk fault 9: a deposit or stage invoice can't be credited yet (CREDIT-NOTE B, 2373). Only what is true of the app;
 * no advice on how to correct it (planner, 28 Dec). */
export const STAGE_CREDIT_NOT_YET = "A credit note for a deposit or stage invoice can't be made here yet. It's coming. Until then this invoice stands as issued. If it's wrong, speak to your accountant or contact Complete Works.";
export const V2_ISSUE_UNCONFIRMED = "Complete Works couldn't tell whether the invoice was issued. Press Issue again: it won't issue it twice.";

/** The issue command for the locked account and these answers. The VAT number shown is the firm's own, as saved:
 * "" for a builder who isn't VAT-registered (CW-11b). */
export type BillingAddress = { kind: "site" } | { kind: "other"; addressLines: string[]; postcode: string };
/** The typed billing address as the command carries it, or null until it has a first line and a postcode. */
export function billingFrom(choice: "" | "site" | "other", lines: string, postcode: string): BillingAddress | null {
  if (choice === "site") return { kind: "site" };
  const addressLines = lines.split("\n").map(line => line.trim()).filter(Boolean);
  return choice === "other" && addressLines.length >= 1 && addressLines.length <= 4 && postcode.trim()
    ? { kind: "other", addressLines, postcode: postcode.trim().toUpperCase() } : null;
}
export function v2IssueCommand(commandId: string, locked: LockedRevision, vatNumber: string, answers: Answers, issuedOn = today(),
  billingAddress: BillingAddress | null = null, adaptationOrMobilityWork: boolean | null = null, invoiceKind: "final" | "supplementary" = "final") {
  return { version: "v2-final-invoice.issue.v1", ...(billingAddress ? { billingAddress } : {}),
    issue: { version: "lock-bound-invoice.issue.v1", commandId, finalAccountRevisionId: locked.id, expectedSourceHash: locked.sourceHash,
      invoiceKind, recipient: "practice-customer@example.invalid", issuedOn },
    checklist: { version: "v2-vat-checklist.v1", vatNumberShown: vatNumber, ...answers,
      ...(adaptationOrMobilityWork === null ? {} : { adaptationOrMobilityWork }) } };
}

/** A deposit or stage draft to issue (PILOT-STAGE-ISSUE). */
export type StageToIssue = { quoteRevisionId: string; stageIndex: number; draftNo: number; label: string; deposit: boolean };
export function v2StageIssueCommand(commandId: string, stage: StageToIssue, vatNumber: string, answers: Answers, issuedOn = today(),
  billingAddress: BillingAddress | null = null, adaptationOrMobilityWork: boolean | null = null) {
  return { version: "v2-stage-invoice.issue.v1", commandId, quoteRevisionId: stage.quoteRevisionId, stageIndex: stage.stageIndex,
    draftNo: stage.draftNo, issuedOn, ...(billingAddress ? { billingAddress } : {}),
    checklist: { version: "v2-vat-checklist.v1", vatNumberShown: vatNumber, ...answers,
      ...(adaptationOrMobilityWork === null ? {} : { adaptationOrMobilityWork }) } };
}

/** A refusal's plain words: the server's own reason when it gives one, otherwise a short fallback. */
export function v2IssueRefusal(body: { code?: string; reason?: string } | null): string {
  if (body?.reason) return body.reason;
  switch (body?.code) {
    case "INVOICE_NUMBER_RUN_REQUIRED": return "Set your invoice numbers first. Nothing was issued.";
    case "FINAL_INVOICE_ALREADY_ISSUED": return "This final invoice has already been issued.";
    case "STALE_REVISION": case "STALE_FINAL_ACCOUNT_AUTHORIZATION": case "STALE_OR_BLOCKED_FINAL_ACCOUNT":
      return "The final account changed. Rebuild it before issuing this invoice.";
    case "FINAL_CHECK_NOT_COMPLETE": return "Complete Works' final check is still running.";
    case "STAGE_DRAFT_ALREADY_ISSUED": return "This draft has already been issued. Reload to see its invoice.";
    case "STAGE_INVOICE_AFTER_FINAL": return "The final invoice is already issued, so this draft can't be issued. Nothing was issued.";
    case "STAGE_DRAFT_NOT_LIVE": return "This draft was withdrawn or replaced. Nothing was issued.";
    case "FINAL_INVOICE_FIRST": case "SUPPLEMENTARY_INVOICE_BASE_REQUIRED": return "Issue the final invoice first. Extra work agreed after it goes on its own invoice. Nothing was issued.";
    case "SUPPLEMENTARY_INVOICE_NO_NEW_LINES":
      return "There's no extra work to bill yet. Nothing was issued.";
    default: return "Complete Works refused this invoice. Nothing was issued. Check the saved account and try again.";
  }
}

type IssueProps = { jobId: string; locked?: LockedRevision | null; blocked?: boolean;
  onV2?: (v2: boolean) => void; stage?: StageToIssue | undefined; extra?: LockedRevision | undefined; onStageIssued?: ((issued: boolean | null) => void) | undefined;
  onIssued?: ((issued: boolean) => void) | undefined };

/**
 * Outside review: keyed by job, so the panel starts afresh on another job. No VAT answer, issued state, pending command
 * or saved-invoice read of one job can carry to the next.
 */
/** SUPP-INV, outside review P2: a builder who isn't VAT-registered is never told the extras invoice carries VAT. */
const stageId = (stage: StageToIssue) => `stage:${stage.quoteRevisionId}/${stage.stageIndex}/${stage.draftNo}`;

export function extraInvoiceNote(registered: boolean) {
  return `The extra work agreed after the final invoice goes on its own invoice, with its own number${registered ? " and VAT" : ""}.`;
}

export function V2InvoiceIssue(props: IssueProps) {
  return <V2InvoiceIssuePanel key={props.jobId} {...props}/>;
}

function V2InvoiceIssuePanel({ jobId, locked = null, blocked = false, onV2, stage, extra, onStageIssued, onIssued }: IssueProps) {
  // The stage arrives as a new object on each render; reads key on its draft so they don't repeat every render.
  const stageRef = useRef(stage); stageRef.current = stage;
  const onStageIssuedRef = useRef(onStageIssued); onStageIssuedRef.current = onStageIssued;
  const onIssuedRef = useRef(onIssued); onIssuedRef.current = onIssued;
  const stageKey = stage ? `${stage.quoteRevisionId}/${stage.stageIndex}/${stage.draftNo}` : "";
  const extraRef = useRef(extra); extraRef.current = extra;
  const extraKey = extra ? `${extra.id}/${extra.sourceHash}` : "";
  const [state, setState] = useState<{ registration: Registration; run: Run; issued: Issued; pilot: boolean } | "loading" | "not_v2" | "not_owner" | "failed">("loading");
  // G1 walk fault 9: answers carried from the job's last issued invoice, only while nothing has been answered. Codex Z10
  // P1: bound to the job, the invoice being issued and the VAT mode. When any of them changes (such as "I'm
  // VAT-registered now"), carried answers and the line naming their invoice are cleared, and the questions start again.
  const [startedFrom, setStartedFrom] = useState<LastAnswers | null>(null);
  const prefilled = useRef<string | null>(null), inherited = useRef<string | null>(null);
  const [draft, setDraft] = useState<DraftAnswers>(UNANSWERED);
  const draftRef = useRef(draft); draftRef.current = draft;
  const [vatText, setVatText] = useState(""), [prefix, setPrefix] = useState(""), [next, setNext] = useState("1");
  const [message, setMessage] = useState(""), [busy, setBusy] = useState(false), [addNumber, setAddNumber] = useState(false);
  const [adaptation, setAdaptation] = useState<boolean | null>(null);
  const [billingChoice, setBillingChoice] = useState<"" | "site" | "other">(""), [billingLines, setBillingLines] = useState(""), [billingPostcode, setBillingPostcode] = useState("");
  // Outside review V9: once an issue is accepted the form never comes back. Until the saved history shows its number,
  // the panel says it was issued and offers to check again.
  // SUPP-INV: kept per target (a stage draft, the final account or the extra work), as accepted is.
  const [confirming, setConfirming] = useState<string | null>(null);
  // One command per issue, kept until its answer is read, so a retry after a lost answer replays instead of issuing twice.
  const pending = useRef<{ commandId: string; body: string } | null>(null);
  // Only the latest read may set the panel, so a slow earlier one can't replace it. Once an issue is accepted, no second
  // command is sent while the saved history catches up (outside review P2).
  // The latch names the invoice it issued (a stage draft, or the final account revision), so a later one on the same
  // panel, such as the extras invoice after the final one, is not blocked (second review P2).
  const reads = useRef(0), accepted = useRef<string | null>(null);
  // Codex BA21: what the stage card is told. An accepted issue counts as issued from that moment, whatever a read that
  // hasn't caught up yet says, so Withdraw never comes back for it. A read that fails answers "couldn't check" (null), never
  // "not issued", so the card says so and keeps Withdraw off until Try again reads it (Codex BK4; the database also
  // refuses to withdraw an issued draft: 2322's issued guard).
  const reportStage = (issued: boolean | null) => {
    const current = stageRef.current;
    onStageIssuedRef.current?.(current !== undefined && accepted.current === stageId(current) ? true : issued);
  };
  const load = useCallback(async () => {
    const read = ++reads.current, latest = () => read === reads.current;
    try {
      const [registration, run] = await Promise.all([fetch(`${REGISTRATION}?jobId=${encodeURIComponent(jobId)}`, { cache: "no-store" }), fetch(RUN, { cache: "no-store" })]);
      if (!latest()) return;
      // Outside review: the stage card waits for this answer before offering Withdraw. Off V2, nothing can be issued.
      if (registration.status === 404) { setState("not_v2"); onV2?.(false); reportStage(false); return; }
      onV2?.(true);
      if (registration.status === 401 || registration.status === 403) { setState("not_owner"); reportStage(null); return; }
      if (!registration.ok) { setState("failed"); reportStage(null); return; }
      const registered = await registration.json() as { registration?: Registration; pilot?: boolean; lastAnswers?: LastAnswers };
      const prefill = () => {
        const mode = registered.registration?.registered;
        const binding = prefillBinding(jobId, stageKey ? `stage:${stageKey}` : extraKey ? `extra:${extraKey}` : "final", mode);
        if (prefilled.current === binding) return;
        prefilled.current = binding;
        if (inherited.current !== null && inherited.current !== binding) {
          inherited.current = null; draftRef.current = UNANSWERED;
          setDraft(UNANSWERED); setAdaptation(null); setStartedFrom(null);
        }
        const start = startingAnswers(registered.lastAnswers, mode);
        // Review LATER: the line naming the invoice shows only when its answers were the ones filled in.
        if (!start || !answeredNothing(draftRef.current)) return;
        inherited.current = binding; draftRef.current = start.draft;
        setDraft(start.draft);
        setAdaptation(current => current === null ? start.adaptation : current);
        setStartedFrom(registered.lastAnswers!);
      };
      if (!latest()) return;
      const stage = stageRef.current;
      // Pilot only, decided before the number run is needed: outside the pilot a stage panel shows nothing (Codex BA21).
      if (stage && registered.pilot !== true) { setState("not_v2"); reportStage(false); return; }
      if (!run.ok) { setState("failed"); reportStage(null); return; }
      if (stage) {
        // Pilot only: whether this draft is issued comes from the job's saved stage invoices.
        const saved = await jobPageFetch(`/api/jobs/${encodeURIComponent(jobId)}/stage-invoices`, { cache: "no-store" });
        if (!latest()) return;
        if (!saved.ok) { setState("failed"); reportStage(null); return; }
        const { stageInvoices } = await saved.json() as { stageInvoices: { id: string; number: string; quoteRevisionId: string; stageIndex: number; draftNo: number }[] };
        const mine = stageInvoices.find(row => row.quoteRevisionId === stage.quoteRevisionId && row.stageIndex === stage.stageIndex && row.draftNo === stage.draftNo);
        const next = { registration: registered.registration ?? null, run: (await run.json()).run ?? null, issued: mine ? { number: mine.number, id: mine.id } : null, pilot: true };
        if (!latest()) return;
        if (!mine) prefill();
        setState(next);
        reportStage(Boolean(mine));
        return;
      }
      // The saved invoice history says whether this job's final invoice is issued. On V2 only a final invoice can be.
      const history = await jobPageFetch(`/api/jobs/${encodeURIComponent(jobId)}/customer-invoices`, { cache: "no-store" });
      if (!latest()) return;
      if (!history.ok) { setState("failed"); return; }
      const saved = practiceInvoiceResponseV1.parse(await history.json());
      if (!latest()) return;
      if (saved.jobId !== jobId) { setState("failed"); return; }
      const first = saved.invoices[0];
      const extra = extraRef.current;
      // SUPP-INV: the extra work's invoice is offered only once the final invoice (the job's first) is issued; it is
      // issued when a later invoice bills the newer final account.
      if (extra && !first) { setState("not_v2"); return; }
      const mine = extra ? saved.invoices.slice(1).find(invoice => invoice.finalAccountRevisionId === extra.id) : first;
      const next = { registration: registered.registration ?? null, run: (await run.json()).run ?? null,
        issued: mine ? { number: mine.number } : null, pilot: registered.pilot === true };
      if (!latest()) return;
      if (!mine) prefill();
      setState(next);
      onIssuedRef.current?.(Boolean(mine));
    } catch { if (latest()) { setState("failed"); reportStage(null); } }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stageKey stands for the stage
  }, [onV2, jobId, stageKey, extraKey]);
  useEffect(() => {
    void load();
    const changed = (event: Event) => { if ((event as CustomEvent<{ jobId?: string }>).detail?.jobId === jobId) void load(); };
    window.addEventListener(INVOICE_CHANGED_EVENT, changed);
    return () => window.removeEventListener(INVOICE_CHANGED_EVENT, changed);
  }, [load, jobId]);
  if (state === "loading" || state === "not_v2") return null;
  if (state === "not_owner") return <p>Only the builder who owns the firm can issue invoices.</p>;
  if (state === "failed") return <div role="alert"><p>Your VAT and invoice number settings, or this job&apos;s saved invoices, could not load.</p>
    <button className="btn" style={tap} type="button" onClick={() => void load()}>Try again</button></div>;
  const { registration, run, issued, pilot } = state;
  const answers = answered(draft);
  const billing = pilot ? billingFrom(billingChoice, billingLines, billingPostcode) : null;
  // Required for a VAT-registered firm (a full VAT invoice shows it); optional otherwise.
  const billingReady = !pilot || !registration?.registered || billing !== null;
  // Pilot, registered: the extra reduced and zero rate question, sent only when asked.
  const adaptationAsked = pilot && registration?.registered === true;
  const pilotReady = billingReady && (!adaptationAsked || adaptation !== null);
  const adaptationAnswer = adaptationAsked ? adaptation : null;
  const post = async (path: string, body: unknown) => {
    setBusy(true); setMessage("");
    try {
      const response = await fetch(path, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const data = await response.json().catch(() => null) as { code?: string; reason?: string } | null;
      return { ok: response.ok, status: response.status, data };
    } catch { return { ok: false, status: 0, data: null }; }
    finally { setBusy(false); }
  };
  const record = async (vatNumber: string | null) => {
    const answer = await post(REGISTRATION, { version: "v2-vat-registration.v1", commandId: crypto.randomUUID(),
      expectedRevision: registration?.revision ?? 0, registered: vatNumber !== null, vatNumber });
    if (!answer.ok) setMessage(answer.status === 409 ? "Your VAT details changed in another window. Here they are now." : "Your VAT details weren't saved. Try again.");
    else setAddNumber(false);
    await load();
  };
  const register = async () => {
    const number = normaliseVatNumber(vatText);
    if (!number) { setMessage("Enter a UK VAT number: GB and 9 or 12 digits."); return; }
    await record(number);
  };
  const setRun = async () => {
    const nextNumber = Number(next);
    if (!/^[A-Z0-9]{1,10}$/u.test(prefix) || !Number.isInteger(nextNumber) || nextNumber < 1 || nextNumber > 999_999_999) {
      setMessage("Enter a prefix of up to 10 capital letters or digits, and a next number from 1 to 999999999."); return;
    }
    const answer = await post(RUN, { version: "v2-invoice-number-run.v1", commandId: crypto.randomUUID(), expectedRevision: run?.revision ?? 0,
      prefix, nextNumber });
    if (!answer.ok) setMessage(answer.data?.code === "PREFIX_UNAVAILABLE" ? "That prefix can't be used. Choose another." : "Your invoice numbers weren't saved. Try again.");
    await load();
  };
  const issueStage = async (target: StageToIssue) => {
    if (!registration || !answers || issued || !pilotReady || accepted.current === stageId(target)) return;
    const shownNumber = registration.registered ? registration.vatNumber ?? "" : "";
    const fingerprint = JSON.stringify(v2StageIssueCommand("", target, shownNumber, answers, today(), billing, adaptationAnswer));
    const commandId = pending.current?.body === fingerprint ? pending.current.commandId : crypto.randomUUID();
    pending.current = { commandId, body: fingerprint };
    const issuedOn = (JSON.parse(fingerprint) as { issuedOn: string }).issuedOn;
    const answer = await post(`/api/jobs/${encodeURIComponent(jobId)}/stage-invoices`, v2StageIssueCommand(commandId, target, shownNumber, answers, issuedOn, billing, adaptationAnswer));
    if (answer.ok) { pending.current = null; accepted.current = stageId(target); reportStage(true); setConfirming(stageId(target)); setMessage("Invoice issued."); notifyInvoiceChanged(jobId); await load(); return; }
    if (answer.status === 0 || answer.status >= 500) { setMessage(V2_ISSUE_UNCONFIRMED); return; }
    pending.current = null;
    setMessage(v2IssueRefusal(answer.data));
  };
  const issue = async () => {
    if (stage) { await issueStage(stage); return; }
    const target = extra ?? locked;
    const kind = extra ? "supplementary" : "final";
    if (!target || !registration || !answers || issued || !pilotReady || accepted.current === target.id) return;
    const shownNumber = registration.registered ? registration.vatNumber ?? "" : "";
    const draft = v2IssueCommand("", target, shownNumber, answers, today(), billing, adaptationAnswer, kind);
    const fingerprint = JSON.stringify(draft);
    const commandId = pending.current?.body === fingerprint ? pending.current.commandId : crypto.randomUUID();
    pending.current = { commandId, body: fingerprint };
    const answer = await post(`/api/jobs/${encodeURIComponent(jobId)}/close-out/account`, v2IssueCommand(commandId, target, shownNumber, answers, draft.issue.issuedOn, billing, adaptationAnswer, kind));
    if (answer.ok) { pending.current = null; accepted.current = target.id; setConfirming(target.id); setMessage("Invoice issued."); notifyInvoiceChanged(jobId); await load(); return; }
    if (answer.status === 0 || answer.status >= 500) { setMessage(V2_ISSUE_UNCONFIRMED); return; }
    pending.current = null;
    setMessage(v2IssueRefusal(answer.data));
  };
  const set = <K extends keyof DraftAnswers>(key: K, value: DraftAnswers[K]) => setDraft(current => ({ ...current, [key]: value }));
  const yesNo = (value: string) => value === "yes" ? true : value === "no" ? false : null;
  const shown = (value: boolean | null) => value === null ? "" : value ? "yes" : "no";
  const what = stage ? (stage.deposit ? "deposit invoice" : "stage invoice") : extra ? "invoice for the extra work" : "final invoice";
  const target = extra ?? locked;
  return <section data-testid={stage ? "v2-stage-issue" : extra ? "v2-extra-issue" : "v2-invoice-issue"} aria-label={`Issue the ${what}`}>
    {stage ? <h4>Issue this {what}: {stage.label}</h4> : <h3>Issue the {what}</h3>}
    {extra && !issued && <p>{extraInvoiceNote(registration?.registered === true)}</p>}
    {issued ? <><p role="status" data-testid="v2-invoice-issued">Issued. Invoice number <strong>{issued.number}</strong>.</p>
      {/* Round 2 walk: a deposit is usually paid long before the final account exists, so its payments are recorded here. */}
      {stage && issued.id && <PilotStageReceipts jobId={jobId} stageInvoiceId={issued.id} designed onChanged={() => undefined}/>}
      {/* G1 walk fault 9: there is no credit note for a deposit or stage invoice yet (2373), so the card says so plainly. */}
      {stage && <p data-testid="v2-stage-no-credit">{STAGE_CREDIT_NOT_YET}</p>}</>
    : confirming !== null && confirming === (stage ? stageId(stage) : target?.id) ? <div role="status" data-testid="v2-invoice-confirming"><p>{V2_ISSUED_NUMBER_PENDING}</p>
      <button className="btn" style={tap} type="button" disabled={busy} onClick={() => void load()}>Check again</button></div>
    : !registration && !addNumber ? <div className="form" data-testid="v2-vat-registered-question">
      <p>Are you VAT-registered? Complete Works asks once. Invoices show 20% VAT only if you are.</p>
      <button className="btn" style={tap} type="button" disabled={busy} onClick={() => setAddNumber(true)}>Yes, add my VAT number</button>
      <button className="btn" style={tap} type="button" disabled={busy} onClick={() => void record(null)}>No, I&apos;m not VAT-registered</button>
    </div>
    : addNumber || (registration?.registered && !registration.vatNumber) ? <form className="form" onSubmit={event => { event.preventDefault(); void register(); }}>
      <p>Invoices will show 20% VAT and this number.</p>
      <label>Your VAT number<input style={tap} value={vatText} onChange={event => setVatText(event.target.value)} placeholder="GB123456789"/></label>
      <button className="btn" style={tap} type="submit" disabled={busy}>Save VAT number</button>
      <button className="btn" style={tap} type="button" disabled={busy} onClick={() => setAddNumber(false)}>Back</button>
    </form>
    : !run ? <form className="form" onSubmit={event => { event.preventDefault(); void setRun(); }}>
      <p>Set how your invoices are numbered. Numbers only go up.</p>
      <label>Prefix<input style={tap} value={prefix} onChange={event => setPrefix(event.target.value.toUpperCase())} placeholder="INV"/></label>
      <label>Next number<input style={tap} inputMode="numeric" value={next} onChange={event => setNext(event.target.value)}/></label>
      <button className="btn" style={tap} type="submit" disabled={busy}>Save invoice numbers</button>
    </form>
    : <form className="form" onSubmit={event => { event.preventDefault(); void issue(); }}>
      {registration?.registered
        ? <p>Your VAT number: <strong>{registration.vatNumber}</strong>. Next invoice number: <strong>{run.prefix}-{run.nextNumber}</strong>.</p>
        : <><p data-testid="v2-invoice-no-vat">You&apos;re not VAT-registered, so this invoice shows no VAT and no VAT number. Next invoice number: <strong>{run.prefix}-{run.nextNumber}</strong>.</p>
          <button className="btn" style={tap} type="button" disabled={busy} onClick={() => setAddNumber(true)}>I&apos;m VAT-registered now</button></>}
      {startedFrom ? <p data-testid="v2-invoice-started-from">{startingNote(startedFrom)}</p> : <p>Answer each question. Nothing is chosen for you.</p>}
      <label>Who is the customer?<select style={tap} value={draft.customer ?? ""} onChange={event => set("customer", (event.target.value || null) as DraftAnswers["customer"])}>
        <option value="">Choose an answer</option><option value="private">A private person</option><option value="business">A business</option>
        <option value="landlord_or_developer">A landlord or developer</option></select></label>
      <label>What is the property?<select style={tap} value={draft.property ?? ""} onChange={event => set("property", (event.target.value || null) as DraftAnswers["property"])}>
        <option value="">Choose an answer</option><option value="existing_home">An existing home</option><option value="new_build">A new build</option>
        <option value="empty_two_years">A home empty for two years or more</option><option value="conversion">A conversion</option>
        <option value="not_a_home">Not a home</option></select></label>
      <label>Does the work install energy-saving materials?<select style={tap} value={shown(draft.energySavingInstall)} onChange={event => set("energySavingInstall", yesNo(event.target.value))}>
        <option value="">Choose an answer</option><option value="yes">Yes</option><option value="no">No</option></select></label>
      <label>Is the customer holding back retention money?<select style={tap} value={shown(draft.retentionHeld)} onChange={event => set("retentionHeld", yesNo(event.target.value))}>
        <option value="">Choose an answer</option><option value="yes">Yes</option><option value="no">No</option></select></label>
      {adaptationAsked && <label>Does any of the work adapt the home for a disabled person, or fit mobility aids such as grab rails, ramps or a stair lift for someone aged 60 or over?
        <select style={tap} data-testid="v2-invoice-adaptation" value={shown(adaptation)} onChange={event => setAdaptation(yesNo(event.target.value))}>
        <option value="">Choose an answer</option><option value="yes">Yes</option><option value="no">No</option></select></label>}
      {pilot && <>
        <label>Is the site address the customer&apos;s billing address?<select style={tap} data-testid="v2-invoice-billing" value={billingChoice}
          onChange={event => setBillingChoice(event.target.value as "" | "site" | "other")}>
          <option value="">Choose an answer</option><option value="site">Yes, send the bill to the site address</option>
          <option value="other">No, it goes to another address</option></select></label>
        {billingChoice === "other" && <>
          <label>Billing address (one line each, up to 4)<textarea style={tap} rows={3} value={billingLines} onChange={event => setBillingLines(event.target.value)}/></label>
          <label>Postcode<input style={tap} value={billingPostcode} onChange={event => setBillingPostcode(event.target.value)}/></label>
        </>}
      </>}
      <button className="btn primary" style={tap} type="submit" disabled={busy || (!extra && blocked) || (!stage && !target) || !answers || !pilotReady}>{stage ? `Issue ${what}` : extra ? "Issue invoice for the extra work" : "Issue final invoice"}</button>
      {!stage && !target && <p>Lock the final account before issuing.</p>}
      {(stage || target) && (!answers || !pilotReady) && <p>Answer every question above to issue.</p>}
    </form>}
    {busy && <p role="status">Saving. Wait for the result before continuing.</p>}
    {message && <p role={message === "Invoice issued." ? "status" : "alert"}>{message}</p>}
  </section>;
}
