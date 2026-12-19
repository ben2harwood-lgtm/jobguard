import { describe, expect, it } from "vitest";
import { bareAmountConfirmation, bareAmountRefusal, confirmsBareAmount, unconfirmedBareRows, type ProposedRow } from "./bare-amount-answer.js";

// SQ-29 and desktop Codex review 7635972984: the rule the server confirm and the review screen both enforce.
const ask = "You said “six hundred” with no pounds. Is that £600 for “Fit the vanity unit”?";
const vanity = "00000201-0000-4000-8000-000000000000", tap = "00000202-0000-4000-8000-000000000000";
const proposed: ProposedRow[] = [
  { scopeItemId: vanity, description: "Fit the vanity unit", unitPricePence: 60000 },
  { scopeItemId: tap, description: "Fit the mixer tap", unitPricePence: 60000 },
];
type Row = { scopeItemId: string; description: string; unitPricePence: number | null; disposition: string; parentScopeItemIds: string[] };
const row = (scopeItemId: string, description: string, unitPricePence: number | null, over: Partial<Row> = {}): Row =>
  ({ scopeItemId, description, unitPricePence, disposition: "accepted", parentScopeItemIds: [], ...over });
const answered = (answer: string, disposition = "answered") => [{ question: ask, answer: disposition === "answered" ? answer : null, disposition }];

describe("confirmsBareAmount", () => {
  // Narrowed after Codex round 5: no free-text reply is a yes, only the confirm button's exact answer.
  it.each(["yes", "Yes, that's right", "correct", "Correct.", "ok", "£600", "it's £600", "£600.00", "yes £600"])("%s no longer confirms £600", answer => {
    expect(confirmsBareAmount(answer, 60000)).toBe(false);
  });
  it.each(["Correct it to £450", "correct to 450", "yes, but make it £450", "yes, 450", "Right, should be £450", "£6,00", "£60,0", "£600 and £450",
    "yes, actually £450", "ok £450", "change it", "no", "not sure", "£600? No."])("%s does not confirm £600", answer => {
    expect(confirmsBareAmount(answer, 60000)).toBe(false);
  });
});

describe("unconfirmedBareRows tied to the captured row", () => {
  it("a renamed asked row is still blocked while another row shares the £600", () => {
    const lines = [row(vanity, "Vanity", 60000), row(tap, "Fit the mixer tap", 60000)];
    expect(unconfirmedBareRows(lines, answered("no"), proposed)).toEqual([lines[0]]);
  });
  it("repricing the asked row clears it and never blocks the unrelated £600 row", () => {
    const lines = [row(vanity, "Fit the vanity unit", 45000), row(tap, "Fit the mixer tap", 60000)];
    expect(unconfirmedBareRows(lines, answered("no"), proposed)).toEqual([]);
  });
  it("a split parent keeps no block; a child that keeps the £600 does", () => {
    const parent = row(vanity, "Fit the vanity unit", 60000, { disposition: "split" });
    const a = row("00000301-0000-4000-8000-000000000000", "Vanity part A", 20000, { parentScopeItemIds: [vanity] });
    const b = row("00000302-0000-4000-8000-000000000000", "Vanity part B", 25000, { parentScopeItemIds: [vanity] });
    expect(unconfirmedBareRows([parent, a, b], answered("no"), proposed)).toEqual([]);
    const kept = { ...b, unitPricePence: 60000 };
    expect(unconfirmedBareRows([parent, a, kept], answered("no"), proposed)).toEqual([kept]);
  });
  it("a merge that keeps the £600 stays blocked", () => {
    const parent = row(vanity, "Fit the vanity unit", 60000, { disposition: "merged" });
    const merged = row("00000303-0000-4000-8000-000000000000", "Bathroom fit", 60000, { parentScopeItemIds: [vanity, tap] });
    expect(unconfirmedBareRows([parent, row(tap, "Fit the mixer tap", 60000, { disposition: "merged" }), merged], answered("no"), proposed)).toEqual([merged]);
  });
  it("a question carried to the quote is not a yes; an unanswered one is left to the answer check", () => {
    const lines = [row(vanity, "Fit the vanity unit", 60000)];
    expect(unconfirmedBareRows(lines, answered("", "carry_to_quote"), proposed)).toEqual(lines);
    expect(unconfirmedBareRows(lines, answered("", "unresolved"), proposed)).toEqual([]);
    expect(unconfirmedBareRows(lines, answered(bareAmountConfirmation(60000)), proposed)).toEqual([]);
  });
});

