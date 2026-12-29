import { expect, it, vi } from "vitest";
import { GET } from "./route";

const data = {
  jobId: "11111111-1111-4111-8111-111111111111", notIncluded: [], truncated: ["snag"],
  records: {
    job: [{ title: "Kitchen <script>alert(1)</script>" }],
    quote_document_version: [{ document_version: 1, customer: { name: "Sue & Pat" }, reference: "Q-12" }],
    quote_revision: [{ revision: 1, total_pence: 123456 }],
    variation: [{ description: "Fit shelf", state: "draft" }],
    customer_invoice: [{ invoice_number: "INV-5", issued_on: "2026-12-20", total_pence: 12000 }],
    customer_payment: [{ id: "p", amount_pence: 10005, paid_on: "2026-12-23" }],
    customer_payment_reversal: [{ payment_id: "p" }],
    snag: [{ id: "s", title: "Old snag" }],
    snag_revision: [{ snag_id: "s", revision: 2, title: "Loose hinge" }],
    evidence_object: [{ kind: "original", evidence_type: "site_photo", object_key: "private-key" }],
  },
};
vi.mock("../../../../lib/v2-data-keeping-server", () => ({
  keepingMode: () => true, keepingHeaders: { "Cache-Control": "no-store" },
  builderDataKeeping: () => ({ exportJob: async () => data }),
}));
const download = (query = "") => GET(new Request(`https://example.invalid/api/jobs/${data.jobId}/data-export${query}`),
  { params: Promise.resolve({ id: data.jobId }) });

it("keeps the complete JSON file byte for byte", async () => {
  expect(await (await download()).text()).toBe(JSON.stringify(data, null, 2));
});

it("downloads printable job records with safe text, current snag details and reversed payments marked", async () => {
  const response = await download("?format=summary");
  expect(response.headers.get("content-type")).toContain("text/html");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const html = await response.text();
  for (const section of ["Job", "Customer", "Quote", "Extras", "Invoices", "Payments", "Snags", "Proof"])
    expect(html).toContain(`<h2>${section}</h2>`);
  for (const detail of ["Kitchen &lt;script", "Sue &amp; Pat", "Q-12", "£1,234.56", "Fit shelf", "draft",
    "INV-5", "£120.00", "£100.05", "reversed", "Loose hinge", "site photo", "Some records"])
    expect(html).toContain(detail);
  expect(html).not.toMatch(/<script|private-key|Old snag/u);
});
