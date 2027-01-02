"use client";

import { londonDateTime } from "../../../../lib/london-date-time";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { WalkEntryCommand, WalkPhotoFilingCommand, WalkSessionCommand } from "@jobguard/api/workspace";
import { Card, Note, Tag } from "../../../designed-ui";
import { currentRoom, filingLabel, leavesWalk, needsRoom, roomSummaryEntries, newEntry, photoStatus, PHOTO_LIMIT_CODES, PHOTO_LIMIT_WORDS, PHOTO_SHRINK, restoreEntry, shrunkSize, validMeasurement, type EntryBody, type EntryView, type PhotoUpload, type SessionView } from "./walk-state";

type Pending = ({ action: "start" } & WalkSessionCommand) | ({ action: "record" } & WalkEntryCommand) | ({ action: "file" } & WalkPhotoFilingCommand);

/**
 * Shrinks a walk photo on the phone before it is sent: longest side 2048 px, JPEG at 0.8, so it is usually 0.3 to 0.8 MB.
 * A photo already small enough, or one the browser can't redraw, is sent as it is (the server still caps it).
 */
async function shrinkPhoto(file: File): Promise<Blob> {
  if (typeof createImageBitmap !== "function") return file;
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const { width, height, scale } = shrunkSize(bitmap.width, bitmap.height);
    if (scale === 1 && file.size <= 1024 * 1024) { bitmap.close(); return file; }
    const canvas = document.createElement("canvas");
    canvas.width = width; canvas.height = height;
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const blob = await new Promise<Blob | null>(done => canvas.toBlob(done, "image/jpeg", PHOTO_SHRINK.quality));
    return blob && (scale < 1 || blob.size < file.size) ? blob : file;
  } catch { return file; }
}

function PhotoRoomPicker({ entry, rooms, blocked, file }: {
  entry: EntryView; rooms: EntryView[]; blocked: boolean; file: (roomCaptureOrder: number) => void;
}) {
  const [roomOrder, setRoomOrder] = useState("");
  return <div className="form">
    <label>File under…<select value={roomOrder} disabled={blocked} onChange={event => setRoomOrder(event.target.value)}>
      <option value="">Choose a room</option>
      {rooms.map(room => <option key={room.captureOrder} value={room.captureOrder}>{room.room} (room {room.captureOrder})</option>)}
    </select></label>
    <button type="button" className="btn" disabled={blocked || !roomOrder} onClick={() => file(Number(roomOrder))}>File photo {entry.captureOrder}</button>
    {rooms.length === 0 && <p>Add a room before filing this photo.</p>}
  </div>;
}

