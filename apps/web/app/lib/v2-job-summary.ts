import type { JobDataExport } from "@jobguard/db";
import { pounds } from "./pounds";

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => typeof value === "string" ? value : "";
const money = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) ? pounds(value) : "";
const line = (...parts: string[]) => parts.filter(Boolean).join(" — ");
const escapeText = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const dates = new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeZone: "Europe/London" });
function date(value: unknown) {
  const time = Date.parse(text(value));
  return Number.isFinite(time) ? dates.format(time) : "";
}

function section(title: string, lines: string[]) {
  const items = lines.filter(Boolean).map(value => `<li>${escapeText(value)}</li>`).join("");
  return `<h2>${title}</h2>${items ? `<ul>${items}</ul>` : "<p>None shown in these records.</p>"}`;
}

// Only named fields from the same export as the JSON download. Never print whole rows or saved words.
export function jobSummary({ records, truncated, notIncluded }: JobDataExport) {
  const rows = (table: string) => (records[table] ?? []).filter(isRow);
  const document = rows("quote_document_version").sort((a, b) => Number(b.document_version) - Number(a.document_version))[0];
  const customer = isRow(document?.customer) ? text(document.customer.name) : "";
  const quotes = rows("quote_revision").sort((a, b) => Number(b.revision) - Number(a.revision));
  const prices = new Map(rows("variation_revision").map(r => [r.id, r]));
  const invoices = [...rows("customer_invoice"), ...rows("v2_stage_invoice")];
  const numbers = new Map(invoices.map(r => [r.id, text(r.invoice_number)]));
  const reversed = new Set([...rows("customer_payment_reversal"), ...rows("v2_stage_invoice_payment_reversal")]
    .map(r => r.payment_id));
  const payments = [...rows("customer_payment"), ...rows("v2_stage_invoice_payment")];
  const details = new Map(rows("snag_revision").sort((a, b) => Number(a.revision) - Number(b.revision)).map(r => [r.snag_id, r]));
  const events = new Map(rows("snag_event").sort((a, b) => Number(a.sequence) - Number(b.sequence)).map(r => [r.snag_id, r.kind]));

  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Job summary</title><style>
body{font:1rem/1.5 system-ui,sans-serif;color:#182f36;max-width:42rem;margin:auto;padding:1rem;overflow-wrap:anywhere}
h2{font-size:1.2rem;border-bottom:1px solid #abc;break-after:avoid;margin-bottom:.3rem}
ul{padding-left:1.2rem;margin-top:.3rem}li{break-inside:avoid;margin-bottom:.3rem}
</style></head><body><main><h1>Job summary</h1>
<p>Practice records for your firm. This is not an invoice.</p>
${truncated.length || notIncluded.length ? "<p><strong>Some records could not be included.</strong></p>" : ""}
${section("Job", rows("job").map(r => text(r.title)))}
${section("Customer", customer ? [`On the quote — ${customer}`] : rows("quote_acceptance").map(r => text(r.stated_customer_name)))}
${section("Quote", [text(document?.reference), ...quotes.map(r => line(`Version ${Number(r.revision)}`, money(r.total_pence))),
    ...rows("quote_acceptance").map(r => line("Quote accepted", date(r.accepted_at), money(r.accepted_total_pence)))])}
${section("Extras", rows("variation").map(r => {
    const price = prices.get(r.current_revision_id);
    return line(text(price?.description) || text(r.description), text(r.state), money(price?.signed_delta_pence));
  }))}
${section("Invoices", [...invoices.map(r => line(text(r.invoice_number), date(r.issued_on), money(r.total_pence))),
    ...rows("customer_credit_note").map(r => line("Credit note", text(r.credit_number), money(r.amount_pence)))])}
${section("Payments", payments.map(r => line(date(r.paid_on), money(r.amount_pence),
    numbers.get(r.invoice_id ?? r.stage_invoice_id) ?? "", reversed.has(r.id) ? "reversed" : "")))}
${section("Snags", rows("snag").map(r => {
    const snag = details.get(r.id) ?? r;
    return line(text(snag.title), text(snag.location), text(events.get(r.id)) || "open");
  }))}
${section("Proof", rows("evidence_object").filter(r => r.kind === "original").map(r =>
    line("File received", text(r.evidence_type).replaceAll("_", " "), date(r.server_received_at))))}
</main></body></html>`;
}
