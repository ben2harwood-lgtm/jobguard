"use client";
import React, { useCallback, useEffect, useRef, useState } from "react";
import type { FactReplyView } from "@jobguard/api/workspace";
import { reminderLabel, type ReminderRow } from "./v2-fact-reminder-label";

// CW-46 run area: in the pilot nothing is emailed from here; the builder asks and types the answer themselves.
/** CW-46 run area: the pilot panel's plain line; asking for replies by link isn't switched on yet. */
export const ASKING_OFF = "Asking for replies by link isn't switched on yet. Ask the customer yourself, then type their answer here.";
export const SENDING_OFF = "Sending is switched off in the pilot for now. Ask the customer yourself, then type their answer here.";

type Fact = FactReplyView["facts"][number];
type Answer = { other: string } | { deliveryDate: string } | { available: boolean } | { arrangement: string };
const version = "v2-fact-reply-command.v1";

function answerText(answer: Record<string, unknown>) {
  if ("choice" in answer) return String(answer.choice);
  if ("other" in answer) return String(answer.other);
  if ("deliveryDate" in answer) return `Delivery ${String(answer.deliveryDate)}`;
  if ("available" in answer) return answer.available ? "Available" : "Not available";
  return String(answer.arrangement);
}

// What a pasted reply records. Availability is picked as yes or no, never guessed from free text.
export function pastedAnswer(kind: Fact["kind"], pasted: string): Answer | null {
  const text = pasted.trim();
  if (!text) return null;
  if (kind === "customer_choice") return { other: text };
  if (kind === "merchant_delivery_date") return { deliveryDate: text };
  if (kind === "crew_availability") return text === "yes" || text === "no" ? { available: text === "yes" } : null;
  return { arrangement: text };
}

function ownerLabel(fact: Fact) {
  return fact.owner.kind === "customer" ? "the customer" : "name" in fact.owner ? fact.owner.name : "you";
}

// V2 practice: ask the customer, merchant or crew one open question by link, paste a reply
// heard by phone, and apply a reply to the fact. Links go only to the local catcher.
/** CW-46 run area: the practice reminder run; in the pilot reminders are switched off, so it says so instead of offering a button that always refuses. */
export function RunReminders({ pilot, busy, run }: { pilot: boolean; busy: boolean; run: () => void }) {
  return pilot ? <p>Reminders aren't switched on yet.</p>
    : <p><button type="button" disabled={busy} onClick={run}>Run reminders now (practice)</button></p>;
}

