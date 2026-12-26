"use client";

import { useEffect, useState, type ReactNode } from "react";
import { customerTypes, unusedImportV1, type UnusedImport, type UnusedImportCommand, type CustomerListPreview, type CustomerListProblem, type CustomerType } from "@jobguard/core";
import { Card, Note, Screen, Shell } from "../../designed-ui";
import { UndoBar, useUndo } from "../../../ui/undo";

const tap = { minWidth: 44, minHeight: 44 } as const;
const typeLabel: Record<CustomerType, string> = {
  person: "A person", business: "A business", landlord_or_agent: "A landlord or agent", insurer: "An insurer",
  main_contractor: "A main contractor", housing_association: "A housing association", local_authority: "A council",
};
const listProblems: Record<CustomerListProblem, string> = {
  empty: "Paste your customer list first, with its headings on the first line.",
  too_long: "That list is too long to read in one go. Paste up to 500 rows at a time.",
  too_many_rows: "That list has more than 500 rows. Paste up to 500 rows at a time.",
  no_name_column: "Complete Works could not find a name column. Give the first line headings, such as Name, Phone, Email, Address, Town, Postcode.",
  two_columns_for_one_field: "Two columns look like the same thing (such as Address and Site address). Keep one, so nothing is guessed.",
  unclosed_quote: "A quote mark (\") is never closed, so the list could not be read safely. Check the list and paste it again.",
};
const refusals: Record<string, string> = {
  CUSTOMER_IMPORT_SAME_CUSTOMER: "One of these may be a customer you already have. Nothing was added. Press Show what Complete Works reads again, then say which are new customers.",
  UNAUTHENTICATED: "You are signed out, so nothing was added. Reload this page to sign in again, then paste the list again.",
  CUSTOMER_IMPORT_SESSION_CHANGED: "You signed in as someone else in another tab. Nothing was added. Reload this page to bring customers into the account you are signed in as now, and paste the list again.",
  CUSTOMER_IMPORT_TOO_LARGE: "That list is too large. Split it into smaller lists and try again.",
  CUSTOMER_IMPORT_INVALID: "Complete Works could not accept these customers. Nothing was added. Check the list and try again.",
  FORBIDDEN: "Only the firm’s builder can bring customers in.",
  ORIGIN_FORBIDDEN: "Open Complete Works from its own address to add customers.",
};
/**
 * A refusal that ends this page: the page is bound to the session it was loaded under, so after a sign-in as someone
 * else no read or add from it can work again. Its list is dropped and only a reload goes on.
 */
export const endsPage = (code: string | undefined) => code === "CUSTOMER_IMPORT_SESSION_CHANGED" || code === "UNAUTHENTICATED";
/** The refusal code of a failed answer: a 401 is a sign-out even when its body can't be read. */
export const refusalCode = (status: number, body: { code?: unknown }) =>
  status === 401 ? "UNAUTHENTICATED" : typeof body.code === "string" ? body.code : undefined;
/**
 * The list as the server read it, or null when the answer can't be read (a cut-off body after a 200): then the pasted
 * text stays and the builder can try again, instead of the screen breaking.
 */
export function readPreviewBody(body: unknown): CustomerListPreview | null {
  const preview = (body as { preview?: unknown } | null)?.preview as Record<string, unknown> | undefined;
  if (!preview || typeof preview !== "object") return null;
  if (preview.ok === true) return Array.isArray(preview.rows) && Array.isArray(preview.ignored) ? preview as unknown as CustomerListPreview : null;
  return preview.ok === false && typeof preview.problem === "string" && preview.problem in listProblems ? preview as unknown as CustomerListPreview : null;
}
/** A failed add: a named refusal added nothing; any other answer may have been kept, so it never says so. */
export function addProblemText(code: string | undefined): string {
  return refusals[code ?? ""] ?? "Complete Works could not confirm the add. Read the list again: customers already added show as already in your customers, and are never added twice.";
}
type ReadList = Extract<CustomerListPreview, { ok: true }>;
type Ready = Extract<ReadList["rows"][number], { status: "ready" }>;
/** The whole place as read, flat or unit first, so the builder checks every part before anything is added. */
const place = (row: Ready) => row.site ? [row.site.unit, ...row.site.addressLines, row.site.town, row.site.postcode].filter(Boolean).join(", ") : "no address";

/** One row JobGuard read: every value it will save (name, kind, phone, email and the whole place), and "same customer?". */
export function ReadyRow({ row, children }: { row: Ready; children?: ReactNode }) {
  const { customer } = row;
  return <li data-testid="customer-import-row"><strong>{customer.name}</strong> · {typeLabel[customer.type]} · {place(row)}
    {(customer.phone || customer.email) && <div className="helper">{[customer.phone, customer.email].filter(Boolean).join(" · ")}</div>}
    {children}</li>;
}

