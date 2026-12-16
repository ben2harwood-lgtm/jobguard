"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { MustDecide } from "./must-decide";
import { DuplicateCandidates } from "./duplicate-candidates";
import { RequestEvidence } from "./request-evidence";
import { NorthsidePractice } from "../../northside/northside-practice";
import { pounds } from "../../lib/pounds";
import styles from "../../northside/northside.module.css";

type Extra = { extraId: string; jobId: string; orderReference: string; description: string; note: string; state: string; hasPhoto: boolean; residentConfirmed: boolean; quotedPence: number | null; netPence: number | null; requestId: string | null; revisionHash: string | null;
  steps: Array<{ index: number; role: string; done: boolean }>; nextStepIndex: number | null; nextStepRole: string | null; clientRequired: boolean; linkIssued: boolean; linkClosed: string | null; outcome: string | null;
  bindingId?: string | null; workOrderRevisionId?: string | null; entitlement?: string | null; decisionNumber?: number | null;
  orderRevision?: number | null; orderLines?: Array<{ code: string; quantity: string }> | null; claim?: { sorCode: string | null; claimedQuantity: string | null } | null; orderChangedSincePrice?: boolean | null; needsReprice?: boolean | null;
  measuredLine?: { code: string; quantity: string; reference: string | null; position: number } | null };
type Rate = { code: string; description: string; unit: string; ratePence: number };
// EP-CC-S2a (docs/contracts/extra-entitlement-v1.md): the surveyor's answer to "is this really extra?". Only "additional" lets approval go on.
const entitlementWords: Record<string, string> = { additional: "Additional work", included_in_order: "Included in the order", included_in_rate: "Included in the rate", unclear: "Unclear" };
const reasonWords: Record<string, string> = { not_on_order: "Not on the order", quantity_exceeds_order: "Quantity exceeds the order", different_location: "Different location", separate_visit: "Separate visit",
  ancillary_to_ordered_item: "Part of an ordered item", same_as_ordered_item: "Same as an ordered item", needs_client_instruction: "Needs the client's instruction" };
