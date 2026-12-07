"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";

// EP-C4b: an operative with no company email types the one-time code the owner gave them.
// The server normalises spaces, hyphens, lower case and I/L/O, so the page sends what was typed.
// A live session on this phone is replaced only with its own CSRF token (C4 rule).
const messages: Record<string, string> = {
  INVALID_CODE: "That code didn't work. Check it with whoever gave it to you: each code works once and expires.",
  RATE_LIMITED: "Too many tries from here. Wait a few minutes, then try again.",
  ORIGIN_FORBIDDEN: "Someone else is signed in on this phone. Ask them to sign out, then try again.",
  OPERATIVE_SYNTHETIC_ONLY: "Practice only: sign-in codes are not available here.",
};

export default function OperativeSignInPage() {
  const [code, setCode] = useState(""), [busy, setBusy] = useState(false), [csrf, setCsrf] = useState<string | null>(null);
  const [error, setError] = useState(""), [done, setDone] = useState(false);
  const errorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);
  useEffect(() => {
    let disposed = false;
    void fetch("/api/auth/session", { cache: "no-store" }).then(async response => {
      if (!response.ok) return;
      const body = await response.json() as { csrfToken?: string };
      if (!disposed && body.csrfToken) setCsrf(body.csrfToken);
    }).catch(() => undefined);
    return () => { disposed = true; };
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/auth/operative-redeem", { method: "POST", cache: "no-store",
        headers: { "content-type": "application/json", ...(csrf ? { "x-csrf-token": csrf } : {}) },
        body: JSON.stringify({ version: "operative-redeem.v1", code }) });
      const body = await response.json().catch(() => ({})) as { code?: string };
      if (!response.ok) throw new Error(messages[body.code ?? ""] ?? "Sign-in didn't work. Try again in a moment.");
      setCode(""); setDone(true);
    } catch (reason) { setError(reason instanceof Error ? reason.message : messages.INVALID_CODE!); }
    finally { setBusy(false); }
  }

  return <main style={{ maxWidth: 480, margin: "auto", padding: 16, overflowWrap: "anywhere" }}>
    <h1>Sign in with a code</h1>
    <p>Practice sandbox — synthetic data; nothing is sent or charged</p>
    {done ? <section aria-live="polite">
      <p role="status">You're signed in on this phone.</p>
      <p><a href="/site/extra" style={{ display: "inline-block", minHeight: 44, padding: "12px 0" }}>Go to your jobs</a></p>
    </section> : <form onSubmit={event => void submit(event)}>
      <p>Your supervisor or company owner gives you a code like ABCD-EFGH-JKMN-PQRS-TVWX. It works once.</p>
      <label htmlFor="operative-code">Your sign-in code</label>
      <input id="operative-code" name="code" value={code} onChange={event => setCode(event.target.value)} maxLength={64}
        autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} inputMode="text" required
        aria-describedby={error ? "operative-code-error" : undefined} aria-invalid={error ? true : undefined}
        style={{ display: "block", width: "100%", minHeight: 44, fontSize: "1.25rem", fontFamily: "monospace", marginBottom: 12, boxSizing: "border-box" }} />
      {error && <p id="operative-code-error" ref={errorRef} tabIndex={-1} role="alert">{error}</p>}
      <button type="submit" disabled={busy || code.trim().length === 0} style={{ display: "block", width: "100%", minHeight: 44 }}>{busy ? "Signing in…" : "Sign in"}</button>
    </form>}
  </main>;
}
