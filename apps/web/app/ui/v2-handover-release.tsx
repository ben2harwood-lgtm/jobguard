"use client";
// V2-G3 (Q57): "Release this version" and the release history, mounted in G2's Version history card.
// HO-SEND: in the pilot the release IS the email: the builder's own tap sends the saved customer one link, once.
import { useCallback, useEffect, useRef, useState } from "react";
import type { HandoverRelease } from "@jobguard/api/workspace";
import { emailPackButton, emailPackCancel, emailPackConfirm, emailPackProblemText, emailPackResult, emailPackTo, releaseBlocked,
  releaseIndependent, releaseLine, releaseLinkNote, releaseProblemText, releaseReplayed } from "./v2-handover-release-label";
import { usePilotMode } from "./pilot-mode";

type View = { siteComplete: boolean; releases: HandoverRelease[] };
type SendView = { available: boolean; blocked: string | null; customer: { email: string | null } | null;
  message: { subject: string; text: string } | null };

export function HandoverReleases({ jobId, versions }: { jobId: string; versions: number[] }) {
  const endpoint = `/api/jobs/${encodeURIComponent(jobId)}/handover/releases`;
  const [view, setView] = useState<View | null>(null), [busy, setBusy] = useState(false), [notice, setNotice] = useState("");
  const [link, setLink] = useState<{ version: number; url: string } | null>(null);
  // One command id per version until a response arrives, so a retried release makes one link (and, in the pilot, one email).
  const pending = useRef<{ version: number; commandId: string } | null>(null);
  const load = useCallback(async () => {
    const response = await fetch(endpoint, { cache: "no-store" });
    if (!response.ok) throw new Error();
    setView(await response.json() as View);
  }, [endpoint]);
  useEffect(() => { void load().catch(() => setNotice("Releases could not load. Reload to try again.")); }, [load]);
  const pilot = usePilotMode();
  const [confirm, setConfirm] = useState<{ version: number; send: SendView } | null>(null);

  async function release(version: number) {
    if (pending.current?.version !== version) pending.current = { version, commandId: crypto.randomUUID() };
    setBusy(true); setNotice(""); setLink(null);
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: "v2-handover-release-command.v1", commandId: pending.current.commandId, handoverVersion: version }) });
      const result = await response.json().catch(() => ({})) as { code?: string; token?: string | null; replayed?: boolean };
      if (!response.ok) { if (response.status !== 503) pending.current = null; setNotice(releaseProblemText(result.code)); return; }
      pending.current = null;
      if (result.token) setLink({ version, url: `${window.location.origin}/handover/${result.token}` });
      // A lost response retried: the release stands, but its one-time link was in the lost response.
      else if (result.replayed) setNotice(releaseReplayed);
      await load().catch(() => undefined);
    } catch { setNotice("Result unknown. Reload before trying again."); }
    finally { setBusy(false); }
  }

  /** Pilot, first tap: who it goes to and exactly what they will read. Nothing is sent yet. */
  async function prepare(version: number) {
    setBusy(true); setNotice(""); setConfirm(null);
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/handover/pilot-send`, { cache: "no-store" });
      const body = await response.json().catch(() => ({})) as SendView & { code?: string };
      if (!response.ok) { setNotice(emailPackProblemText(body.code)); return; }
      if (!body.available || !body.message) { setNotice(emailPackProblemText(body.blocked ?? undefined)); return; }
      setConfirm({ version, send: body });
    } catch { setNotice(emailPackProblemText(undefined)); }
    finally { setBusy(false); }
  }

  /** Pilot, second tap: release and email once. A retry of the same tap reuses its command id and sends nothing more. */
  async function send(version: number, recipient: string) {
    if (pending.current?.version !== version) pending.current = { version, commandId: crypto.randomUUID() };
    setBusy(true); setNotice("");
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/handover/pilot-send`, { method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: "pilot-handover-send.v1", commandId: pending.current.commandId, handoverVersion: version, recipient }) });
      const result = await response.json().catch(() => ({})) as { code?: string; outcome?: string; to?: string };
      if (!response.ok) {
        if (response.status !== 503) pending.current = null;
        // The address changed since the builder checked it: the old preview goes, so the next tap shows the new one first.
        if (result.code === "HANDOVER_RECIPIENT_CHANGED") setConfirm(null);
        setNotice(emailPackProblemText(result.code)); return;
      }
      pending.current = null; setConfirm(null);
      setNotice(emailPackResult(result.outcome, result.to));
      await load().catch(() => undefined);
    } catch { setNotice("Result unknown. Reload before trying again."); }
    finally { setBusy(false); }
  }

  if (!view) return notice ? <p role="alert">{notice}</p> : null;
  const latest = versions.at(-1);
  return <div className="form" data-testid="handover-releases">
    <p>{releaseIndependent}</p>
    {notice && <p role={/^Sent to |^Already sent/u.test(notice) ? "status" : "alert"}>{notice}</p>}
    {/* A link belongs to the version it released: once a newer version is saved, the old link is no longer shown. */}
    {!pilot && link && link.version === latest && <div role="status"><p>{releaseLinkNote}</p><p><a href={link.url} data-testid="handover-link">{link.url}</a></p></div>}
    {pilot && confirm && confirm.version === latest && confirm.send.message && <div role="region" aria-label="Email to your customer"
      data-testid="handover-email-preview">
      <p>{emailPackTo(confirm.send.customer?.email ?? "")}</p>
      <p><strong>{confirm.send.message.subject}</strong></p>
      <p style={{ whiteSpace: "pre-wrap" }}>{confirm.send.message.text}</p>
    </div>}
    {view.releases.length > 0 && <ul aria-label="Releases">{view.releases.map(row => <li key={row.releaseId}>{releaseLine(row)}</li>)}</ul>}
    {latest !== undefined && <div className="form-actions" style={{ flexWrap: "wrap" }}>
      {!view.siteComplete && <p role="status">{releaseBlocked}</p>}
      {!pilot ? <button type="button" className="btn primary" style={{ minHeight: 48 }} disabled={busy || !view.siteComplete}
        onClick={() => void release(latest)}>{`Release this version · version ${latest}`}</button>
        : confirm?.version === latest ? <>
          <button type="button" className="btn" style={{ minHeight: 48 }} disabled={busy} onClick={() => { setConfirm(null); pending.current = null; }}>
            {emailPackCancel}</button>
          <button type="button" className="btn primary" style={{ minHeight: 48 }} disabled={busy || !view.siteComplete}
            onClick={() => void send(latest, confirm.send.customer?.email ?? "")}>{emailPackConfirm}</button>
        </>
        : <button type="button" className="btn primary" style={{ minHeight: 48 }} disabled={busy || !view.siteComplete}
          onClick={() => void prepare(latest)}>{emailPackButton(latest)}</button>}
    </div>}
  </div>;
}
