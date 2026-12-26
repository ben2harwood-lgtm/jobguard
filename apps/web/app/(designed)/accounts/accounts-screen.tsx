"use client";

import { useState } from "react";
import { Card, Note, Screen, Shell } from "../designed-ui";

// V2-DF-11: download invoices, payments or supplier bills for a date range as a CSV that Xero or QuickBooks can import.
export const EXPORT_PATH = "/api/v2-backend/accounts/export";
export type ExportKind = "invoices" | "payments" | "bills";
export type ExportFormat = "xero" | "quickbooks";
export type ExportChoice = { kind: ExportKind; format: ExportFormat; from: string; to: string };

const kinds: [ExportKind, string, string][] = [
  ["invoices", "Invoices", "Invoices and credit notes you issued, by the date on each."],
  ["payments", "Payments", "Payments you recorded, by the day paid. A reversed payment shows as money taken back out."],
  ["bills", "Supplier bills", "Bills and credits you confirmed, by the day they came in. A bill you replaced is left out. Net amounts only: add any VAT in your accounts."],
];
const formats: [ExportFormat, string][] = [["xero", "Xero"], ["quickbooks", "QuickBooks"]];

export const exportRefusals: Record<string, string> = {
  ACCOUNTS_EXPORT_INVALID: "Check the dates. The end must be on or after the start, and within a year of it.",
  ACCOUNTS_EXPORT_TOO_MANY_ROWS: "That's more than one file can hold for that tool (Xero takes 500, QuickBooks 100). Choose a shorter date range, such as one month, and download it in parts.",
  ACCOUNTS_EXPORT_TOO_MANY_CREDITS: "QuickBooks can't import credits from a file, and those dates hold more than 20 to enter by hand. Choose a shorter date range, or download the file for Xero, which takes credits.",
  ACCOUNTS_EXPORT_CREDIT_NOT_SPLIT: "A credit note in those dates has no VAT split recorded, so it can't be exported safely. Choose dates without it, and enter it by hand.",
  FORBIDDEN: "Only the signed-in builder can download the accounts. Reload the page and check you are signed in.",
  UNAUTHENTICATED: "You are signed out. Sign in again to download your accounts.",
};
export const exportRefusal = (code: string | undefined) =>
  (code && exportRefusals[code]) || "The file could not be made. Check your connection and try again.";

export function exportUrl({ kind, format, from, to }: ExportChoice) {
  return `${EXPORT_PATH}?${new URLSearchParams({ kind, format, from, to })}`;
}

/** The first and last day of the current month, in London, as YYYY-MM-DD. */
export function thisMonth(now = new Date()) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  return { from: `${today.slice(0, 8)}01`, to: today };
}

export class ExportError extends Error {}
export type LeftOut = { kind: "credit_note" | "supplier_credit"; number: string | null; date: string; netPence: string;
  taxPence?: string | null; totalPence?: string | null };

/** The credits the file couldn't carry, read from the response. An unreadable or missing list is shown as unknown, never
 * as none: the server always sends it, so a missing one was lost on the way (H1 EX-01). */
export function leftOutOf(header: string | null): LeftOut[] | null {
  if (header === null) return null;
  try {
    const list: unknown = JSON.parse(decodeURIComponent(header));
    return Array.isArray(list) ? list as LeftOut[] : null;
  } catch { return null; }
}
const poundsText = (pence: string) => { const value = BigInt(pence); const abs = value < 0n ? -value : value;
  return `${value < 0n ? "-" : ""}£${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`; };
export const leftOutLine = (row: LeftOut) =>
  `${row.kind === "credit_note" ? "Credit note" : "Supplier credit"} ${row.number ?? "(no number)"}, ${row.date}, ${poundsText(row.netPence)} net`
  // H1 EX-01: a credit note's own VAT and total, as stored, so it can be typed in whole. A supplier credit is net only.
  + (row.taxPence != null && row.totalPence != null ? `, ${poundsText(row.taxPence)} VAT, ${poundsText(row.totalPence)} total` : "");

/** Fetches the file. A refusal comes back as JSON with a code, and never as a file. */
export async function fetchExport(choice: ExportChoice) {
  const response = await fetch(exportUrl(choice), { cache: "no-store" });
  if (!response.ok) throw new ExportError((await response.json().catch(() => ({}))).code);
  const name = /filename="([^"]+)"/u.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "jobguard-export.csv";
  return { name, rows: Number(response.headers.get("x-row-count") ?? "0"), leftOut: leftOutOf(response.headers.get("x-left-out")),
    blob: await response.blob() };
}