export function Walk({ jobId, pilot = false }: { jobId: string; pilot?: boolean }) {
  const router = useRouter();
  const endpoint = `/api/v2-backend/jobs/${encodeURIComponent(jobId)}/walk`;
  const [sessions, setSessions] = useState<SessionView[] | null>(null);
  const [movingPhoto, setMovingPhoto] = useState<number | null>(null);
  const [selected, setSelected] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [room, setRoom] = useState("");
  const [note, setNote] = useState("");
  const [quantity, setQuantity] = useState("");
  const [unit, setUnit] = useState("");
  const roomInput = useRef<HTMLInputElement>(null);
  // WALK-PHOTO: a photo's walk entry is saved first, then its bytes. The chosen file stays here until they arrive,
  // so a failed upload can be tried again without taking the photo again (it is lost on reload, like other unsaved entries).
  const photoFiles = useRef(new Map<string, { file: Blob; capturedAt: string }>());
  const [uploads, setUploads] = useState<Record<string, PhotoUpload>>({});
  const cameraInput = useRef<HTMLInputElement>(null);
  // A ref closes the double-tap window before React commits the disabled controls.
  const sending = useRef(false);
  const session = sessions?.find(item => item.sessionId === selected);
  const entries = session?.entries ?? [];
  const activeRoom = currentRoom(entries);
  const unsent = Boolean(room.trim() || note.trim() || quantity.trim() || unit.trim());
  const blocked = busy || pending !== null;

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    fetch(endpoint, { cache: "no-store", signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error("unavailable");
      const body: { sessions: SessionView[] } = await response.json();
      if (active) { setSessions(body.sessions); setSelected(body.sessions.at(-1)?.sessionId ?? ""); }
    }).catch(() => { if (active) setProblem("The walk could not open. Reload to try again."); });
    return () => { active = false; controller.abort(); };
  }, [endpoint]);

  useEffect(() => {
    if (!pending && !unsent) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    // Client-side navigation (job section buttons, links) fires no beforeunload, so ask before it unmounts the walk.
    const guard = (event: MouseEvent) => {
      if (!leavesWalk(event.target instanceof Element ? event.target : null)) return;
      if (window.confirm("This walk entry is not saved yet. Leave and lose it?")) return;
      event.preventDefault(); event.stopPropagation();
    };
    document.addEventListener("click", guard, true);
    return () => { window.removeEventListener("beforeunload", warn); document.removeEventListener("click", guard, true); };
  }, [pending, unsent]);

  async function save(command: Pending): Promise<boolean> {
    if (sending.current) return false;
    sending.current = true;
    setPending(command);
    setBusy(true);
    setProblem("");
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(command) });
      // Version conflicts come back 409; a refused filing comes back 400.
      if ((response.status === 409 || response.status === 400) && (command.action === "record" || command.action === "file")) {
        const refused: { code?: string } = await response.json().catch(() => ({}));
        // A refused filing (room order not in this walk) can never succeed on retry either.
        if (refused.code === "WALK_VERSION_CONFLICT" || (command.action === "file" && refused.code === "WALK_PHOTO_REFUSED")) {
          // Another tab or phone got there first. Retrying can never succeed: reload the walk and drop the stale command.
          const refreshed = await fetch(endpoint, { cache: "no-store" });
          if (refreshed.ok) setSessions((await refreshed.json() as { sessions: SessionView[] }).sessions);
          setPending(null);
          if (command.action === "file") {
            setProblem(refused.code === "WALK_PHOTO_REFUSED" ? "That room is not in this walk. Choose a room again."
              : "Another device filed this photo first. Check its room, then file it again if it is wrong.");
            return false;
          }
          const restored = restoreEntry(command.entry);
          if (restored?.room !== undefined) setRoom(restored.room);
          if (restored?.note !== undefined) setNote(restored.note);
          if (restored?.quantity !== undefined) setQuantity(restored.quantity);
          if (restored?.unit !== undefined) setUnit(restored.unit);
          setProblem(command.entry.kind === "photo" ? "Another device saved to this walk first. Take the photo again."
            : "Another device saved to this walk first. Check the walk order, then add your entry again.");
          return false;
        }
      }
      if (!response.ok) throw new Error("not saved");
      // Read the authoritative order and room links, including after an unknown outcome retry.
      const refreshed = await fetch(endpoint, { cache: "no-store" });
      if (!refreshed.ok) throw new Error("not read");
      const body: { sessions: SessionView[] } = await refreshed.json();
      setSessions(body.sessions);
      setSelected(command.sessionId);
      setPending(null);
      return true;
    } catch {
      setProblem("Not saved yet. Retry with this page open. Unsaved entries do not survive a reload.");
      return false;
    } finally { sending.current = false; setBusy(false); }
  }

  async function upload(photoId: string) {
    const held = photoFiles.current.get(photoId);
    if (!held) return;
    setUploads(current => ({ ...current, [photoId]: "uploading" }));
    try {
      const bound = await fetch("/api/session", { cache: "no-store" });
      const { pageSession } = bound.ok ? await bound.json() as { pageSession?: string } : {};
      if (!pageSession) throw new Error("no session");
      const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/walk-photos/${photoId}`, { method: "PUT",
        headers: { "content-type": held.file.type, "x-captured-at": held.capturedAt, "x-jobguard-page-session": pageSession },
        body: held.file });
      if (response.status === 409) {
        const { code } = await response.json().catch(() => ({})) as { code?: string };
        const full = code ? PHOTO_LIMIT_CODES[code] : undefined;
        if (full) {
          photoFiles.current.delete(photoId);
          setUploads(current => ({ ...current, [photoId]: full }));
          setProblem(PHOTO_LIMIT_WORDS[full]);
          return;
        }
      }
      if (!response.ok) throw new Error("not saved");
      photoFiles.current.delete(photoId);
      const refreshed = await fetch(endpoint, { cache: "no-store" });
      if (refreshed.ok) setSessions((await refreshed.json() as { sessions: SessionView[] }).sessions);
      setUploads(current => { const { [photoId]: _done, ...rest } = current; return rest; });
    } catch {
      setUploads(current => ({ ...current, [photoId]: "failed" }));
    }
  }

  async function takePhoto(file: File | undefined) {
    if (!file || !session || blocked) return;
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 20 * 1024 * 1024) {
      setProblem("That photo can't be used. Take it again as a normal photo, under 20 MB.");
      return;
    }
    const photoId = crypto.randomUUID(), capturedAt = new Date().toISOString();
    photoFiles.current.set(photoId, { file: await shrinkPhoto(file), capturedAt });
    if (await save({ action: "record", ...newEntry(session.sessionId, entries, { kind: "photo", photoId }, crypto.randomUUID(), capturedAt) }))
      await upload(photoId);
  }

  function photoView(entry: EntryView) {
    const status = photoStatus(entry, entry.photoId ? uploads[entry.photoId] : undefined);
    if (status === "saved") return <img src={`/api/jobs/${encodeURIComponent(jobId)}/walk-photos/${entry.photoId}`}
      alt={`Photo ${entry.captureOrder}${entry.linkedRoom ? ` in ${entry.linkedRoom}` : ""}`} width={160} height={120}
      style={{ objectFit: "cover", borderRadius: 8, display: "block" }} loading="lazy"/>;
    const held = entry.photoId ? photoFiles.current.has(entry.photoId) : false;
    if (status in PHOTO_LIMIT_WORDS) return <p>{PHOTO_LIMIT_WORDS[status as keyof typeof PHOTO_LIMIT_WORDS]}</p>;
    return <p>{status === "uploading" ? "Photo uploading…"
      : held ? <>Photo not uploaded yet. <button type="button" className="btn" onClick={() => void upload(entry.photoId!)}>Try again</button></>
      : "This photo didn't finish uploading. Take it again."}</p>;
  }

  function start() {
    if (blocked || unsent) return;
    void save({ action: "start", version: "v2-walk-session-command.v1",
      sessionId: crypto.randomUUID(), deviceStartedAt: new Date().toISOString() });
  }

  function add(entry: EntryBody) {
    if (!session || blocked || sending.current) return;
    const command = newEntry(session.sessionId, entries, entry, crypto.randomUUID(), new Date().toISOString());
    void save({ action: "record", ...command });
  }

  function file(entry: EntryView, roomCaptureOrder: number) {
    if (!session || blocked || sending.current) return;
    void save({ action: "file", version: "v2-walk-photo-filing-command.v1", sessionId: session.sessionId,
      commandId: crypto.randomUUID(), captureOrder: entry.captureOrder, roomCaptureOrder,
      expectedVersion: entry.filingVersion ?? 0,
      reason: entry.link === "no_room" ? "no_room" : entry.link === "waiting" ? "waiting" : "misfiled" });
  }
  const rooms = entries.filter(entry => entry.kind === "room");
  const tray = needsRoom(entries);
  // Keyed by walk too, so a room choice never carries over to another walk's photo with the same order.
  const picker = (entry: EntryView) => <PhotoRoomPicker key={`${session?.sessionId}:${entry.captureOrder}`} entry={entry} rooms={rooms} blocked={blocked || unsent}
    file={roomCaptureOrder => file(entry, roomCaptureOrder)}/>;

  const pendingEntry = pending?.action === "record" ? pending : null;
  const roomNames = [...new Set(entries.filter(entry => entry.kind === "room").map(entry => entry.room!))];
  const roomName = pendingEntry?.entry.kind === "room" ? pendingEntry.entry.room : activeRoom?.room;
  const roomEntries = roomSummaryEntries(entries, roomName);

  return <section aria-label="Walk the job" className="form">
    <h2>Walk the job</h2>
    {/* CW-46: a pilot builder walks their own real job. */}
    <Note>{pilot ? "Pilot — nothing is charged. Nothing here is sent to anyone." : "Practice sandbox — synthetic data; nothing is sent or charged. Use only the supplied fictional job."}</Note>
    <p>Online first. Saved entries are on the server. Dictate with your phone keyboard or type, and take photos as you go.</p>
    {problem && <p role="alert">{problem}</p>}
    {sessions === null ? <p role="status">{problem ? "Walk unavailable." : "Opening the walk…"}</p> : <>
      <div className="form-actions">
        {sessions.length > 0 && <label>Walk session<select value={selected} disabled={blocked || unsent}
          onChange={event => setSelected(event.target.value)}>
          {sessions.map((item, index) => <option key={item.sessionId} value={item.sessionId}>Walk {index + 1}</option>)}
        </select></label>}
        <button type="button" className="btn" disabled={blocked || unsent} onClick={start}>{session ? "Start another walk" : "Start a walk"}</button>
      </div>
      {pending?.action === "start" && <div role="status">{busy ? "Starting walk…" : "Not saved yet."}
        <button type="button" className="btn" disabled={busy} onClick={() => void save(pending)}>Retry</button></div>}
      {!session && !pending && <p>No rooms yet. Start a walk, then add the first room.</p>}
      {pending?.action === "file" && <div role="status">{busy ? "Filing photo…" : "Not saved yet."}
        {!busy && <button type="button" className="btn" onClick={() => void save(pending)}>Retry</button>}</div>}
      {session && <>
        <Card title="Needs room">
          {tray.length === 0 ? <p className="card-body">Nothing waiting for a room.</p> : tray.map(entry =>
            <article key={entry.captureOrder} className="card-body" aria-label={`Photo ${entry.captureOrder} needs room`}>
              <strong>Photo {entry.captureOrder}</strong>
              {photoView(entry)}
              <p>{filingLabel(entry)}</p>
              {entry.clock.flagged && <p>Phone time needs checking.</p>}
              {picker(entry)}
            </article>)}
        </Card>
        <Card title={roomName ?? "Choose the first room"}>
          <div className="card-body form">
            {roomNames.length > 0 && <label>Pick a room<select value="" disabled={blocked || unsent}
              onChange={event => { if (event.target.value) add({ kind: "room", room: event.target.value }); }}>
              <option value="">Choose a room</option>{roomNames.map(name => <option key={name}>{name}</option>)}
            </select></label>}
            <form className="form" onSubmit={event => { event.preventDefault(); if (room.trim()) { add({ kind: "room", room: room.trim() }); setRoom(""); } }}>
              <label>New room<input ref={roomInput} value={room} maxLength={80} disabled={blocked}
                onChange={event => setRoom(event.target.value)}/></label>
              <button className="btn primary" disabled={blocked || !room.trim() || Boolean(note.trim() || quantity || unit)}>Add room</button>
            </form>
            <input ref={cameraInput} type="file" accept="image/jpeg,image/png,image/webp" capture="environment" hidden
              data-testid="walk-photo-input" onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; void takePhoto(file); }}/>
            <button type="button" className="btn" style={{ minHeight: 48 }} disabled={blocked || unsent}
              onClick={() => cameraInput.current?.click()}>Take photo</button>
            <p>{activeRoom ? `Photos go under ${activeRoom.room}.` : "Photos taken before you add a room wait in Needs room."}</p>
            <form className="form" onSubmit={event => { event.preventDefault(); if (note.trim()) { add({ kind: "note", text: note.trim() }); setNote(""); } }}>
              <label>Note for {activeRoom?.room ?? "this room"}<textarea placeholder="Dictate or type what you see"
                maxLength={4000} disabled={blocked || !activeRoom} value={note} onChange={event => setNote(event.target.value)}/></label>
              <button className="btn primary" disabled={blocked || !activeRoom || !note.trim() || Boolean(room.trim())}>Add note</button>
            </form>
            <form className="form" onSubmit={event => { event.preventDefault(); if (validMeasurement(quantity) && unit.trim()) {
              add({ kind: "measurement", quantity, unit: unit.trim() }); setQuantity(""); setUnit("");
            } }}>
              <label>Quantity<input inputMode="decimal" value={quantity} disabled={blocked || !activeRoom}
                maxLength={40} onChange={event => setQuantity(event.target.value)}/></label>
              <label>Unit<input value={unit} maxLength={40} disabled={blocked || !activeRoom} onChange={event => setUnit(event.target.value)}/></label>
              {quantity && !validMeasurement(quantity) && <p>Use a positive quantity with up to six decimal places.</p>}
              <button className="btn primary" disabled={blocked || !activeRoom || !validMeasurement(quantity) || !unit.trim() || Boolean(room.trim())}>Add measurement</button>
            </form>
          </div>
        </Card>
        <Card title={`So far in ${roomName ?? "this room"}`}>
          {roomEntries.length === 0 && !pendingEntry && <p className="card-body">Nothing recorded here yet.</p>}
          {roomEntries.map(entry => <article className="card-body" key={entry.captureOrder}>
            {entry.kind === "photo" ? photoView(entry) : <p>{entry.kind === "measurement" ? `${entry.quantity} ${entry.unit}` : entry.text}</p>}<Tag tone="green">Saved</Tag>
          </article>)}
          {pendingEntry && <article className="card-body" role="status">
            <p>{pendingEntry.entry.kind === "room" ? pendingEntry.entry.room : pendingEntry.entry.kind === "measurement"
              ? `${pendingEntry.entry.quantity} ${pendingEntry.entry.unit}` : pendingEntry.entry.kind === "note" ? pendingEntry.entry.text : "Photo"}</p>
            <Tag tone="amber">Not saved yet</Tag>{!busy && <button type="button" className="btn" onClick={() => void save(pendingEntry)}>Retry</button>}
          </article>}
        </Card>
        <Card title="Walk order">
          <ol aria-label="Saved walk entries">
            {entries.map(entry => <li key={entry.captureOrder} data-testid="walk-entry" className="card-body">
              <strong>{entry.captureOrder}. {entry.kind === "room" ? entry.room : entry.kind === "measurement" ? `${entry.quantity} ${entry.unit}` : entry.kind === "photo" ? "Photo" : entry.text}</strong>
              {entry.kind === "photo" && photoView(entry)}
              {entry.kind !== "room" && <p>{filingLabel(entry)}</p>}
              {entry.kind === "photo" && <>
                <button type="button" className="btn" disabled={blocked || unsent}
                  onClick={() => setMovingPhoto(movingPhoto === entry.captureOrder ? null : entry.captureOrder)}>Move to another room</button>
                {movingPhoto === entry.captureOrder && picker(entry)}
              </>}
              <p><time dateTime={entry.deviceCapturedAt}>{londonDateTime(entry.deviceCapturedAt)}</time> · phone time</p>
              <Tag tone="green">Saved</Tag>
            </li>)}
          </ol>
        </Card>
        <div className="form-actions">
          <button type="button" className="btn" disabled={blocked || unsent} onClick={() => roomInput.current?.focus()}>Next room</button>
          <button type="button" className="btn primary" disabled={blocked || unsent || !activeRoom}
            onClick={() => router.push(`/jobs/${encodeURIComponent(jobId)}/work`)}>Finish walk</button>
        </div>
        {unsent && <p>Add or clear your unsent room, note or measurement before leaving this room or finishing.</p>}
      </>}
    </>}
  </section>;
}
