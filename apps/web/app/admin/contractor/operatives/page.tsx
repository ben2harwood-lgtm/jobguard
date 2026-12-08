"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";

// EP-C4b: the company owner adds operatives who have no company email, issues each a one-time code,
// cancels codes and signs operatives out everywhere. Every call is owner-only in the database; this
// page only shows what the server answers. A new code is shown once and never stored in the browser.
type Session = { csrfToken: string; memberships: { id: string; tenantId: string; name: string; role?: string }[] };
type Operative = { membershipId: string; displayName: string; addedAt: string; openCodeExpiresAt: string | null; lastSignInAt: string | null };
type Roster = { version: "operative-roster.v1"; codesBlocked: boolean; operatives: Operative[] };
type Shown = { membershipId: string; name: string; code: string; expiresAt: string | undefined };
const endpoint = "/api/auth/operatives";
const field = { display: "block", width: "100%", minHeight: 44, marginBottom: 12, boxSizing: "border-box" as const };
const refusals: Record<string, string> = {
  OPERATIVE_SSO_REQUIRED: "Your company uses single sign-on, so sign-in codes are switched off.",
  OPERATIVE_REISSUE_LIMIT: "Too many codes today for this person. Try again tomorrow.",
  OPERATIVE_ADMIN_REFUSED: "Only the company owner can do this.",
  OPERATIVE_SYNTHETIC_ONLY: "Practice only: operative codes are not available here.",
  UNAUTHENTICATED: "Your session has ended. Sign in again.",
  ORIGIN_FORBIDDEN: "This request was refused. Reload the page and try again.",
};
const say = (code: string | undefined) => refusals[code ?? ""] ?? "That didn't work. Reload the page and try again.";
const when = (value: string | null | undefined) => value ? new Date(value).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "";

