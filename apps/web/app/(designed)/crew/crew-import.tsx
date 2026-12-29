"use client";

import { useRef, useState } from "react";
import { z } from "zod";
import { Note } from "../designed-ui";
import { useCrewContacts } from "./crew-contacts";

// V2-DF-3: paste rows from a spreadsheet, or choose a CSV file, check what would be added, then add them.
export const IMPORT_PATH = "/api/v2-backend/crew/import";
const line = z.number().int().positive();
const importResult = z.object({
  version: z.literal("crew-import-result.v1"),
  confirmed: z.boolean(),
  rows: z.array(z.union([
    z.object({ line, status: z.enum(["ready", "imported"]), displayName: z.string().min(1), trade: z.string().min(1),
      workingDays: z.array(z.number().int().min(1).max(7)).nullable() }),
    z.object({ line, status: z.literal("open"), reason: z.string(), text: z.string() }),
  ])),
});
export type ImportResult = z.infer<typeof importResult>;
type ImportRow = ImportResult["rows"][number];

export const openReasons: Record<string, string> = {
  name: "No name",
  trade: "No trade",
  phone: "The phone isn't a made-up practice number (07700 900xxx, 01632 960xxx or 020 7946 0xxx)",
  email: "The email doesn't end in .invalid",
  working_days: "Working days not understood (try Mon-Fri, or Mon, Wed, Fri)",
  columns: "The columns can't be read (name, trade, phone, then email and working days if you have them)",
  repeated_column: "Two columns have the same heading (for example Phone and Mobile). Keep one, then check the list again",
  line_break: "A cell has a line break in it, so this person can't be read. Put each person on one line",
  repeated_phone: "The same phone is on an earlier row",
  already_on_crew: "Someone with this phone is already on your crew",
};
export const importRefusals: Record<string, string> = {
  CREW_IMPORT_TOO_MANY_ROWS: "That's more than 200 people. Split the list and add it in parts. Nothing was added.",
  CREW_IMPORT_INVALID: "The list couldn't be read. Nothing was added. Check the list and paste it again.",
  CREW_IMPORT_COMMAND_CONFLICT: "Your crew changed in another window. Check the list again. Nothing was added.",
  CREW_IMPORT_SESSION_CHANGED: "You signed in as someone else in another tab. Nothing was added. Reload this page to add crew to the "
    + "account you are signed in as now, and paste the list again.",
  FORBIDDEN: "Only the signed-in builder can add crew. Reload the page and check you are signed in. Nothing was added.",
  UNAUTHENTICATED: "You are signed out. Sign in again to add crew. Nothing was added.",
};
const refusal = (code: string | undefined, confirm: boolean) =>
  (code && Object.hasOwn(importRefusals, code) && importRefusals[code]) || (confirm
    ? "We couldn't confirm whether anyone was added. Check your connection and press Add to crew again with the same list."
    : "The list couldn't be checked. Check your connection and try again. Nothing was added.");

export class ImportError extends Error {}

/** The most the import reads (the server refuses more), so a longer list is refused here, never cut short. */
export const IMPORT_MAX_CHARS = 20_000;
export const tooLongMessage = (length: number) =>
  `That list is ${length.toLocaleString("en-GB")} characters, more than the ${IMPORT_MAX_CHARS.toLocaleString("en-GB")} one import can read. `
  + "Split it and add it in parts. Nothing was added.";
/** What the CSV file puts in the box: all of it, or nothing and a message when it is too long. */
export function fileImport(value: string): { text: string; problem: string } {
  return value.length > IMPORT_MAX_CHARS ? { text: "", problem: tooLongMessage(value.length) } : { text: value, problem: "" };
}

/**
 * Checks the text (writes nothing), or adds its readable rows under one commandId, so a retry replays. Both send the
 * session the page was loaded under, so a sign-in as another firm in a second tab is refused, never added to it.
 */