/**
 * The list still on screen after an add: rows left open, and possible matches not ticked, stay with their reasons until
 * the builder deals with them or clears them. Null when nothing is left.
 */
export function afterAdd(preview: ReadList, added: ReadonlySet<number>): ReadList | null {
  const rows = preview.rows.filter(row => !added.has(row.line));
  return rows.length ? { ...preview, rows } : null;
}

/**
 * Paste a customer list, see what JobGuard reads from every row, say which possible matches are new, then add them.
 * `pageSession` is the session the page was loaded under: the read and the add both send it, so signing in as another
 * firm in a second tab, before or after the read, is refused instead of adding this list to that firm.
 */
export function CustomerImport({ pageSession }: { pageSession: string | undefined }) {
  const [refresh, setRefresh] = useState(0);
  const [text, setText] = useState(""), [type, setType] = useState<CustomerType | "">("");
  const [read, setRead] = useState<{ preview: CustomerListPreview } | null>(null);
  const [fresh, setFresh] = useState<Set<number>>(new Set()), [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(""), [failed, setFailed] = useState(""), [ended, setEnded] = useState(false);
  const undo = useUndo();
  /** CW-35: clearing the rest of the list offers Undo, which puts back the same list, preview and message. */
  const clearRest = () => {
    const before = { read, text, message };
    setRead(null); setText(""); setMessage("");
    undo.offer({ message: "The rest of your list was cleared.", restore: () => { setRead(before.read); setText(before.text); setMessage(before.message); } });
  };
  const refused = (code: string | undefined) => { setFailed(addProblemText(code)); if (endsPage(code)) { setEnded(true); setRead(null); setText(""); } };
  const edit = <T,>(set: (value: T) => void) => (value: T) => { set(value); setRead(null); setMessage(""); };
  const bound = { "content-type": "application/json", ...(pageSession ? { "x-jobguard-page-session": pageSession } : {}) };
  async function preview() {
    setBusy(true); setFailed(""); setMessage("");
    try {
      const response = await fetch("/api/v2-backend/customers/import/preview", { method: "POST", cache: "no-store", headers: bound,
        body: JSON.stringify({ version: "customer-import-preview.v1", text, type: type || null }) });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) { refused(refusalCode(response.status, body)); setRead(null); return; }
      const listRead = readPreviewBody(body);
      if (!listRead) { setFailed("Complete Works could not read the list just now. Your list is still here: try again."); setRead(null); return; }
      setRead({ preview: listRead }); setFresh(new Set());
    } catch { setFailed("Complete Works could not read the list just now. Try again."); } finally { setBusy(false); }
  }
  const rows = read?.preview.ok ? read.preview.rows : [];
  const ready = rows.flatMap(row => row.status === "ready" ? [row] : []);
  // A possible match is added only once the builder ticks "new customer"; until then it is left out, never merged.
  const toAdd = ready.filter(row => !row.sameAs.length || fresh.has(row.line));
  async function add() {
    if (!read?.preview.ok) return;
    const list = read.preview, adding = toAdd;
    setBusy(true); setFailed("");
    try {
      const response = await fetch("/api/v2-backend/customers/import", { method: "POST", cache: "no-store",
        headers: bound,
        body: JSON.stringify({ version: "customer-import.v1", importId: crypto.randomUUID(),
          rows: adding.map(row => ({ customer: row.customer, site: row.site, newCustomer: fresh.has(row.line) })) }) });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) { refused(refusalCode(response.status, body)); setRead(null); return; }
      if (!Array.isArray(body.added)) { setFailed(addProblemText(undefined)); setRead(null); return; }
      setRefresh(n => n + 1);
      setMessage(`${body.added.length} ${body.added.length === 1 ? "customer" : "customers"} added.${body.alreadyImported ? ` ${body.alreadyImported} already in your customers.` : ""} They are ready to pick on any job.`);
      // Only what was added leaves the screen: rows still open, or not ticked, stay until the builder clears them.
      const rest = afterAdd(list, new Set(adding.map(row => row.line)));
      setRead(rest ? { preview: rest } : null); setFresh(new Set());
      if (!rest) setText("");
    } catch { setFailed(addProblemText(undefined)); setRead(null); } finally { setBusy(false); }
  }
  return <><Card title="Bring your customers in" sub="Paste from a spreadsheet or a CSV file. Nothing is saved until you press Add.">
    <div className="card-body form" data-testid="customer-import">
      <p className="helper">Put headings on the first line, such as <strong>Name, Phone, Email, Address, Town, Postcode</strong>. Only Name is needed. A row Complete Works cannot read plainly is left for you to add by hand: nothing is guessed.</p>
      <label>Your customer list<textarea style={{ minHeight: 160 }} value={text} disabled={busy || ended} onChange={e => edit(setText)(e.target.value)}
        placeholder={"Name,Phone,Email,Address,Town,Postcode\nJane Example,07700 900123,jane@example.invalid,12 High Street,Sampleford,ZY3 0QA"}/></label>
      <label>Kind of customer, for rows that don’t say<select style={tap} value={type} disabled={busy} onChange={e => edit(setType)(e.target.value as CustomerType | "")}>
        <option value="">Don’t choose: leave those rows for me</option>{customerTypes.map(t => <option key={t} value={t}>{typeLabel[t]}</option>)}</select></label>
      <div className="form-actions"><button type="button" className="btn" style={tap} disabled={busy || ended || !text.trim() || !pageSession} onClick={preview}>Show what Complete Works reads</button></div>
      {message && <p role="status">{message}</p>}
      {failed && <div role="alert"><Note tone="warning">{failed}</Note></div>}
      {ended && <div className="form-actions"><button type="button" className="btn primary" style={tap} onClick={() => window.location.reload()}>Reload this page</button></div>}
      {read && !read.preview.ok && <div role="alert"><Note tone="warning">{listProblems[read.preview.problem]}</Note></div>}
      {read?.preview.ok && <div data-testid="customer-import-preview" className="form">
        <p role="status">{ready.length} ready. {rows.length - ready.length} left for you.{read.preview.ignored.length ? ` Columns not used: ${read.preview.ignored.join(", ")}.` : ""}</p>
        {ready.length > 0 && <ul>{ready.map(row => <ReadyRow key={row.line} row={row}>
          {row.sameAs.length > 0 && <div><Note tone="warning">Same customer? You already have {row.sameAs.map(m => `${m.name}${m.postcode ? ` (${m.postcode})` : ""}`).join(" and ")}. It is left out unless you say it is new.</Note>
            <label><input type="checkbox" style={tap} checked={fresh.has(row.line)} onChange={e => setFresh(set => { const next = new Set(set); if (e.target.checked) next.add(row.line); else next.delete(row.line); return next; })}/> Add as a new customer</label></div>}
        </ReadyRow>)}</ul>}
        {rows.some(row => row.status === "open") && <Note tone="warning"><p>Not added (line in your list, and why):</p>
          <ul>{rows.flatMap(row => row.status === "open" ? [<li key={row.line}>Line {row.line}: {row.cells.filter(Boolean).join(", ") || "(empty)"}. {row.reasons.join(" ")}</li>] : [])}</ul></Note>}
        {toAdd.length > 0 && <div className="form-actions"><button type="button" className="btn primary" style={tap} disabled={busy} onClick={add}>
          {busy ? "Adding…" : `Add ${toAdd.length} ${toAdd.length === 1 ? "customer" : "customers"}`}</button></div>}
        {message && <div className="form-actions"><button type="button" className="btn" style={tap} disabled={busy}
          onClick={clearRest}>Clear the rest</button></div>}
      </div>}
      <UndoBar undo={undo}/>
      <Note>Practice only. Use made-up details: email addresses must end in .invalid. Your list itself is not kept.</Note>
    </div>
  </Card>
    {!ended && pageSession && <UnusedCustomers key={pageSession + refresh} session={pageSession}/>}
  </>;
}

