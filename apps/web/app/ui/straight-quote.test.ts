import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PilotModeProvider } from "./pilot-mode";
Object.assign(globalThis, { React });
import { EMPTY_DETAILS, emailProblem, markStraight, readDetailsNeeded, SAVING_LABELS, saveNeededDetails, STRAIGHT_LABEL, STRAIGHT_TTL_MS, straightAccepts, straightRowKey, takeStraight } from "./straight-quote";

const jobId = "00000000-0000-4000-8000-0000000000a1";
const request = vi.fn<typeof fetch>();
const events: string[] = [];
let store: Map<string, string>;
const full = { name: "Sam Example", email: "sam@example.invalid", address: "1 Test Road", town: "Leeds", postcode: "ls1 1aa" };

beforeEach(() => {
  store = new Map(); events.length = 0; request.mockReset();
  vi.stubGlobal("sessionStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } });
  vi.stubGlobal("window", { dispatchEvent: (event: Event) => { events.push(event.type); return true; } });
  vi.stubGlobal("fetch", request);
});
afterEach(() => vi.unstubAllGlobals());

describe("CW-26 straight-through quote hand-off", () => {
  it("names the one button and counts it as a saving button", () => {
    expect(STRAIGHT_LABEL).toBe("Looks right, show me the quote");
    expect([...SAVING_LABELS]).toEqual(["Save review", "Confirm scope", STRAIGHT_LABEL]);
  });

  it("is read once, so a reload or later visit never runs the chain again", () => {
    markStraight(jobId, "sam@example.invalid", 1000);
    expect(takeStraight(jobId, 2000)).toEqual({ recipient: "sam@example.invalid" });
    expect(takeStraight(jobId, 2000)).toBeNull();
    markStraight(jobId, null, 1000);
    expect(takeStraight(jobId, 1000)).toEqual({ recipient: null });
  });

  it("ignores a stale, future or broken hand-off, and another job's", () => {
    markStraight(jobId, null, 0);
    expect(takeStraight(jobId, STRAIGHT_TTL_MS + 1)).toBeNull();
    expect(store.size).toBe(0);
    markStraight(jobId, null, 5000);
    expect(takeStraight(jobId, 4000)).toBeNull();
    store.set(`cw26.straight.v1:${jobId}`, "{not json");
    expect(takeStraight(jobId)).toBeNull();
    markStraight(jobId, null);
    expect(takeStraight("00000000-0000-4000-8000-0000000000a2")).toBeNull();
  });

  it("never throws when this tab has no storage", () => {
    vi.stubGlobal("sessionStorage", { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => undefined });
    expect(() => markStraight(jobId, null)).not.toThrow();
    expect(takeStraight(jobId)).toBeNull();
  });
});

describe("CW-26 short customer step", () => {
  it("asks for the customer and site when none are saved, only the email when that is missing, and nothing otherwise", async () => {
    request.mockResolvedValueOnce(Response.json({ jobRevision: 1, current: null }));
    expect(await readDetailsNeeded(jobId)).toBe("all");
    request.mockResolvedValueOnce(Response.json({ jobRevision: 1, current: { customer: { name: "Sam" } } }));
    expect(await readDetailsNeeded(jobId)).toBe("email");
    request.mockResolvedValueOnce(Response.json({ jobRevision: 1, current: { customer: { email: "sam@example.invalid" } } }));
    expect(await readDetailsNeeded(jobId)).toBe("none");
    request.mockResolvedValueOnce(new Response("", { status: 500 }));
    expect(await readDetailsNeeded(jobId)).toBe("none");
    request.mockRejectedValueOnce(new Error("offline"));
    expect(await readDetailsNeeded(jobId)).toBe("none");
    expect(request).toHaveBeenCalledWith(`/api/jobs/${jobId}/parties`, { cache: "no-store" });
  });

  it("keeps the practice email rule of the Customer and site form", () => {
    expect(emailProblem(" ")).toBe("Add the customer's email.");
    expect(emailProblem("sam")).toBe("Check the customer's email.");
    expect(emailProblem("sam@example.com")).toBe("Use a made-up email ending .invalid. Nothing is sent from practice.");
    expect(emailProblem(" sam@example.invalid ")).toBeNull();
  });

  it("PILOT-WORDS: in the pilot takes the customer's real address and refuses a made-up .invalid one the send would refuse", () => {
    expect(emailProblem("jones@example.com", true)).toBeNull();
    expect(emailProblem(" Jones@Builder.co.uk ", true)).toBeNull();
    expect(emailProblem("sam@example.invalid", true)).toBe("Enter your customer's real email address. They get an email only when you tap Send.");
    expect(emailProblem("sam@example.INVALID", true)).toBe("Enter your customer's real email address. They get an email only when you tap Send.");
    expect(emailProblem(" ", true)).toBe("Add the customer's email.");
    expect(emailProblem("jones", true)).toBe("Check the customer's email.");
    expect(emailProblem("jones@example.com", false)).toBe("Use a made-up email ending .invalid. Nothing is sent from practice.");
  });

  it("saves nothing when nothing is needed, and only passes the email on when that is all that is missing", async () => {
    expect(await saveNeededDetails(jobId, "none", EMPTY_DETAILS)).toEqual({ ok: true, recipient: null, saved: false });
    expect(await saveNeededDetails(jobId, null, EMPTY_DETAILS)).toEqual({ ok: true, recipient: null, saved: false });
    expect(await saveNeededDetails(jobId, "email", { ...EMPTY_DETAILS, email: " sam@example.invalid " })).toEqual({ ok: true, recipient: "sam@example.invalid", saved: false });
    expect(await saveNeededDetails(jobId, "email", EMPTY_DETAILS)).toEqual({ ok: false, problem: "Add the customer's email." });
    expect(request).not.toHaveBeenCalled();
  });

  it("names every missing field in plain words before saving anything", async () => {
    expect(await saveNeededDetails(jobId, "all", { ...EMPTY_DETAILS, email: "sam@example.invalid" })).toEqual({ ok: false,
      problem: "Add the customer's name, the first line of the site address, the town, the postcode." });
    expect(await saveNeededDetails(jobId, "all", { ...full, email: "sam@example.com" })).toEqual({ ok: false, problem: "Use a made-up email ending .invalid. Nothing is sent from practice." });
    expect(request).not.toHaveBeenCalled();
  });

  it("saves the customer and site through the job's parties route at the job's revision", async () => {
    request.mockResolvedValueOnce(Response.json({ jobRevision: 4, current: null })).mockResolvedValueOnce(Response.json({ ok: true }));
    expect(await saveNeededDetails(jobId, "all", full)).toEqual({ ok: true, recipient: null, saved: true });
    const [url, init] = request.mock.calls[1]!;
    expect(url).toBe(`/api/jobs/${jobId}/parties`);
    expect(init?.method).toBe("POST");
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ version: "job-parties-command.v1", action: "save_form", expectedJobRevision: 4, expectedBindingId: null,
      customer: { version: "customer.v1", name: "Sam Example", type: "person", email: "sam@example.invalid" },
      site: { version: "site.v1", addressLines: ["1 Test Road"], town: "Leeds", postcode: "LS1 1AA" }, correct: false });
    expect(events).toContain("job-parties-saved");
  });

  it("BA1-4: in a real pilot deployment the short step takes a real address through saving and the recipient hand-off", async () => {
    // The mode comes from the deployment's provider, as on the real page: no flag is passed.
    const pilotTree = (pilot: boolean) => React.createElement(PilotModeProvider, { pilot, children: React.createElement("span") });
    renderToStaticMarkup(pilotTree(true));
    try {
      expect(emailProblem(" Jones@Builder.co.uk ")).toBeNull();
      expect(emailProblem("sam@example.invalid")).toBe("Enter your customer's real email address. They get an email only when you tap Send.");
      expect(await saveNeededDetails(jobId, "email", { ...EMPTY_DETAILS, email: " jones@builder.co.uk " })).toEqual({ ok: true, recipient: "jones@builder.co.uk", saved: false });
      request.mockResolvedValueOnce(Response.json({ jobRevision: 4, current: null })).mockResolvedValueOnce(Response.json({ ok: true }));
      expect(await saveNeededDetails(jobId, "all", { ...full, email: "jones@builder.co.uk" })).toEqual({ ok: true, recipient: null, saved: true });
      expect(JSON.parse(String(request.mock.calls[1]![1]?.body)).customer.email).toBe("jones@builder.co.uk");
      expect(await saveNeededDetails(jobId, "all", full)).toEqual({ ok: false, problem: "Enter your customer's real email address. They get an email only when you tap Send." });
    } finally { renderToStaticMarkup(pilotTree(false)); }
    expect(emailProblem("jones@builder.co.uk")).toBe("Use a made-up email ending .invalid. Nothing is sent from practice.");
  });

  it("uses details saved meanwhile instead of saving over them", async () => {
    request.mockResolvedValueOnce(Response.json({ jobRevision: 4, current: { customer: { email: "other@example.invalid" } } }));
    expect(await saveNeededDetails(jobId, "all", full)).toEqual({ ok: true, recipient: null, saved: true });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("stops in plain words on a refused save, a failed check or no connection, and saves nothing else", async () => {
    request.mockResolvedValueOnce(Response.json({ jobRevision: 4, current: null })).mockResolvedValueOnce(new Response("", { status: 409 }));
    expect(await saveNeededDetails(jobId, "all", full)).toEqual({ ok: false, problem: "The customer details were not saved. Check them and press the button again. Nothing else changed." });
    request.mockResolvedValueOnce(new Response("", { status: 500 }));
    expect(await saveNeededDetails(jobId, "all", full)).toEqual({ ok: false, problem: "The customer details could not be checked. Nothing was saved. Try again." });
    request.mockRejectedValueOnce(new Error("offline"));
    expect(await saveNeededDetails(jobId, "all", full)).toEqual({ ok: false, problem: "The customer details could not be saved. Check your connection and press the button again. Nothing else changed." });
    expect(events).toEqual([]);
  });
});

describe("CW-26b the one button also accepts rows still proposed", () => {
  const row = (id: string, description: string, unitPricePence: number | null, disposition = "proposed") => ({ id, description, quantity: "1", unit: "item", unitPricePence, disposition });
  const answered = (question: string) => ({ question, blocking: true, disposition: "answered", answer: "Yes, included" });
  it("accepts every proposed row when all are priced and nothing is open, and leaves the others alone", () => {
    expect(straightAccepts([row("a", "Fit new units", 180000), row("b", "Skip hire", 28000, "accepted"), row("c", "Make good", null, "dismissed")], [answered("Confirm disposal and waste allowance")]))
      .toEqual({ accept: ["a"], open: [], held: [] });
  });
  it("accepts nothing while any question is open, and lists it", () => {
    expect(straightAccepts([row("a", "Fit new units", 180000)], [{ question: "Confirm disposal", blocking: true, disposition: "unresolved", answer: null }, { question: "Typed nothing", blocking: true, disposition: "answered", answer: " " }]))
      .toEqual({ accept: [], open: ["Confirm disposal", "Typed nothing"], held: [] });
  });
  it("never accepts an unpriced row, a provisional sum or an allowance, and accepts nothing else meanwhile", () => {
    expect(straightAccepts([row("a", "Fit new units", 180000), row("b", "Make good", null), row("c", "Provisional sum for electrics", 50000), row("d", "Rip out", 40000)],
      [answered("You said “about 400”. That is an allowance, estimate or range, not a fixed price. Confirm the price for “Rip out”, or keep it as a provisional sum.")]))
      .toEqual({ accept: [], open: [], held: ["Add a price to ‘Make good’, or dismiss it.", "Accept or dismiss ‘Provisional sum for electrics’ yourself: its price is an allowance or estimate.", "Accept or dismiss ‘Rip out’ yourself: its price is an allowance or estimate."] });
  });
  it("still holds an allowance row after the builder renames it, or splits a part from it", () => {
    const allowance = answered("You said “about 400”. That is an allowance, estimate or range, not a fixed price. Confirm the price for “Rip out”, or keep it as a provisional sum.");
    const proposed = [{ scopeItemId: "s-a", description: "Fit new units" }, { scopeItemId: "s-d", description: "Rip out" }];
    const renamed = { ...row("d", "Strip out old kitchen", 40000), scopeItemId: "s-d", parentScopeItemIds: [] };
    expect(straightAccepts([{ ...row("a", "Fit new units", 180000), scopeItemId: "s-a" }, renamed], [allowance], proposed))
      .toEqual({ accept: [], open: [], held: ["Accept or dismiss ‘Strip out old kitchen’ yourself: its price is an allowance or estimate."] });
    const part = { ...row("p", "Strip wall units", 20000), scopeItemId: "s-p", parentScopeItemIds: ["s-d"] };
    expect(straightAccepts([part], [allowance], proposed).held).toEqual(["Accept or dismiss ‘Strip wall units’ yourself: its price is an allowance or estimate."]);
    const parent = { ...row("p", "Strip wall units", 0, "split"), scopeItemId: "s-p", parentScopeItemIds: ["s-d"] };
    const grandchild = { ...row("g", "Take down shelves", 8000), scopeItemId: "s-g", parentScopeItemIds: ["s-p"] };
    expect(straightAccepts([parent, grandchild], [allowance], proposed).held).toEqual(["Accept or dismiss ‘Take down shelves’ yourself: its price is an allowance or estimate."]);
    expect(straightAccepts([{ ...row("a", "Fit units", 180000), scopeItemId: "s-a" }], [allowance], proposed)).toEqual({ accept: ["a"], open: [], held: [] });
  });
  it("keys a row by everything the builder can see, so an edit since drawing changes its key", () => {
    const a = row("a", "Fit new units", 180000);
    expect(straightRowKey(a)).toBe(straightRowKey({ ...a }));
    for (const edit of [{ description: "Fit units" }, { quantity: "2" }, { unit: "m" }, { unitPricePence: 180001 }]) expect(straightRowKey({ ...a, ...edit })).not.toBe(straightRowKey(a));
  });
});
