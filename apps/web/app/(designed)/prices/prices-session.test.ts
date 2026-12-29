import { describe, expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined }), usePathname: () => "/prices", useSearchParams: () => new URLSearchParams() }));
import { call, isSession, SAVE_TIMEOUT_MS } from "./prices-screen";
import { attemptFor, blankDraft, saveProblemText, unconfirmed } from "./prices-form";

// H1 PB-02: the session check's answer is the session alone, with no rates, and the screen accepts exactly that.
describe("H1 PB-02 session check answer", () => {
  it("accepts the small answer and refuses anything without a session", () => {
    expect(isSession({ session: "binding", canEdit: true })).toBe(true);
    expect(isSession({ session: "binding", canEdit: false, rates: [] })).toBe(true);
    for (const answer of [null, {}, { rates: [] }, { session: 1, canEdit: true }, { session: "binding" }]) expect(isSession(answer)).toBe(false);
  });
});

// #1608 desktop Codex P2: a list read, save or import held past the deadline ends as an unconfirmed outcome, never a
// hanging "Saving…", and pressing Save again for the same change sends the same ids, so a late commit is not doubled.
describe("H1 PB-02 deadline", () => {
  it.each([["a list read", undefined], ["a save", { change: 1 }], ["an import", { rows: [] }]])("%s held past 20 seconds is aborted as unknown", async (_name, body) => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      vi.stubGlobal("fetch", vi.fn((_path: string, init: RequestInit) => new Promise((_resolve, reject) => {
        signal = init.signal ?? undefined;
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      })));
      const pending = call("/api/v2-backend/price-book", body, body ? "binding" : undefined, SAVE_TIMEOUT_MS);
      const outcome = pending.then(() => "answered", (error: { code?: string }) => error);
      await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS - 1);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const error = await outcome as { code?: string };
      expect(error).not.toBe("answered");
      expect(unconfirmed(error.code)).toBe(true);
      expect(saveProblemText(error.code)).toContain("could not confirm the save");
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });
  it("headers in time but a body that stalls past 20 seconds is aborted as unknown too", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => {
        const stream = new ReadableStream({ start(controller) { init.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError"))); } });
        return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
      }));
      const outcome = call("/x", { change: 1 }, "binding", SAVE_TIMEOUT_MS).then(() => "answered", (error: { code?: string }) => error);
      await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS);
      const error = await outcome as { code?: string };
      expect(error).not.toBe("answered");
      expect(unconfirmed(error.code)).toBe(true);
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });
  it("an answer in time clears the deadline", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })));
      await expect(call("/x", { change: 1 }, "binding", SAVE_TIMEOUT_MS)).resolves.toEqual({ ok: true });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });
  it("a retry of the same change after an unknown outcome keeps its ids", () => {
    let n = 0; const newId = () => `id-${++n}`;
    const draft = { ...blankDraft, name: "Fictional skirting", unit: "m", price: "12.50" };
    const first = attemptFor(null, draft, false, newId);
    expect(attemptFor(first, { ...draft }, false, newId).ids).toEqual(first.ids);
  });
});
