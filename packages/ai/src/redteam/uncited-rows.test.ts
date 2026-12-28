import { describe, expect, it } from "vitest";
import { jobRecordProposalV1, type JobRecordProposal } from "@jobguard/core";
import { extractCaptureFixture } from "../capture.js";
import { withoutUncitedRows } from "../uncited-rows.js";

// A row whose price starts its own clause had an empty description citation, so the capture gateway refused the whole
// draft ("Citation is outside source bounds", a 500 on capture). Found on 3 of the 15,825 stress notes and 2 review shapes.
const sourceId = "00000000-0000-4000-8000-000000000001";
const crashed: [string, string][] = [
  ["Porch roof. Replace the lead flashing, £320. Re-tile the pitched section, £780. Fit a new gutter and downpipe, £165. £1,265 total for the porch.", "£1,265"],
  ["Hang five internal doors at eighty five each. The shelves in the alcove, they don't want them doing, that would have been a hundred and twenty. New skirting in the hall, two hundred and ten pounds. So six hundred and thirty five pounds total.", "six hundred and thirty five pounds"],
  ["Fit twelve oak stair treads at forty eight pounds a tread, new handrail two hundred and sixty pounds, and the survey visit they've already paid me sixty for, so that's not on here. So eight hundred and thirty six pounds total.", "eight hundred and thirty six pounds"],
  ["Tile the floor. So 20 square metres at £85 per square metre.", "£85"],
  ["Fit doors. Three. £100 each.", "£100"],
];

describe("a price that starts its own clause never crashes capture", () => {
  it.each(crashed)("%s", async (text, said) => {
    const proposal = await extractCaptureFixture(sourceId, text, "uncited");
    for (const line of proposal.lines) {
      expect(line.description.value.trim()).not.toBe("");
      const span = line.description.provenance.kind === "extracted" ? line.description.provenance.span : null;
      if (span) expect(span.end).toBeGreaterThan(span.start);
    }
    expect(proposal.questions.map(item => item.question.value).join(" ")).toContain(`“${said}”`);
  });
  it("keeps one open row of the whole note if every row was uncited", () => {
    const span = (start: number, end: number) => ({ kind: "extracted" as const, span: { sourceId, sourceVersion: 1, start, end } });
    const text = "£100 each.";
    const proposal = { title: { value: "Job", provenance: { kind: "defaulted", note: "x" } }, materials: [], questions: [],
      lines: [{ description: { value: "", provenance: span(0, 0) }, quantity: { value: "1", provenance: { kind: "defaulted", note: "x" } },
        unit: { value: "item", provenance: { kind: "defaulted", note: "x" } }, unitPricePence: { value: 10000, provenance: span(0, 4) } }] } as unknown as JobRecordProposal;
    const fixed = withoutUncitedRows(text, proposal);
    expect(fixed.lines).toHaveLength(1);
    expect(fixed.lines[0]!.description.value).toBe(text);
    expect(fixed.lines[0]!.unitPricePence.value).toBeNull();
    expect(fixed.questions.map(item => item.question.value)).toEqual(["You said “£100” (source characters 1-4). Which work is this price for? Confirm it before quoting."]);
    expect(jobRecordProposalV1.safeParse(fixed).success).toBe(true);
  });
  it("leaves a draft with no uncited rows exactly as it was", async () => {
    const text = "Fit six doors at £50 each. Paint the hall, £200.";
    const proposal = await extractCaptureFixture(sourceId, text, "uncited");
    expect(withoutUncitedRows(text, proposal)).toBe(proposal);
  });
});
