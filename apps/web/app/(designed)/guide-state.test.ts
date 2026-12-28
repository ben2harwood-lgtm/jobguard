// CW-22 guided first job: the five steps' pages, how the guide follows the screens' own buttons, what counts as done,
// and that the sample note reads as four priced lines with the reader as it is (the reader itself is not changed).
import { afterEach, describe, expect, it, vi } from "vitest";
import { extractCaptureFixture } from "@jobguard/ai";
import { GUIDE_STEPS, NO_GUIDE, SAMPLE_CUSTOMER, SAMPLE_EXTRA, SAMPLE_NOTE, SAMPLE_SITE, addSampleParties, deadlineSignal, followedStep, guideScope, onStepPage, readGuide, stepDone, stepPath, writeGuide, type Guide } from "./guide-state";
import { customerV1, siteV1 } from "@jobguard/core";
import { practicePence } from "./practice-job-screens";
import { withoutPractice } from "./home-screens";

const JOB = "10000000-0000-4000-8000-000000000001";
const guide = (step: number, extra: Guide["extra"] = null): Guide => ({ active: true, step, jobId: JOB, offered: true, extra });
const stored = new Map<string, string>();
const storage = () => {
  vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) });
  vi.stubGlobal("window", { dispatchEvent: vi.fn() });
};
afterEach(() => { vi.unstubAllGlobals(); stored.clear(); });

describe("steps", () => {
  it("has five steps, each with one line of help and no time total", () => {
    expect(GUIDE_STEPS.map(step => step.title)).toEqual(["Hear a job note", "Check the prices", "See the quote", "Add an extra", "See the final account"]);
    for (const step of GUIDE_STEPS) expect(step.help).not.toMatch(/\d+\s*(?:min|minute|second)/iu);
  });

  it("steps 1 to 3 are the real screens; 4 and 5 are the practice screens", () => {
    expect([1, 2, 3, 4, 5].map(step => stepPath(step, JOB))).toEqual(["/jobs/new?practice=1", `/jobs/${JOB}/review`, `/jobs/${JOB}/work`, "/practice-job/extra", "/practice-job/final-account"]);
    expect(stepPath(3, null)).toBe("/jobs/new?practice=1");
    expect(onStepPage(1, null, "/jobs/new")).toBe(true);
    expect(onStepPage(3, JOB, `/jobs/${JOB}/review`)).toBe(false);
  });

  it("follows the screen's own button to the next step's page, never backwards, never past the last", () => {
    expect(followedStep(guide(1), `/jobs/${JOB}/review`)).toBe(2);
    expect(followedStep(guide(2), `/jobs/${JOB}/work`)).toBe(3);
    expect(followedStep(guide(2), `/jobs/${JOB}/review`)).toBeNull();
    expect(followedStep(guide(3), `/jobs/${JOB}/review`)).toBeNull();
    expect(followedStep(guide(5), "/today")).toBeNull();
    expect(followedStep({ ...guide(2), active: false }, `/jobs/${JOB}/work`)).toBeNull();
    expect(followedStep({ ...guide(1), jobId: null }, `/jobs/${JOB}/review`)).toBeNull();
  });
});

describe("done checks", () => {
  const serve = (body: unknown, ok = true) => vi.stubGlobal("fetch", vi.fn(async () => ({ ok, json: async () => body })));
  it("step 2 is done once the list is confirmed (the job is no longer a draft)", async () => {
    serve({ status: "draft" });
    expect(await stepDone(guide(2))).toBe(false);
    serve({ status: "quoting" });
    expect(await stepDone(guide(2))).toBe(true);
    serve({ status: "quoting" }, false);
    expect(await stepDone(guide(2))).toBe(false);
  });
  it("step 3 is done once the quote has been previewed", async () => {
    serve(null);
    expect(await stepDone(guide(3))).toBe(false);
    serve({ status: "previewed" });
    expect(await stepDone(guide(3))).toBe(true);
  });
  it("step 4 is done once the sample extra is added; a failed read is never done", async () => {
    expect(await stepDone(guide(4))).toBe(false);
    expect(await stepDone(guide(4, { description: "Fit a shelf", pence: 4_000 }))).toBe(true);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await stepDone(guide(2))).toBe(false);
    expect(await stepDone({ ...guide(2), jobId: null })).toBe(false);
  });
});

