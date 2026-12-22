"use client";
import { JOB_SAVED_EVENT, jobPageFetch as fetch } from "./job-page-fetch";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { finalAccountResponseV1, type FinalAccountResponse } from "@jobguard/api/final-account-contracts";
import {
  FINAL_ACCOUNT_DECLARATION, FINAL_ACCOUNT_DECLARATION_VERSION, FINAL_ACCOUNT_REVIEW_PROMPT,
  FINAL_CHECK_RUNNING_TEXT, FINAL_CHECK_TERMS_STATEMENTS, FINAL_CHECK_TERMS_VERSION, PILOT_FINAL_CHECK_TERMS, parsePoundsToPence,
} from "@jobguard/core";
import { pilotModeNow } from "./pilot-mode";
import { CustomerInvoices, invoiceGuardMessages } from "./customer-invoices";

import { INVOICE_CHANGED_EVENT } from "./customer-payment-status";
import { FINAL_CHECK_CHANGED_EVENT, FOUND_MONEY_LEAD, FOUND_MONEY_TITLE } from "./final-check-reveal-view";
import { closeOutCommandPath, closeOutReadPath, useV2CloseOut, v2CloseOutMessage } from "./close-out-route";

const uuid = z.string().uuid();
export const finalAccountLockViewV1 = z.object({
  version: z.literal("final-account-lock.view.v1"), jobId: uuid,
  account: finalAccountResponseV1.shape.account,
  lock: z.object({ id: uuid, finalAccountRevisionId: uuid, sourceHash: z.string().regex(/^[a-f0-9]{64}$/u), lockedAt: z.string() }).passthrough().nullable(),
  captures: z.array(z.object({id:uuid,description:z.string(),state:z.enum(["draft","priced","approved","rejected","withdrawn"]),origin:z.enum(["builder_logged","final_review"]),netPence:z.number().int().safe().nullable()})),
  dispositions: z.array(z.object({ scopeItemId: uuid, disposition: z.enum(["done", "removed", "deferred"]) }).passthrough()),
  termsAccepted: z.boolean(), checkStatus: z.enum(["pending", "failed", "completed"]).nullable(),
  invoiceGuard: z.enum(["FINAL_ACCOUNT_LOCK_REQUIRED", "FINAL_CHECK_NOT_COMPLETE", "FINAL_CHECK_FAILED"]).nullable(),
}).strict();
type LockView = z.infer<typeof finalAccountLockViewV1>;
export function lockBoundInvoiceProps(view: LockView, account: NonNullable<FinalAccountResponse["account"]>) {
  return {
    finalAccount: view.account ?? { ...account, issueBlocked: true },
    lockGuard: {
      code: view.invoiceGuard,
      kind: "final" as const,
      ...(view.lock ? { lockedRevision: { id: view.lock.finalAccountRevisionId, sourceHash: view.lock.sourceHash, issueBlocked: false } } : {}),
    },
  };
}
const targetSize = { minHeight: 44, minWidth: 44 };
// Page check (22 Dec): a failure the screen has no words for showed its raw code ("INTERNAL", "DATABASE_UNAVAILABLE")
// or a parser's own text. Those now show plain words; the codes the screen explains are kept as they are.
export const LOCK_LOAD_FAILED = "The final account didn't load. Nothing was changed. Try again.";
export const LOCK_INPUT_REFUSED = "Check the extra: give it a description, and a price in pounds like 85 or 85.50. Nothing was saved.";
export const LOCK_SAVE_UNKNOWN = "We couldn't confirm that saved. Check the bill below before you press it again.";
export const LOCK_SAVE_REFUSED = "That wasn't saved. Reload the bill, then try again.";
// Sonnet review P1: a save that worked, then a refresh that failed, must not say "Nothing was changed": the form is
// already cleared, and typing the extra again would add it twice. Only a re-read is offered.
export const LOCK_SAVED_NOT_SHOWN = "Saved, but the bill didn't refresh. Reload it before you add anything else.";
// The plain sentences above are what the builder reads; data-error-code keeps a stable code for tests and support.
const LOCK_MESSAGE_CODES: Record<string, string> = { [LOCK_LOAD_FAILED]: "FINAL_ACCOUNT_LOAD_FAILED", [LOCK_INPUT_REFUSED]: "INVALID_FINAL_ACCOUNT_LOCK_INPUT",
  [LOCK_SAVE_UNKNOWN]: "FINAL_ACCOUNT_SAVE_UNCONFIRMED", [LOCK_SAVE_REFUSED]: "FINAL_ACCOUNT_SAVE_REFUSED", [LOCK_SAVED_NOT_SHOWN]: "FINAL_ACCOUNT_SAVED_NOT_SHOWN" };
