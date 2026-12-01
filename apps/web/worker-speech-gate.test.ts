import { expect, it } from "vitest";
// @ts-expect-error plain ES module without types, bundled by wrangler
import { SPEECH_MAX_BYTES, speechUploadRefusal } from "./worker-speech-gate.mjs";

const post = (headers: Record<string, string>, path = "/api/speech/transcribe") => new Request(`https://x.example${path}`, { method: "POST", headers });

it("refuses a speech upload without a declared length or over the cap, before anything reads the body", async () => {
  const unsized = new Request("https://x.example/api/speech/transcribe", { method: "POST", body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(10)); c.close(); } }), duplex: "half" } as RequestInit);
  for (const [request, status, code] of [
    [unsized, 411, "LENGTH_REQUIRED"],
    [post({ "content-length": "abc" }), 411, "LENGTH_REQUIRED"],
    [post({ "content-length": String(SPEECH_MAX_BYTES + 1) }), 413, "CLIP_TOO_LARGE"],
  ] as const) {
    const answer = speechUploadRefusal(request) as Response;
    expect(answer.status).toBe(status);
    expect(await answer.json()).toEqual({ code, fallback: true });
    expect(request.bodyUsed).toBe(false);
  }
});

it("passes everything else through unchanged", () => {
  expect(speechUploadRefusal(post({ "content-length": String(SPEECH_MAX_BYTES) }))).toBeNull();
  expect(speechUploadRefusal(new Request("https://x.example/api/speech/transcribe"))).toBeNull();
  expect(speechUploadRefusal(post({}, "/api/jobs/capture"))).toBeNull();
});

it("refuses other methods at the speech path before anything reads the body", () => {
  for (const method of ["PUT", "PATCH", "DELETE"]) {
    const request = new Request("https://x.example/api/speech/transcribe", { method, body: "x".repeat(10) });
    expect((speechUploadRefusal(request) as Response).status).toBe(405);
    expect(request.bodyUsed).toBe(false);
  }
  expect(speechUploadRefusal(new Request("https://x.example/api/speech/transcribe", { method: "HEAD" }))).toBeNull();
});
