"use client";
import React, { useEffect, useRef, useState } from "react";
import { connectorQuarantineLabel, connectorRefusalLabel, type ConnectorExceptionsV2 } from "@jobguard/core";
const endpoint = "/api/contractor/connector-exceptions";
const problems: Record<string, string> = {
  dead_letter: "Delivery gave up after its retries.", cancelled: "Delivery was cancelled.",
  outcome_unknown: "We do not know whether the finance system received this.", executing_stuck: "Delivery started and has not finished for over 5 minutes.",
  authorization_revoked: "The export approval was withdrawn.", authorization_expired: "The export approval expired.",
};
const steps: Record<string, string> = { reconcile: "Check the finance system, then acknowledge.", approve_again: "Approve the export again." };
type Target = { kind: "quarantine" | "delivery"; target: string } | { kind: "inbound_rejection"; namespace: string; eventId: string };
const transports: Record<string, string> = { push_webhook: "webhook", push_api: "API push", machine: "machine connection" };
function Section({ title, list, children }: { title: string; list: { count: number; more: boolean } | null; children?: React.ReactNode }) {
  return <section style={{ marginBottom: 24 }}>
    <h2>{title}</h2>
    {list === null ? <p>Not shown for your role.</p> : list.count === 0 ? <p>Nothing here.</p>
      : <><p>{list.count} in total{list.more ? " (showing the first 20)" : ""}</p>{children}</>}
  </section>;
}
function Ack({ target, onDone }: { target: Target; onDone: (message: string) => Promise<void> }) {
  const [reason, setReason] = useState(""), [busy, setBusy] = useState(false);
  const command = useRef<string | null>(null);
  async function submit(event: React.FormEvent) {
    event.preventDefault(); setBusy(true);
    command.current ??= crypto.randomUUID();
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(target.kind === "inbound_rejection"
          ? { version: "connector-exception-inbound-ack.v1", commandId: command.current, namespace: target.namespace, eventId: target.eventId, reason }
          : { version: "connector-exception-ack.v1", commandId: command.current, kind: target.kind, target: target.target, reason }) });
      const body = await response.json().catch(() => null) as { code?: string } | null;
      if (!response.ok) {
        if (body?.code === "COMMAND_CONFLICT") command.current = null;
        throw new Error(body?.code === "ALREADY_CLEARED" ? "Someone has already acknowledged this." : body?.code === "NOT_FOUND"
          ? "Acknowledging needs a company-wide finance role." : "Acknowledgement refused. Check the reason (1 to 500 characters) and try again.");
      }
      command.current = null; setReason(""); await onDone("Acknowledgement recorded");
    } catch (error) { await onDone((error as Error).message); }
    finally { setBusy(false); }
  }
  return <form onSubmit={event => void submit(event)}>
    <label>Reason (stored only as a fingerprint)<br />
      <textarea value={reason} maxLength={500} required onChange={event => { command.current = null; setReason(event.target.value); }} /></label><br />
    <button type="submit" disabled={busy || reason.trim().length === 0}>Acknowledge</button>
  </form>;
}
export default function Page() {
  const [data, setData] = useState<ConnectorExceptionsV2 | null>(null), [message, setMessage] = useState("Loading connector exceptions…");
  async function load() {
    const response = await fetch(endpoint, { cache: "no-store" });
    if (!response.ok) throw new Error("Connector exceptions are unavailable. Check your session and that you hold a company-wide role.");
    setData(await response.json() as ConnectorExceptionsV2); setMessage("Connector exceptions loaded");
  }
  useEffect(() => { void load().catch(error => setMessage((error as Error).message)); }, []);
  /** A refusal names its connection by namespace where the caller can see it, else by its id (#1252 Codex P2). */
  const connection = (bindingId: string) => data?.sync?.rows.find(row => row.bindingId === bindingId)?.namespace ?? bindingId;
  async function after(text: string) { await load().catch(() => undefined); setMessage(text); }
  return <main style={{ maxWidth: 760, margin: "auto", padding: 16, overflowWrap: "anywhere" }}>
    <h1>Connector exceptions</h1>
    <p>Practice sandbox — synthetic data; nothing is sent or charged</p>
    <p role="status">{message}</p>
    {data && <>
      <Section title="Connections" list={data.sync}>{data.sync?.rows.map(row => <article key={row.bindingId} style={{ border: "1px solid", padding: 12, marginBottom: 8 }}>
        <p>{row.namespace} · {row.revokedAt ? `revoked ${row.revokedAt}` : `expires ${row.expiresAt}`}</p>
        <p>{row.lastEvent ? `Last event ${row.lastEvent.eventId} (${row.lastEvent.kind}) at ${row.lastEvent.receivedAt}` : "No events received yet."}</p>
      </article>)}</Section>
      <Section title="Waiting to be promoted" list={data.staged}>{data.staged?.rows.map(row => <article key={`${row.bindingId}/${row.eventId}`} style={{ border: "1px solid", padding: 12, marginBottom: 8 }}>
        <p>{row.kind === "work_order" ? "Work order" : "Materials issue"} {row.subject} · revision {row.revision} · {row.receivedAt}</p>
      </article>)}{data.staged && data.staged.count > 0 && <p><a href="/contractor/connector-promotions">Open staged events to promote them</a></p>}</Section>
      <Section title="Billing held" list={data.billingHeld}>{data.billingHeld?.rows.map(row => <article key={`${row.bindingId}/${row.eventId}`} style={{ border: "1px solid", padding: 12, marginBottom: 8 }}>
        <p>{row.eventId}{row.status ? ` · ${row.status}` : ""} · {row.receivedAt}</p><p>Held: invoice composition is required. Billing remains staged.</p>
      </article>)}</Section>
      <Section title="Billing quarantine" list={data.quarantine}>{data.quarantine?.rows.map(row => <article key={row.quarantineId} style={{ border: "1px solid", padding: 12, marginBottom: 8 }}>
        <p>{connectorQuarantineLabel(row.reason)}</p><p>Job {row.jobId} · {row.recordedAt}</p>
        <Ack target={{ kind: "quarantine", target: row.quarantineId }} onDone={after} />
      </article>)}</Section>
      <Section title="Finance deliveries needing attention" list={data.deliveries}>{data.deliveries?.rows.map(row => <article key={row.deliveryId} style={{ border: "1px solid", padding: 12, marginBottom: 8 }}>
        <p>{problems[row.problem]}</p><p>{steps[row.nextStep]}</p><p>Job {row.jobId} · {row.status} · {row.updatedAt}</p>
        <Ack target={{ kind: "delivery", target: row.deliveryId }} onDone={after} />
      </article>)}</Section>
      <Section title="Rejected by the finance system" list={data.inboundRejected}>{data.inboundRejected?.rows.map(row => <article key={`${row.namespace}/${row.eventId}`} style={{ border: "1px solid", padding: 12, marginBottom: 8 }}>
        <p>The finance system reported export {row.subject} (revision {row.revision}) as rejected at {row.receivedAt}.</p><p>Connection {row.namespace} · report {row.eventId}</p><p>Check the export in the finance system, then acknowledge.</p>
        <Ack target={{ kind: "inbound_rejection", namespace: row.namespace, eventId: row.eventId }} onDone={after} />
      </article>)}</Section>
      <Section title="Refused connector attempts (last 7 days)" list={data.refusedIntake}>{data.refusedIntake?.rows.map((row, index) => <article key={`${row.bindingId}/${row.receivedAt}/${index}`} style={{ border: "1px solid", padding: 12, marginBottom: 8 }}>
        <p>{connectorRefusalLabel(row.reason)}</p><p>Connection {connection(row.bindingId)} · {transports[row.transport]}{row.eventId ? ` · event ${row.eventId}` : ""} · {row.receivedAt}</p>
      </article>)}{data.refusedIntake?.overflow.map(row => <p key={`${row.bindingId}/${row.day}/${row.reason}`}>
        {row.day}: {row.count} more not listed from connection {connection(row.bindingId)} ({connectorRefusalLabel(row.reason)})</p>)}</Section>
      <Section title="Acknowledged" list={data.cleared}>{data.cleared?.rows.map(row => <article key={row.ackId} style={{ border: "1px solid", padding: 12, marginBottom: 8 }}>
        <p>{row.kind === "quarantine" ? `Quarantine row ${row.target}` : row.kind === "delivery" ? `Delivery ${row.target}` : `Rejected export report ${row.eventId} from connection ${row.namespace}`} · {row.recordedAt}</p>{row.clearedProblem && <p>Cleared: {problems[row.clearedProblem]}</p>}
      </article>)}</Section>
    </>}
  </main>;
}
