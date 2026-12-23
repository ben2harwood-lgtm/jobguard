import { describe, expect, it } from "vitest";
import { bareAmountBatch, bareAmountConfirmation, bareAmountRefusal, confirmsBareAmount, unconfirmedBareRows, type ProposedRow } from "./bare-amount-answer.js";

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
/** CW-02 LATER (b): what the confirm button writes, its words and its own mark. */
const pressed = (pence: number) => [{ question: ask, answer: bareAmountConfirmation(pence), disposition: "answered", confirmedBy: "button" }];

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
    expect(unconfirmedBareRows(lines, pressed(60000), proposed)).toEqual([]);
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
    expect(unconfirmedBareRows([parent, tapRow, merged], pressed(60000), asked)).toEqual([]);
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
    expect(unconfirmedBareRows([vanityRow, tapRow, merged], pressed(60000), asked)).toEqual([]);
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
    expect(confirmsBareAmount("Yes, £600 is right", 60000, "button")).toBe(true);
    expect(confirmsBareAmount("Yes, £600 is right", 45000, "button")).toBe(false);
    expect(confirmsBareAmount("yes, £600 is right", 60000, "button")).toBe(false);
  });
  it.each(["yes", "Yes please", "£600", "Yes, £600", "Please correct £600", "Is that correct", null, ""])("%s keeps the row blocked", answer => {
    const lines = [row(vanity, "Fit the vanity unit", 60000)];
    expect(unconfirmedBareRows(lines, [{ question: ask, answer, disposition: "answered" }], proposed)).toEqual(lines);
  });
});