export function V2FactReplies({ jobId, pilot = false }: { jobId: string; pilot?: boolean }) {
  const [view, setView] = useState<FactReplyView | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<{ factId: string; path: string } | null>(null);
  const pending = useRef<{ key: string; commandId: string } | null>(null);
  const path = `/api/jobs/${jobId}/fact-replies`;
  // V2-E7: reminder rows per request, and the practice run's command id kept for a retry.
  const [reminders, setReminders] = useState<(ReminderRow & { requestId: string })[]>([]);
  const run = useRef<string | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch(path, { cache: "no-store" });
      if (!response.ok) throw new Error("load");
      // A reload after a refused press keeps that press's message on screen.
      setView(await response.json() as FactReplyView);
      const stored = await fetch(`/api/jobs/${jobId}/fact-reminders`, { cache: "no-store" });
      if (!stored.ok) throw new Error("load");
      setReminders((await stored.json() as { reminders: (ReminderRow & { requestId: string })[] }).reminders);
    } catch { setError("Replies are unavailable. Reload to try again."); }
  }, [path, jobId]);
  useEffect(() => { void load(); }, [load]);
  // V2-DF-7: a question added from the spoken quote appears here without a reload.
  useEffect(() => {
    const changed = () => { void load(); };
    window.addEventListener("v2:open-facts-changed", changed);
    return () => window.removeEventListener("v2:open-facts-changed", changed);
  }, [load]);

  async function send(body: Record<string, unknown>, failure: string) {
    // The same press retried keeps its command id, so it has one effect.
    const key = JSON.stringify(body);
    if (pending.current?.key !== key) pending.current = { key, commandId: crypto.randomUUID() };
    setBusy(true); setError("");
    try {
      const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ version, ...("replyId" in body ? {} : { commandId: pending.current.commandId }), ...body }) });
      const result = await response.json() as { code?: string; replyPath?: string; replayed?: boolean };
      if (!response.ok) {
        setError(result.code === "REPLY_SENDING_OFF" ? SENDING_OFF
          : result.code === "REPLY_OUT_OF_DATE" ? "That reply is out of date: the question or recipient changed. It was not applied."
          : result.code?.includes("VERSION_CONFLICT") ? "This question changed in the meantime. Check it and try again." : failure);
        await load();
        return null;
      }
      pending.current = null;
      await load();
      return result;
    } catch { setError(failure); return null; }
    finally { setBusy(false); }
  }

  async function runReminders() {
    // A fresh press gets a new command id; a retry after no response keeps it, so it sends once.
    run.current ??= crypto.randomUUID();
    setBusy(true); setError("");
    try {
      const response = await fetch(`/api/jobs/${jobId}/fact-reminders`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: "v2-fact-reminder-command.v1", commandId: run.current }) });
      run.current = null;
      if (!response.ok) setError(response.status === 409 && (await response.json().catch(() => null) as { code?: unknown } | null)?.code
        === "REMINDER_SENDING_OFF" ? "Sending is switched off in the pilot for now, so no reminders were sent."
        : "Could not run the reminders. Reload and try again.");
      await load();
    } catch { setError("Could not run the reminders. Press again to retry."); }
    finally { setBusy(false); }
  }

  const open = view?.facts.filter(fact => (fact.status === "open" || fact.status === "out_of_date") && fact.owner.kind !== "builder") ?? [];
  const replies = view?.replies ?? [];
  return <section aria-labelledby="fact-replies-heading" className="card" data-testid="v2-fact-replies">
    <h2 id="fact-replies-heading">Replies received: apply?</h2>
    <p>{pilot ? ASKING_OFF : "Practice sandbox: fictional contacts only. Links go to the local catcher; nothing real is sent."}</p>
    {error && <p role="alert">{error}</p>}
    {!view && !error && <p>Loading replies…</p>}
    {view && <>
      {replies.length === 0 ? <p>No replies yet.</p> : <ul aria-label="Replies">{replies.map(reply => {
        const fact = view.facts.find(entry => entry.id === reply.factId);
        return <li key={reply.id}>
          <p><strong>{fact?.detail && "question" in fact.detail ? fact.detail.question : fact && "item" in fact.detail ? fact.detail.item
            : fact && "need" in fact.detail ? fact.detail.need : "Question"}</strong></p>
          <p>Reply: “{answerText(reply.answer)}” · {reply.source === "reply_link" ? "by link" : "pasted by you"}</p>
          {reply.status === "ready" && fact && <button type="button" disabled={busy} onClick={() => void send(
            { action: "apply", replyId: reply.id, expectedFactVersion: reply.factVersion }, "Could not apply the reply. Reload and check it.")}>
            Apply this reply</button>}
          {reply.status === "out_of_date" && <p>Out of date: the question or recipient changed after it was asked. Not applied.</p>}
          {reply.status === "applied" && <p>Applied to the question.</p>}
        </li>;
      })}</ul>}
      <h3>{pilot ? "Waiting on someone else" : "Ask by link"}</h3>
      <RunReminders pilot={pilot} busy={busy} run={() => void runReminders()}/>
      {open.length === 0 ? <p>No open questions waiting on someone else.</p> : open.map(fact =>
        <FactAsk key={fact.id} pilot={pilot} fact={fact} view={view} reminders={reminders} busy={busy} link={link?.factId === fact.id ? link.path : null}
          send={send} shown={path => setLink(path ? { factId: fact.id, path } : null)}/>)}
    </>}
  </section>;
}

/** H1 OF-04: a retried "Send link" whose link was already made. Only the link's hash is kept, so it can't be shown again. */
export const REPLAYED_LINK = "#link-already-made";