export async function sendImport(text: string, pageSession: string, commandId?: string): Promise<ImportResult> {
  const body = commandId ? { version: "crew-import.v1", commandId, text } : { version: "crew-import-preview.v1", text };
  const response = await fetch(IMPORT_PATH, { method: "POST", cache: "no-store",
    headers: { "content-type": "application/json", "x-jobguard-page-session": pageSession }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ImportError(response.status < 500 ? data?.code : undefined);
  const parsed = importResult.safeParse(data);
  if (!parsed.success || parsed.data.confirmed !== !!commandId
    || (commandId && !parsed.data.rows.length)
    || parsed.data.rows.some(row => row.status === (commandId ? "ready" : "imported"))) throw new ImportError();
  return parsed.data;
}

export function ImportRows({ result }: { result: ImportResult }) {
  const ready = result.rows.filter((row): row is Extract<ImportRow, { status: "ready" | "imported" }> => row.status !== "open");
  const open = result.rows.filter((row): row is Extract<ImportRow, { status: "open" }> => row.status === "open");
  return <div data-testid="crew-import-rows">
    <p role="status">{result.confirmed ? `Added ${ready.length} ${ready.length === 1 ? "person" : "people"} to your crew.`
      : `${ready.length} ready to add.`}{open.length ? ` ${open.length} left for you to check.` : ""}</p>
    {!!ready.length && <ul className="crew-list" aria-label={result.confirmed ? "Added" : "Ready to add"}>
      {ready.map(row => <li key={row.line}><strong>{row.displayName}</strong><span>{row.trade}</span>
        {row.workingDays && <span>Working days set</span>}</li>)}
    </ul>}
    {!!open.length && <ul className="crew-list" aria-label="Left for you to check">
      {open.map(row => <li key={row.line}><strong>Line {row.line}</strong>
        <span>{openReasons[row.reason] ?? "Can't be read"}</span><code>{row.text}</code></li>)}
    </ul>}
  </div>;
}

export function CrewImport({ pageSession }: { pageSession: string | undefined }) {
  const [text, setText] = useState("");
  const [result, setResult] = useState<ImportResult | null>(null);
  const [checked, setChecked] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  // After a sign-in as someone else in another tab, this page belongs to an account that is no longer signed in.
  const [ended, setEnded] = useState(false);
  const pending = useRef<{ text: string; commandId: string } | null>(null);
  const { reload } = useCrewContacts();
  const tooLong = text.length > IMPORT_MAX_CHARS;
  const ready = result && !result.confirmed && checked === text && !tooLong && !ended && pageSession ? result.rows.filter(row => row.status === "ready").length : 0;

  async function replaceFile(file: File) {
    setBusy(true);
    setResult(null);
    setText("");
    setProblem("");
    try {
      const read = fileImport(await file.text());
      setText(read.text);
      setProblem(read.problem);
    } catch {
      setProblem("The file couldn't be read. Choose it again or paste the list.");
    } finally {
      setBusy(false);
    }
  }

  async function run(confirm: boolean) {
    if (!pageSession) return;
    setBusy(true);
    setProblem("");
    try {
      if (confirm && pending.current?.text !== text) pending.current = { text, commandId: crypto.randomUUID() };
      const next = await sendImport(text, pageSession, confirm ? pending.current!.commandId : undefined);
      // A partial answer cannot account for the whole checked list. Keep the key for another attempt.
      if (confirm && (!result || next.rows.length !== result.rows.length
        || next.rows.some((row, index) => row.line !== result.rows[index]?.line))) throw new ImportError();
      setResult(next);
      setChecked(text);
      if (confirm) { pending.current = null; reload(); }
    } catch (error) {
      const code = error instanceof ImportError ? error.message : undefined;
      if (code === "CREW_IMPORT_SESSION_CHANGED") { setEnded(true); setResult(null); pending.current = null; }
      setProblem(refusal(code, confirm));
    } finally {
      setBusy(false);
    }
  }

  return <div className="crew-panel form" role="group" aria-label="Add your crew from a list">
    <label>Paste from a spreadsheet, or choose a CSV file. One person per line: name, trade, phone, then email and
      working days if you have them.
      <textarea rows={6} value={text} disabled={busy} placeholder={"Jordan Fictional, Electrician, 07700 900123, , Mon-Fri"}
        onChange={event => { setText(event.currentTarget.value); setResult(null); setProblem(""); }}/></label>
    <label>CSV file<input type="file" accept=".csv,text/csv,text/plain" disabled={busy}
      onChange={event => { const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) void replaceFile(file); }}/></label>
    {tooLong && <div role="alert"><Note tone="warning">{tooLongMessage(text.length)}</Note></div>}
    {problem && <div role="alert"><Note tone="warning">{problem}</Note></div>}
    {result && <ImportRows result={result}/>}
    <div className="form-actions">
      <button type="button" className="btn" disabled={busy || !text.trim() || tooLong || ended || !pageSession} onClick={() => void run(false)}>
        {busy && !ready ? "Checking…" : "Check the list"}</button>
      <button type="button" className="btn primary" disabled={busy || !ready} onClick={() => void run(true)}>
        {busy && ready ? "Adding…" : `Add ${ready || ""} to crew`.replace("  ", " ")}</button>
    </div>
  </div>;
}