describe("stored guide", () => {
  const firm = (tenantId: string, pageSession?: string) => ({ tenantId, session: pageSession ? { pageSession } : {} });
  it("is scoped to the firm and its signed-in session, and has no scope without a verified session", () => {
    expect(guideScope(firm("tenant-1", "session-a"))).toBe("tenant-1:session-a");
    expect(guideScope(firm("tenant-1"))).toBeNull();
    expect(guideScope(null)).toBeNull();
  });
  it("reads back what was written under the same scope only, and an older guide without an extra", () => {
    storage();
    const a = guideScope(firm("tenant-1", "session-a")), b = guideScope(firm("tenant-1", "session-b"));
    writeGuide(a, guide(4, { description: "Fit a shelf", pence: 4_000 }));
    expect(readGuide(a)).toEqual(guide(4, { description: "Fit a shelf", pence: 4_000 }));
    // Two practice firms on one backing tenant, in one browser: neither sees nor overwrites the other's guide.
    expect(readGuide(b)).toEqual(NO_GUIDE);
    writeGuide(b, guide(2));
    expect(readGuide(a)).toEqual(guide(4, { description: "Fit a shelf", pence: 4_000 }));
    // The old tenant-only key is never read back.
    stored.set("cw22.guide.v1:tenant-1", JSON.stringify(guide(3)));
    expect(readGuide(guideScope(firm("tenant-1", "session-c")))).toEqual(NO_GUIDE);
    stored.set("cw22.guide.v2:tenant-1:session-d", JSON.stringify({ active: true, step: 2, jobId: JOB, offered: true }));
    expect(readGuide("tenant-1:session-d")).toEqual(guide(2));
    stored.set("cw22.guide.v2:tenant-1:session-e", "{not json");
    expect(readGuide("tenant-1:session-e")).toEqual(NO_GUIDE);
  });
  it("without a scope, reads nothing and writes nothing", () => {
    storage();
    writeGuide(null, guide(4, { description: "Fit a shelf", pence: 4_000 }));
    expect(stored.size).toBe(0);
    expect(readGuide(null)).toEqual(NO_GUIDE);
  });
});

describe("sample job", () => {
  it("the sample note reads as four lines, each with its said price, and names no person", async () => {
    const proposal = await extractCaptureFixture("10000000-0000-4000-8000-000000000002", SAMPLE_NOTE, "cw22-sample-note");
    expect(proposal.lines.map(line => [line.description.value, line.unitPricePence.value])).toEqual([
      ["Fit a new toilet and basin", 65_000], ["Tile the shower wall", 48_000], ["Fit a heated towel rail", 18_000], ["Paint the walls and ceiling", 30_000],
    ]);
    expect(SAMPLE_NOTE).not.toMatch(/\b(?:Mrs?|Ms|Miss)\b/u);
  });

  it("the sample customer and site are valid, and the email can never reach a real inbox", () => {
    expect(customerV1.safeParse(SAMPLE_CUSTOMER).success).toBe(true);
    expect(siteV1.safeParse(SAMPLE_SITE).success).toBe(true);
    expect(SAMPLE_CUSTOMER.email.endsWith(".invalid")).toBe(true);
  });

  it("adds the sample customer only to a job with none, through the job's own parties route", async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const reply = (current: unknown) => vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      calls.push([path, init]);
      return { ok: true, json: async () => ({ jobRevision: 3, current }) };
    }));
    reply({ bindingId: "kept" });
    expect(await addSampleParties(JOB)).toBe(true);
    expect(calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET"]);
    calls.length = 0;
    reply(null);
    expect(await addSampleParties(JOB)).toBe(true);
    expect(calls[1]![0]).toBe(`/api/jobs/${JOB}/parties`);
    const sent = JSON.parse(String(calls[1]![1]!.body));
    expect(sent).toMatchObject({ action: "save_form", expectedJobRevision: 3, expectedBindingId: null, customer: SAMPLE_CUSTOMER, site: SAMPLE_SITE, correct: false });
  });

  it("the sample extra's price is typed in pounds; nothing else counts", () => {
    expect(practicePence((SAMPLE_EXTRA.pence / 100).toFixed(2))).toBe(SAMPLE_EXTRA.pence);
    expect(practicePence("95")).toBe(9_500);
    expect(practicePence("£95.5")).toBe(9_550);
    for (const bad of ["", "0", "-5", "9.999", "ninety", "1e3"]) expect(practicePence(bad)).toBeNull();
  });

  it("the practice job is left out of the firm's figures", () => {
    const job = (id: string, practice: boolean) => ({ id, practice }) as Parameters<typeof withoutPractice>[0] extends (infer T)[] | null ? T : never;
    expect(withoutPractice([job("a", false), job("b", true)])?.map(value => value.id)).toEqual(["a"]);
    expect(withoutPractice(null)).toBeNull();
  });
});

describe("read deadline", () => {
  it("aborts after the time limit or with its parent, without AbortSignal.any or AbortSignal.timeout (Safari before 17.4)", () => {
    vi.useFakeTimers();
    const missing = () => { throw new TypeError("AbortSignal.any is not a function"); };
    const any = vi.spyOn(AbortSignal, "any").mockImplementation(missing), timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(missing);
    try {
      const timed = deadlineSignal(new AbortController().signal, 10_000);
      vi.advanceTimersByTime(9_999);
      expect(timed.signal.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(timed.signal.aborted).toBe(true);
      const parent = new AbortController(), child = deadlineSignal(parent.signal, 10_000);
      parent.abort();
      expect(child.signal.aborted).toBe(true);
      const answered = deadlineSignal(new AbortController().signal, 10_000);
      answered.clear();
      vi.advanceTimersByTime(20_000);
      expect(answered.signal.aborted).toBe(false);
      const early = new AbortController();
      early.abort();
      expect(deadlineSignal(early.signal, 10_000).signal.aborted).toBe(true);
      expect(any).not.toHaveBeenCalled();
      expect(timeout).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); vi.restoreAllMocks(); }
  });
});