export function CustomerImportScreen() {
  return <Screen title="Bring your customers in." active="more">{workspace =>
    <Shell workspace={workspace} title="Bring your customers in." subtitle="Add the customers you already have, so a new job can pick them." active="more">
      <CustomerImport pageSession={workspace.session.pageSession}/>
    </Shell>}
  </Screen>;
}

async function manage(session: string, command: UnusedImportCommand | { version: "unused-import.v1"; action: "list" }) {
  const response = await fetch("/api/v2-backend/customers/import", {
    method: "POST", cache: "no-store", body: JSON.stringify(command),
    headers: { "content-type": "application/json", "x-jobguard-page-session": session },
  });
  const body = await response.json();
  if (!response.ok) throw new Error(refusalCode(response.status, body));
  return body;
}

function UnusedCustomers({ session }: { session: string }) {
  const [rows, setRows] = useState<UnusedImport[]>([]), [reload, setReload] = useState(0);
  const [problem, setProblem] = useState(""), [message, setMessage] = useState("");
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    let current = true;
    manage(session, { version: "unused-import.v1", action: "list" }).then(body => {
      if (!Array.isArray(body.customers)) throw new Error();
      if (current) setRows(body.customers);
    }).catch(() => {
      if (current) { setRows([]); setProblem("Could not read your saved customers. Reload the page to try again."); }
    }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [session, reload]);

  async function change(command: UnusedImportCommand) {
    setProblem(""); setMessage(""); setBusy(true);
    try {
      const saved = await manage(session, command);
      if (saved.customerId !== command.customerId || saved.action !== command.action) throw new Error();
      setMessage(command.action === "edit" ? "Changes saved." : "Customer removed.");
      setRows([]); setReload(n => n + 1);
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (endsPage(code)) setRows([]);
      setProblem(code === "CUSTOMER_IMPORT_STALE" ? "This customer has changed or is now on a job. Reload before editing."
        : code === "CUSTOMER_IMPORT_DUPLICATE" ? "You already imported a customer with those details."
        : "Could not confirm the change. Reload the page to check your customers.");
      setBusy(false);
    }
  }

  return <Card title="Customers you haven’t used yet" sub="In practice, unused imports expire 30 days after you add them. Opening this list clears expired details.">
    <div className="card-body form" data-testid="unused-customers" aria-busy={busy}>
      {problem && <p role="alert">{problem}</p>}
      {message && <p role="status">{message}</p>}
      {!busy && !problem && !rows.length && <p>No unused customers.</p>}
      {rows.map(row => <UnusedRow key={row.customerId} row={row} busy={busy} change={change}/>)}
    </div>
  </Card>;
}

