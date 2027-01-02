import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { extractCaptureFixture } from "@jobguard/ai";
import { bareAmountConfirmation } from "@jobguard/core";
import { DEMO_TENANT_ID } from "@jobguard/db";
import { CaptureApplication } from "./capture.application.js";

// Codex Z5-5 (#1817): CW-01 pre-fills "Fit new units 1800." as £1,800. The reader's own row and question are taken to the
// confirm endpoint: the save is refused while the price is unconfirmed, and goes through once the confirm button is pressed.
const id = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const sourceId = "00000000-0000-4000-8000-000000000001";

async function readUnits() {
  const proposal = await extractCaptureFixture(sourceId, "Fit new units 1800.", "cw01");
  const priced = proposal.lines.filter(line => line.unitPricePence.value !== null);
  expect(priced.map(line => [line.description.value, line.unitPricePence.value])).toEqual([["Fit new units", 180000]]);
  const asked = proposal.questions.map(q => q.question.value).filter(q => /with no pounds/u.test(q));
  expect(asked).toHaveLength(1);
  return { line: priced[0]!, question: asked[0]! };
}

async function app(answer: { text: string | null; disposition: string; confirmedBy?: "button" }) {
  const { line, question } = await readUnits();
  const pence = line.unitPricePence.value;
  const saved = { version: "proposal_review_v1", reviewId: id(1), proposalId: id(2), jobId: id(3), revision: 2,
    lines: [{ id: id(101), scopeItemId: id(201), origin: "proposal", description: line.description.value, room: "Kitchen", category: "Work", quantity: "1", unit: "item",
      unitPricePence: pence, disposition: "accepted", dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: null }],
    questions: [{ id: id(301), question, blocking: answer.disposition === "answered", disposition: answer.disposition, answer: answer.text,
      ...(answer.confirmedBy ? { confirmedBy: answer.confirmedBy } : {}) }] };
  const captured = { lines: [{ scope_item_id: id(201), proposed_data: { description: { value: line.description.value }, unitPricePence: { value: pence } } }] };
  const capture = new CaptureApplication({} as never);
  const dispatch = vi.fn(async () => ({}));
  Object.assign(capture as object, {
    access: { job: async () => ({ digest: "digest", context: { tenantId: DEMO_TENANT_ID } }) },
    reviewRepo: { read: async () => saved },
    captureRepo: { readByJob: async () => captured },
    dispatcher: { dispatch },
  });
  vi.spyOn(capture, "view").mockImplementation(async jobId => ({ jobId }) as never);
  return { capture, dispatch };
}
const command = () => ({ contractVersion: "proposal_review_confirm_v1", commandId: randomUUID(), expectedRevision: 2 });

describe("CW-01 a pre-filled trailing figure cannot be saved until the builder confirms it", () => {
  it("refuses the save before confirm: left open, carried to the quote, a typed yes, or the button's words typed", async () => {
    for (const answer of [
      { text: null, disposition: "unresolved" },
      { text: null, disposition: "carry_to_quote" },
      { text: "yes", disposition: "answered" },
      { text: bareAmountConfirmation(180000), disposition: "answered" },
    ]) {
      const { capture, dispatch } = await app(answer);
      await expect(capture.confirm(id(3), command())).rejects.toMatchObject({ code: "REVIEW_INCOMPLETE" });
      expect(dispatch).not.toHaveBeenCalled();
    }
  });
  it("saves after the confirm button is pressed", async () => {
    const { capture, dispatch } = await app({ text: bareAmountConfirmation(180000), disposition: "answered", confirmedBy: "button" });
    await expect(capture.confirm(id(3), command())).resolves.toMatchObject({ status: "quoting" });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});