describe("SQ-29 Codex review round 2", () => {
  it("P1-1: a combined row whose price is still its parts' sum carries the refused £600", () => {
    const tapRow = row(tap, "Fit the mixer tap", 10000, { disposition: "merged" });
    const parent = row(vanity, "Fit the vanity unit", 60000, { disposition: "merged" });
    const merged = row("00000304-0000-4000-8000-000000000000", "Fit the vanity unit + Fit the mixer tap", 70000, { parentScopeItemIds: [vanity, tap] });
    const asked: ProposedRow[] = [{ scopeItemId: vanity, description: "Fit the vanity unit", unitPricePence: 60000 }, { scopeItemId: tap, description: "Fit the mixer tap", unitPricePence: 10000 }];
    expect(unconfirmedBareRows([parent, tapRow, merged], answered("no"), asked)).toEqual([merged]);
    // Round 3 P1-1: a combined row stays blocked even when priced again (its parts' sum proves nothing). Round 4 P1-1:
    // so does a combine of a row repriced first, since a replaced row can be re-accepted and repriced afterwards.
    expect(unconfirmedBareRows([parent, tapRow, { ...merged, unitPricePence: 55000 }], answered("no"), asked)).toEqual([{ ...merged, unitPricePence: 55000 }]);
    const repriced = { ...parent, unitPricePence: 45000 };
    expect(unconfirmedBareRows([repriced, tapRow, { ...merged, unitPricePence: 55000 }], answered("no"), asked)).toEqual([{ ...merged, unitPricePence: 55000 }]);
    // A yes clears it.
    expect(unconfirmedBareRows([parent, tapRow, merged], answered(bareAmountConfirmation(60000)), asked)).toEqual([]);
  });

  it.each(["Don't use £600", "I didn't say £600", "dont use £600", "£600 is wrong", "use £600 for the tap", "£600 for something else", "£600 was the old price"])(
    "P1-2: %s does not confirm £600", answer => { expect(confirmsBareAmount(answer, 60000)).toBe(false); });
  it.each(["£600", "Yes, £600", "It's £600, correct", "£600 please", "that's £600"])("P1-2: %s no longer confirms £600 (narrowed: button only)", answer => {
    expect(confirmsBareAmount(answer, 60000)).toBe(false);
  });

  it("P1-3: a quoted product name in the description still ties the question to its row", () => {
    const question = "You said “six hundred” with no pounds. Is that £600 for “Fit the “Heritage” vanity unit”?";
    const lines = [row(vanity, "Fit the “Heritage” vanity unit", 60000)];
    const asked: ProposedRow[] = [{ scopeItemId: vanity, description: "Fit the “Heritage” vanity unit", unitPricePence: 60000 }];
    expect(unconfirmedBareRows(lines, [{ question, answer: "no", disposition: "answered" }], asked)).toEqual(lines);
    expect(unconfirmedBareRows(lines, [{ question, answer: "no", disposition: "answered" }])).toEqual(lines);
  });
});

