import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { DEMO_TENANT_ID } from "@jobguard/db";
import { CaptureApplication } from "./capture.application.js";

// SQ-29: the confirm endpoint enforces the review screen's Q137 rule. A pre-filled bare amount the builder answered
// "no" to cannot be confirmed through the API while its £ figure stays on the row; nothing is dispatched. The block is tied
// to the captured row the question was asked about (desktop Codex review 7635972984).
const id = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const ask = "You said “six hundred” with no pounds. Is that £600 for “Fit the vanity unit”?";
const review = (answer: string, unitPricePence: number | null = 60000, disposition = "answered") => ({ version: "proposal_review_v1", reviewId: id(1), proposalId: id(2), jobId: id(3), revision: 2,
  lines: [{ id: id(101), scopeItemId: id(201), origin: "proposal", description: "Fit the vanity unit", room: "Bathroom", category: "Work", quantity: "1", unit: "item",
    unitPricePence, disposition: "accepted", dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: null }],
  questions: [{ id: id(301), question: ask, blocking: disposition === "answered", disposition, answer: disposition === "answered" ? answer : null }] });
const captured = { lines: [{ scope_item_id: id(201), proposed_data: { description: { value: "Fit the vanity unit" }, unitPricePence: { value: 60000 } } }] };
function app(saved: ReturnType<typeof review>) {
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
describe("SQ-29 server confirm keeps the bare-amount block", () => {
  it("refuses REVIEW_INCOMPLETE after a no while the £600 stays, without dispatching", async () => {
    const { capture, dispatch } = app(review("No, it's 600 mm"));
    await expect(capture.confirm(id(3), command())).rejects.toMatchObject({ code: "REVIEW_INCOMPLETE" });
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("refuses a bare amount carried to the quote, and a correction that says another figure", async () => {
    for (const saved of [review("", 60000, "carry_to_quote"), review("Correct it to £450")]) {
      const { capture, dispatch } = app(saved);
      await expect(capture.confirm(id(3), command())).rejects.toMatchObject({ code: "REVIEW_INCOMPLETE" });
      expect(dispatch).not.toHaveBeenCalled();
    }
  });
  // Narrowed after Codex round 5: only the confirm button's exact answer confirms the £600; a typed "yes" does not.
  it("refuses a typed yes while the £600 stays", async () => {
    const { capture, dispatch } = app(review("yes"));
    await expect(capture.confirm(id(3), command())).rejects.toMatchObject({ code: "REVIEW_INCOMPLETE" });
    expect(dispatch).not.toHaveBeenCalled();
  });
  it.each([["Yes, £600 is right", 60000], ["no", 45000], ["no", null]] as const)("confirms after %s with the price at %s", async (answer, price) => {
    const { capture, dispatch } = app(review(answer, price));
    await expect(capture.confirm(id(3), command())).resolves.toMatchObject({ status: "quoting" });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});

it("SQ-33 server refuses the typed button label, then accepts just the corrected duplicate", async () => {
  const saved = review("Yes, £600 is right");
  saved.questions[0] = Object.assign(saved.questions[0]!, { id: id(201), scopeItemId: id(201), bareAmountConfirmed: false });
  saved.lines.push({ ...saved.lines[0]!, id: id(102), scopeItemId: id(202), room: "Ensuite" });
  const { capture, dispatch } = app(saved);
  Object.assign(capture, { captureRepo: { readByJob: async () => ({
    lines: [captured.lines[0], { ...captured.lines[0], scope_item_id: id(202) }],
  }) } });
  await expect(capture.confirm(id(3), command())).rejects.toMatchObject({ code: "REVIEW_INCOMPLETE" });
  expect(dispatch).not.toHaveBeenCalled();
  saved.lines[0]!.unitPricePence = 45000;
  await expect(capture.confirm(id(3), command())).resolves.toMatchObject({ status: "quoting" });
  expect(dispatch).toHaveBeenCalledTimes(1);
});