const words: Record<string, string> = { logged: "Logged", awaiting_approval: "Waiting for approval", approved: "Approved", rejected: "Not approved", withdrawn: "Withdrawn" };
async function act(extra: Extra, action: string, body: Record<string, unknown>) {
  const r = await fetch(`/api/northside/extras/${extra.extraId}/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version: "northside-command.v1", jobId: extra.jobId, commandId: crypto.randomUUID(), ...((action === "approve" || action === "send" || action === "reject") ? { requestId: extra.requestId, revisionHash: extra.revisionHash, netPence: extra.netPence, ...(action === "approve" || action === "reject" ? { stepIndex: extra.nextStepIndex } : {}) } : {}), ...body }) });
  return { ok: r.ok, status: r.status, body: await r.json().catch(() => ({})) };
}

/** One list for the people who move an extra along: the surveyor prices it, the supervisor submits and approves, the granted surveyor or commercial manager sends it to the client. Each sees only the button for their step. */
export function ExtraApprovals() {
  const [role, setRole] = useState(""), [extras, setExtras] = useState<Extra[] | null>(null), [rates, setRates] = useState<Record<string, Rate[]>>({}), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const [queue, setQueue] = useState<Array<{ job_id: string; variation_id: string; request_id: string; step_index: number; overdue: boolean; escalated: boolean }>>([]);
  const [links, setLinks] = useState<Record<string, { extraId: string; path: string; recipient: string }>>({});
  const [reason, setReason] = useState<Record<string, string>>({}), [outcome, setOutcome] = useState("");
  const [pick, setPick] = useState<Record<string, { code: string; quantity: string }>>({});
  // #1158: a correction draft belongs to the request and order revision on screen when the surveyor began it (as the entitlement draft does):
  // a reload that brings a newer one holds the draft back until the surveyor starts again. It keeps one command id, so a retry after an uncertain
  // answer replays the saved correction; editing the draft or a definite refusal starts a new command, and a success clears the draft.
  type CorrectBasis = { requestId: string; workOrderRevisionId: string; commandId: string };
  const [correctBasis, setCorrectBasis] = useState<Record<string, CorrectBasis>>({});
  const [correctDraft, setCorrectDraft] = useState<Record<string, { code: string; quantity: string; reason: string }>>({});
  const correctionBasis = (x: Extra, fresh: boolean): CorrectBasis => {
    const b = correctBasis[x.extraId];
    return b ? (fresh ? { ...b, commandId: crypto.randomUUID() } : b) : { requestId: x.requestId!, workOrderRevisionId: x.workOrderRevisionId!, commandId: crypto.randomUUID() };
  };
  const newCorrection = (extraId: string) => setCorrectBasis(previous => previous[extraId] ? { ...previous, [extraId]: { ...previous[extraId]!, commandId: crypto.randomUUID() } } : previous);
  const clearCorrection = (extraId: string) => {
    setCorrectBasis(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== extraId)));
    setCorrectDraft(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== extraId)));
  };
  // A committed correction hides its form for the superseded request even if the reload that follows fails.
  const [corrected, setCorrected] = useState<Record<string, string>>({});
  // A withdrawal reason is kept with the request on screen when it was chosen (null for a logged extra), in one draft: a refresh that brings another request clears it.
  const [withdrawDraft, setWithdrawDraft] = useState<Record<string, { reasonCode: string; requestId: string | null }>>({});
  const correctionChanged = (x: Extra) => { const b = correctBasis[x.extraId]; return !!b && (b.requestId !== x.requestId || b.workOrderRevisionId !== x.workOrderRevisionId); };
  // The surveyor's own measure, as the v2 basis takes it: a positive decimal with up to 12 whole and 6 fractional digits (a 10.5 m claim is valid).
  const measureText = (q: string) => /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$/u.test(q) && /[1-9]/u.test(q) ? q : null;
  // An entitlement draft belongs to the priced binding and order revision on screen when the surveyor began it. A reload can bring a newer
  // order (an import) or price: the draft is then not sent, and the surveyor starts again on what is now shown.
  // It also names the latest decision shown (another surveyor's newer decision makes it stale) and keeps one command id, so a retry after an
  // uncertain answer replays the saved decision instead of making a new one. Editing the draft, or a definite refusal, starts a new command.
  type Basis = { bindingId: string; workOrderRevisionId: string; expectedDecisionNumber: number; commandId: string };
  const [entBasis, setEntBasis] = useState<Record<string, Basis>>({});
  const entKeys = (x: Extra) => [`ent-outcome-${x.extraId}`, `ent-reason-${x.extraId}`, `ent-why-${x.extraId}`];
  const editEntitlement = (x: Extra, key: string, value: string) => {
    setReason({ ...reason, [key]: value });
    const b = entBasis[x.extraId];
    if (b) setEntBasis({ ...entBasis, [x.extraId]: { ...b, commandId: crypto.randomUUID() } });
    else if (x.bindingId && x.workOrderRevisionId) setEntBasis({ ...entBasis, [x.extraId]: { bindingId: x.bindingId, workOrderRevisionId: x.workOrderRevisionId, expectedDecisionNumber: x.decisionNumber ?? 0, commandId: crypto.randomUUID() } });
  };
  const clearEntitlement = (x: Extra) => {
    setReason(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => !entKeys(x).includes(key))));
    setEntBasis(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== x.extraId)));
  };
  const entitlementChanged = (x: Extra) => { const b = entBasis[x.extraId]; return !!b && (b.bindingId !== x.bindingId || b.workOrderRevisionId !== x.workOrderRevisionId || b.expectedDecisionNumber !== (x.decisionNumber ?? 0)); };
  // Only the newest load may publish: an older one finishing late must not put back rates measured in a superseded unit.
  const [loads] = useState({ seq: 0 });
  // A correction whose answer was lost (5xx or no answer) may have replaced the request: the card offers only the same command again, or a refresh.
  const [uncertain, setUncertain] = useState<Record<string, { requestId: string; body: Record<string, unknown> }>>({});
  const load = useCallback(async () => {
    const seq = ++loads.seq, current = () => seq === loads.seq;
    // #1186 round 6 P3-7: an older load that fails after a newer one started publishes nothing, not even its error.
    try { await loadOnce(); } catch (e) { if (current()) throw e; }
    async function loadOnce() {
      const r = await fetch("/api/northside/extras", { cache: "no-store" });
      if (!current()) return;
      if (r.status === 401) { setError("Sign in to the practice first (open the practice hub)."); setExtras([]); setQueue([]); return; }
      const body = await r.json();
      if (!current()) return;
      if (!r.ok) throw new Error(`Extras unavailable (${body.code}).`);
      // The list and queue show at once; a failed rate lookup only holds back the controls that need that job's rates.
      setRole(body.role); setExtras(body.extras); setRates(body.rates ?? {}); setQueue(body.queue ?? []); setLinks(Object.fromEntries((body.localLinks ?? []).map((link: { extraId: string; path: string; recipient: string }) => [link.extraId, link])));
      if (body.role !== "surveyor") return;
      const found: Record<string, Rate[]> = { ...(body.rates ?? {}) }, failed = new Map<string, string>();
      // P2-5: jobs whose logged-extra rate card the server could not load.
      for (const jobId of (body.rateErrors ?? []) as string[]) {
        const extra = (body.extras as Extra[]).find(x => x.jobId === jobId);
        if (extra) failed.set(jobId, `${extra.orderReference} (UNAVAILABLE)`);
      }
      for (const extra of body.extras as Extra[]) {
        if (!(["approved", "rejected"].includes(extra.outcome ?? extra.state) || extra.needsReprice === true) || found[extra.jobId]) continue;
        // Each job's lookup stands alone: a dropped one is reported and the others still load.
        try {
          const response = await fetch(`/api/northside/extras/${extra.extraId}/revise`, { cache: "no-store" });
          const revision = await response.json().catch(() => ({}));
          if (response.ok) found[extra.jobId] = revision.rates; else failed.set(extra.jobId, `${extra.orderReference} (${revision.code ?? "UNAVAILABLE"})`);
        } catch { failed.set(extra.jobId, `${extra.orderReference} (NETWORK)`); }
        if (!current()) return;
      }
      setRates(found);
      // P3-6: warn only for jobs still without rates; a later extra on the same job that loaded them clears the earlier failure.
      const missing = [...failed].filter(([jobId]) => !found[jobId]).map(([, label]) => label);
      if (missing.length) throw new Error(`Rates could not be loaded for ${missing.join(", ")}, so those extras cannot be priced, corrected or revised yet. Refresh to try again.`);
    }
  }, []);
  useEffect(() => { void load().catch(e => setError((e as Error).message)); }, [load]);
  async function run(extra: Extra, action: string, body: Record<string, unknown> = {}) {
    setBusy(true); setError(""); setOutcome("");
    try {
      let r: Awaited<ReturnType<typeof act>>;
      try { r = await act(extra, action, body); }
      catch (e) { if (action !== "correct") throw e; r = { ok: false, status: 0, body: { code: "NO_ANSWER" } }; }
      if (action === "correct") setUncertain(previous => {
        const { [extra.extraId]: _, ...rest } = previous;
        return !r.ok && (r.status === 0 || r.status >= 500) && extra.requestId ? { ...rest, [extra.extraId]: { requestId: extra.requestId, body } } : rest;
      });
      // A stale entitlement draft: reload so the screen shows the current order and the draft's change notice.
      // A correction refused as stale, or because the hold has cleared meanwhile (another import restored the price), reloads so the control follows the row.
      if (!r.ok && (((action === "entitlement" || action === "correct" || action === "withdraw") && r.body.code === "STALE_REVISION") || (action === "correct" && r.body.code === "INVALID_TRANSITION"))) await load();
      // A definite refusal (a 4xx answer) was not saved: a new attempt is a new command. An uncertain one keeps the command for its retry.
      if (!r.ok && action === "entitlement" && r.status >= 400 && r.status < 500)
        setEntBasis(previous => previous[extra.extraId] ? { ...previous, [extra.extraId]: { ...previous[extra.extraId]!, commandId: crypto.randomUUID() } } : previous);
      if (!r.ok && action === "correct" && r.status >= 400 && r.status < 500) newCorrection(extra.extraId);
      if (!r.ok) throw new Error(r.body.code === "ENTITLEMENT_UNDECIDED" ? "That step was refused: the surveyor must first record that this extra is additional work (ENTITLEMENT_UNDECIDED)."
        : action === "entitlement" && r.body.code === "STALE_REVISION" ? "The order or price changed since you started this decision. Check what is shown now, then start again (STALE_REVISION)."
        : action === "withdraw" && r.body.code === "STALE_REVISION" ? "Nothing was withdrawn: this extra has a newer approval request than the one you were looking at. Check what is shown now, then decide again (STALE_REVISION)."
        : action === "correct" && r.body.code === "STALE_REVISION" ? "The order or the approval request changed since this screen loaded. Check what is shown now, then correct the price again (STALE_REVISION)." : action === "correct" && (r.status === 0 || r.status >= 500) ? `The correction may already have been saved: the answer did not arrive. Send the same correction again, or refresh to see whether it was saved (${r.body.code}).` : `That step was refused (${r.body.code}).`);
      if (action === "entitlement") clearEntitlement(extra);
      if (action === "correct") { clearCorrection(extra.extraId); setCorrected(previous => ({ ...previous, [extra.extraId]: extra.requestId ?? "" }));
        setOutcome("Price corrected against the current order. A new approval request was created and starts at the first step."); }
      if (action === "send") setLinks(previous => ({ ...previous, [extra.extraId]: { extraId: extra.extraId, path: r.body.path, recipient: r.body.recipient } }));
      await load();
      if (["reject", "withdraw", "revise", "entitlement", "correct"].includes(action)) setOutcome(action === "correct" ? "Price corrected against the current order. A new approval request was created and starts at the first step." : action === "revise" ? "Price revised. A new approval request was created." : action === "reject" ? "Extra rejected." : action === "entitlement" ? "Decision recorded." : "Extra withdrawn.");
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  // A held price whose request is pending or rejected is corrected in place; the database refuses an approved one, which is revised instead.
  const heldForCorrection = (x: Extra) => role === "surveyor" && x.needsReprice === true && x.requestId !== null && !!x.workOrderRevisionId
    && ((x.state === "awaiting_approval" && !x.outcome) || (x.outcome === "rejected" && x.state === "rejected")) && corrected[x.extraId] !== x.requestId;
  const correctable = (x: Extra) => heldForCorrection(x) && !!rates[x.jobId];
  return <main className={styles.page}>
    <NorthsidePractice />
    <Link href="/northside">Practice hub</Link>
    <h1>Extras to move along</h1>
    <p className={styles.note}>Practice data. You are signed in as <strong data-testid="approvals-role">{role || "…"}</strong>. Nothing is sent: the client link below is local. A pending fake outbox record is not delivery.</p>
    <MustDecide queue={queue} />
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {["supervisor", "surveyor", "commercial_manager"].includes(role) && extras && <section aria-label="Possible duplicates">
      <h2>Possible duplicates</h2>
      {[...new Set(extras.map(x => x.jobId))].map(jobId => <DuplicateCandidates key={jobId} jobId={jobId} onChange={load} />)}
    </section>}
    {outcome && <p role="status" className={styles.ok}>{outcome}</p>}
    {extras === null ? <p role="status">Loading…</p> : extras.length === 0 ? <p data-testid="no-extras">No extras to show.</p> : extras.map(x => {
      const link = links[x.extraId];
      // A correction committed but the list could not reload: this card shows the superseded request, so it offers no action on it.
      const refresh = <button disabled={busy} onClick={() => { setError(""); void load().catch(e => setError((e as Error).message)); }}>Refresh</button>;
      if (role === "surveyor" && x.requestId !== null && corrected[x.extraId] === x.requestId) return <section key={x.extraId} id={`extra-${x.extraId}`} tabIndex={-1} className={styles.card} data-testid="extra-card" aria-label={`Extra on ${x.orderReference}`}>
        <h2>{x.orderReference}: {x.description}</h2>
        <p role="status" data-testid="correction-superseded">This price was corrected and a new approval request replaced the one shown before. Refresh to see it before doing anything else with this extra. {refresh}</p>
      </section>;
      const lost = uncertain[x.extraId];
      if (role === "surveyor" && lost && lost.requestId === x.requestId) return <section key={x.extraId} id={`extra-${x.extraId}`} tabIndex={-1} className={styles.card} data-testid="extra-card" aria-label={`Extra on ${x.orderReference}`}>
        <h2>{x.orderReference}: {x.description}</h2>
        <p role="status" data-testid="correction-uncertain">A correction was sent but its answer did not arrive, so it may already have replaced this request. Send the same correction again (it is safe to send twice), or refresh. Nothing else can be done with this extra until then. <button disabled={busy} onClick={() => void run(x, "correct", lost.body)}>Send the same correction again</button> {refresh}</p>
      </section>;
      const card = pick[x.extraId] ?? { code: rates[x.jobId]?.[0]?.code ?? "", quantity: "1" };
      const rate = rates[x.jobId]?.find(r => r.code === card.code), qty = Number(card.quantity);
      // Pricing contract v2: the database prices the rate code (excess over the order only, at the tendered adjustment). The screen shows what is sent, never an amount.
      const measured = rate && Number.isInteger(qty) && qty >= 1 && qty <= 1000 ? `${qty} × ${pounds(rate.ratePence)} per ${rate.unit}` : null;
      const status = x.outcome ? words[x.outcome] ?? x.outcome : x.state === "logged" && x.quotedPence !== null ? "Priced - ready to submit" : words[x.state] ?? x.state;
      return <section key={x.extraId} id={`extra-${x.extraId}`} tabIndex={-1} className={styles.card} data-testid="extra-card" aria-label={`Extra on ${x.orderReference}`}>
        <h2>{x.orderReference}: {x.description}</h2>
        <p>{x.note}</p>
        <p><span className={styles.pill} data-testid="extra-state">{status}</span> {x.hasPhoto && "Photo attached · "}{x.residentConfirmed && "Resident confirmed · "}{(x.netPence ?? x.quotedPence) !== null && <span data-testid="extra-amount">{pounds((x.netPence ?? x.quotedPence)!)}</span>}</p>
        {x.steps.length > 0 && <ol className={styles.steps} data-testid="extra-steps">{x.steps.map(s => <li key={s.index}>{s.role.replace("_", " ")}: {s.done ? "done" : x.outcome ? "-" : "waiting"}</li>)}</ol>}
        {/* The evidence read needs job cover (surveyor, supervisor, commercial manager); every other role is refused, so it gets no button it cannot use. */}
        {x.requestId !== null && ["supervisor", "surveyor", "commercial_manager"].includes(role) && <RequestEvidence key={x.requestId} jobId={x.jobId} extraId={x.extraId} requestId={x.requestId} />}
        {role === "surveyor" && x.state === "logged" && x.quotedPence === null && rates[x.jobId] && <div>
          <div className={styles.row}><label htmlFor={`rate-${x.extraId}`}>Rate card item</label><select id={`rate-${x.extraId}`} value={card.code} onChange={e => setPick({ ...pick, [x.extraId]: { ...card, code: e.target.value } })}>{rates[x.jobId]!.map(r => <option key={r.code} value={r.code}>{r.code} - {r.description} ({pounds(r.ratePence)} per {r.unit})</option>)}</select></div>
          <div className={styles.row}><label htmlFor={`qty-${x.extraId}`}>Quantity measured</label><input id={`qty-${x.extraId}`} inputMode="numeric" value={card.quantity} onChange={e => setPick({ ...pick, [x.extraId]: { ...card, quantity: e.target.value } })} /></div>
          <p>Demo setting, not a real rule. Sent for pricing: <strong data-testid="price-preview">{measured ?? "-"}</strong>. The server prices only the quantity beyond the order, with the contract's tendered adjustment.</p>
          <div className={styles.actions}><button disabled={busy || measured === null} onClick={() => { if (!busy && measured !== null) void run(x, "price", { sorCode: card.code, quantity: qty }); }}>Price this extra</button></div></div>}
        {role === "surveyor" && ["logged", "awaiting_approval"].includes(x.state) && !x.outcome && x.bindingId && x.workOrderRevisionId && <div data-testid="entitlement">
          <p>Is this really extra? {x.entitlement ? <>Recorded: <strong data-testid="entitlement-outcome">{entitlementWords[x.entitlement] ?? x.entitlement}</strong>.</> : "Not decided yet."} Approval waits for "Additional work" when the price has a flag (free text, a manual price, more than the order, or a contract that may include it), and after any earlier decision once the order or price changes.</p>
          <div data-testid="entitlement-order">
            <p>Claimed: <strong data-testid="entitlement-claim">{x.claim?.sorCode ? `${x.claim.sorCode} × ${x.claim.claimedQuantity ?? "?"}` : "free text, no rate code"}</strong>. Order {x.orderReference}{x.orderRevision ? `, revision ${x.orderRevision}` : ""} now instructs:</p>
            {x.orderLines?.length ? <ul data-testid="entitlement-order-lines">{x.orderLines.map((l, i) => <li key={i} data-match={x.claim?.sorCode === l.code ? "claimed-code" : undefined}>{l.code} × {l.quantity}{x.claim?.sorCode === l.code && <strong> (same code as the claim)</strong>}</li>)}</ul> : <p>No order lines.</p>}
            {x.orderChangedSincePrice && <p role="alert" data-testid="entitlement-order-revised">The order has changed since this extra was priced. Check whether the order above now covers this work before you record a decision. {heldForCorrection(x) ? "This price must be made again against the current order: use Correct the price below." : "If the amount would now be different, or the rate list now measures this code in another unit, this price cannot be approved as it stands: withdraw it, or reject it and price it again against the current order."}</p>}
          </div>
          {entitlementChanged(x) && <p role="alert" data-testid="entitlement-changed">The order, the price or another decision changed since you started this decision. Check what is shown now, then start again. <button onClick={() => clearEntitlement(x)}>Start again</button></p>}
          <div className={styles.row}><label htmlFor={`ent-outcome-${x.extraId}`}>Decision</label><select id={`ent-outcome-${x.extraId}`} value={reason[`ent-outcome-${x.extraId}`] ?? ""} onChange={e => editEntitlement(x, `ent-outcome-${x.extraId}`, e.target.value)}><option value="">Choose a decision</option>{Object.entries(entitlementWords).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
          <div className={styles.row}><label htmlFor={`ent-reason-${x.extraId}`}>Reason</label><select id={`ent-reason-${x.extraId}`} value={reason[`ent-reason-${x.extraId}`] ?? ""} onChange={e => editEntitlement(x, `ent-reason-${x.extraId}`, e.target.value)}><option value="">Choose a reason</option>{Object.entries(reasonWords).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
          <div className={styles.row}><label htmlFor={`ent-why-${x.extraId}`}>Why (kept with the decision, never shown to the client)</label><input id={`ent-why-${x.extraId}`} maxLength={500} value={reason[`ent-why-${x.extraId}`] ?? ""} onChange={e => editEntitlement(x, `ent-why-${x.extraId}`, e.target.value)} /></div>
          <button disabled={busy || entitlementChanged(x) || !reason[`ent-outcome-${x.extraId}`] || !reason[`ent-reason-${x.extraId}`] || !(reason[`ent-why-${x.extraId}`] ?? "").trim()} onClick={() => { if (busy || entitlementChanged(x)) return; const b = entBasis[x.extraId] ?? { bindingId: x.bindingId!, workOrderRevisionId: x.workOrderRevisionId!, expectedDecisionNumber: x.decisionNumber ?? 0, commandId: crypto.randomUUID() }; void run(x, "entitlement", { commandId: b.commandId, bindingId: b.bindingId, workOrderRevisionId: b.workOrderRevisionId, expectedDecisionNumber: b.expectedDecisionNumber, outcome: reason[`ent-outcome-${x.extraId}`], reasonCode: reason[`ent-reason-${x.extraId}`], rationale: reason[`ent-why-${x.extraId}`] }); }}>Record decision</button>
        </div>}
        {role === "supervisor" && x.state === "logged" && x.quotedPence !== null && x.requestId === null && <div className={styles.actions}><button disabled={busy} onClick={() => void run(x, "submit")}>Submit for approval</button></div>}
        {queue.some(q => q.request_id === x.requestId && q.overdue) && <p role="status">Mandatory approval overdue. {queue.some(q => q.request_id === x.requestId && q.escalated) ? "The named backup is now eligible; original approvers remain eligible." : "Waiting for an eligible approver."}</p>}
        {x.state === "awaiting_approval" && queue.some(q => q.variation_id === x.extraId && q.request_id === x.requestId && q.step_index === x.nextStepIndex) && <div className={styles.actions}><button disabled={busy} onClick={() => void run(x, "approve")}>Approve as {role.replace("_", " ")}</button></div>}
        {x.state === "awaiting_approval" && queue.some(q => q.variation_id === x.extraId && q.request_id === x.requestId && q.step_index === x.nextStepIndex) && <div>
          <div className={styles.row}><label htmlFor={`reject-${x.extraId}`}>Reason for rejection</label><select id={`reject-${x.extraId}`} required value={reason[`reject-${x.extraId}`] ?? ""} onChange={e => setReason({ ...reason, [`reject-${x.extraId}`]: e.target.value })}><option value="">Choose a reason</option><option value="not_agreed">Not agreed</option></select></div>
          <button disabled={busy || !reason[`reject-${x.extraId}`]} onClick={() => void run(x, "reject", { reasonCode: reason[`reject-${x.extraId}`] })}>Reject this extra</button>
        </div>}
        {["supervisor", "surveyor", "commercial_manager"].includes(role) && ["logged", "awaiting_approval"].includes(x.state) && <div>
          {(() => {
            const draft = withdrawDraft[x.extraId], chosen = draft?.reasonCode, bound = !!draft && draft.requestId === x.requestId, current = bound ? chosen : undefined;
            return <>
              {chosen && !bound && <p role="alert" data-testid="withdraw-request-changed">The approval request changed since you chose a reason. Check what is shown now, then choose the reason again.</p>}
              <div className={styles.row}><label htmlFor={`withdraw-${x.extraId}`}>Reason for withdrawal</label><select id={`withdraw-${x.extraId}`} required value={current ?? ""} onChange={e => setWithdrawDraft({ ...withdrawDraft, [x.extraId]: { reasonCode: e.target.value, requestId: x.requestId } })}><option value="">Choose a reason</option><option value="not_done">Not done</option><option value="raised_in_error">Raised in error</option><option value="resident_cancelled">Resident cancelled</option><option value="already_on_order">Already on order</option><option value="included_in_rate">Included in the rate</option></select></div>
              <button disabled={busy || !current} onClick={() => { if (!busy && draft && current) void run(x, "withdraw", { reasonCode: current, requestId: draft.requestId }); }}>Withdraw this extra</button>
            </>;
          })()}
        </div>}
        {heldForCorrection(x) && !rates[x.jobId] && <p role="status" data-testid="correct-rates-missing">This price must be corrected against the current order, but the rate list for this job has not loaded yet. {refresh}</p>}
        {correctable(x) && (() => {
          // The claimed code starts the draft when the rate list still has it; otherwise nothing is chosen until the surveyor picks. The quantity is
          // always measured again: the order may now measure the code in another unit (three doors are not three packs of ten).
          const claimed = { code: x.claim?.sorCode && rates[x.jobId]!.some(r => r.code === x.claim!.sorCode) ? x.claim.sorCode : "", quantity: "" };
          const rejected = x.outcome === "rejected";
          const draft = correctDraft[x.extraId] ?? { ...claimed, reason: rejected ? "response_to_rejection" : "" };
          const rateC = rates[x.jobId]!.find(r => r.code === draft.code), qtyC = measureText(draft.quantity);
          const measuredC = rateC && qtyC !== null ? `${qtyC} × ${pounds(rateC.ratePence)} per ${rateC.unit}` : null;
          const changed = correctionChanged(x);
          const edit = (next: Partial<typeof draft>) => { setCorrectDraft({ ...correctDraft, [x.extraId]: { ...draft, ...next } }); setCorrectBasis({ ...correctBasis, [x.extraId]: correctionBasis(x, true) }); };
          return <div data-testid="correct-price">
            <p role="alert">This price no longer matches the current order, so it cannot be approved as it stands. Price it again against the current order. The amount may stay the same; it still has to be made again.</p>
            {x.claim?.sorCode && <p data-testid="correct-earlier-claim">Earlier claim: {x.claim.sorCode} × {x.claim.claimedQuantity ?? "?"}. Enter the quantity again in the unit of the rate card item you choose.</p>}
            {rejected && <div data-testid="correct-order"><p>Order {x.orderReference}{x.orderRevision ? `, revision ${x.orderRevision}` : ""} now instructs:</p>
              {x.orderLines?.length ? <ul>{x.orderLines.map((l, i) => <li key={i}>{l.code} × {l.quantity}</li>)}</ul> : <p>No order lines.</p>}</div>}
            {changed && <p role="alert" data-testid="correct-changed">The order or the approval request changed since you started this correction. Check what is shown now, then start again. <button onClick={() => clearCorrection(x.extraId)}>Start again</button></p>}
            <div className={styles.row}><label htmlFor={`correct-rate-${x.extraId}`}>Rate card item</label><select id={`correct-rate-${x.extraId}`} value={draft.code} onChange={e => edit({ code: e.target.value, quantity: "" })}><option value="">Choose a rate card item</option>{rates[x.jobId]!.map(r => <option key={r.code} value={r.code}>{r.code} - {r.description} ({pounds(r.ratePence)} per {r.unit})</option>)}</select></div>
            {(() => {
              // How the server measures the excess (0790): against the one bound line while it keeps this code, otherwise against every line with the code.
              // The surveyor must enter the measure for exactly those lines, never the job total across other lines.
              if (!draft.code) return null;
              const bound = x.measuredLine && x.measuredLine.code === draft.code ? x.measuredLine : null;
              const same = (x.orderLines ?? []).filter(l => l.code === draft.code);
              return <p data-testid="correct-measure-basis"><strong>{bound ? `Measured on order line ${bound.reference ?? `${bound.position + 1}`} only, which instructs ${bound.quantity}. Enter what you measured for that line, not the job total.`
                : same.length > 0 ? `Measured across every order line with ${draft.code} (${same.map(l => l.quantity).join(" + ")} instructed). Enter the total you measured for all of them.`
                : `${draft.code} is not on the order: the whole quantity you enter is used for pricing. Whether it is extra is the recorded decision.`}</strong></p>;
            })()}
            <div className={styles.row}><label htmlFor={`correct-qty-${x.extraId}`}>Quantity measured</label><input id={`correct-qty-${x.extraId}`} inputMode="decimal" value={draft.quantity} onChange={e => edit({ quantity: e.target.value })} /></div>
            <div className={styles.row}><label htmlFor={`correct-reason-${x.extraId}`}>Why it is corrected</label><select id={`correct-reason-${x.extraId}`} value={draft.reason} onChange={e => edit({ reason: e.target.value })}><option value="">Choose a reason</option>{rejected && <option value="response_to_rejection">Answering the rejection</option>}<option value="quantity_corrected">Quantity corrected</option><option value="rate_corrected">Rate corrected</option><option value="pricing_error">Pricing error</option></select></div>
            <p>Sent for pricing: <strong data-testid="correct-price-preview">{measuredC ?? "-"}</strong>. The server prices it against the current order, beyond the order, with the tendered adjustment.{!rejected && " The request waiting for approval is replaced, and any client link not yet used is closed."}</p>
            <button disabled={busy || changed || measuredC === null || !draft.reason} onClick={() => { if (busy || changed || measuredC === null || !draft.reason) return;
              const b = correctionBasis(x, false); setCorrectBasis({ ...correctBasis, [x.extraId]: b });
              void run(x, "correct", { commandId: b.commandId, sorCode: draft.code, quantityText: qtyC, requestId: b.requestId, workOrderRevisionId: b.workOrderRevisionId, reason: draft.reason }); }}>Correct the price</button>
          </div>;
        })()}
        {role === "surveyor" && ["approved", "rejected"].includes(x.state) && !correctable(x) && corrected[x.extraId] !== x.requestId && rates[x.jobId] && <div>
          <div className={styles.row}><label htmlFor={`revise-rate-${x.extraId}`}>Revised rate card item</label><select id={`revise-rate-${x.extraId}`} value={card.code} onChange={e => setPick({ ...pick, [x.extraId]: { ...card, code: e.target.value } })}>{rates[x.jobId]!.map(r => <option key={r.code} value={r.code}>{r.code} - {r.description} ({pounds(r.ratePence)} per {r.unit})</option>)}</select></div>
          <div className={styles.row}><label htmlFor={`revise-qty-${x.extraId}`}>Revised quantity measured</label><input id={`revise-qty-${x.extraId}`} inputMode="numeric" value={card.quantity} onChange={e => setPick({ ...pick, [x.extraId]: { ...card, quantity: e.target.value } })} /></div>
          <p>Revised measure sent for pricing: <strong data-testid="revision-price-preview">{measured ?? "-"}</strong>. The server prices it from the rate card, beyond the order, with the tendered adjustment.</p>
          <button disabled={busy || measured === null || x.requestId === null} onClick={() => { if (!busy && measured !== null && x.requestId !== null) void run(x, "revise", { sorCode: card.code, quantity: qty, requestId: x.requestId }); }}>Revise this extra</button>
        </div>}
        {(role === "surveyor" || role === "commercial_manager") && x.state === "awaiting_approval" && x.nextStepRole === "client_approver" && <div className={styles.actions}><button disabled={busy} onClick={() => void run(x, "send")}>{x.linkIssued ? "Replace client approval request (practice)" : "Approve sending to the client (practice)"}</button></div>}
        {x.linkIssued && x.state === "awaiting_approval" && <p data-testid="link-issued">Local client link prepared (practice - nothing was emailed).</p>}
        {link?.extraId === x.extraId && <p>Practice client link for {link.recipient}: <a data-testid="client-link" className={styles.link} href={link.path}>{link.path}</a></p>}
      </section>;
    })}
  </main>;
}