describe("SQ-29 Codex review round 3", () => {
  const asked: ProposedRow[] = [{ scopeItemId: vanity, description: "Fit the vanity unit", unitPricePence: 60000 }, { scopeItemId: tap, description: "Fit the mixer tap", unitPricePence: 10000 }];
  it("P1-1: changing a replaced row's quantity after the combine cannot let the refused £600 through", () => {
    const parent = row(vanity, "Fit the vanity unit", 60000, { disposition: "merged" });
    const tapRow = { ...row(tap, "Fit the mixer tap", 10000, { disposition: "merged" }), quantity: "2" };
    const merged = row("00000305-0000-4000-8000-000000000000", "Fit the vanity unit + Fit the mixer tap", 70000, { parentScopeItemIds: [vanity, tap] });
    expect(unconfirmedBareRows([parent, tapRow, merged], answered("no"), asked)).toEqual([merged]);
    expect(bareAmountRefusal(merged)).toBe("Dismiss ‘Fit the vanity unit + Fit the mixer tap’, accept the rows inside it again and price them: a £ figure in it was not confirmed");
    expect(bareAmountRefusal(parent)).toBe("Enter the price for ‘Fit the vanity unit’: the £ figure was not confirmed");
  });
  it.each(["OK, use four hundred and fifty pounds", "yes, four fifty", "Yes, use the tap price", "ok go with five hundred", "yes but cheaper"])(
    "P1-2: %s does not confirm £600", answer => { expect(confirmsBareAmount(answer, 60000)).toBe(false); });
  it.each(["yes", "Yes please", "Yes, that's right", "sure", "OK thanks", "spot on", "Correct."])("P1-2: %s no longer confirms £600 (narrowed: button only)", answer => {
    expect(confirmsBareAmount(answer, 60000)).toBe(false);
  });
  it.each(["-£600", "−£600", "£600 + £600", "£600 £600", "yes, £600 + £0", "£600/2", "£600 x 2", "+£600"])("P2-3: %s does not confirm £600", answer => {
    expect(confirmsBareAmount(answer, 60000)).toBe(false);
  });
});

describe("SQ-29 Codex review round 4", () => {
  const asked: ProposedRow[] = [{ scopeItemId: vanity, description: "Fit the vanity unit", unitPricePence: 60000 }, { scopeItemId: tap, description: "Fit the mixer tap", unitPricePence: 10000 }];
  const merged = row("00000306-0000-4000-8000-000000000000", "Fit the vanity unit + Fit the mixer tap", 70000, { parentScopeItemIds: [vanity, tap] });
  it("P1-1: re-accepting, repricing and dismissing the replaced row cannot clear the combined row", () => {
    const vanityRow = row(vanity, "Fit the vanity unit", 45000, { disposition: "dismissed" });
    const tapRow = row(tap, "Fit the mixer tap", 10000, { disposition: "merged" });
    expect(unconfirmedBareRows([vanityRow, tapRow, merged], answered("no"), asked)).toEqual([merged]);
    // The recovery the refusal names: dismiss the combined row, accept its rows again, price the vanity.
    const recovered = [row(vanity, "Fit the vanity unit", 45000), row(tap, "Fit the mixer tap", 10000), { ...merged, disposition: "dismissed" }];
    expect(unconfirmedBareRows(recovered, answered("no"), asked)).toEqual([]);
    expect(unconfirmedBareRows([vanityRow, tapRow, merged], answered(bareAmountConfirmation(60000)), asked)).toEqual([]);
  });
  it.each(["Is that correct?", "You sure?", "Is £600 correct?", "yes?", "£600?"])("P1-2: %s does not confirm £600", answer => {
    expect(confirmsBareAmount(answer, 60000)).toBe(false);
  });
  it("P2-3: an unsure vanity captured with no price never blocks a painting explicitly priced at £600", () => {
    const captured: ProposedRow[] = [{ scopeItemId: vanity, description: "Fit the vanity unit", unitPricePence: null }, { scopeItemId: tap, description: "Paint the hall", unitPricePence: 60000 }];
    const lines = [row(vanity, "Fit the vanity unit", 45000), row(tap, "Paint the hall", 60000)];
    expect(unconfirmedBareRows(lines, answered("no"), captured)).toEqual([]);
    expect(unconfirmedBareRows([row(vanity, "Fit the vanity unit", 60000), lines[1]!], answered("no"), captured)).toEqual([row(vanity, "Fit the vanity unit", 60000)]);
  });
});