export function lockErrorCode(error: string): string { return Object.hasOwn(LOCK_MESSAGE_CODES, error) ? LOCK_MESSAGE_CODES[error]! : error; }
function explained(code: string) {
  return code === "STALE_REVISION" || Object.hasOwn(invoiceGuardMessages, code) || v2CloseOutMessage(code) !== null;
}
/** The refusal code a failed answer carries when this screen has words for it, else null (a crash page, a proxy error,
 *  no body, or a code the builder would only see raw). */
export async function lockRefusalCode(response: Response): Promise<string | null> {
  if (response.status >= 500) return null;
  const failure = await response.json().catch(() => null) as { code?: unknown } | null;
  if (failure?.code === "INVALID_FINAL_ACCOUNT_LOCK_INPUT") return LOCK_INPUT_REFUSED;
  return typeof failure?.code === "string" && explained(failure.code) ? failure.code : null;
}
const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });

function isWaiting(capture: LockView["captures"][number]) {
  return capture.state === "draft" || capture.state === "priced";
}

export function FinalAccountLock({ jobId, account, onChanged, onRebuild, designed = false }: {
  jobId: string; account: NonNullable<FinalAccountResponse["account"]>; onChanged: () => Promise<void>; onRebuild?: () => Promise<void>; designed?: boolean;
}) {
  const [view, setView] = useState<LockView | null>(null), [error, setError] = useState("");
  const [busy, setBusy] = useState(false), [description, setDescription] = useState(""), [amount, setAmount] = useState("");
  const [leftOff, setLeftOff] = useState<string[]>([]);
  const v2 = useV2CloseOut();
  const errorTarget = useRef<HTMLParagraphElement | null>(null);
  useEffect(() => { if (error) errorTarget.current?.focus(); }, [error]);
  const writing = useRef(false), active = useRef<AbortController | null>(null), lifetime = useRef(0), readGeneration = useRef(0), currentJob = useRef(jobId);
  const pendingExtra = useRef<{ key: string; commandId: string; scopeItemId: string } | null>(null);
  currentJob.current = jobId;
  const shownJob = useRef<string | null>(null);
  // A save that worked but isn't on screen yet: its warning stays, and the extra form waits, until a read works.
  const unshownSave = useRef(false);
  const load = useCallback(async (): Promise<boolean> => {
    const request = ++readGeneration.current;
    const controller = new AbortController(); active.current = controller;
    const isCurrent = () => request === readGeneration.current && currentJob.current === jobId && !controller.signal.aborted;
    try {
      const response = await fetch(closeOutReadPath(jobId, v2, "final-account/lock"), { cache: "no-store", signal: controller.signal });
      if (!response.ok) { const code = await lockRefusalCode(response); if (isCurrent()) { keepOrClear(); setError(unshownSave.current ? LOCK_SAVED_NOT_SHOWN : code ?? LOCK_LOAD_FAILED); } return false; }
      const next = finalAccountLockViewV1.parse(await response.json());
      if (next.jobId !== jobId) throw new Error("WRONG_JOB_RESPONSE");
      if (isCurrent()) { setView(next); shownJob.current = next.jobId; unshownSave.current = false; setError(""); }
      return true;
    } catch { if (isCurrent()) { keepOrClear(); setError(unshownSave.current ? LOCK_SAVED_NOT_SHOWN : LOCK_LOAD_FAILED); } return false; }
    // A failed refresh keeps the bill already on screen; only another job's bill is cleared.
    function keepOrClear() { if (shownJob.current !== jobId) { shownJob.current = null; setView(null); } }
  }, [jobId, v2]);
  useEffect(() => {
    setView(null); shownJob.current = null; unshownSave.current = false; setError(""); writing.current = false; setBusy(false); setDescription(""); setAmount(""); setLeftOff([]);
    const changed = (event: Event) => { if ((event as CustomEvent<{jobId?: string}>).detail?.jobId === jobId) void load(); };
    window.addEventListener(FINAL_CHECK_CHANGED_EVENT, changed); window.addEventListener(JOB_SAVED_EVENT, changed); window.addEventListener(INVOICE_CHANGED_EVENT, changed);
    const focus = () => { void load(); };
    const visible = () => { if (document.visibilityState === "visible") void load(); };
    window.addEventListener("focus", focus); document.addEventListener("visibilitychange", visible);
    void load();
    return () => { lifetime.current++; readGeneration.current++; window.removeEventListener("focus", focus); document.removeEventListener("visibilitychange", visible); if (currentJob.current !== jobId) active.current?.abort(); window.removeEventListener(FINAL_CHECK_CHANGED_EVENT, changed); window.removeEventListener(JOB_SAVED_EVENT, changed); window.removeEventListener(INVOICE_CHANGED_EVENT, changed); };
  }, [load, account.id, jobId]);
  useEffect(() => {
    if (!view) return;
    const stillWaiting = leftOff.filter(id => view.captures.some(capture => capture.id === id && isWaiting(capture)));
    if (stillWaiting.length !== leftOff.length) setLeftOff(stillWaiting);
  }, [view, leftOff]);
  async function command(route: string, body: unknown, after?: () => void) {
    if (writing.current) return;
    const generation = lifetime.current;
    writing.current = true; setBusy(true); setError("");
    try {
      const response = await fetch(closeOutCommandPath(jobId, v2, `final-account/${route}`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (currentJob.current !== jobId || lifetime.current !== generation) return;
      if (!response.ok) {
        const code = await lockRefusalCode(response);
        if (currentJob.current !== jobId || lifetime.current !== generation) return;
        // A known refusal changed nothing; a fault without one may have saved, so show the bill as it now stands.
        // A 4xx without words was still a refusal (nothing saved); only a fault may have saved.
        if (response.status < 500) { setError(code ?? LOCK_SAVE_REFUSED); return; }
        setError(LOCK_SAVE_UNKNOWN); void load().then(fresh => { if (fresh) setError(LOCK_SAVE_UNKNOWN); });
        return;
      }
      after?.();
      if (!await load() && currentJob.current === jobId && lifetime.current === generation) { unshownSave.current = true; setError(LOCK_SAVED_NOT_SHOWN); }
    } catch { if (currentJob.current === jobId && lifetime.current === generation) { setError(LOCK_SAVE_UNKNOWN); void load().then(fresh => { if (fresh) setError(LOCK_SAVE_UNKNOWN); }); } }
    finally { if (currentJob.current === jobId && lifetime.current === generation) { writing.current = false; setBusy(false); } }
  }
  async function rebuild() {
    if (!onRebuild || writing.current) return;
    const generation = lifetime.current;
    writing.current = true; setBusy(true);
    try { await onRebuild(); }
    finally { if (lifetime.current === generation) { writing.current = false; setBusy(false); } }
  }
  async function addReviewExtra() {
    let price: number | null = null;
    try { if (amount.trim()) price = parsePoundsToPence(amount.trim()); }
    catch { setError(LOCK_INPUT_REFUSED); return; }
    // The same words and price keep the same command until it is known to be saved, so a retry after a lost response
    // replays the saved extra instead of proposing a second one. New words or a new price are a new extra.
    const key = JSON.stringify([jobId, description.trim(), price]);
    if (pendingExtra.current?.key !== key) pendingExtra.current = { key, commandId: crypto.randomUUID(), scopeItemId: crypto.randomUUID() };
    const { commandId, scopeItemId } = pendingExtra.current;
    await command("review-extras", {
      version: "final-review-extra.v1", commandId, scopeItemId,
      description: description.trim(), captureText: description.trim(),
      price: price === null ? null : { quantity: "1", unit: "item", unitRatePence: price, direction: "addition" },
    }, () => { pendingExtra.current = null; setDescription(""); setAmount(""); void onChanged(); });
  }
  const waiting = view?.captures.filter(isWaiting) ?? [];
  const hasUntickedExtra = waiting.some(capture => !leftOff.includes(capture.id));
  const baseline = account.lines.filter(line => line.kind === "baseline");
  const allDisposed = baseline.every(line => view?.dispositions.some(item => item.scopeItemId === line.scopeItemId));
  return <section className={designed ? "card card-body designed-account-lock" : undefined} data-testid="final-account-lock" aria-label="Final-account completion" aria-busy={busy}>
    {!view && !error ? <p aria-live="polite">Loading final account…</p> : null}
    {!view && error === LOCK_LOAD_FAILED ? <button className={designed ? "btn" : undefined} style={targetSize} onClick={() => { setError(""); void load(); }}>Try again</button> : null}
    {view && (error === LOCK_SAVED_NOT_SHOWN || error === LOCK_LOAD_FAILED || error === LOCK_SAVE_REFUSED) ? <button className={designed ? "btn" : undefined} style={targetSize}
      onClick={() => { const shown = error; void load().then(fresh => { if (fresh) setError(""); else setError(shown); }); }}>Reload the bill</button> : null}
    {view?.jobId === jobId ? <>
      <p data-testid="lock-state" role="status">{view.lock ? "Final account completed" : "Final account review"}</p>
      {!view.lock ? <>
        <p>{FINAL_ACCOUNT_REVIEW_PROMPT}</p>
        <section aria-label="Captured variations">{view.captures.map(capture => <p key={capture.id}>{capture.description} · {capture.state} · {capture.netPence === null ? "Unpriced" : `£${(capture.netPence / 100).toLocaleString("en-GB",{minimumFractionDigits:2,maximumFractionDigits:2})}`}</p>)}</section>
        <fieldset disabled={busy} style={{ minWidth: 0, margin: 0, padding: 0, border: 0 }}>
          {baseline.map(line => <label key={line.scopeItemId} style={designed ? undefined : { display: "block" }}>Status {line.description}
            <select style={targetSize} aria-label={`Status ${line.description}`} value={view.dispositions.find(item => item.scopeItemId === line.scopeItemId)?.disposition ?? ""}
              onChange={event => { if (event.target.value) void command("dispositions", { version: "final-account.disposition.v1", commandId: crypto.randomUUID(), scopeItemId: line.scopeItemId, disposition: event.target.value }); }}>
              <option value="">Choose</option><option value="done">Done</option><option value="removed">Removed</option><option value="deferred">Deferred</option>
            </select>
          </label>)}
          {/* On V2 this posts through the close-out route too, so a forgotten line can still be added after site work closes. */}
          <label style={designed ? undefined : { display: "block" }}>Final-review extra description<input style={targetSize} value={description} onChange={event => setDescription(event.target.value)} /></label>
          <label style={designed ? undefined : { display: "block" }}>Final-review extra price (£, optional)<input style={targetSize} inputMode="decimal" value={amount} onChange={event => setAmount(event.target.value)} /></label>
          <button className={designed ? "btn" : undefined} style={targetSize} disabled={!description.trim() || unshownSave.current} onClick={() => void addReviewExtra()}>Add final-review extra</button>
          <h3 data-testid="found-money-title">{FOUND_MONEY_TITLE}</h3>
          {/* PILOT-FC-TERMS: the pilot charges nothing for Final Check, so its firms read Ben's pilot wording instead of the
              practice terms and the "pay only if it's recovered" line. The database records which wording was accepted (2376). */}
          {pilotModeNow() ? <p data-testid="pilot-final-check-terms">{PILOT_FINAL_CHECK_TERMS}</p> : <>
            <p data-testid="found-money-lead">{FOUND_MONEY_LEAD}</p>
            <ul>{FINAL_CHECK_TERMS_STATEMENTS.map(statement => <li key={statement}>{statement}</li>)}</ul>
          </>}
          {busy && <p role="status">Saving your final-account review. Wait for this to finish before continuing.</p>}
          {view.termsAccepted && <p>Final check terms accepted.</p>}
          <button className={designed ? "btn" : undefined} style={targetSize} disabled={view.termsAccepted} onClick={() => void command("terms", { version: "final-check-terms.accept.v1", commandId: crypto.randomUUID(), termsVersion: FINAL_CHECK_TERMS_VERSION })}>Accept final check terms</button>
          <p>{FINAL_ACCOUNT_DECLARATION}</p>
          {!allDisposed && <p>Choose Done, Removed or Deferred for every accepted line before completing the final account.</p>}
          {!view.termsAccepted && <p>Press “Accept final check terms” before completing the final account.</p>}
          {account.issueBlocked && <p>Complete the required proof, then press “Update with approved extras” to include the saved proof in this bill. You can then complete the final account.</p>}
          {waiting.length > 0 && <section aria-label="Extras not on this bill yet">
            <h3>Extras not on this bill yet</h3>
            <ul>
              {waiting.map(capture => <li key={capture.id}>
                <p>{capture.description} · {capture.state === "draft" || capture.netPence === null
                  ? "Needs a price" : `${pounds.format(capture.netPence / 100)} — not approved yet`}</p>
                <a href={`#variation-${capture.id}`}>Price or approve it</a>
                <label style={designed ? undefined : { display: "block" }}>
                  <input type="checkbox" checked={leftOff.includes(capture.id)}
                    onChange={event => setLeftOff(event.target.checked ? [...leftOff, capture.id] : leftOff.filter(id => id !== capture.id))} />
                  {`Leave "${capture.description}" off this bill on purpose`}
                </label>
              </li>)}
            </ul>
          </section>}
          {hasUntickedExtra && <p>Approve or price each extra above, or tick to leave it off this bill on purpose, before completing the final account.</p>}
          <button className={designed ? "btn primary" : "primary"} style={targetSize} disabled={!allDisposed || !view.termsAccepted || account.issueBlocked || hasUntickedExtra}
            onClick={() => void command("lock", { version: "final-account.lock.v1", commandId: crypto.randomUUID(), finalAccountRevisionId: account.id, expectedRevision: account.revision, declarationVersion: FINAL_ACCOUNT_DECLARATION_VERSION })}>Complete final account</button>
        </fieldset>
      </> : <>
        {/* Lock-check rows certify reconciliation, not the current run state. The
            FinalCheckReveal panel reads that state and owns failure/retry UI. */}
        <p data-testid="final-check-state" role="status">{view.checkStatus === "completed" ? "Complete Works' final check is complete." : FINAL_CHECK_RUNNING_TEXT}</p>
      </>}
      {!designed && <CustomerInvoices jobId={jobId} {...lockBoundInvoiceProps(view, account)}/>}
    </> : null}
    {error && <p ref={errorTarget} tabIndex={-1} data-testid="final-account-lock-error" role="alert" data-error-code={lockErrorCode(error)}>{
      error === "STALE_REVISION"
        ? "You approved a change after this bill was built. Update the bill, check the new total, then press Complete final account again."
        : Object.hasOwn(invoiceGuardMessages, error) ? invoiceGuardMessages[error as keyof typeof invoiceGuardMessages] : (v2 && v2CloseOutMessage(error)) || error
    }</p>}
    {v2 && error === "V2_STAGE_DRAFT_OPEN" && <p><a className={designed ? "btn" : undefined} href={`/jobs/${jobId}/money#payment-schedule-heading`}>Open the payment schedule</a></p>}
    {error === "STALE_REVISION" && onRebuild && <button className={designed ? "btn" : undefined} style={targetSize} disabled={busy} onClick={() => void rebuild()}>Update the bill with approved extras</button>}
  </section>;
}
