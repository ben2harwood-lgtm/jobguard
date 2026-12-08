import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";

const id = "00000000-0000-4000-8000-000000000001";
const capture = (text: string) => extractCaptureFixture(id, text, "direct-offer");

describe("a builder offers the whole named scope for one fixed price", () => {
  const offers = [
    ["I'll replace the skirting boards for sixty quid.", "replace the skirting boards", "sixty quid", 6000],
    ["I can repair the damaged skirting board for £147.50.", "repair the damaged skirting board", "£147.50", 14750],
    ["I’ll put up the curtain pole and make good the old holes for £85.", "put up the curtain pole and make good the old holes", "£85", 8500],
    ["I can reseal the bath and sort that cracked bit of grout for £125.", "reseal the bath and sort that cracked bit of grout", "£125", 12500],
    ["I’ll supply and fit the new kitchen sink for £275, all in.", "supply and fit the new kitchen sink", "£275", 27500],
    ["We will supply and install the new radiator for £300 all in.", "supply and install the new radiator", "£300", 30000],
    ["Just to confirm, the new outside socket is £140 fitted.", "the new outside socket", "£140", 14000],
    ["To confirm, the outside light is sixty pounds fitted.", "the outside light", "sixty pounds", 6000],
    ["We will repair the extractor for eighty pounds.", "repair the extractor", "eighty pounds", 8000],
    ["The cellar steps have a split tread. Replace that tread and make good, £135.", "Replace that tread and make good", "£135", 13500],
    ["i can fit the garden gate for £140", "fit the garden gate", "£140", 14000],
    ["I'll fit a tap for £147.50.", "fit a tap", "£147.50", 14750],
    ["I can sort the kitchen tap and the stiff stopcock for £195. We did your mum’s for £150, mind, but that was ages ago.", "sort the kitchen tap and the stiff stopcock", "£195", 19500],
  ] as const;
  it.each(offers)("preserves both source citations in %s", async (text, words, amount, pence) => {
    const proposal = await capture(text);
    const job = readSpokenJob(id, text);
    for (const lines of [proposal.lines, job.lines]) {
      expect(lines).toHaveLength(1);
      const line = lines[0]!;
      expect(line.description.value).toBe(words);
      expect(line.unitPricePence.value).toBe(pence);
      for (const [provenance, expected] of [[line.description.provenance, words], [line.unitPricePence.provenance, amount]] as const) {
        expect(provenance.kind).toBe("extracted");
        if (provenance.kind === "extracted") expect(text.slice(provenance.span.start, provenance.span.end)).toBe(expected);
      }
    }
    expect(proposal.lines[0]!.quantity.value).toBe("1");
    expect(job.wholeJobPrice).toBeNull();
    expect(job.areaPrices).toEqual([]);
    if (text.includes("ages ago")) {
      expect(proposal.questions.some(q => q.question.value.includes("£150") && q.question.value.includes("earlier work"))).toBe(true);
      expect(job.questions.some(q => q.text.includes("£150") && q.text.includes("earlier work"))).toBe(true);
    }
  });

  it.each([
    "I can reseal the bath and sort the grout for £125 including VAT.",
    "I can fit a garden gate for roughly £140.",
    "I can fit a garden gate if the post is sound for £140.",
    "I can reseal the bath and sort the grout for £125 per hour.",
    "I can’t fit the garden gate for £140.",
    "I’ll supply and fit the new kitchen sink for £275, all in including VAT.",
    "I’ll supply and fit the new kitchen sink for about £275 all in.",
    "Just to confirm, the new outside socket is about £140 fitted.",
    "Just to confirm, the new outside socket is £140 fitted including VAT.",
    "Just to confirm, the supplier’s quote is £140 fitted.",
    "Just to confirm, the new outside socket is £140 fitted per unit.",
    "Just to confirm, the new outside sockets are £140 fitted.",
    "I can fit the basin the plumber supplied for £230.",
    "I can fit the bath purchased for £200.",
    "I can install the cabinet bought for £190.",
    "I'll replace the skirting boards advertised online for £105.",
    "I'll replace the skirting boards the supplier sells for £105.",
    "I'll replace the skirting boards Phil sources for £105.",
    "I'll replace the skirting boards individually for £105.",
    "I'll replace the skirting boards if the wall is sound for £105.",
  ])("withholds a conditional, gross, per-hour or withdrawn charge: %s", async text => {
    const proposal = await capture(text);
    const job = readSpokenJob(id, text);
    expect(proposal.lines.every(line => line.unitPricePence.value === null)).toBe(true);
    expect(job.lines.every(line => line.unitPricePence.value === null)).toBe(true);
    expect(job.wholeJobPrice).toBeNull();
    expect(job.areaPrices).toEqual([]);
  });

  it.each([
    "To confirm, the provisional socket is £140 fitted.",
    "To confirm, the provisional-socket is £140 fitted.",
    "Just to confirm, the outside socket to be confirmed is £140 fitted.",
    "The supplier still needs to confirm, the new outside socket is £140 fitted.",
    "To confirm, the new outside socket is £140 fitted pending approval.",
    "To confirm, the customer says the outside socket is £140 fitted.",
  ])("asks about the fitted figure when confirmation or ownership is unresolved: %s", async text => {
    const draft = await capture(text), job = readSpokenJob(id, text);
    for (const lines of [draft.lines, job.lines]) expect(lines.every(line => line.unitPricePence.value === null)).toBe(true);
    expect(job.areaPrices).toEqual([]);
    expect(job.wholeJobPrice).toBeNull();
    expect(draft.questions.some(q => q.question.value.includes("£140"))).toBe(true);
    expect(job.questions.some(q => q.text.includes("£140"))).toBe(true);
  });

  const qualified = [
    "fit the tap the supplier sells for £95",
    "fit the basin advertised online for £95",
    "fit the lock as an estimate for £95",
    "fit the gate at a guess for £95",
    "reseal the baths individually for £95",
    "fit the tap listed in store for £95",
    "fit the basin the merchant retails at £95",
    "replace the lock as a rough guide for £95",
    "reseal the windows separately for £95",
  ];
  for (const lead of ["I can ", ""]) it.each(qualified)(lead + "%s", async words => {
    const text = lead + words + ".";
    const proposal = await capture(text), job = readSpokenJob(id, text);
    for (const lines of [proposal.lines, job.lines]) expect(lines.every(l => l.unitPricePence.value === null)).toBe(true);
    expect(job.areaPrices).toEqual([]);
    expect(job.wholeJobPrice).toBeNull();
    expect(proposal.questions.some(q => q.question.value.includes("£95"))).toBe(true);
    expect(job.questions.some(q => q.text.includes("£95"))).toBe(true);
  });
  it.each(["I can fit the tap Phil sources for £95.", "I can fit the basin which the shop stocks for £95.", "I can fit the tap Phil sources for £95 all in."])("asks about an unfamiliar supplier phrase: %s", async text => {
    const draft = await capture(text), job = readSpokenJob(id, text);
    expect(draft.lines.every(l => l.unitPricePence.value === null)).toBe(true);
    expect(job.lines.every(l => l.unitPricePence.value === null)).toBe(true);
    expect(draft.questions.some(q => q.question.value.includes("£95"))).toBe(true);
    expect(job.questions.some(q => q.text.includes("£95"))).toBe(true);
    expect(job.areaPrices).toEqual([]);
    expect(job.wholeJobPrice).toBeNull();
  });

  it("keeps two prices when making good has its own price", async () => {
    const text = "Replace the tread for £95 and make good, £40.";
    const proposal = await capture(text);
    expect(proposal.lines.map(line => line.unitPricePence.value)).toEqual([9500, 4000]);
    expect(readSpokenJob(id, text).lines.map(line => line.unitPricePence.value)).toEqual([9500, 4000]);
  });

  it("retains separate current instructions", async () => {
    const text = "I can fit the gate for £140. Replace the latch for £65.";
    const draft = await capture(text);
    expect(draft.lines.some(line => line.description.value.includes("latch") && line.unitPricePence.value === 6500)).toBe(true);
  });
});