function UnusedRow({ row, busy, change }: { row: UnusedImport; busy: boolean; change: (command: UnusedImportCommand) => void }) {
  const [action, setAction] = useState<"edit" | "remove" | null>(null);
  const [invalid, setInvalid] = useState(false);
  const { customer, site } = row;
  const base = () => ({ version: "unused-import.v1" as const, commandId: crypto.randomUUID(),
    customerId: row.customerId, expectedRevision: row.revision });
  function save(data: FormData) {
    const field = (key: string) => String(data.get(key) ?? "").trim();
    const address = field("address"), unit = field("unit"), town = field("town"), postcode = field("postcode");
    const parsed = unusedImportV1.safeParse({ ...base(), action: "edit",
      customer: { ...customer, name: field("name"), type: field("type"), email: field("email") || undefined, phone: field("phone") || undefined },
      site: address || unit || town || postcode ? { ...site, version: "site.v1", unit: unit || undefined,
        addressLines: address.split(/\r?\n/u), town, postcode } : null });
    setInvalid(!parsed.success);
    if (parsed.success) change(parsed.data);
  }
  return <div data-testid="unused-customer" style={{ overflowWrap: "anywhere" }}>
    <strong>{customer.name}</strong> · expires {row.expiresOn}
    <p className="helper">{[customer.phone, customer.email, site?.unit, ...(site?.addressLines ?? []), site?.town, site?.postcode].filter(Boolean).join(", ")}</p>
    {!action && <div className="form-actions">
      {row.siteInUse ? <p>The address is on a job. You can remove the customer and keep that address.</p>
        : <button type="button" className="btn" style={tap} disabled={busy} onClick={() => setAction("edit")}>Edit</button>}
      <button type="button" className="btn" style={tap} disabled={busy} onClick={() => setAction("remove")}>Remove</button>
    </div>}
    {action === "edit" && <form className="form" onSubmit={event => { event.preventDefault(); save(new FormData(event.currentTarget)); }}>
      <label>Name<input name="name" style={tap} required defaultValue={customer.name}/></label>
      <label>Kind of customer<select name="type" style={tap} defaultValue={customer.type}>
        {customerTypes.map(t => <option key={t} value={t}>{typeLabel[t]}</option>)}</select></label>
      <label>Practice email<input name="email" type="email" style={tap} defaultValue={customer.email}/></label>
      <label>Phone<input name="phone" style={tap} defaultValue={customer.phone}/></label>
      <label>Flat or unit<input name="unit" style={tap} defaultValue={site?.unit}/></label>
      <label>Address<textarea name="address" style={tap} defaultValue={site?.addressLines.join("\n")}/></label>
      <label>Town<input name="town" style={tap} defaultValue={site?.town}/></label>
      <label>Postcode<input name="postcode" style={tap} defaultValue={site?.postcode}/></label>
      {invalid && <p role="alert">Check the details. Use a .invalid email and give the full address, town and postcode or leave the place blank.</p>}
      <button className="btn primary" style={tap} disabled={busy}>Save changes</button>
    </form>}
    {action === "remove" && <>
      <p>Remove this customer{site && !row.siteInUse ? " and their unused address" : ""}? You can’t undo this.</p>
      <button type="button" className="btn" style={tap} disabled={busy} onClick={() => change({ ...base(), action: "remove" })}>Confirm removal</button>
    </>}
    {action && <button type="button" className="btn" style={tap} disabled={busy} onClick={() => { setAction(null); setInvalid(false); }}>Cancel</button>}
  </div>;
}
