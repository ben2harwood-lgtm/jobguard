import { afterEach, describe, expect, it } from "vitest";
import { extractCaptureFixture } from "@jobguard/ai";
import { DEMO_TENANT_ID } from "@jobguard/db";
import { aiReadCapture, aiReadDailyCapMicroUsd, aiReadUsageCostMicroUsd, aiReadWorstCostMicroUsd, anthropicAiReadModel } from "./ai-read-live.js";
import type { SpendLedger } from "./cross-check-live.js";

const ID = "6f1f0c38-4f6e-4e4f-9d6b-3d7a1d0c2b10";
const note = "Kitchen: fit new sink £180. Tile splashback about £240.";
const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; });

const reply = (answer: unknown, status = 200, stop = "end_turn") => async () =>
  new Response(JSON.stringify({ stop_reason: stop, usage: { input_tokens: 1000, output_tokens: 300 }, content: [{ type: "text", text: `Here: ${JSON.stringify(answer)}` }] }), { status });
function memoryLedger() {
  const book = { reserved: 0, spent: 0, calls: [] as [string, number, number][] };
  const ledger: SpendLedger = {
    async reserve(worst, cap) { if (book.reserved + book.spent + worst > cap) return null; book.reserved += worst; return "2026-12-13"; },
    async settle(day, worst, actual) { book.reserved = Math.max(0, book.reserved - worst); book.spent += actual; book.calls.push([day, worst, actual]); },
  };
  return { book, ledger: () => ledger };
}
const good = { version: "sq_airead_answer_v1", whole_job: null, lines: [
  { work: "sink", work_words: "fit new sink", price_words: "£180", pence: 18000, per_unit: false, quantity_words: null, quantity: null, unit: null, open_reason: null },
  // The model wrongly calls the hedged price firm; the code opens it anyway.
  { work: "splashback", work_words: "Tile splashback", price_words: "£240", pence: 24000, per_unit: false, quantity_words: null, quantity: null, unit: null, open_reason: null },
] };
function on() {
  process.env.JOBGUARD_SQ_AIREAD = "on";
  process.env.JOBGUARD_SQ_AIREAD_KEY = "test-key-not-real";
  process.env.JOBGUARD_ENV = "synthetic_demo";
}

describe("SQ-AIREAD live wiring", () => {
  it("does nothing, and makes no call, unless switched on with a key, in practice, for the practice tenant", async () => {
    const p = await extractCaptureFixture(ID, note, "x");
    let calls = 0;
    const transport = async () => { calls++; return reply(good)(); };
    process.env.JOBGUARD_ENV = "synthetic_demo";
    process.env.JOBGUARD_SQ_AIREAD_KEY = "k";
    delete process.env.JOBGUARD_SQ_AIREAD;
    expect(await aiReadCapture(p, ID, note, DEMO_TENANT_ID, memoryLedger().ledger, undefined, transport)).toEqual({ proposal: p, read: false });
    on(); delete process.env.JOBGUARD_SQ_AIREAD_KEY;
    expect((await aiReadCapture(p, ID, note, DEMO_TENANT_ID, memoryLedger().ledger, undefined, transport)).read).toBe(false);
    on();
    expect((await aiReadCapture(p, ID, note, "22222222-2222-4222-8222-222222222222", memoryLedger().ledger, undefined, transport)).read).toBe(false);
    process.env.JOBGUARD_ENV = "production";
    expect((await aiReadCapture(p, ID, note, DEMO_TENANT_ID, memoryLedger().ledger, undefined, transport)).read).toBe(false);
    expect(calls).toBe(0);
  });

  it("reads when on, keeps only checked prices, and books the real cost", async () => {
    const p = await extractCaptureFixture(ID, note, "x");
    on();
    const m = memoryLedger();
    const out = await aiReadCapture(p, ID, note, DEMO_TENANT_ID, m.ledger, undefined, reply(good));
    expect(out.read).toBe(true);
    expect(out.proposal.lines.map(l => l.unitPricePence.value)).toEqual([18000, null]);
    expect(m.book.calls.at(-1)![2]).toBe(Math.ceil(1000 * 0.1 + 300 * 0.5));
    expect(m.book.reserved).toBe(0);
  });

  it("passes unsure words through, so a price the recogniser was unsure of is opened", async () => {
    const p = await extractCaptureFixture(ID, note, "x");
    on();
    const at = note.indexOf("£180");
    const out = await aiReadCapture(p, ID, note, DEMO_TENANT_ID, memoryLedger().ledger, { unsure: [{ start: at, end: at + 4 }] }, reply(good));
    expect(out.read).toBe(true);
    expect(out.proposal.lines[0]!.unitPricePence.value).toBeNull();
  });

  it("keeps the rules reader's proposal on any HTTP, stop or shape failure", async () => {
    const p = await extractCaptureFixture(ID, note, "x");
    on();
    const m = memoryLedger();
    for (const bad of [reply(good, 529), reply(good, 200, "max_tokens"), async () => new Response("not json"), async () => { throw new Error("network"); }, reply({ version: "wrong" })]) {
      expect(await aiReadCapture(p, ID, note, DEMO_TENANT_ID, m.ledger, undefined, bad)).toEqual({ proposal: p, read: false });
    }
    expect(m.book.reserved).toBe(0);
  });

  it("sends only the note to Haiku 5.5 with thinking off", async () => {
    let url = "", body = "";
    const model = anthropicAiReadModel("k", async (u, init) => { url = u; body = String(init.body); return reply(good)(); });
    await model.call({ system: "s", user: "u" }, new AbortController().signal);
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(JSON.parse(body)).toEqual({ model: "claude-haiku-5-5", max_tokens: 8000, thinking: { type: "disabled" }, output_config: { effort: "low" }, system: "s", messages: [{ role: "user", content: "u" }] });
  });

  it("prices the worst case above any real bill, and the cap stops calls", async () => {
    expect(aiReadWorstCostMicroUsd({ system: "s".repeat(1000), user: "u".repeat(2000) })).toBe(Math.ceil((3200 * 0.1 + 8000 * 0.5)));
    expect(aiReadWorstCostMicroUsd({ system: "", user: "u".repeat(200_000) })).toBe(Math.ceil((200_200 * 0.1 + 4000) * 5));
    expect(aiReadUsageCostMicroUsd({ input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 8 })).toBe(Math.ceil((10 + 10) * 0.1 + 2));
    expect(aiReadUsageCostMicroUsd({ input_tokens: 10 })).toBeNull();
    expect(aiReadDailyCapMicroUsd(undefined)).toBe(200_000);
    expect(aiReadDailyCapMicroUsd("x")).toBe(0);
    const p = await extractCaptureFixture(ID, note, "x");
    on();
    process.env.JOBGUARD_SQ_AIREAD_DAILY_CAP_PENCE = "0";
    let calls = 0;
    const out = await aiReadCapture(p, ID, note, DEMO_TENANT_ID, memoryLedger().ledger, undefined, async () => { calls++; return reply(good)(); });
    expect(out.read).toBe(false);
    expect(calls).toBe(0);
  });
});