export function downloadMessage({ name, rows, leftOut }: { name: string; rows: number; leftOut: LeftOut[] | null }) {
  if (rows) return `Downloaded ${name} with ${rows} ${rows === 1 ? "row" : "rows"}.`;
  if (leftOut?.length === 0) return `Downloaded ${name}. There was nothing in those dates, so it has only the column names.`;
  const message = `Downloaded ${name} with only the column names.`;
  return leftOut ? `${message} These dates contain only credits. See the list below.` : message;
}

export function AccountsExport() {
  const [choice, setChoice] = useState<ExportChoice>(() => ({ kind: "invoices", format: "xero", ...thisMonth() }));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [done, setDone] = useState("");
  const [leftOut, setLeftOut] = useState<LeftOut[] | null>([]);
  const set = (patch: Partial<ExportChoice>) => { setChoice(current => ({ ...current, ...patch })); setDone(""); setProblem(""); setLeftOut([]); };

  async function download() {
    setBusy(true);
    setProblem("");
    setDone("");
    setLeftOut([]);
    try {
      const file = await fetchExport(choice);
      setLeftOut(file.leftOut);
      const link = Object.assign(document.createElement("a"), { href: URL.createObjectURL(file.blob), download: file.name });
      link.click();
      URL.revokeObjectURL(link.href);
      setDone(downloadMessage(file));
    } catch (error) {
      setProblem(exportRefusal(error instanceof ExportError ? error.message : undefined));
    } finally {
      setBusy(false);
    }
  }

  return <Card title="Export for your accounts" sub="A CSV file to import into Xero or QuickBooks. Nothing is sent to them from here.">
    <form className="card-body form" data-testid="accounts-export" onSubmit={event => { event.preventDefault(); void download(); }}>
      <fieldset disabled={busy}>
        <legend>What to export</legend>
        {kinds.map(([kind, name, help]) => <label key={kind}>
          <input type="radio" name="kind" checked={choice.kind === kind} onChange={() => set({ kind })}/>
          <span><strong>{name}</strong> <small>{help}</small></span></label>)}
      </fieldset>
      <fieldset disabled={busy}>
        <legend>For</legend>
        {formats.map(([format, name]) => <label key={format}>
          <input type="radio" name="format" checked={choice.format === format} onChange={() => set({ format })}/>{name}</label>)}
      </fieldset>
      <label>From<input type="date" value={choice.from} disabled={busy} required onChange={event => set({ from: event.currentTarget.value })}/></label>
      <label>To<input type="date" value={choice.to} disabled={busy} required onChange={event => set({ to: event.currentTarget.value })}/></label>
      {problem && <div role="alert"><Note tone="warning">{problem}</Note></div>}
      {done && <div role="status"><Note>{done}</Note></div>}
      {leftOut === null && <div role="alert"><Note tone="warning">Some credits may not be in this file, and the list of them
        could not be read. Download it again before you import.</Note></div>}
      {!!leftOut?.length && <div role="alert" data-testid="accounts-left-out"><Note tone="warning">QuickBooks can&apos;t import
        credits from a file, so these are not in it. Enter each one in QuickBooks by hand:
        <ul>{leftOut.map(row => <li key={`${row.kind}:${row.number}:${row.date}`}>{leftOutLine(row)}</li>)}</ul></Note></div>}
      <div className="form-actions">
        <button type="submit" className="btn primary" style={{ minHeight: 48 }} disabled={busy || !choice.from || !choice.to}>{busy ? "Making the file…" : "Download CSV"}</button>
      </div>
      <Note>Check the file before you import. The Xero file uses Xero&apos;s standard codes, 200 for sales and 310 for supplier
        bills. Each due date is set to the document&apos;s own date, so change it to your terms in Xero or QuickBooks. Supplier
        bills say No VAT because Complete Works keeps only the net: add the VAT you can reclaim. If your bank feed is already in your
        accounts, payments in the bank feed will show twice. Practice only: these are made-up records.</Note>
    </form>
  </Card>;
}

export function AccountsScreen() {
  return <Screen title="Export for your accounts." active="money">{workspace =>
    <Shell workspace={workspace} title="Export for your accounts." subtitle="Invoices, payments and supplier bills, ready for your accounts software." active="money">
      <AccountsExport/>
    </Shell>}
  </Screen>;
}
