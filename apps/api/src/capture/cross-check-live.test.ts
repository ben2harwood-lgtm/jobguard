import { afterEach, describe, expect, it } from "vitest";
import { extractCaptureFixture } from "@jobguard/ai";
import { DEMO_TENANT_ID } from "@jobguard/db";
import { anthropicCrossCheckModel, crossCheckCapture } from "./cross-check-live.js";

const ID = "6f1f0c38-4f6e-4e4f-9d6b-3d7a1d0c2b10";
const note = "Kitchen: fit new sink £180. Tile splashback £240.";
const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; });

const reply = (answer: unknown, status = 200, stop = "end_turn") => async () => new Response(JSON.stringify({ stop_reason: stop, content: [{ type: "text", text: JSON.stringify(answer) }] }), { status });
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
    expect(await crossCheckCapture(p, note, DEMO_TENANT_ID, transport)).toBe(p);
    process.env.JOBGUARD_SQ_XCHK = "on";
    delete process.env.JOBGUARD_SQ_XCHK_KEY;
    expect(await crossCheckCapture(p, note, DEMO_TENANT_ID, transport)).toBe(p);
    expect(calls).toBe(0);
  });

  it("refuses a tenant other than practice, and outside synthetic_demo", async () => {
    const p = await extractCaptureFixture(ID, note, "x");
    on();
    let calls = 0;
    const transport = async () => { calls++; return reply(opensRowZero)(); };
    expect(await crossCheckCapture(p, note, "22222222-2222-4222-8222-222222222222", transport)).toBe(p);
    process.env.JOBGUARD_ENV = "production";
    expect(await crossCheckCapture(p, note, DEMO_TENANT_ID, transport)).toBe(p);
    expect(calls).toBe(0);
  });

  it("opens a row when switched on for practice, and keeps the reader's result on any HTTP or shape failure", async () => {
    const p = await extractCaptureFixture(ID, note, "x");
    on();
    const opened = await crossCheckCapture(p, note, DEMO_TENANT_ID, reply(opensRowZero));
    expect(opened.lines[0]!.unitPricePence.value).toBeNull();
    for (const bad of [reply(opensRowZero, 529), reply(opensRowZero, 200, "max_tokens"), async () => new Response("not json"), async () => { throw new Error("network"); }]) {
      expect(await crossCheckCapture(p, note, DEMO_TENANT_ID, bad)).toBe(p);
    }
  });

  it("sends only the note and the rows' words, to the Anthropic messages API", async () => {
    let url = "";
    let body = "";
    const model = anthropicCrossCheckModel("k", async (u, init) => { url = u; body = String(init.body); return reply({ version: "sq_xchk_answer_v1", rows: [] })(); });
    await model({ system: "s", user: "u" }, new AbortController().signal);
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(JSON.parse(body)).toEqual({ model: "claude-sonnet-5-5", max_tokens: 2000, system: "s", messages: [{ role: "user", content: "u" }] });
  });
});