export function FactAsk({ fact, view, reminders, busy, link, send, shown, pilot = false }: { fact: Fact; view: FactReplyView; pilot?: boolean;
  reminders: (ReminderRow & { requestId: string })[]; busy: boolean; link: string | null;
  send: (body: Record<string, unknown>, failure: string) => Promise<{ replyPath?: string; replayed?: boolean } | null>; shown: (path: string | null) => void }) {
  const [options, setOptions] = useState("");
  const [allowOther, setAllowOther] = useState(false);
  const [email, setEmail] = useState("");
  const [pasted, setPasted] = useState("");
  const question = "question" in fact.detail ? fact.detail.question : "item" in fact.detail ? fact.detail.item : fact.detail.need;
  const role = fact.owner.kind;
  const recipient = role === "merchant" || role === "crew_member"
    ? view.recipients.find(entry => entry.current && entry.role === role && "name" in fact.owner && entry.displayName === fact.owner.name)
    : undefined;
  const requests = view.requests.filter(request => request.factId === fact.id);
  const labels = options.split("\n").map(line => line.trim()).filter(Boolean);
  const choice = fact.kind === "customer_choice";

  async function ask() {
    const result = await send({ action: "request", factId: fact.id, expectedFactVersion: fact.version,
      recipient: role === "customer" ? { kind: "customer" } : { kind: "recorded", recipientId: recipient!.id },
      options: choice ? labels : null, allowOther: choice && allowOther, expiresInDays: 14 }, "Could not send the link. Check the options and try again.");
    shown(result?.replyPath ?? (result?.replayed ? REPLAYED_LINK : null));
  }
  function paste() {
    const answer = pastedAnswer(fact.kind, pasted);
    if (answer) void send({ action: "paste", factId: fact.id, expectedFactVersion: fact.version, answer },
      "Could not save the pasted reply. Check it and try again.").then(saved => { if (saved) setPasted(""); });
  }

  return <article aria-label={`Ask: ${question}`} style={{ minWidth: 0, marginBottom: 16 }}>
    <p><strong>{question}</strong> · waiting on {ownerLabel(fact)}</p>
    {requests.map(request => <p key={request.id}>Link to {request.contactEmail}: {request.status === "open" && !request.current ? "out of date" : request.status}
      {reminders.filter(row => row.requestId === request.id).map(row => <span key={row.kind}> · {reminderLabel(row)}</span>)}
      {request.status === "open" && <> <button type="button" disabled={busy} onClick={() => void send({ action: "cancel", requestId: request.id },
        "Could not cancel the link. Reload and check it.")}>Cancel link</button></>}</p>)}
    {link === REPLAYED_LINK ? <p role="status">This link was already made, but it can't be shown again. If you didn't open or copy it,
      press Cancel link and send a new one.</p>
    : link && <p role="status">Link sent to the local catcher. Practice only: <a href={link} target="_blank" rel="noreferrer">open the reply page</a>.</p>}
    {/* CW-46 run area: asking by link isn't switched on in the pilot, so only typing in the answer you got is offered. */}
    {!pilot && (role === "merchant" || role === "crew_member") && (recipient
      ? <p>Contact: {recipient.contactEmail} · Recorded by you</p>
      : <form onSubmit={event => { event.preventDefault(); void send({ action: "record_recipient", role, merchantId: null,
          displayName: "name" in fact.owner ? fact.owner.name : null, contactEmail: email.trim().toLowerCase(), correctsId: null },
        "Could not record the contact. Practice uses invented .invalid addresses only. Check the address and try again.").then(saved => { if (saved) setEmail(""); }); }}>
        <label>Practice email for {ownerLabel(fact)} <input type="email" required value={email} onChange={event => setEmail(event.target.value)}
          placeholder="name@jobguard-v2.invalid"/></label> <button type="submit" disabled={busy}>Record contact</button>
      </form>)}
    {!pilot && choice && <>
      <label>Answer options, one per line (2 to 6)<textarea value={options} onChange={event => setOptions(event.target.value)} rows={3}/></label>
      <label><input type="checkbox" checked={allowOther} onChange={event => setAllowOther(event.target.checked)}/> Allow “Something else”</label>
    </>}
    {!pilot && (role === "customer" || recipient) && <button type="button" disabled={busy || (choice && (labels.length < 2 || labels.length > 6))}
      onClick={() => void ask()}>Send link to {role === "customer" ? view.customer.email ?? "the customer" : recipient!.contactEmail}</button>}
    <form onSubmit={event => { event.preventDefault(); paste(); }}>
      {fact.kind === "crew_availability"
        ? <label>Reply you got by phone or WhatsApp <select value={pasted} onChange={event => setPasted(event.target.value)}>
          <option value="">Choose…</option><option value="yes">Yes, available</option><option value="no">No, not available</option>
        </select></label>
        : <label>Paste a reply you got by phone or WhatsApp{fact.kind === "merchant_delivery_date" ? " (date, YYYY-MM-DD)" : ""}
          {" "}<input value={pasted} onChange={event => setPasted(event.target.value)}/></label>}
      {" "}<button type="submit" disabled={busy || !pasted.trim()}>Save pasted reply</button>
    </form>
  </article>;
}
