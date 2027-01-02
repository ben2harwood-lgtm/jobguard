"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { clearCertificateDrafts } from "../ui/v2-certificates";

type Session = { principal: { id: string }; csrfToken: string; memberships: { tenantId: string; name: string }[] };
type Stage = "email" | "code" | "confirm" | "done";
const field = { display: "block", width: "100%", minHeight: 44, marginBottom: 16, boxSizing: "border-box" as const };
const label = { display: "block", marginBottom: 10 };
const HELP = "hello@completeworkshq.co.uk";
const MESSAGES: Record<string, string> = {
  INVALID_CODE: "That code is wrong or has run out. Ask for another one.",
  RATE_LIMITED: "Please wait a minute before asking for another code.",
  INVALID_AUTH_INPUT: "Check what you typed, then try again.",
  IDENTITY_ROUTE_BLOCKED: "That address can't be used here. Check it, then try again.",
  UNAUTHENTICATED: "You've been signed out. Ask for a new code below to delete your account.",
  ACCOUNT_DELETE_SIGN_IN_AGAIN: "Nothing has been deleted. It's been more than 10 minutes since your code, or the sign-in on this browser has changed. Ask for a new code below.",
  ACCOUNT_DELETE_NEEDS_HELP: `Your account is linked to another company or to more than one firm, so we need to do this with you. Email ${HELP}. Nothing has been deleted.`,
};

async function send(path: string, body: unknown, csrf?: string): Promise<Record<string, unknown>> {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json", ...(csrf ? { "x-csrf-token": csrf } : {}) }, body: JSON.stringify(body) });
  const reply = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) throw new Error(typeof reply.code === "string" ? reply.code : "UNAVAILABLE");
  return reply;
}
/** null when nobody is signed in. */
async function currentSession(): Promise<Session | null> {
  const response = await fetch("/api/auth/session", { cache: "no-store" });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error("UNAVAILABLE");
  return await response.json() as Session;
}

/**
 * The certificate drafts on this device, as signing out removes them. A draft doesn't say whose it is, but signing out
 * always clears them, so they are this person's only if this person was already signed in here before the code. If not,
 * they stay: they could be someone else's on a shared device.
 */
export function forgetOnThisDevice(wasSignedInHere: boolean, store: () => Storage = () => localStorage) {
  if (!wasSignedInHere) return;
  try { clearCertificateDrafts(store()); } catch { /* This browser doesn't let the page reach its storage. */ }
}

