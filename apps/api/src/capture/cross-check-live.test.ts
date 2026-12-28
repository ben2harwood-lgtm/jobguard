import { afterEach, describe, expect, it } from "vitest";
import { extractCaptureFixture } from "@jobguard/ai";
import { DEMO_TENANT_ID } from "@jobguard/db";
import { anthropicCrossCheckModel, crossCheckCapture, dailyCapMicroUsd, usageCostMicroUsd, worstCostMicroUsd, type SpendLedger } from "./cross-check-live.js";

const ID = "6f1f0c38-4f6e-4e4f-9d6b-3d7a1d0c2b10";
const note = "Kitchen: fit new sink £180. Tile splashback £240.";
const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; });

const reply = (answer: unknown, status = 200, stop = "end_turn") => async () => new Response(JSON.stringify({ stop_reason: stop, usage: { input_tokens: 1000, output_tokens: 100 }, content: [{ type: "text", text: JSON.stringify(answer) }] }), { status });
/** An in-memory stand-in for the 2221 counter, with the same reserve/settle rules. */
function memoryLedger() {
  const book = { reserved: 0, spent: 0, calls: [] as [string, number, number][] };
  const ledger: SpendLedger = {
    async reserve(worst, cap) { if (book.reserved + book.spent + worst > cap) return null; book.reserved += worst; return "2026-12-08"; },
    async settle(day, worst, actual) { book.reserved = Math.max(0, book.reserved - worst); book.spent += actual; book.calls.push([day, worst, actual]); },
  };
  return { book, ledger: () => ledger };
}
const opensRowZero = { version: "sq_xchk_answer_v1", rows: [{ row: 0, heard: { kind: "unclear", words: "£180" } }] };

function on() {
  process.env.JOBGUARD_SQ_XCHK = "on";
  process.env.JOBGUARD_SQ_XCHK_KEY = "test-key-not-real";
  process.env.JOBGUARD_ENV = "synthetic_demo";
}

describe("SQ-XCHK live wiring", () => {
  it("does nothing, and makes no call, unless switched on with a key", async () => {
    const p = await extractCaptureFixture(ID, note, "x");
    let calls = 0;
    const transport = async () => { calls++; return new Response("{}"); };
    delete process.env.JOBGUARD_SQ_XCHK;
    process.env.JOBGUARD_SQ_XCHK_KEY = "test-key-not-real";
    process.env.JOBGUARD_ENV = "synthetic_demo";
    expect(await crossCheckCapture(p, note, DEMO_TENANT_ID, memoryLedger().ledger, transport)).toBe(p);
    process.env.JOBGUARD_SQ_XCHK = "on";
    delete process.env.JOBGUARD_SQ_XCHK_KEY;
    expect(await crossCheckCapture(p, note, DEMO_TENANT_ID, memoryLedger().ledger, transport)).toBe(p);
    expect(calls).toBe(0);
  });

  it("refuses a tenant other than practice, and outside synthetic_demo", async () => {
    const p = await extractCaptureFixture(ID, note, "x");
    on();
    let calls = 0;
    const transport = async () => { calls++; return reply(opensRowZero)(); };
    expect(await crossCheckCapture(p, note, "22222222-2222-4222-8222-222222222222", memoryLedger().ledger, transport)).toBe(p);
    process.env.JOBGUARD_ENV = "production";
    expect(await crossCheckCapture(p, note, DEMO_TENANT_ID, memoryLedger().ledger, transport)).toBe(p);
    expect(calls).toBe(0);
  });

  it("opens a row when switched on for practice, and keeps the reader's result on any HTTP or shape failure", async () => {
    const p = await extractCaptureFixture(ID, note, "x");
    on();
    const m = memoryLedger();
    const opened = await crossCheckCapture(p, note, DEMO_TENANT_ID, m.ledger, reply(opensRowZero));
    expect(opened.lines[0]!.unitPricePence.value).toBeNull();
    expect(m.book.calls.at(-1)![2]).toBe(1000 * 2 + 100 * 10);
    for (const bad of [reply(opensRowZero, 529), reply(opensRowZero, 200, "max_tokens"), async () => new Response("not json"), async () => { throw new Error("network"); }]) {
      expect(await crossCheckCapture(p, note, DEMO_TENANT_ID, m.ledger, bad)).toBe(p);
    }
    expect(m.book.reserved).toBe(0);
  });

  it("sends only the note and the rows' words, to the Anthropic messages API", async () => {
    let url = "";
    let body = "";
    const model = anthropicCrossCheckModel("k", async (u, init) => { url = u; body = String(init.body); return reply({ version: "sq_xchk_answer_v1", rows: [] })(); });
    await model.call({ system: "s", user: "u" }, new AbortController().signal);
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(JSON.parse(body)).toEqual({ model: "claude-sonnet-5-5", max_tokens: 4000, thinking: { type: "between_tools" }, output_config: { effort: "low" }, system: "s", messages: [{ role: "user", content: "u" }] });
  });

  it("holds the cap as a ceiling: a long note books its worst case, and the cap stops further calls", async () => {
    const long = `${note} ${"Paint the hall walls and ceiling. ".repeat(1500)}`;
    const p = await extractCaptureFixture(ID, note, "x");
    on();
    let calls = 0;
    const transport = async () => { calls++; return reply({ version: "sq_xchk_answer_v1", rows: [] })(); };
    // About 51k bytes in: a worst case near 14p. A 10p cap can never book it, so no call is made.
    process.env.JOBGUARD_SQ_XCHK_DAILY_CAP_PENCE = "10";
    const small = memoryLedger();
    await crossCheckCapture(p, long, DEMO_TENANT_ID, small.ledger, transport);
    expect(calls).toBe(0);
    // A 20p cap books one worst case at a time and settles each at its real cost (0.3p here).
    process.env.JOBGUARD_SQ_XCHK_DAILY_CAP_PENCE = "20";
    const m = memoryLedger();
    for (let i = 0; i < 5; i++) await crossCheckCapture(p, long, DEMO_TENANT_ID, m.ledger, transport);
    expect(calls).toBe(5);
    expect(m.book.spent).toBe(5 * 3_000);
    expect(m.book.calls.every(([, worst]) => worst > 140_000)).toBe(true);
    // Two at once can't both book: the second sees the first's worst case held.
    const both = memoryLedger();
    await Promise.all([crossCheckCapture(p, long, DEMO_TENANT_ID, both.ledger, transport), crossCheckCapture(p, long, DEMO_TENANT_ID, both.ledger, transport)]);
    expect(calls).toBe(6);
  });

  it("prices the worst case above any real bill and reads usage", () => {
    const prompt = { system: "s".repeat(1000), user: "£".repeat(10_000) };
    // 1,000 + 20,000 bytes + 200 framing at 2 micro-dollars, plus 4,000 output tokens at 10.
    expect(worstCostMicroUsd(prompt)).toBe((1000 + 20_000 + 200) * 2 + 40_000);
    expect(usageCostMicroUsd({ input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 4 })).toBe(20 + 10 + 30);
    expect(usageCostMicroUsd({ input_tokens: 10 })).toBeNull();
    expect(usageCostMicroUsd({ input_tokens: -1, output_tokens: 1 })).toBeNull();
    expect(dailyCapMicroUsd(undefined)).toBe(500_000);
    expect(dailyCapMicroUsd("nope")).toBe(0);
  });
});
