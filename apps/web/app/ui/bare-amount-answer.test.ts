import { describe, expect, it } from "vitest";
import { bareAmountAsk, bareAmountConfirmation, confirmsBareAmount, unconfirmedBareRows } from "./bare-amount-answer";

// Q137 second pre-review P2: a "no" to "Is that £600?" must not leave the pre-filled £600 on the row.
// The exact wording the readers write (pinned on the reader side in packages/ai q137-bare-amounts.test.ts).
const question = "You said “six hundred” with no pounds. Is that £600 for “Fit the vanity unit”?";
const row = (unitPricePence: number | null, description = "Fit the vanity unit") => ({ description, unitPricePence, disposition: "accepted" });
const answered = (answer: string) => [{ question, answer, disposition: "answered" }];

describe("Q137 bare-amount answers", () => {
  it("reads the readers' own question", () => {
    expect(bareAmountAsk(question)).toEqual({ pence: 60000, description: "Fit the vanity unit" });
    expect(bareAmountAsk("You said “twenty four hundred” with no pounds. Is that £2,400 for “Fit the boiler”?")).toEqual({ pence: 240000, description: "Fit the boiler" });
    expect(bareAmountAsk("Confirm price: Fit the vanity unit")).toBeNull();
  });
  // Narrowed after Codex round 5: only the confirm button's exact answer confirms; typed replies never do.
  it("the confirm button's answer clears the block", () => {
    expect(confirmsBareAmount(bareAmountConfirmation(60000), 60000, "button")).toBe(true);
    expect(unconfirmedBareRows([row(60000)], [{ question, answer: bareAmountConfirmation(60000), disposition: "answered", confirmedBy: "button" }])).toEqual([]);
    // CW-02 LATER (b): the same words typed are not a press.
    expect(unconfirmedBareRows([row(60000)], answered(bareAmountConfirmation(60000)))).toEqual([row(60000)]);
  });
  it.each(["yes", "Yes, that's right", "correct", "ok", "£600", "it's £600"])("typed %s no longer confirms", answer => {
    expect(confirmsBareAmount(answer, 60000)).toBe(false);
    expect(unconfirmedBareRows([row(60000)], answered(answer))).toEqual([row(60000)]);
  });
  it.each(["no", "No, it's 600 mm", "nope", "yes, no wait", "£700", "it's 600 mm wide", "not sure", "No, not £600", "No it isn't £600", "£600? No.", "not £600, it's 600mm", "£600 is wrong", "never £600"])("%s keeps the row blocked while the £600 stays", answer => {
    expect(unconfirmedBareRows([row(60000)], answered(answer))).toEqual([row(60000)]);
  });
  it("a changed price or a dismissed row clears the block", () => {
    expect(unconfirmedBareRows([row(70000)], answered("no"))).toEqual([]);
    expect(unconfirmedBareRows([{ ...row(60000), disposition: "dismissed" }], answered("no"))).toEqual([]);
    expect(unconfirmedBareRows([row(null)], answered("no"))).toEqual([]);
  });
  it("a renamed row is still found by its unchanged price; an unanswered question is left to the answer check", () => {
    expect(unconfirmedBareRows([row(60000, "Fit vanity")], answered("no"))).toEqual([row(60000, "Fit vanity")]);
    expect(unconfirmedBareRows([row(60000)], [{ question, answer: null, disposition: "unresolved" }])).toEqual([]);
  });
});