/** One page for the app (More) and the public web address the app stores ask for. */
export function DeleteAccount() {
  const [stage, setStage] = useState<Stage>("email"), [session, setSession] = useState<Session | null>(null);
  const [email, setEmail] = useState(""), [code, setCode] = useState(""), [fixtureCode, setFixtureCode] = useState(""), [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  // Who was signed in on this browser before this page's first code: undefined until asked, null for nobody.
  const signedInBefore = useRef<string | null | undefined>(undefined);
  const errorRef = useRef<HTMLParagraphElement>(null), doneRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);
  useEffect(() => { if (stage === "done") doneRef.current?.focus(); }, [stage]);

  async function run(event: FormEvent, work: () => Promise<void>, otherwise: string) {
    event.preventDefault(); setBusy(true); setError("");
    try { await work(); }
    catch (caught) {
      const reason = (caught as Error).message;
      // Back to the start: a word typed for one sign-in never counts for the next.
      if (reason === "UNAUTHENTICATED" || reason === "ACCOUNT_DELETE_SIGN_IN_AGAIN") { setSession(null); setConfirm(""); setStage("email"); }
      setError(Object.hasOwn(MESSAGES, reason) ? MESSAGES[reason]! : otherwise);
    }
    finally { setBusy(false); }
  }
  const askForCode = async () => {
    const reply = await send("/api/auth/request", { version: "identity-request.v1", email, purpose: "signin" });
    setFixtureCode(typeof reply.fixtureCode === "string" ? reply.fixtureCode : ""); setCode(""); setConfirm(""); setStage("code");
  };
  const checkCode = async () => {
    if (signedInBefore.current === undefined) signedInBefore.current = (await currentSession().catch(() => null))?.principal.id ?? null;
    await send("/api/auth/verify", { version: "identity-verify.v1", email, purpose: "signin", code });
    const found = await currentSession();
    if (!found) throw new Error("UNAUTHENTICATED");
    setSession(found); setCode(""); setFixtureCode(""); setConfirm(""); setStage("confirm");
  };
  const remove = async () => {
    await send("/api/auth/delete-account", { version: "identity-delete-account.v1", email, confirm: "DELETE" }, session?.csrfToken);
    forgetOnThisDevice(session !== null && signedInBefore.current === session.principal.id);
    setSession(null); setStage("done");
  };

  return <main style={{ maxWidth: 560, margin: "32px auto", padding: 20, boxSizing: "border-box", overflowWrap: "anywhere" }}>
    {stage === "done" ? <section aria-label="Account deleted">
      <h1 ref={doneRef} tabIndex={-1}>Your account is deleted</h1>
      <p>Your email address is off our sign-in records and you&apos;re signed out on every device.</p>
      <p>If you have the app, you can remove it from your phone now. Questions about the records we keep: <a href={`mailto:${HELP}`}>{HELP}</a>.</p>
    </section> : <>
      <h1>Delete your Complete Works account</h1>
      <h2>What happens straight away</h2>
      <ul>
        <li>Your email address is removed from our sign-in records.</li>
        <li>You&apos;re signed out on every device and can&apos;t sign back in.</li>
        <li>If you&apos;re the firm&apos;s only owner, the firm closes and nobody else in it can open it.</li>
      </ul>
      <h2>What we keep, and for how long</h2>
      <ul>
        <li>Job records, such as quotes, photos and messages: if the firm closes, we delete them 90 days later. If it has another owner, they stay with the firm.</li>
        <li>Invoices and payments: for as long as the tax and company rules say they must be kept.</li>
        <li>Backup copies, which are locked and only used to recover from a fault: each one is deleted after 35 days.</li>
      </ul>
      <p>Links you&apos;ve already sent to customers can keep working until they run out, up to 30 days.</p>
      <p><strong>This can&apos;t be undone.</strong> Download anything you need first: open a job and choose &quot;Download everything held about this job&quot;.</p>
      {error && <p role="alert" ref={errorRef} tabIndex={-1}>{error}</p>}
      {(stage === "email" || stage === "code") && <section aria-label="Check it's you">
        <h2>Check it&apos;s you</h2><p>We&apos;ll send a code to your email address, even if you&apos;re signed in, so nobody else can delete your account.</p>
        <form onSubmit={event => void run(event, askForCode, "We couldn't send a code. Try again in a minute.")}>
          <label htmlFor="delete-email" style={label}>Your email address</label>
          <input id="delete-email" type="email" autoComplete="email" style={field} value={email} onChange={event => { setEmail(event.target.value); setStage("email"); setFixtureCode(""); }} required/>
          <button className="primary" style={field} type="submit" disabled={busy}>{stage === "code" ? "Send another code" : "Send me a code"}</button>
        </form>
        {stage === "code" && <form onSubmit={event => void run(event, checkCode, "We couldn't check that code. Try again.")}>
          <p role="status">If that address has an account, a code is on its way.</p>
          {fixtureCode && <p>Practice code: <output data-testid="fixture-code">{fixtureCode}</output>. Nothing was emailed.</p>}
          <label htmlFor="delete-code" style={label}>Eight-digit code</label>
          <input id="delete-code" style={field} inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{8}" minLength={8} maxLength={8} value={code} onChange={event => setCode(event.target.value)} required/>
          <button className="primary" style={field} type="submit" disabled={busy}>Check code</button>
        </form>}
        <p>Can&apos;t get a code? Email <a href={`mailto:${HELP}`}>{HELP}</a> from the address on your account and ask us to delete it.</p>
      </section>}
      {stage === "confirm" && <section aria-label="Confirm">
        <h2>Delete my account</h2>
        <p>You&apos;re deleting the account for <strong>{email.trim()}</strong>{session?.memberships.length ? <> at <strong>{session.memberships.map(firm => firm.name).join(", ")}</strong></> : null}.</p>
        <form onSubmit={event => void run(event, remove, "We couldn't confirm that your account was deleted. Reload this page: if you're still signed in, nothing has changed and you can try again.")}>
          <label htmlFor="delete-confirm" style={label}>Type DELETE to confirm</label>
          <input id="delete-confirm" style={field} autoComplete="off" autoCapitalize="characters" value={confirm} onChange={event => setConfirm(event.target.value)} required/>
          <button style={{ ...field, background: "#a3211b", color: "#fff", border: 0, borderRadius: 8, fontWeight: 800 }} type="submit" disabled={busy || confirm.trim().toUpperCase() !== "DELETE"}>{busy ? "Deleting…" : "Delete my account"}</button>
        </form>
        <p><a href="/more">Keep my account</a></p>
      </section>}
    </>}
  </main>;
}
