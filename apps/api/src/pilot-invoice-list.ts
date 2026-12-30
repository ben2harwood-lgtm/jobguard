import type { PilotInvoiceDocument } from "@jobguard/core";
import type { PracticeInvoiceResponse } from "./customer-invoice.contracts.js";

type Listed = Pick<PracticeInvoiceResponse, "invoices" | "stageInvoices">;

/**
 * PILOT-INVOICE: the job's invoice list as a pilot builder sees it. Each invoice is to the customer on its frozen copy
 * (never main's practice placeholder recipient), and nothing is marked as delivered, because the app sends nothing.
 */
export function pilotInvoiceList(jobId: string, listed: Listed, frozen: ReadonlyMap<string, PilotInvoiceDocument>): PracticeInvoiceResponse {
  const to = (id: string) => { const document = frozen.get(id); return document ? { name: document.billTo.name, email: document.billTo.email } : undefined; };
  return { version: 1, environment: "synthetic_demo", jobId, pilot: true,
    invoices: listed.invoices.map(invoice => {
      const billTo = to(invoice.id);
      return { ...invoice, recipient: billTo?.email ?? "", delivery: "not_sent" as const, copy: frozen.has(invoice.id), ...(billTo ? { billTo } : {}) };
    }),
    ...(listed.stageInvoices ? { stageInvoices: listed.stageInvoices.map(stage => {
      const document = frozen.get(stage.id);
      // Outside review: an invoice issued before its copy was kept is still listed, with its money, marked as having no PDF.
      return { ...stage, copy: Boolean(document), ...(document && (document.kind === "deposit" || document.kind === "stage") ? { kind: document.kind, billTo: to(stage.id)! } : {}) };
    }) } : {}) };
}
