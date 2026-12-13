import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PINNED_CAPTURE_MODEL, SQ_AIREAD_PROMPT_VERSION } from "@jobguard/ai";
import { CAPTURE_PROMPT_VERSION } from "@jobguard/core";
import { DEMO_TENANT_ID } from "@jobguard/db";

vi.mock("@jobguard/db", async importOriginal => ({
  ...(await importOriginal<typeof import("@jobguard/db")>()),
  AiSpendLedger: class { async reserve() { return "2026-12-13"; } async settle() {} },
}));
const { CaptureApplication } = await import("./capture.application.js");

// SQ-AIREAD review P2-5 (desktop Codex, c6bba3a7): a capture read by the model is stored under the model and prompt
// that made it; a fallback keeps the rules reader's; a retry finds either.
const note = "Fit sink £180.";
const good = { version: "sq_airead_answer_v1", whole_job: null, lines: [{ work: "sink", work_words: "Fit sink", price_words: "£180", pence: 18000, per_unit: false, quantity_words: null, quantity: null, unit: null, open_reason: null }] };
const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; vi.unstubAllGlobals(); });
function app(found: (request: { model: string }) => unknown = () => null) {
  const capture = new CaptureApplication({} as never);
  const persist = vi.fn(async () => ({ job_id: "job" }));
  const findExactRetry = vi.fn(async (_c: unknown, request: { model: string }) => found(request));
  Object.assign(capture as object, { access: { session: async () => ({ digest: "d", context: { tenantId: DEMO_TENANT_ID } }) }, captureRepo: { findExactRetry, persist } });
  vi.spyOn(capture, "view").mockImplementation(async jobId => ({ jobId }) as never);
  return { capture, persist, findExactRetry };
}
const body = () => ({ contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: randomUUID(), source: { kind: "text", text: note }, fixtureId: "x" });
function on(reply: () => Promise<Response>) {
  Object.assign(process.env, { JOBGUARD_SQ_AIREAD: "on", JOBGUARD_SQ_AIREAD_KEY: "test-key-not-real", JOBGUARD_ENV: "synthetic_demo" });
  vi.stubGlobal("fetch", vi.fn(reply));
}
const ok = async () => new Response(JSON.stringify({ stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 }, content: [{ type: "text", text: JSON.stringify(good) }] }));

describe("SQ-AIREAD stored provenance", () => {
  it("stores an AI reading under the Haiku model and the SQ-AIREAD prompt", async () => {
    on(ok);
    const { capture, persist } = app();
    await capture.capture(body());
    expect(persist).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ model: "claude-haiku-5-5", promptVersion: SQ_AIREAD_PROMPT_VERSION }));
  });
  it("stores a fallback under the rules reader", async () => {
    on(async () => new Response("{}", { status: 529 }));
    const { capture, persist } = app();
    await capture.capture(body());
    expect(persist).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ model: PINNED_CAPTURE_MODEL, promptVersion: CAPTURE_PROMPT_VERSION }));
  });
  it("replays a stored AI reading on retry without another model call", async () => {
    on(ok);
    const { capture, persist } = app(request => request.model === "claude-haiku-5-5" ? { job_id: "job-ai" } : null);
    await expect(capture.capture(body())).resolves.toEqual({ jobId: "job-ai" });
    expect(persist).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("replays a stored AI reading after the switch is turned off", async () => {
    delete process.env.JOBGUARD_SQ_AIREAD; delete process.env.JOBGUARD_SQ_AIREAD_KEY;
    const { capture, persist } = app(request => request.model === "claude-haiku-5-5" ? { job_id: "job-ai" } : null);
    await expect(capture.capture(body())).resolves.toEqual({ jobId: "job-ai" });
    expect(persist).not.toHaveBeenCalled();
  });
  it("recovers an AI record committed by an overlapping retry, with the switch off", async () => {
    delete process.env.JOBGUARD_SQ_AIREAD;
    const capture = new CaptureApplication({} as never);
    let calls = 0;
    // First lookup pair misses; the AI record is committed before this caller's save.
    const findExactRetry = vi.fn(async (_c: unknown, request: { model: string }) => (++calls > 2 && request.model === "claude-haiku-5-5" ? { job_id: "job-ai" } : null));
    const persist = vi.fn(async () => { throw Object.assign(new Error("reused"), { code: "CAPTURE_ID_REUSED" }); });
    Object.assign(capture as object, { access: { session: async () => ({ digest: "d", context: { tenantId: DEMO_TENANT_ID } }) }, captureRepo: { findExactRetry, persist } });
    vi.spyOn(capture, "view").mockImplementation(async jobId => ({ jobId }) as never);
    await expect(capture.capture(body())).resolves.toEqual({ jobId: "job-ai" });
  });
});
