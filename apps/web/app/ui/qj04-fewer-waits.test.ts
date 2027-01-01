import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { startQuoteReads } from "./quote-editor";
import { announceSwap, changedListener } from "../(designed)/jobs/[id]/work/afternoon-check";
import { JOB_SAVED_EVENT } from "./job-page-fetch";
import { PLAN_SAVED_EVENT } from "../(designed)/jobs/[id]/work/work-plan";

const jobId = "00000000-0000-4000-8000-000000000001";
const deferred = () => {
  let resolve!: (value: Response) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<Response>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

// QJ-04 (20 Dec): fewer waits on the job page.
describe("QJ-04: the quote editor starts its four reads together", () => {
  it("asks for quote, activation, delivery and acceptance before any of them answers", async () => {
    const asked: string[] = [];
    const answers = new Map<string, ReturnType<typeof deferred>>();
    const reads = startQuoteReads(jobId, (path, init) => {
      expect(init).toEqual({ cache: "no-store" });
      asked.push(path); const answer = deferred(); answers.set(path, answer); return answer.promise;
    });
    // All four are in flight at once: nothing has answered yet.
    expect(asked).toEqual(["quotes", "quotes/activation", "quotes/delivery", "quotes/acceptance"].map(path => `/api/jobs/${jobId}/${path}`));
    // They answer out of order; each read still gets its own answer.
    const reply = (path: string, status: number) => answers.get(`/api/jobs/${jobId}/${path}`)!.resolve(new Response(null, { status }));
    reply("quotes/acceptance", 204); reply("quotes/delivery", 202); reply("quotes", 200); reply("quotes/activation", 201);
    expect((await reads.quoteRead).status).toBe(200);
    expect((await reads.activationRead).status).toBe(201);
    expect((await reads.deliveryRead).status).toBe(202);
    expect((await reads.acceptanceRead).status).toBe(204);
  });

  it("a read the editor never awaits can fail without an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const note = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", note);
    try {
      const answers: ReturnType<typeof deferred>[] = [];
      startQuoteReads(jobId, () => { const answer = deferred(); answers.push(answer); return answer.promise; });
      // The quote read fails, so the editor stops before awaiting delivery and acceptance, which fail too.
      for (const answer of answers) answer.reject(new TypeError("network down"));
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally { process.off("unhandledRejection", note); }
  });

  it("the editor awaits the reads in the old order, under its latest-load guard", async () => {
    const editor = await readFile("app/ui/quote-editor.tsx", "utf8");
    const load = editor.slice(editor.indexOf("async function loadQuote()"), editor.indexOf("void loadQuote();"));
    expect(load).toContain("startQuoteReads(jobId)");
    expect(load.match(/fetch\(/gu)).toBeNull();
    const order = ["await quoteRead", "await activationRead", "await deliveryRead", "await acceptanceRead"].map(text => load.indexOf(text));
    expect(order.every(index => index > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe("QJ-04: a swap reads the Tomorrow check once", () => {
  const page = () => {
    const target = new EventTarget(), own = { current: false };
    let reads = 0;
    const changed = changedListener(jobId, own, () => { reads += 1; });
    for (const name of [PLAN_SAVED_EVENT, JOB_SAVED_EVENT, "job-lifecycle-changed"]) target.addEventListener(name, changed);
    return { target, own, reads: () => reads };
  };

  it("the card's own swap announcement is heard by others but not by the card", () => {
    const { target, own, reads } = page();
    const heard: string[] = [];
    for (const name of [PLAN_SAVED_EVENT, JOB_SAVED_EVENT]) target.addEventListener(name, () => heard.push(name));
    announceSwap(jobId, own, target);
    expect(heard).toEqual([PLAN_SAVED_EVENT, JOB_SAVED_EVENT]);
    expect(reads()).toBe(0);
    expect(own.current).toBe(false);
  });

  it("a change from elsewhere on the page still re-reads the check, for this job only", () => {
    const { target, own, reads } = page();
    announceSwap(jobId, own, target);
    target.dispatchEvent(new CustomEvent(PLAN_SAVED_EVENT, { detail: { jobId } }));
    target.dispatchEvent(new CustomEvent("job-lifecycle-changed", { detail: jobId }));
    target.dispatchEvent(new CustomEvent(JOB_SAVED_EVENT, { detail: { jobId: "00000000-0000-4000-8000-000000000002" } }));
    expect(reads()).toBe(2);
  });

  it("swap itself re-reads once after announcing", async () => {
    const card = await readFile("app/(designed)/jobs/[id]/work/afternoon-check.tsx", "utf8");
    const swap = card.slice(card.indexOf("async function swap("), card.indexOf("if (!view && !problem && !planFirst)"));
    expect(swap).toContain("announceSwap(jobId, announcing);");
    expect(swap.match(/refresh\(\)/gu)).toHaveLength(1);
    expect(card).toContain("const changed = changedListener(jobId, announcing, refresh);");
  });
});