export default function OperativesPage() {
  const [session, setSession] = useState<Session | null>(null), [tenantId, setTenantId] = useState("");
  const [roster, setRoster] = useState<Roster | null>(null), [name, setName] = useState(""), [shown, setShown] = useState<Shown | null>(null);
  const [busy, setBusy] = useState(false), [confirming, setConfirming] = useState(""), [status, setStatus] = useState("Checking your session…");
  const codeRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (shown) codeRef.current?.focus(); }, [shown]);

  async function call(current: Session, tenant: string, body: Record<string, unknown>) {
    const response = await fetch(endpoint, { method: "POST", cache: "no-store",
      headers: { "content-type": "application/json", "x-csrf-token": current.csrfToken, "x-tenant-id": tenant },
      body: JSON.stringify({ requested_tenant_id: tenant, ...body }) });
    const answer = await response.json().catch(() => ({})) as { code?: string } & Record<string, unknown>;
    if (!response.ok) throw new Error(say(answer.code));
    return answer;
  }
  async function load(current: Session, tenant: string) {
    setRoster(await call(current, tenant, { version: "operative-roster-query.v1" }) as unknown as Roster);
  }
  useEffect(() => {
    let disposed = false;
    void fetch("/api/auth/session", { cache: "no-store" }).then(async response => {
      if (response.status === 401) { if (!disposed) setStatus("Sign in as the company owner to manage operatives."); return; }
      if (!response.ok) throw new Error("unavailable");
      const current = await response.json() as Session;
      const tenant = current.memberships.find(m => m.role === "owner")?.tenantId ?? current.memberships[0]?.tenantId;
      if (disposed) return;
      if (!tenant) { setStatus("No company is available for this sign-in."); return; }
      setSession(current); setTenantId(tenant);
      await load(current, tenant);
      if (!disposed) setStatus("Operatives loaded");
    }).catch(error => { if (!disposed) setStatus(error instanceof Error && error.message !== "unavailable" ? error.message : "Operatives could not be loaded. Reload this page to try again."); });
    return () => { disposed = true; };
  }, []);

  async function act(work: () => Promise<string>) {
    if (!session || busy) return;
    setBusy(true); setConfirming("");
    try { setStatus(await work()); }
    catch (error) { setStatus(error instanceof Error ? error.message : say(undefined)); }
    finally {
      await load(session, tenantId).catch(() => setStatus("The change may have been saved, but the list could not be reloaded. Reload this page."));
      setBusy(false);
    }
  }
  function add(event: FormEvent) {
    event.preventDefault();
    const displayName = name.trim();
    void act(async () => {
      const answer = await call(session!, tenantId, { version: "operative-add.v1", displayName }) as { membershipId: string; code: string; expiresAt?: string };
      setShown({ membershipId: answer.membershipId, name: displayName, code: answer.code, expiresAt: answer.expiresAt }); setName("");
      return `${displayName} added. Give them the code below.`;
    });
  }
  function command(operative: Operative, action: "issue_code" | "cancel_code" | "sign_out_everywhere") {
    void act(async () => {
      const answer = await call(session!, tenantId, { version: "operative-command.v1", action, membershipId: operative.membershipId }) as { code?: string; expiresAt?: string };
      if (action === "issue_code" && answer.code) { setShown({ membershipId: operative.membershipId, name: operative.displayName, code: answer.code, expiresAt: answer.expiresAt }); return `New code for ${operative.displayName}.`; }
      if (shown?.membershipId === operative.membershipId) setShown(null);
      return action === "cancel_code" ? `Code cancelled for ${operative.displayName}.` : `${operative.displayName} is signed out on every phone.`;
    });
  }

  return <main style={{ maxWidth: 760, margin: "auto", padding: 16, overflowWrap: "anywhere" }}>
    <h1>Operatives</h1>
    <p>Practice sandbox — synthetic data; nothing is sent or charged</p>
    <p>For people without a company email. Each code signs one phone in once and expires. Codes are shown once: if you reload this page, issue a new one.</p>
    <p role="status">{status}</p>
    {shown && <section aria-labelledby="code-heading" style={{ border: "2px solid", padding: 12, marginBottom: 16 }}>
      <h2 id="code-heading">Sign-in code for {shown.name}</h2>
      <p ref={codeRef} tabIndex={-1} style={{ fontFamily: "monospace", fontSize: "1.75rem", letterSpacing: "0.1em" }}>{shown.code}</p>
      {shown.expiresAt && <p>Works once, until {when(shown.expiresAt)}.</p>}
      <p>They open <strong>/sign-in/operative</strong> on their phone and type it in.</p>
      <button type="button" style={field} onClick={() => void navigator.clipboard?.writeText(shown.code).then(() => setStatus("Code copied"), () => setStatus("Copy failed: read the code out instead."))}>Copy code</button>
      <button type="button" style={field} onClick={() => setShown(null)}>Hide code</button>
    </section>}
    {session && roster && <>
      {roster.codesBlocked && <p>{refusals.OPERATIVE_SSO_REQUIRED}</p>}
      <form onSubmit={add} aria-labelledby="add-heading">
        <h2 id="add-heading">Add an operative</h2>
        <label>Name shown to supervisors<input style={field} value={name} maxLength={80} onChange={event => setName(event.target.value)} disabled={busy || roster.codesBlocked} /></label>
        <button type="submit" style={field} disabled={busy || roster.codesBlocked || name.trim().length === 0}>Add and show code</button>
      </form>
      <h2>Operatives with codes</h2>
      {roster.operatives.length === 0 ? <p>No operatives yet.</p> : <ul style={{ listStyle: "none", padding: 0 }}>{roster.operatives.map(operative =>
        <li key={operative.membershipId} style={{ border: "1px solid", padding: 12, marginBottom: 8 }}>
          <h3 style={{ margin: 0 }}>{operative.displayName}</h3>
          <p>Added {when(operative.addedAt)}. {operative.openCodeExpiresAt ? `Code open until ${when(operative.openCodeExpiresAt)}.` : "No open code."} {operative.lastSignInAt ? `Last signed in ${when(operative.lastSignInAt)}.` : "Not signed in yet."}</p>
          <button type="button" style={field} disabled={busy || roster.codesBlocked} onClick={() => command(operative, "issue_code")}>Issue a new code for {operative.displayName}</button>
          {operative.openCodeExpiresAt && <button type="button" style={field} disabled={busy} onClick={() => command(operative, "cancel_code")}>Cancel code for {operative.displayName}</button>}
          {confirming === operative.membershipId
            ? <button type="button" style={field} disabled={busy} onClick={() => command(operative, "sign_out_everywhere")}>Confirm: sign {operative.displayName} out on every phone</button>
            : <button type="button" style={field} disabled={busy} onClick={() => setConfirming(operative.membershipId)}>Sign {operative.displayName} out everywhere</button>}
        </li>)}</ul>}
    </>}
  </main>;
}