describe("CW-02 bareAmountBatch", () => {
  const ids = ["00000301-0000-4000-8000-000000000000", "00000302-0000-4000-8000-000000000000", "00000303-0000-4000-8000-000000000000", "00000304-0000-4000-8000-000000000000"];
  const names = ["Strip the wallpaper", "Paint the walls", "Gloss the skirting", "Replace the rotten joists"];
  const prices = [30000, 45000, 12000, 50000];
  const said = ["three hundred", "four hundred and fifty", "one hundred and twenty", "five hundred"];
  const proposedRows: ProposedRow[] = ids.map((scopeItemId, i) => ({ scopeItemId, description: names[i]!, unitPricePence: prices[i]! }));
  const bare = (i: number) => ({ id: `q${i}`, question: `You said “${said[i]}” with no pounds. Is that £${prices[i]! / 100} for “${names[i]}”?`, answer: null as string | null, disposition: "unresolved" });
  // The fourth row is a provisional sum: it also carries the allowance question, so it stays open.
  const allowance = { id: "q-allowance", question: `You said “five hundred”. That is an allowance, estimate or range, not a fixed price. Confirm the price for “${names[3]}”, or keep it as a provisional sum.`, answer: null as string | null, disposition: "unresolved" };
  const lines = () => ids.map((id, i) => row(id, names[i]!, prices[i]!));

  it("three pre-filled rows plus a provisional sum: only the three are listed", () => {
    const batch = bareAmountBatch(lines(), [bare(0), bare(1), bare(2), bare(3), allowance], proposedRows);
    expect(batch.map(item => [item.questionId, item.pence, item.line.description])).toEqual([["q0", 30000, names[0]], ["q1", 45000, names[1]], ["q2", 12000, names[2]]]);
  });
  it("confirming every listed row through its own answer clears exactly those rows, one answer each", () => {
    const questions = [bare(0), bare(1), bare(2), bare(3), allowance];
    const batch = bareAmountBatch(lines(), questions, proposedRows);
    const confirmed = questions.map(q => batch.some(item => item.questionId === q.id)
      ? { ...q, disposition: "answered", answer: bareAmountConfirmation(batch.find(item => item.questionId === q.id)!.pence), confirmedBy: "button" } : q);
    expect(confirmed.filter(q => q.answer !== null)).toHaveLength(3);
    expect(bareAmountBatch(lines(), confirmed, proposedRows)).toEqual([]);
    // The provisional sum is still open: its questions are untouched.
    expect(confirmed.filter(q => q.id === "q3" || q.id === "q-allowance").every(q => q.disposition === "unresolved")).toBe(true);
  });
  it("an edited price leaves the block until it is confirmed again", () => {
    const edited = lines().map((line, i) => i === 1 ? { ...line, unitPricePence: 47500 } : line);
    expect(bareAmountBatch(edited, [bare(0), bare(1), bare(2)], proposedRows).map(item => item.questionId)).toEqual(["q0", "q2"]);
  });
  it("a typed reply is never a yes, and an already confirmed row is not listed again", () => {
    const typed = { ...bare(0), answer: "yes", disposition: "answered" };
    const done = { ...bare(1), answer: bareAmountConfirmation(prices[1]!), disposition: "answered", confirmedBy: "button" };
    // A typed "yes" is not a yes: it stays unconfirmed for the server, and the one button leaves the builder's words alone.
    expect(bareAmountBatch(lines(), [typed, done, bare(2)], proposedRows).map(item => item.questionId)).toEqual(["q2"]);
  });
  it("pre-review P2: a typed reply is the builder's own and is never overwritten by the one yes", () => {
    const typedNo = { ...bare(0), answer: "no, it's £60", disposition: "answered" };
    expect(bareAmountBatch(lines(), [typedNo, bare(1), bare(2)], proposedRows).map(item => item.questionId)).toEqual(["q1", "q2"]);
  });
  it("pre-review P2: a question carried to the quote that names the row keeps it out", () => {
    const carried = { id: "q-carried", question: `Who supplies the paint for “${names[1]}”?`, answer: null as string | null, disposition: "carry_to_quote" };
    expect(bareAmountBatch(lines(), [bare(0), bare(1), bare(2), carried], proposedRows).map(item => item.questionId)).toEqual(["q0", "q2"]);
  });
  it("second pre-review P2: a bare-amount question carried to the quote is the builder's choice and is not listed", () => {
    const carried = { ...bare(0), disposition: "carry_to_quote" };
    expect(bareAmountBatch(lines(), [carried, bare(1), bare(2)], proposedRows).map(item => item.questionId)).toEqual(["q1", "q2"]);
  });
  it("second pre-review P2: an answered allowance question still keeps its row out, also past 160 characters", () => {
    const long = `${"Replace the rotten joists under the kitchen floor and make good the boards ".repeat(3)}`.trim();
    const rows = lines().map((line, i) => i === 3 ? { ...line, description: long } : line);
    const proposedLong = proposedRows.map((row, i) => i === 3 ? { ...row, description: long } : row);
    const longBare = { ...bare(3), question: `You said “five hundred” with no pounds. Is that £500 for “${long}”?` };
    const allowanceAnswered = { id: "q-allowance", question: `You said “about five hundred”. That is an allowance, estimate or range, not a fixed price. Confirm the price for “${long.slice(0, 160)}”, or keep it as a provisional sum.`, answer: "keep it", disposition: "answered" };
    expect(bareAmountBatch(rows, [bare(0), bare(1), longBare, allowanceAnswered], proposedLong).map(item => item.questionId)).toEqual(["q0", "q1"]);
  });
  it("Ben's review P2: an open quantity question that quotes a long row name cut at 200 characters keeps it out", () => {
    const long = `${"Fit new skirting boards along the hallway, landing and both bedrooms, with mitred corners ".repeat(3)}`.trim();
    const rows = lines().map((line, i) => i === 2 ? { ...line, description: long } : line);
    const proposedLong = proposedRows.map((row, i) => i === 2 ? { ...row, description: long } : row);
    const longBare = { ...bare(2), question: `You said “one hundred and twenty” with no pounds. Is that £120 for “${long}”?` };
    const quantity = { id: "q-quantity", question: `Confirm how many: “${long.slice(0, 200)}” is priced at £120 each.`, answer: null as string | null, disposition: "unresolved" };
    expect(long.length).toBeGreaterThan(200);
    expect(bareAmountBatch(rows, [bare(0), bare(1), longBare, quantity], proposedLong).map(item => item.questionId)).toEqual(["q0", "q1"]);
    const eachOrAll = { ...quantity, question: `Check “${long.slice(0, 200)}”: is the price each or for all of them? Confirm before quoting.` };
    expect(bareAmountBatch(rows, [bare(0), bare(1), longBare, eachOrAll], proposedLong).map(item => item.questionId)).toEqual(["q0", "q1"]);
  });
  it("dismissed, split-away and combined rows are not listed", () => {
    const changed = lines().map((line, i) => i === 0 ? { ...line, disposition: "dismissed" } : line)
      .concat(row("00000399-0000-4000-8000-000000000000", "Paint and gloss", 45000, { parentScopeItemIds: [ids[1]!, ids[2]!] }));
    const batch = bareAmountBatch(changed, [bare(0), bare(1), bare(2)], proposedRows);
    // The combined row carries both figures, so each question ties to two rows and stays with its own confirm.
    expect(batch.map(item => item.line.description)).toEqual([]);
    expect(bareAmountBatch(changed.slice(0, 4), [bare(0), bare(1), bare(2)], proposedRows).map(item => item.line.description)).toEqual([names[1], names[2]]);
  });
});

describe("CW-02 LATER (b): only a press confirms, not the button's words typed", () => {
  it("the button's exact words typed in the answer box leave the £600 blocked", () => {
    expect(confirmsBareAmount("Yes, £600 is right", 60000)).toBe(false);
    expect(confirmsBareAmount("Yes, £600 is right", 60000, null)).toBe(false);
    const lines = [row(vanity, "Fit the vanity unit", 60000)];
    expect(unconfirmedBareRows(lines, answered("Yes, £600 is right"), proposed)).toEqual(lines);
    expect(unconfirmedBareRows(lines, pressed(60000), proposed)).toEqual([]);
  });
  it("the press mark with other words, or a different mark, does not confirm", () => {
    expect(confirmsBareAmount("yes", 60000, "button")).toBe(false);
    expect(confirmsBareAmount("Yes, £600 is right", 60000, "typed")).toBe(false);
  });
});
