import { describe, expect, it, vi } from "vitest";
import { CaptureApplication } from "./capture.application.js";

// RT-FIX-19 round 7 (desktop review 7303375800 P2): a structured capture saved by an older parser, whose title amount
// was asked about, replays with that question and never with a whole-job total today's reader would add.
function app(storedWholeJob: boolean) {
  const text = "JOB: Kitchen refit £300\nITEM: Fit units | £300";
  const span = { kind: "extracted", span: { sourceId: "c", sourceVersion: 1, start: 30, end: 39 } };
  const capture = new CaptureApplication({} as never);
  Object.assign(capture as object, {
    access: { job: async () => ({ context: { tenantId: "t" } }) },
    reviewRepo: { read: async () => null },
    captureRepo: { readByJob: vi.fn(async () => ({
      id: "p", capture_id: "c", content_text: text, source_kind: "text", acquisition_metadata: null, audio_byte_length: 0, status: "draft",
      proposal: { title: { value: "Kitchen refit £300" }, questions: [{ question: { value: "You said “£300” (source characters 19-22). Which work is this price for? Confirm it before quoting." } }],
        ...(storedWholeJob ? { wholeJobPrice: { pence: 30000 } } : {}) },
      lines: [{ id: "l", scope_item_id: "s", proposed_data: { description: { value: "Fit units", provenance: span }, quantity: { value: "1" }, unit: { value: "item" }, unitPricePence: { value: 30000 } } }],
    })) },
  });
  return capture;
}
describe("RT-FIX-19 round 7 replay of a structured title", () => {
  it("an older capture that asked about the title amount replays with no whole-job total", async () => {
    const view = await app(false).view("job");
    expect(view.proposal.wholeJobPrice).toBeNull();
    expect(view.proposal.questions.map(q => q.question.value).join(" ")).toMatch(/£300/u);
  });
  it("a capture that stored the total keeps today's reading", async () => {
    const view = await app(true).view("job");
    expect(view.proposal.wholeJobPrice?.pence).toBe(30000);
  });
});
