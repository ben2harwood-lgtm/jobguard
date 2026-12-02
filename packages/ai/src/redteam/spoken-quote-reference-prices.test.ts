import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob, understoodLabels } from "../context-reader.js";

const source = "00000000-0000-4000-8000-000000000001";
const capture = (text: string) => extractCaptureFixture(source, text, "reference-quote");
const money = (lines: {unitPricePence: {value: number | null}}[]) => lines.map(line => line.unitPricePence.value).filter(price => price !== null);

describe("a comparison price is never another charge", () => {
  const current = "Fit the shower screen for £125.";
  const references = [
    "Another builder quoted £285 to fit the shower screen.",
    "The previous builder quoted: £285 for the roof repair.",
    "The old builder quoted us £285 for the roof repair.",
    "The roofer mentioned £285 all in for a different job.",
    "Last year we charged £285 to fit the shower screen on a different job.",
    "Their old invoice shows £285 for a shower screen repair last winter.",
  ];
  for (const reference of references) for (const text of [reference + " " + current, current + " " + reference]) {
    it(text, async () => {
      const draft = await capture(text);
      expect(money(draft.lines)).toEqual([12500]);
      expect(draft.lines.find(line => line.unitPricePence.value === 12500)?.description.value).toContain("shower screen");
      const job = readSpokenJob(source, text);
      expect(money(job.lines)).not.toContain(28500);
      expect(job.areaPrices).toEqual([]);
      expect(job.wholeJobPrice).toBeNull();
    });
  }
  it("reads the two prices on ordinary current work", async () => {
    expect(money((await capture("Fit the shower screen for £285. Replace the towel rail for £125.")).lines)).toEqual([28500, 12500]);
  });
  it.each(["Another builder quoted £285 all in.", "Last year we charged £285 for the whole job.", "The roofer mentioned £285 all in for a different job."])("keeps the comparison out of an offered total: %s", async reference => {
    const text = current + " " + reference;
    const job = readSpokenJob(source, text);
    expect(job.wholeJobPrice).toBeNull();
    expect(job.areaPrices).toEqual([]);
    expect(money((await capture(text)).lines)).not.toContain(28500);
  });
  it("retains a price-first recap for review with valid source citations", async () => {
    const text = "Fit the shower screen and replace the towel rail. £285 for the towel rail. £125 for the shower screen.";
    const draft = await capture(text);
    expect(draft.lines.map(line => line.description.value)).toEqual(expect.arrayContaining(["Fit the shower screen", "replace the towel rail"]));
    expect(money(draft.lines)).toEqual([]);
    for (const price of ["£125", "£285"]) expect(draft.questions.some(q => q.question.value.includes(price))).toBe(true);
  });
});

describe("spoken room starters and partial phrases", () => {
  it("drafts the six work items from the kitchen and hallway dictation", async () => {
    const text = "Okay. We need to do in the kitchen. We're fitting the worktop, painting the ceiling. Replacing the cabinet handles. Cabinet handles. 7C4. We're fitting the lock in the hallway. We're fitting the flooring and paint the hall";
    const draft = await capture(text);
    const job = readSpokenJob(source, text);
    const labels = understoodLabels(source, text, draft.lines.map(line => ({
      description: line.description.value, start: line.description.provenance.kind === "extracted" ? line.description.provenance.span.start : null,
    })), job);
    expect(draft.lines).toHaveLength(6);
    ["worktop", "painting the ceiling", "cabinet handles", "lock in the hallway", "flooring", "paint the hall"].forEach((action, index) =>
      expect(draft.lines[index]!.description.value).toContain(action));
    expect(labels.map(label => label.room)).toEqual(["Kitchen", "Kitchen", "Kitchen", "Hallway", "Hallway", "Hallway"]);
    expect(money(draft.lines)).toEqual([]);
    expect(draft.questions.some(q => q.question.value.includes("7C4") && !q.question.value.includes("price"))).toBe(true);
    expect(job.questions.some(q => q.text.includes("7C4"))).toBe(true);
  });
  it("retains an identifier attached to named work", async () => {
    const draft = await capture("Fit the kitchen unit marked 3B2.");
    expect(draft.lines.some(line => line.description.value.includes("3B2"))).toBe(true);
  });
  it("retains a second action or the same work in a different room", async () => {
    for (const text of ["Change the cupboard doors. Paint the cupboard doors.", "In the kitchen, change the cupboard doors. In the hallway, change the cupboard doors."]) {
      expect((await capture(text)).lines).toHaveLength(2);
    }
  });
  it("keeps upstairs and downstairs halls distinct", () => {
    const job = readSpokenJob(source, "Upstairs hallway. Paint the walls. Downstairs hall. Fit the door.");
    expect(new Set(job.lines.map(line => line.areaKey)).size).toBe(2);
  });
  it.each([["Hallway", "Hall"], ["Hall", "Hallway"]])("accepts a total under the alternate spelling of %s", (first, other) => {
    const job = readSpokenJob(source, `${first}. Paint the walls. Fit the light. ${other} all in £300.`);
    expect(job.areaPrices.map(price => price.pence)).toEqual([30000]);
  });
  it("keeps a repeated object when it can be a second action", async () => {
    const draft = await capture("Fit the paint cabinet. Then paint cabinet. Replace the flooring.");
    expect(draft.lines.map(line => line.description.value.toLowerCase())).toContain("paint cabinet");
  });
  it("keeps a detached code out of a single recognised work item", async () => {
    for (const text of ["3B2. Replace the winch.", "Replace the winch. 3B2."]) {
      const draft = await capture(text);
      expect(draft.lines.map(line => line.description.value)).toEqual(["Replace the winch"]);
      expect(draft.questions.some(q => q.question.value.includes("3B2") && !q.question.value.includes("price"))).toBe(true);
    }
  });
  it("withholds conflicting totals spoken using both room names", () => {
    const job = readSpokenJob(source, "Hallway. Paint the walls. Hallway all in £300. Hall all in £450.");
    expect(job.areaPrices).toEqual([]);
  });
});
