"use client";
import { Fragment, useEffect, useRef, useState } from "react";
import type { FridayCommand, FridayContent, FridaySnapshot } from "@jobguard/api/workspace";
import { Card, Head, Note, Shell, Tag } from "../../../designed-ui";
import { FridayDiaryList, diaryCardTitle, type FridayDiaryRow } from "../../../../ui/v2-friday-diary";
import { usePilotMode } from "../../../../ui/pilot-mode";
import { PilotFridaySend } from "../../../../ui/pilot-friday-send";

const notice = "Practice sandbox — synthetic data; nothing is sent or charged";
const empty = { thisWeek: "No work scheduled this week.", nextWeek: "Nothing planned for next week yet." };
function thisMonday() {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date.toISOString().slice(0, 10);
}
export function FridayUpdateScreen({ jobId }: { jobId: string }) {
  // CW-47: in the pilot the update goes to the job's real saved customer, as one emailed link, on the builder's tap.
  const pilot = usePilotMode();
  const [week, setWeek] = useState(thisMonday);
  const [snapshot, setSnapshot] = useState<FridaySnapshot | null>(null);
  const [message, setMessage] = useState("");
  const [weekLabel, setWeekLabel] = useState("");
  const [csrf, setCsrf] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [preview, setPreview] = useState(false);
  const [draft, setDraft] = useState<FridayContent>({ schema: "friday-content.v1", thisWeek: [], nextWeek: [], photos: [] });
  const [lines, setLines] = useState({ thisWeek: "", nextWeek: "" });
  const [diary, setDiary] = useState<FridayDiaryRow[]>([]);
  const [marksChanged, setMarksChanged] = useState(false);
  const pending = useRef<FridayCommand | null>(null);
  const pendingShare = useRef<{ diaryEntryId: string; shared: boolean; commandId: string } | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);
  const url = `/api/jobs/${jobId}/friday-update`;
  useEffect(() => {
    let current = true;
    setBusy(true); setError(""); setSnapshot(null); setMessage(""); setWeekLabel(""); setEditing(false); setPreview(false); pending.current = null;
    fetch(`${url}?week=${week}`, { cache: "no-store" }).then(async response => {
      // A refused read still has a body: cancel it, so the browser doesn't hold the request open.
      if (!response.ok) { void response.body?.cancel(); throw new Error(pilot ? "Update unavailable. Add your customer's email in Customer and site, then reload." : "Update unavailable. Check that you are signed in to the practice workspace."); }
      const data = await response.json();
      if (current) { setSnapshot(data.snapshot); setMessage(data.message ?? ""); setWeekLabel(data.weekLabel); setCsrf(data.csrfToken); }
    }).catch(cause => { if (current) setError(cause.message); }).finally(() => { if (current) setBusy(false); });
    // DV1: the week's diary notes and the builder's marks. A failed read leaves the card empty, never the update.
    setDiary([]); setMarksChanged(false);
    fetch(`${url}/diary?week=${week}`, { cache: "no-store" }).then(async response => {
      // Always finish the body (a refused read is cancelled), even after the week changed: an unread body keeps the request open.
      if (!response.ok) { void response.body?.cancel(); return; }
      const entries = (await response.json()).entries;
      if (current) setDiary(entries);
    }).catch(() => undefined);
    return () => { current = false; };
  }, [url, week]);
  async function mark(entry: FridayDiaryRow, shared: boolean) {
    setBusy(true); setError("");
    // Keep the same identity after a transport error so a retry cannot record the mark twice.
    const same = pendingShare.current?.diaryEntryId === entry.id && pendingShare.current.shared === shared;
    const input = same ? pendingShare.current! : { diaryEntryId: entry.id, shared, commandId: crypto.randomUUID() };
    pendingShare.current = input;
    try {
      const response = await fetch(`${url}/diary`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": csrf },
        body: JSON.stringify({ version: "v2-diary-share-command.v1", ...input }) });
      if (!response.ok) { pendingShare.current = null; void response.body?.cancel(); throw new Error("Mark refused. Reload to see the current notes."); }
      pendingShare.current = null;
      setDiary(rows => rows.map(row => row.id === entry.id ? { ...row, shared } : row)); setMarksChanged(true);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Mark unavailable. Retry the same switch."); }
    finally { setBusy(false); }
  }
  async function run(action: "prepare" | "edit" | "send"): Promise<FridaySnapshot | null> {
    setBusy(true); setError("");
    const base = { schema: "friday-command.v1" as const, commandId: crypto.randomUUID(), week,
      expectedVersion: snapshot?.sequence ?? 0, clientCreatedAt: new Date().toISOString() };
    const command: FridayCommand = action === "edit" ? { ...base, action, content: draft }
      : action === "send" ? { ...base, action, contentHash: snapshot!.contentHash } : { ...base, action };
    // Keep the same identity after a transport error, including an unknown outcome.
    const input = pending.current ?? command;
    pending.current = input;
    try {
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify(input) });
      if (!response.ok) {
        pending.current = null;
        // DV1 pre-review P1: the server refuses to send a draft prepared before a note was unticked.
        if (response.status === 409 && (await response.json().catch(() => ({}))).code === "FRIDAY_MARKS_CHANGED") {
          setMarksChanged(true);
          throw new Error("A diary note was unticked after this update was prepared. Prepare again before sending.");
        }
        throw new Error(response.status === 409 ? "This update changed. Reload to review the current version." : "Update refused. Check the week starts on Monday and leave amounts out of the text.");
      }
      const data = await response.json();
      setSnapshot(data.snapshot); setMessage(data.message); setWeekLabel(data.weekLabel); setEditing(false); pending.current = null;
      if (action === "prepare") setMarksChanged(false);
      return data.snapshot as FridaySnapshot;
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Update unavailable. Retry the same action."); return null; }
    finally { setBusy(false); }
  }
  function beginEdit() {
    setDraft(snapshot!.content);
    setLines({ thisWeek: snapshot!.content.thisWeek.join("\n"), nextWeek: snapshot!.content.nextWeek.join("\n") });
    setEditing(true); setPreview(false);
  }
  function change(key: "thisWeek" | "nextWeek", text: string) {
    setLines(value => ({ ...value, [key]: text }));
    setDraft(value => ({ ...value, [key]: text.split("\n").map(row => row.trim()).filter(Boolean) }));
  }
  return <Shell workspace={null} title="Friday update" subtitle="Customer update" active="jobs">
    <Head kicker="Customer update" title="Friday update" text="Review the scheduled work and edit the wording to say what actually happened."/>
    <div className="form" data-testid="friday-update">
      <style jsx>{`
        [data-testid="friday-update"] button { min-height: 44px; }
      `}</style>
      {!pilot && <Note>{notice}</Note>}
      <a className="btn" href={`/jobs/${jobId}/overview`}>Back to job</a>
      <label>Week starting Monday<input type="date" value={week} disabled={busy || !!pending.current} onChange={event => setWeek(event.target.value)}/></label>
      {error && <div ref={errorRef} tabIndex={-1} role="alert"><Note tone="warning">{error}</Note></div>}
      {preview ? <Card title="Your Friday update"><div className="card-body form">
        <pre data-testid="customer-message" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", font: "inherit", margin: 0 }}>{message}</pre>
        <button className="btn" onClick={() => setPreview(false)}>Back to editing</button>
      </div></Card> : <Card title="Friday update" sub={snapshot ? `Week of ${weekLabel} · to ${snapshot.recipient}` : weekLabel ? `Week of ${weekLabel}` : ""}
        action={<Tag tone={snapshot?.sentAt ? "green" : "amber"}>{snapshot?.sentAt ? (pilot ? "Sent" : "Sent to practice inbox") : "Not sent"}</Tag>}>
        <div className="card-body form">
          <p>{pilot ? "Nothing is sent until you press Send. Then your customer gets one email with a link to this update." : "Nothing is sent until you press Send. Practice inbox only."}</p>
          <p>The plan shows scheduled work, not completion. Check and edit the wording before sending.</p>
          <p>Only diary notes you mark "Customer can see this" are offered, and only when you prepare the update.</p>
          {!snapshot && <button className="btn primary" disabled={busy} onClick={() => void run("prepare")}>Prepare update</button>}
          {snapshot && <>
            <p>Version {snapshot.contentVersion}</p>
            <div className="form-actions">
              <button className="btn" disabled={busy || editing || !!pending.current} onClick={() => setPreview(value => !value)}>{preview ? "Back to editing" : "Preview as the customer sees it"}</button>
              <button className="btn" disabled={busy || editing || !!pending.current} onClick={beginEdit}>Edit text</button>
              {!pilot && <button className="btn primary" disabled={busy || editing || marksChanged || !!snapshot.sentAt} onClick={() => void run("send")}>Send update</button>}
            </div>
            {marksChanged && !snapshot.sentAt && <p role="status">Prepare again to apply your diary marks before sending.</p>}
            {pilot && <PilotFridaySend jobId={jobId} week={week} sent={snapshot.sentAt ? { commandId: snapshot.commandId, sentAt: snapshot.sentAt } : null}
              disabled={busy || editing || marksChanged || !!pending.current} send={async () => (await run("send"))?.commandId ?? null}/>}
            {snapshot.sentAt && !pilot && <p role="status">Version {snapshot.contentVersion} sent to the practice inbox. Sending this version again adds nothing.</p>}
          </>}
        </div>
      </Card>}
      {!preview && <Card title={diaryCardTitle}><div className="card-body form" data-testid="friday-diary">
        <FridayDiaryList entries={diary} busy={busy || editing} onToggle={(entry, shared) => void mark(entry, shared)}/>
        {snapshot && marksChanged && <button className="btn" disabled={busy || editing || !!pending.current} onClick={() => void run("prepare")}>Prepare again</button>}
      </div></Card>}
      {snapshot && !preview && <>
        {(["thisWeek", "nextWeek"] as const).map(key => <Fragment key={key}><Card title={key === "thisWeek" ? "This week" : "Next week"}>
          <div className="card-body">
            {editing ? <label>{key === "thisWeek" ? "This week text" : "Next week text"}<textarea disabled={busy || !!pending.current} value={lines[key]} onChange={event => change(key, event.target.value)} maxLength={12000}/></label>
              : snapshot.content[key].length ? <ul>{snapshot.content[key].map((line, index) => <li key={index}>{line}</li>)}</ul> : <p>{empty[key]}</p>}
          </div>
        </Card>{key === "thisWeek" && <Card title="Photos"><p className="card-body">No photos this week.</p></Card>}</Fragment>)}
        {editing && <div className="form-actions"><button className="btn" disabled={busy || !!pending.current} onClick={() => setEditing(false)}>Cancel</button>
          <button className="btn primary" disabled={busy} onClick={() => void run("edit")}>Save text</button></div>}
      </>}
    </div>
  </Shell>;
}
