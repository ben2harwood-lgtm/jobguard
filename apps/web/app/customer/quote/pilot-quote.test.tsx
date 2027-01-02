import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PilotCustomerQuote, { EXPIRED, pilotLinkEnded, pilotQuoteRooms, pilotQuoteTotals } from "./pilot-quote";

// The hook harness from extra-approvals/approvals.test.tsx: persistent hook slots, effects run by hand.
const hooks = vi.hoisted(() => ({
  cursor: 0, cells: [] as unknown[], effects: [] as (() => void)[],
  useState(initial: unknown) {
    const index = hooks.cursor++;
    if (!(index in hooks.cells)) hooks.cells[index] = initial;
    return [hooks.cells[index], (value: unknown) => { hooks.cells[index] = value; }];
  },
  useRef(initial: unknown) {
    const index = hooks.cursor++;
    return hooks.cells[index] ??= { current: initial };
  },
  useEffect(effect: () => void) {
    const index = hooks.cursor++;
    if (!(index in hooks.cells)) { hooks.cells[index] = true; hooks.effects.push(effect); }
  },
}));
vi.mock("react", async original => ({ ...await original<typeof React>(), ...hooks }));
vi.mock("./pilot-quote.module.css", () => ({ default: new Proxy({}, { get: (_t, key) => String(key) }) }));
beforeEach(() => {
  hooks.cursor = 0; hooks.cells = []; hooks.effects = [];
  vi.stubGlobal("React", React);
  vi.stubGlobal("window", { location: { search: "?job=fictional-job" } });
});
afterEach(() => vi.unstubAllGlobals());

const kitText = "You have the right to cancel this contract within 14 days without giving any reason.\nTo exercise the right to cancel, you must inform us.";
const document = {
  schemaVersion: "quote-document.v1", documentVersion: 2, reference: "Q-0005", quoteRevisionId: "8f0b2a5c-1d3e-4f6a-9b7c-0d1e2f3a4b5c", currency: "GBP",
  issuer: { name: "Bramble Builders", address: ["1 Yard Lane"], email: "office@bramble.example.com" },
  customer: { name: "Sam Pilotcustomer", address: ["2 Home Road"], email: "sam@example.com" },
  jobParties: { site: { unit: null, addressLines: ["2 Home Road"], town: "Leeds", postcode: "LS1 1AA" }, payingParty: { name: "Sam Pilotcustomer" } },
  lines: [{ scopeItemId: "a", description: "Strip out kitchen", quantity: "1", unit: "job", netPence: 40000 }, { scopeItemId: "b", description: "Tile floor", quantity: "12", unit: "m²", netPence: 60000 }],
  exclusions: ["Skip hire: arranged by you"], qualifications: ["Subject to clear site access"],
  subtotalPence: 100000, discountPence: 0, netPence: 100000, taxPence: 20000, totalPence: 120000,
  cancellationKit: { text: kitText },
};
const view = (over: Record<string, unknown> = {}) => ({ jobId: "fictional-job", jobRevision: 3, status: "quoting", quote: { id: "d1", revision: 2, hash: "f".repeat(64), document }, pilot: { jobTitle: "Kitchen refit", acceptedAt: null }, ...over });
const ok = (body: unknown) => ({ ok: true, json: async () => body });
type Node = React.ReactElement<{ children?: React.ReactNode; disabled?: boolean; onClick?: () => void }>;
function buttons(tree: React.ReactNode): Node[] {
  if (Array.isArray(tree)) return tree.flatMap(buttons);
  if (!React.isValidElement<Node["props"]>(tree)) return [];
  return tree.type === "button" ? [tree] : buttons(tree.props.children);
}
const render = () => { hooks.cursor = 0; return PilotCustomerQuote(); };
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
async function mount() { render(); hooks.effects.splice(0).forEach(effect => effect()); await settle(); return render(); }

it("puts the firm first, then the job, each line with its price and one total including VAT", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ok(view())));
  const html = renderToStaticMarkup(await mount());
  expect(html.indexOf("Bramble Builders")).toBeLessThan(html.indexOf("Kitchen refit"));
  expect(html).toContain("2 Home Road, Leeds, LS1 1AA");
  expect(html).toContain("Strip out kitchen"); expect(html).toContain("£400.00"); expect(html).toContain("£600.00");
  expect(html).toMatch(/<dt>Job subtotal before VAT<\/dt><dd>£1,000.00<\/dd><\/div><div[^>]*><dt>VAT<\/dt>/u);
  expect(html).toContain("Total including VAT"); expect(html).toContain("£1,200.00");
  expect(html).not.toContain("Subtotal"); expect(html).not.toContain("Discount");
  expect(html).toContain("What this price includes and doesn&#x27;t");
  expect(html).not.toMatch(/Qualifications|Synthetic|practice|sign-in|sign in|d1|8f0b2a5c/iu);
  expect(buttons(render()).map(button => button.props.children)).toEqual(["Accept this quote"]);
});

it("keeps the cancellation text word for word under Your right to cancel", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ok(view())));
  const html = renderToStaticMarkup(await mount());
  expect(html).toContain("Your right to cancel");
  for (const row of kitText.split("\n")) expect(html).toContain(row);
  expect(html).not.toContain("Domestic cancellation-notice kit");
});