describe("SQ-29 Codex review round 5", () => {
  it.each(["Please correct £600", "Please correct that", "Is that correct", "correct me", "you sure", "thanks", "please"])("P1-1: %s does not confirm £600", answer => {
    expect(confirmsBareAmount(answer, 60000)).toBe(false);
  });
  it.each(["Yes", "yes please", "Yes, that's right", "OK thanks", "spot on", "That's correct", "£600", "Yes, £600", "It's £600, correct", "£600 please"])("P1-1: %s no longer confirms £600 (narrowed: button only)", answer => {
    expect(confirmsBareAmount(answer, 60000)).toBe(false);
  });
  it("P1-2: a description longer than the question quotes is still tied to its row", () => {
    const long = `Fit the vanity unit ${"with the matching panels ".repeat(14)}`.trim();
    const question = `You said “six hundred” with no pounds. Is that £600 for “${long.slice(0, 300)}”?`;
    const captured: ProposedRow[] = [{ scopeItemId: vanity, description: long, unitPricePence: 60000 }, { scopeItemId: tap, description: "Paint the hall", unitPricePence: 60000 }];
    const lines = [row(vanity, long, 60000), row(tap, "Paint the hall", 60000)];
    expect(long.length).toBeGreaterThan(300);
    expect(unconfirmedBareRows(lines, [{ question, answer: "no", disposition: "answered" }], captured)).toEqual([lines[0]]);
  });
});

describe("SQ-29 narrowed: only the confirm button's answer confirms", () => {
  it("the button's exact answer confirms its own figure and no other", () => {
    expect(bareAmountConfirmation(60000)).toBe("Yes, £600 is right");
    expect(bareAmountConfirmation(150000)).toBe("Yes, £1,500 is right");
    expect(confirmsBareAmount("Yes, £600 is right", 60000)).toBe(true);
    expect(confirmsBareAmount("Yes, £600 is right", 45000)).toBe(false);
    expect(confirmsBareAmount("yes, £600 is right", 60000)).toBe(false);
  });
  it.each(["yes", "Yes please", "£600", "Yes, £600", "Please correct £600", "Is that correct", null, ""])("%s keeps the row blocked", answer => {
    const lines = [row(vanity, "Fit the vanity unit", 60000)];
    expect(unconfirmedBareRows(lines, [{ question: ask, answer, disposition: "answered" }], proposed)).toEqual(lines);
  });
});

describe("SQ-33 row-specific bare questions", () => {
  const duplicate = proposed.map(line => ({ ...line, description: "Fit the vanity unit" }));
  const question = { ...answered("no")[0]!, scopeItemId: tap, bareAmountConfirmed: false };
  const lines = duplicate.map(line => row(line.scopeItemId, line.description, 60000));

  it("blocks only the asked duplicate, then clears after correcting just that row", () => {
    expect(unconfirmedBareRows(lines, [question], duplicate)).toEqual([lines[1]]);
    expect(unconfirmedBareRows([lines[0]!, { ...lines[1]!, unitPricePence: 45000 }], [question], duplicate)).toEqual([]);
  });
  it("keeps identical work in two rooms independent, even after a rename", () => {
    const rooms = [{ ...lines[0]!, room: "Bathroom" }, { ...lines[1]!, room: "Ensuite", description: "Vanity" }];
    expect(unconfirmedBareRows(rooms, [question], duplicate)).toEqual([rooms[1]]);
  });
  it("an explicitly set room total replaces the refused figure, unlike a merge", () => {
    const parents = lines.map(line => ({ ...line, disposition: "merged" }));
    const total = { ...row("room", "Room", 75000, { parentScopeItemIds: [vanity, tap] }), priceBasis: "room_total" };
    expect(unconfirmedBareRows([...parents, total], [question], duplicate)).toEqual([]);
    expect(unconfirmedBareRows([...parents, { ...total, priceBasis: null }], [question], duplicate)).toHaveLength(1);
    expect(unconfirmedBareRows([{ ...lines[1]!, priceBasis: "room_total" }], [question], duplicate)).toEqual([]);
  });
  it("requires the button independently of its answer text", () => {
    const typed = { ...question, answer: bareAmountConfirmation(60000) };
    expect(unconfirmedBareRows(lines, [typed], duplicate)).toEqual([lines[1]]);
    expect(unconfirmedBareRows(lines, [{ ...typed, bareAmountConfirmed: true }], duplicate)).toEqual([]);
  });
});
