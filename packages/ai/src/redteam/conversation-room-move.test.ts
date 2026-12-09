import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob, understoodLabels } from "../context-reader.js";

const sourceId = "00000000-0000-4000-8000-000000000001";
describe("a builder moves to a different room after pricing an item", () => {
  it.each([
    ["In the hall fit the rail for £80, then upstairs in the bathroom fit the handle for £90.", "Hall", "Bathroom", 8000, 9000],
    ["In the hall fit the rail for £80 then downstairs in the kitchen replace the tap for £130", "Hall", "Kitchen", 8000, 13000],
    ["In the kitchen fit the mixer tap for £185, then upstairs in the bathroom reseal the shower for £120.", "Kitchen", "Bathroom", 18500, 12000],
  ] as const)("keeps each amount with its own room in %s", async (text, firstRoom, secondRoom, firstPrice, secondPrice) => {
    const proposal = await extractCaptureFixture(sourceId, text, "room-move");
    const context = readSpokenJob(sourceId, text);
    for (const lines of [proposal.lines, context.lines]) {
      expect(lines.map(line => line.unitPricePence.value)).toEqual([firstPrice, secondPrice]);
      const labels = understoodLabels(sourceId, text, lines.map(line => ({ description: line.description.value,
        start: line.description.provenance.kind === "extracted" ? line.description.provenance.span.start : null })), context);
      expect(labels.map(label => label.room)).toEqual([firstRoom, secondRoom]);
    }
  });
  it("leaves withdrawn work unpriced in the destination room", async () => {
    const text = "In the kitchen fit the tap for £80, then upstairs in the bathroom don’t replace the door for £300.";
    const proposal = await extractCaptureFixture(sourceId, text, "room-move-cancelled");
    const context = readSpokenJob(sourceId, text);
    for (const lines of [proposal.lines, context.lines]) {
      expect(lines.map(line => line.unitPricePence.value).filter(p => p !== null)).toEqual([8000]);
      const tap = lines.find(line => line.unitPricePence.value === 8000)!;
      const labels = understoodLabels(sourceId, text, [{ description: tap.description.value,
        start: tap.description.provenance.kind === "extracted" ? tap.description.provenance.span.start : null }], context);
      expect(labels[0]!.room).toBe("Kitchen");
    }
  });
});