it("shows the accepted date and what happens next once accepted", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ok(view({ status: "accepted", pilot: { jobTitle: "Kitchen refit", acceptedAt: "2026-12-19T10:00:00Z" } }))));
  const html = renderToStaticMarkup(await mount());
  expect(html).toContain("You accepted this quote on 19 December 2026.");
  expect(html).toContain("Bramble Builders will be in touch about a start date.");
  expect(buttons(render())).toHaveLength(0);
});

it("accepts the exact quote once and then shows the accepted state", async () => {
  const sent: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, options: RequestInit) => { if (url.endsWith("quote-accept")) { sent.push(JSON.parse(options.body as string)); return ok({}); } return ok(view()); }));
  vi.stubGlobal("crypto", { randomUUID: () => "11111111-2222-4333-8444-555555555555" });
  buttons(await mount())[0]!.props.onClick!();
  expect(sent).toEqual([]);
  expect(renderToStaticMarkup(render())).toContain("Accept this quote from Bramble Builders for £1,200.00?");
  const [back, confirm] = buttons(render());
  expect([back!.props.children, confirm!.props.children]).toEqual(["Go back", "Confirm and accept"]);
  back!.props.onClick!();
  expect(buttons(render()).map(button => button.props.children)).toEqual(["Accept this quote"]);
  expect(sent).toEqual([]);
  buttons(render())[0]!.props.onClick!();
  const submit = buttons(render()).at(-1)!.props.onClick!;
  submit(); submit(); await settle();
  expect(sent).toEqual([expect.objectContaining({ version: "customer-quote-acceptance.v1", jobId: "fictional-job", expectedJobRevision: 3, target: { kind: "quote", id: "d1", revision: 2, hash: "f".repeat(64) } })]);
  // The stale re-read still says quoting, so it shows the acceptance with no date (outside review A9.4).
  expect(renderToStaticMarkup(render())).toContain("You accepted this quote.");
});

it("says the link has expired when the quote can't be read", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 401, json: async () => ({}) })));
  expect(renderToStaticMarkup(await mount())).toContain(EXPIRED);
});

it("shows the discounted net before VAT and omits the net row without VAT", () => {
  expect(pilotQuoteTotals({ ...document, discountPence: 5000, netPence: 95000, taxPence: 19000, totalPence: 114000 })).toEqual([
    { label: "Subtotal", value: "£1,000.00" }, { label: "Discount", value: "−£50.00" },
    { label: "Job subtotal before VAT", value: "£950.00" }, { label: "VAT", value: "£190.00" },
    { label: "Total including VAT", value: "£1,140.00", total: true }]);
  expect(pilotQuoteTotals({ ...document, taxPence: 0, totalPence: 100000 })).toEqual([
    { label: "Total (no VAT charged)", value: "£1,000.00", total: true }]);
  expect(pilotQuoteTotals({ subtotalPence: 100000, discountPence: 5000, netPence: 95000, taxPence: 0, totalPence: 95000 })).toEqual([
    { label: "Subtotal", value: "£1,000.00" }, { label: "Discount", value: "−£50.00" }, { label: "Total (no VAT charged)", value: "£950.00", total: true }]);
});

it("gives a room shown as one total no line prices", () => {
  const rooms = pilotQuoteRooms({ ...document, lines: document.lines.map(({ netPence: _n, ...line }) => line), sections: [{ name: "Kitchen", mode: "room_total", scopeItemIds: ["a", "b"], totalPence: 100000 }] } as never);
  expect(rooms).toEqual([{ name: "Kitchen", total: "£1,000.00", lines: [expect.not.objectContaining({ price: expect.anything() }), expect.not.objectContaining({ price: expect.anything() })] }]);
});

it("outside review P2: after accepting, the date shown is the one the server stored, not the phone's clock", async () => {
  let accepted = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.endsWith("quote-accept")) { accepted = true; return ok({}); }
    return ok(accepted ? view({ status: "accepted", pilot: { jobTitle: "Kitchen refit", acceptedAt: "2026-12-19T10:00:00Z" } }) : view());
  }));
  vi.stubGlobal("crypto", { randomUUID: () => "11111111-2222-4333-8444-555555555555" });
  buttons(await mount())[0]!.props.onClick!();
  buttons(render()).at(-1)!.props.onClick!(); await settle(); await settle();
  expect(renderToStaticMarkup(render())).toContain("19 December 2026");
});

it("outside review P2: a server outage is not called an expired link", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
  const html = renderToStaticMarkup(await mount());
  expect(html).not.toContain(EXPIRED);
  expect(html).toContain("We couldn’t load your quote just now");
});

it("outside review A9.4: if the re-read after accepting fails, it says accepted with no invented date", async () => {
  let accepted = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.endsWith("quote-accept")) { accepted = true; return ok({}); }
    if (accepted) return { ok: false, status: 503, json: async () => ({}) };
    return ok(view());
  }));
  vi.stubGlobal("crypto", { randomUUID: () => "11111111-2222-4333-8444-555555555555" });
  buttons(await mount())[0]!.props.onClick!();
  buttons(render()).at(-1)!.props.onClick!(); await settle(); await settle();
  const html = renderToStaticMarkup(render());
  expect(html).toContain("You accepted this quote.");
  expect(html).not.toMatch(/accepted this quote on/u);
});

it("outside review A9.5: a timeout or too-many-tries answer can be retried; other refusals end the link", () => {
  expect([408, 429, 500, 503].map(pilotLinkEnded)).toEqual([false, false, false, false]);
  expect([400, 401, 403, 404, 409, 410].map(pilotLinkEnded)).toEqual([true, true, true, true, true, true]);
});
