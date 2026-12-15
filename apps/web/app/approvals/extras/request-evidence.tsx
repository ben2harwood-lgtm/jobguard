"use client";
import { useState } from "react";
import styles from "../../northside/northside.module.css";
// #1161 LATER 6 (docs/contracts/extra-entitlement-v1.md): what the approver is approving on. The evidence list is the one stored when the
// displayed request opened, so a photo swapped later cannot change it. Read-only, from GET .../site-extras/{extraId}/evidence.
type Item = { ordinal: number; role: string; evidenceId: string; sha256: string; invalidated?: { reasonCode: string; invalidatedAt: string } | null };
type Request = { requestId: string; requestRevision: number; evidence: { status: "recorded"; items: Item[] } | { status: "not_recorded" }; rejection?: { reasonCode: string | null; note: string | null } };
type Answer = { extraId: string; requests: Request[] };
const roleWords: Record<string, string> = { origin_photo: "Photo from site", resident_confirmation: "Resident's confirmation", basis_evidence: "Evidence for the price" };
const rejectionWords: Record<string, string> = { not_agreed: "Not agreed", price_too_high: "Price too high", quantity_disputed: "Quantity disputed", included_in_rate: "Included in the rate",
  already_on_order: "Already on the order", insufficient_evidence: "Not enough evidence", not_authorised_work: "Work not authorised" };
// The evidence_invalidation reason codes (0015), in plain words.
const invalidationWords: Record<string, string> = { object_revoked: "the file was withdrawn", verification_invalid: "its check failed", wrong_subject: "it shows something else" };
const target = { minHeight: 44, minWidth: 44, maxWidth: "100%" };

export function RequestEvidence({ jobId, extraId, requestId }: { jobId: string; extraId: string; requestId: string }) {
  const [answer, setAnswer] = useState<Answer | null>(null), [error, setError] = useState(""), [busy, setBusy] = useState(false), [open, setOpen] = useState(false);
  async function load() {
    setBusy(true); setError("");
    try {
      const response = await fetch(`/api/contractor/jobs/${jobId}/site-extras/${extraId}/evidence`, { cache: "no-store" });
      const body = await response.json() as Answer & { code?: string };
      if (!response.ok) throw new Error(`The evidence list could not be read (${body.code ?? response.status}).`);
      if (body.extraId !== extraId || !Array.isArray(body.requests)) throw new Error("The evidence list answer was for a different extra. Refresh and try again.");
      setAnswer(body); setOpen(true);
    } catch (e) { setAnswer(null); setError((e as Error).message); } finally { setBusy(false); }
  }
  if (!open) return <div data-testid="request-evidence">
    <button style={target} disabled={busy} aria-expanded={false} onClick={() => void load()}>{busy ? "Loading evidence…" : "Show the evidence for this request"}</button>
    {error && <p role="alert" data-testid="request-evidence-error">{error}</p>}
  </div>;
  const shown = answer?.requests.find(r => r.requestId === requestId);
  const earlier = (answer?.requests ?? []).filter(r => r.requestId !== requestId && r.rejection && (!shown || r.requestRevision < shown.requestRevision));
  return <div data-testid="request-evidence">
    <button style={target} aria-expanded={true} onClick={() => setOpen(false)}>Hide the evidence</button>
    <button style={target} disabled={busy} onClick={() => void load()}>Reload</button>
    {error && <p role="alert" data-testid="request-evidence-error">{error}</p>}
    {!shown ? <p role="alert" data-testid="request-evidence-missing">The request shown on this card is not in the evidence answer, so it may have been replaced. Refresh the list before deciding.</p>
      : shown.evidence.status === "not_recorded" ? <p data-testid="request-evidence-not-recorded">This request opened before evidence lists were kept, so none was recorded with it.</p>
      : shown.evidence.items.length === 0 ? <p data-testid="request-evidence-empty">No evidence was attached when this request opened.</p>
      : <><p>Evidence recorded when this request opened (it cannot change afterwards):</p>
        <ol className={styles.steps} data-testid="request-evidence-items">{shown.evidence.items.map(i => <li key={i.ordinal} data-role={i.role}>
          {roleWords[i.role] ?? i.role} <span title={i.sha256}>(fingerprint {i.sha256.slice(0, 12)})</span>
          {i.invalidated && <strong data-testid="request-evidence-invalidated"> No longer valid as evidence ({invalidationWords[i.invalidated.reasonCode] ?? i.invalidated.reasonCode}, {new Date(i.invalidated.invalidatedAt).toLocaleDateString("en-GB")}). Check before relying on it.</strong>}
        </li>)}</ol></>}
    {earlier.length > 0 && <div data-testid="request-evidence-rejections"><p>Earlier requests for this extra were rejected:</p>
      <ul>{earlier.map(r => <li key={r.requestId}>Request {r.requestRevision}: {r.rejection?.reasonCode ? rejectionWords[r.rejection.reasonCode] ?? r.rejection.reasonCode : "no reason recorded"}{r.rejection?.note ? <>. Note: <q>{r.rejection.note}</q></> : null}</li>)}</ul>
    </div>}
  </div>;
}
