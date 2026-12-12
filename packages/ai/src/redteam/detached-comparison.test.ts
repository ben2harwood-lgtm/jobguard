import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";

const id = "00000000-0000-4000-8000-000000000001";
const capture = (text: string) => extractCaptureFixture(id, text, "detached-comparison");
const current = "Fit the loft hatch for £125.";
const references = [
  "Another builder quoted £285 to fit the loft hatch.",
  "Last year we charged £285 to fit the loft hatch on a different job.",
  "The customer bought the loft hatch for £285 themselves.",
  "Another firm quoted £125 to fit the loft hatch.",
];

describe("a detached comparison that repeats confirmed work", () => {
  for (const ref of references) for (const text of [ref + " " + current, current + " " + ref]) {
    it(text, async () => {
      const proposal = await capture(text), job = readSpokenJob(id, text);
      for (const rows of [proposal.lines, job.lines]) {
        expect(rows.map(row => row.description.value)).toEqual(["Fit the loft hatch"]);
        expect(rows.map(row => row.unitPricePence.value)).toEqual([12500]);
        const proof = rows[0]!.unitPricePence.provenance;
        expect(proof.kind === "extracted" && proof.span.start).toBe(text.indexOf(current) + current.indexOf("£"));
      }
      expect(proposal.questions.some(q => q.question.value.includes(ref))).toBe(true);
      expect(job.questions.some(q => q.text.includes(ref))).toBe(true);
      expect(job.areaPrices).toEqual([]);
      expect(job.wholeJobPrice).toBeNull();
    });
  }

  it("retains different or mixed work, even when one item name matches", async () => {
    for (const extra of ["Another builder quoted £285 to fit the loft hatch and we still need to paint the landing.",
      "The customer bought the loft hatch for £285 but also needs us to paint the landing.",
      "Another builder quoted £285 to fit the landing light."]) {
      const text = current + " " + extra;
      const proposal = await capture(text);
      expect(proposal.lines.some(row => /landing/iu.test(row.description.value))).toBe(true);
      expect(proposal.lines.map(row => row.unitPricePence.value)).not.toContain(28500);
      expect(proposal.questions.some(q => q.question.value.includes("background only"))).toBe(false);
    }
  });

  it.each(references)("reads a current price before an unpunctuated change of subject: %s", async ref => {
    const text = current.slice(0, -1) + " " + ref.slice(0, -1).toLowerCase();
    const draft = await capture(text), job = readSpokenJob(id, text);
    // XM-3 round 5 narrowing: with no full stop, "we charged" shares the price's sentence, so the price is asked, never kept.
    const pastWord = /we charged/iu.test(text);
    for (const rows of [draft.lines, job.lines]) {
      expect(rows.map(row => row.description.value)).toEqual(["Fit the loft hatch"]);
      expect(rows[0]!.unitPricePence.value).toBe(pastWord ? null : 12500);
      const proof = rows[0]!.unitPricePence.provenance;
      if (!pastWord) expect(proof.kind === "extracted" && proof.span.start).toBe(text.indexOf("£125"));
    }
    if (pastWord) expect(job.questions.some(q => /already done or charged/u.test(q.text) && q.text.includes("“£125”"))).toBe(true);
  });

  it.each([
    ["another builder quoted two hundred pounds to fit the garden tap", "fit the garden tap", "eighty pounds", 8000],
    ["another builder quoted £285 to fit the loft hatch", "fit the loft hatch", "£125", 12500],
    ["another firm quoted £85 to replace a garden tap", "replace a garden tap", "£85", 8500],
    ["last year we charged £285 to fit the loft hatch on a different job", "fit the loft hatch", "£125", 12500],
  ] as const)("keeps the second price on a repeated complete job: %s", async (prior, work, price, pence) => {
    const text = `${prior} ${work} for ${price}`;
    const draft = await capture(text), job = readSpokenJob(id, text);
    // XM-3 round 5 narrowing: "we charged" in the same sentence asks about the price instead of keeping it.
    const pastWord = /we charged/iu.test(prior);
    for (const rows of [draft.lines, job.lines]) {
      expect(rows.map(row => row.description.value.toLowerCase())).toEqual([work]);
      expect(rows[0]!.unitPricePence.value).toBe(pastWord ? null : pence);
      const proof = rows[0]!.unitPricePence.provenance;
      if (!pastWord) expect(proof.kind === "extracted" && proof.span.start).toBe(text.lastIndexOf(price));
      const description = rows[0]!.description.provenance;
      expect(description.kind === "extracted" && description.span.start).toBe(prior.length + 1);
    }
    expect(draft.questions.some(q => q.question.value.includes(prior))).toBe(true);
    expect(job.questions.some(q => q.text.includes(prior))).toBe(true);
    expect(job.areaPrices).toEqual([]);
    expect(job.wholeJobPrice).toBeNull();
  });

  it.each(["fit the loft hatch for £125 plus VAT another builder quoted £285 to fit the loft hatch",
    "fit the loft hatch for £125 another builder quoted £285 to fit the loft hatch and replace the lock",
    "another builder quoted £285 to fit the loft hatch and fit the loft hatch for £125",
    "another builder quoted £285 to fit the loft hatch replace the loft hatch for £125",
    "another builder quoted £285 to fit the loft hatch fit the loft hatch for £125 plus VAT",
    "another builder quoted £285 to fit the loft hatch fit the loft hatch for £125?",
    "another builder quoted 285 to fit the loft hatch fit the loft hatch for 125",
    "another builder quoted £285 to fit the loft hatch fit the loft hatch for £125 actually make that £150",
    "fit the loft hatch for £125 another builder quoted £285 to fit the back gate"])("keeps an ambiguous run-on available for review: %s", async text => {
    const draft = await capture(text), job = readSpokenJob(id, text);
    expect(draft.questions.some(q => q.question.value.includes("background only"))).toBe(false);
    expect(job.questions.some(q => q.text.includes("background only"))).toBe(false);
    for (const rows of [draft.lines, job.lines])
      expect(rows.map(row => row.unitPricePence.value)).not.toContain(28500);
  });

  it("retains both jobs when the second tap is in a different location", async () => {
    const reference = "another builder quoted £200 to fit the garden tap", currentJob = "fit the kitchen tap";
    const text = `${reference} ${currentJob} for eighty pounds`;
    const draft = await capture(text), job = readSpokenJob(id, text);
    for (const rows of [draft.lines, job.lines])
      expect(rows.map(row => [row.description.value, row.unitPricePence.value])).toEqual([[reference, null], [currentJob, 8000]]);
  });

  it("does not use a proposed price asked as a question as proof", async () => {
    const text = "Another builder quoted £285 to fit the loft hatch. Fit the loft hatch for £125?";
    const draft = await capture(text);
    expect(draft.questions.some(q => q.question.value.includes("background only"))).toBe(false);
    expect(draft.lines.some(row => row.description.value.includes("Another builder"))).toBe(true);
  });

  it("keeps a reference by itself open for review", async () => {
    for (const text of references) {
      const draft = await capture(text), job = readSpokenJob(id, text);
      for (const rows of [draft.lines, job.lines]) {
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every(row => row.unitPricePence.value === null)).toBe(true);
      }
      expect(job.wholeJobPrice).toBeNull();
      expect(job.areaPrices).toEqual([]);
    }
  });
});
