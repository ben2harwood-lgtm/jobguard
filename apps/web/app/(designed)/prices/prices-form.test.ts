import { describe, expect, it } from "vitest";
import { priceBookRateCommandV1 } from "@jobguard/db";
import { priceFromBook } from "@jobguard/core";
import { attemptFor, blankDraft, commandFor, conflictFields, draftOf, explain, fitRule, NAME_CANNOT_MATCH, loadProblemText, percentText, priceText, problems, problemText, reconcile, saveProblemText,
  toBasisPoints, toPence, unconfirmed, unconfirmedConflict, type Attempt, type Draft, type Rate } from "./prices-form";

const ids = { commandId: "11111111-1111-4111-8111-111111111111", rateId: "22222222-2222-4222-8222-222222222222" };
const draft = (patch: Partial<Draft>): Draft => ({ ...blankDraft, name: "Double socket", price: "65", ...patch });

describe("V2-Q92-UI price form", () => {
  it("reads pounds exactly and refuses anything that is not a plain amount", () => {
    expect([toPence("65"), toPence("65.5"), toPence("£65.50"), toPence(" 0.01 ")]).toEqual([6500, 6550, 6550, 1]);
    for (const text of ["", "£", "12,50", "65.505", "-5", "1e3", "sixty", "1234567"]) expect(toPence(text)).toBeNull();
  });

  it("says each problem in plain words before anything is sent", () => {
    expect(problems(draft({}))).toEqual([]);
    expect(problems(draft({ name: " " }))).toEqual(["Give the price a name, such as “Double socket”."]);
    expect(problems(draft({ kind: "labour", unit: "each" }))).toEqual(["Labour is priced by the day or the hour."]);
    expect(problems(draft({ price: "0" }))).toEqual(["A price must be more than £0.00."]);
    expect(problems(draft({ price: "100000.01" }))).toEqual(["A price can be at most £100,000 a unit."]);
    expect(problems(draft({ kind: "material", markup: "501" }))).toEqual(["Markup is a percentage from 0 to 500, such as 20 or 12.5."]);
    expect(problems(draft({ kind: "material", markup: "12.555" }))).toEqual(["Markup is a percentage from 0 to 500, such as 20 or 12.5."]);
    expect(problems(draft({ kind: "material", markup: "12.5" }))).toEqual([]);
  });

  it("builds a command the price book accepts, for a new rate, a change and taking one out", () => {
    const added = commandFor(draft({ unit: " Each " }), ids);
    expect(priceBookRateCommandV1.parse(added)).toMatchObject({ rateId: ids.rateId, expectedRevision: 0, unit: "each", pencePerUnit: 6500 });
    const material = commandFor(draft({ kind: "material", name: "Tile adhesive", unit: "bag", price: "18", markup: "20" }), ids);
    expect(priceBookRateCommandV1.parse(material).markupBasisPoints).toBe(2000);
    const rate = { rateId: "33333333-3333-4333-8333-333333333333", revision: 2, kind: "labour" as const, name: "Electrician",
      trade: "Electrics" as const, unit: "day", pencePerUnit: 24000, markupBasisPoints: 0, retired: false, recordedAt: "" };
    const changed = commandFor({ ...draftOf(rate), price: "250" }, ids);
    expect(priceBookRateCommandV1.parse(changed)).toMatchObject({ rateId: rate.rateId, expectedRevision: 2, pencePerUnit: 25000, retired: false });
    expect(priceBookRateCommandV1.parse(commandFor(draftOf(rate), ids, true))).toMatchObject({ expectedRevision: 2, retired: true });
    // Every draft the form lets through is one the price book accepts.
    for (const kind of ["item", "labour", "material"] as const) {
      const candidate = draft({ kind, unit: kind === "labour" ? "hour" : "m2", markup: kind === "material" ? "500" : "0", price: "100000" });
      expect(problems(candidate)).toEqual([]);
      expect(priceBookRateCommandV1.safeParse(commandFor(candidate, ids)).success).toBe(true);
    }
  });

  it("shows the sell price a quote uses", () => {
    expect(priceText({ kind: "labour", unit: "day", pencePerUnit: 24000, markupBasisPoints: 0 })).toBe("£240.00 a day");
    expect(priceText({ kind: "item", unit: "each", pencePerUnit: 6500, markupBasisPoints: 0 })).toBe("£65.00 each");
    expect(priceText({ kind: "material", unit: "bag", pencePerUnit: 1800, markupBasisPoints: 2000 })).toBe("£18.00 cost + 20% = £21.60 per bag");
    // Half to even, once: £0.25 + 50% = 37.5p -> 38p; £0.05 + 50% = 7.5p -> 8p; £0.03 + 50% = 4.5p -> 4p.
    expect(priceText({ kind: "material", unit: "each", pencePerUnit: 3, markupBasisPoints: 5000 })).toBe("£0.03 cost + 50% = £0.04 each");
  });

  it("reads a markup to exact basis points and shows it back the same way", () => {
    expect(["0", "20", "12.5", "12.25", "0.01", "500", " 15% "].map(toBasisPoints)).toEqual([0, 2000, 1250, 1225, 1, 50000, 1500]);
    for (const text of ["", "1e2", "-5", "12.555", "1,5", "5000"]) expect(toBasisPoints(text)).toBeNull();
    expect([0, 1, 10, 1250, 1225, 2000, 50000].map(percentText)).toEqual(["0", "0.01", "0.1", "12.5", "12.25", "20", "500"]);
  });

  // A full row as GET /api/v2-backend/price-book returns it, retired and recordedAt included.
  const row = (patch: Partial<Rate>): Rate => ({ rateId: "44444444-4444-4444-8444-444444444444", revision: 3, kind: "material", name: "Tile adhesive",
    trade: "Tiling", unit: "bag", pencePerUnit: 1800, markupBasisPoints: 1250, retired: false, recordedAt: "2026-11-30T10:00:00.000Z", ...patch });

  it("shows a listed material with markup without tripping the strict price calculator", () => {
    expect(priceText(row({}))).toBe("£18.00 cost + 12.5% = £20.25 per bag");
    expect(priceText(row({ markupBasisPoints: 2000 }))).toBe("£18.00 cost + 20% = £21.60 per bag");
  });

  it("opens a stored rate the form can save again without changing what it charges", () => {
    const material = row({});
    expect(draftOf(material).markup).toBe("12.5");
    const renamed = { ...draftOf(material), name: "Grey tile adhesive" };
    expect(problems(renamed)).toEqual([]);
    expect(priceBookRateCommandV1.parse(commandFor(renamed, ids))).toMatchObject({ pencePerUnit: 1800, markupBasisPoints: 1250, unit: "bag", expectedRevision: 3 });
    const labour = row({ kind: "labour", name: "Labourer", trade: "Strip-out", unit: "hrs", pencePerUnit: 2500, markupBasisPoints: 0 });
    expect(draftOf(labour).unit).toBe("hour");
    expect(problems(draftOf(labour))).toEqual([]);
    expect(priceBookRateCommandV1.parse(commandFor(draftOf(labour), ids))).toMatchObject({ unit: "hour", pencePerUnit: 2500, markupBasisPoints: 0 });
  });

  it("retries a save whose answer was lost with the same ids, so the price book replays it instead of adding a second rate", () => {
    // A stand-in for the price book's command receipts: a known command id with the same command replays, never inserts.
    const receipts = new Map<string, string>(), rates = new Set<string>();
    const record = (command: ReturnType<typeof commandFor>) => {
      const seen = receipts.get(command.commandId), body = JSON.stringify(command);
      if (seen !== undefined) { if (seen !== body) throw new Error("PRICE_BOOK_COMMAND_CONFLICT"); return; }
      receipts.set(command.commandId, body); rates.add(command.rateId);
    };
    let n = 0; const newId = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
    const adding = draft({});
    let last: Attempt | null = attemptFor(null, adding, false, newId);
    record(commandFor(adding, last.ids)); // committed, but the answer never reached the screen
    expect(unconfirmed(undefined)).toBe(true);
    expect(saveProblemText(undefined)).toContain("could not confirm the save");
    expect(saveProblemText(undefined)).not.toContain("Nothing was changed");
    const retry = attemptFor(last, { ...adding }, false, newId);
    expect(retry.ids).toEqual(last.ids);
    record(commandFor(adding, retry.ids));
    expect(rates.size).toBe(1);
    // A different change is a new command.
    last = attemptFor(retry, { ...adding, price: "70" }, false, newId);
    expect(last.ids.commandId).not.toBe(retry.ids.commandId);
    expect(attemptFor(retry, adding, true, newId).ids.commandId).not.toBe(retry.ids.commandId);
    expect(unconfirmed("PRICE_BOOK_INVALID")).toBe(false);
  });

  it("keeps one rate id for the life of an add: an unchanged retry replays without revision 2 or extra audit, a correction writes revision 2, and an advanced revision conflicts", () => {
    // A stand-in for the price book: receipts replay (no revision or audit), and a rate's next revision must name the one before it.
    const receipts = new Map<string, string>(), heads = new Map<string, number>();
    let audits = 0;
    const record = (command: ReturnType<typeof commandFor>) => {
      const seen = receipts.get(command.commandId), body = JSON.stringify(command);
      if (seen !== undefined) { if (seen !== body) throw new Error("PRICE_BOOK_COMMAND_CONFLICT"); return; }
      if ((heads.get(command.rateId) ?? 0) !== command.expectedRevision) throw new Error("PRICE_BOOK_VERSION_CONFLICT");
      receipts.set(command.commandId, body); heads.set(command.rateId, command.expectedRevision + 1); audits += 1;
    };
    let n = 0; const newId = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
    const adding = draft({ newRateId: "66666666-6666-4666-8666-666666666666" });
    const first = attemptFor(null, adding, false, newId);
    record(commandFor(adding, first.ids)); // £65 kept as revision 1; its answer was lost
    expect(audits).toBe(1);
    const listed = row({ rateId: adding.newRateId!, revision: 1, kind: "item", name: "Double socket", trade: "Electrics", unit: "each", pencePerUnit: 6500, markupBasisPoints: 0 });
    // PB-01: retrying the recovered add unchanged (even with equivalent formatting like "65.00") stays at revision 0
    // and replays the original command id: no revision 2 and no second audit entry.
    const unchanged = reconcile(adding, [listed]);
    expect(unchanged).toBe(adding);
    expect(reconcile({ ...adding, price: "65.00" }, [listed])).toMatchObject({ rateId: null, revision: 0 });
    const retry = attemptFor(first, unchanged, false, newId);
    expect(retry.ids).toEqual(first.ids);
    record(commandFor(unchanged, retry.ids));
    expect([...heads]).toEqual([[adding.newRateId, 1]]);
    expect(audits).toBe(1);
    expect(unconfirmedConflict(adding, [listed])).toBeNull();
    expect(unconfirmedConflict(adding, [])).toBeNull();
    const corrected = { ...adding, price: "70" };
    // Without the reloaded book the correction still names the same rate, so the book refuses it rather than add one.
    expect(commandFor(corrected, attemptFor(first, corrected, false, newId).ids).rateId).toBe(adding.newRateId);
    expect(() => record(commandFor(corrected, attemptFor(first, corrected, false, newId).ids))).toThrow("PRICE_BOOK_VERSION_CONFLICT");
    // With it, a genuine edit becomes a change to the kept rate, and the correction is its next revision.
    const reconciled = reconcile(corrected, [listed]);
    expect(reconciled).toMatchObject({ rateId: adding.newRateId, revision: 1, price: "70" });
    record(commandFor(reconciled, attemptFor(first, reconciled, false, newId).ids));
    expect([...heads]).toEqual([[adding.newRateId, 2]]);
    expect(audits).toBe(2);
    // Nothing kept: the form stays an add. A saved rate's form is never touched.
    expect(reconcile(corrected, [])).toBe(corrected);
    // Changed by someone else since the add (advanced revision): whether the builder edited or not, and even if the
    // advanced revision returned to £65, reconcile binds to revision 1 (never replays rev 0, never adopts rev 2/3)
    // and unconfirmedConflict surfaces the advanced rate immediately.
    const rev2 = { ...listed, revision: 2, pencePerUnit: 7200 };
    const rev3Same = { ...listed, revision: 3, pencePerUnit: 6500 };
    for (const candidate of [adding, corrected]) {
      const bound = reconcile(candidate, [rev2]);
      expect(bound).toMatchObject({ rateId: adding.newRateId, revision: 1 });
      expect(() => record(commandFor(bound, attemptFor(first, bound, false, newId).ids))).toThrow("PRICE_BOOK_VERSION_CONFLICT");
      expect(reconcile(candidate, [rev3Same])).toMatchObject({ rateId: adding.newRateId, revision: 1 });
    }
    expect(unconfirmedConflict(adding, [rev2])).toEqual({ latest: rev2 });
    expect(unconfirmedConflict(adding, [rev3Same])).toEqual({ latest: rev3Same });
    // Existing rate after an unconfirmed edit: unchanged rev+1 stays replayable; different values, rev+2 or retired conflict immediately.
    const editing = { ...draftOf(listed), price: "70" };
    expect(reconcile(editing, [listed])).toBe(editing);
    expect(unconfirmedConflict(editing, [listed])).toBeNull();
    expect(unconfirmedConflict(editing, [{ ...listed, revision: 2, pencePerUnit: 7000 }])).toBeNull();
    expect(unconfirmedConflict(editing, [rev2])).toEqual({ latest: rev2 });
    expect(unconfirmedConflict(editing, [{ ...listed, revision: 3, pencePerUnit: 7000 }])).toEqual({ latest: { ...listed, revision: 3, pencePerUnit: 7000 } });
    expect(unconfirmedConflict(editing, [])).toEqual({ latest: null });
  });

  it("compares every differing field before Keep my changes", () => {
    const saved = row({ kind: "item", name: "Double socket", trade: "Electrics", unit: "each", pencePerUnit: 7200, markupBasisPoints: 0 });
    expect(conflictFields(draft({ price: "75" }), saved)).toEqual([{ label: "Price", saved: "£72.00", yours: "£75.00" }]);
    // Trade or kind changed elsewhere with the same name and price is still shown.
    expect(conflictFields(draft({ price: "72", trade: "Plumbing" }), saved)).toEqual([{ label: "Trade", saved: "Electrics", yours: "Plumbing" }]);
    expect(conflictFields(draft({ price: "72" }), saved)).toEqual([]);
    // Switching between fitted item and marked-up material compares kind, price/cost and markup.
    const materialSaved = row({ kind: "material", name: "Tile adhesive", trade: "Tiling", unit: "bag", pencePerUnit: 1800, markupBasisPoints: 1250 });
    expect(conflictFields(draft({ kind: "item", name: "Grey adhesive", trade: "Other", unit: "tub", price: "22", markup: "0" }), materialSaved)).toEqual([
      { label: "Kind", saved: "Material", yours: "Fitted item" },
      { label: "Trade", saved: "Tiling", yours: "Other" },
      { label: "Name", saved: "Tile adhesive", yours: "Grey adhesive" },
      { label: "Priced by", saved: "bag", yours: "tub" },
      { label: "Price / cost", saved: "£18.00", yours: "£22.00" },
      { label: "Markup", saved: "12.5%", yours: "None" },
    ]);
    // Two materials compare Your cost and Markup, and handle in-progress invalid text safely.
    expect(conflictFields({ ...draftOf(materialSaved), price: "19.50", markup: "20" }, materialSaved)).toEqual([
      { label: "Your cost", saved: "£18.00", yours: "£19.50" },
      { label: "Markup", saved: "12.5%", yours: "20%" },
    ]);
    expect(conflictFields({ ...draftOf(materialSaved), price: "bad", markup: "" }, materialSaved)).toEqual([
      { label: "Your cost", saved: "£18.00", yours: "bad" },
      { label: "Markup", saved: "12.5%", yours: "—" },
    ]);
  });

  it("says a failed list load changed nothing about a save", () => {
    expect(loadProblemText(undefined)).toBe("Your prices could not be loaded just now. Try again in a moment.");
    expect(loadProblemText("PRICE_BOOK_UNAVAILABLE")).not.toContain("Nothing was changed");
    expect(loadProblemText("UNAUTHENTICATED")).toContain("signed out");
    expect(saveProblemText("PRICE_BOOK_SESSION_CHANGED")).toContain("Nothing was saved");
    expect(unconfirmed("PRICE_BOOK_SESSION_CHANGED")).toBe(false);
    expect(saveProblemText("PRICE_BOOK_VERSION_CONFLICT")).toContain("Your changes are still here");
  });

  it("explains each result the way the price book decided it", () => {
    const rate = (name: string, id: string) => ({ rateId: `55555555-5555-4555-8555-${id}`, revision: 1, kind: "item" as const, name, trade: "Electrics" as const,
      unit: "each", pencePerUnit: name === "Socket" ? 4000 : 6500, markupBasisPoints: 0 });
    const book = [rate("Socket", "000000000001"), rate("Double socket", "000000000002")];
    const line = (description: string, unitPricePence: number | null = null) => ({ description, unit: "each", trade: "Electrics", unitPricePence });
    const [specific, said, joined, none] = priceFromBook([line("Fit six double sockets"), line("Fit a double socket", 7500), line("Fit sockets and switches"),
      line("Fit a cooker hood")], book);
    expect(explain(specific!)[2]).toBe("Priced from your prices: Double socket, £65.00 a unit.");
    expect(explain(said!)[2]).toBe("You said £75.00 a unit, so your said price is used.");
    expect(explain(joined!)[2]).toBe("Needs a price: this line names more than one item. Split it into one line per item.");
    expect(explain(none!)[2]).toBe("Needs a price: none of your prices fits this line. Nothing is guessed.");
    expect(explain({ source: "needs_price", unitPricePence: null, reason: "two_rates_fit" })[2]).toContain("two of your prices fit this line equally well");
  });

  it("checks a number in the line against the line's quantity, as the quote fill does", () => {
    const book = [{ rateId: "77777777-7777-4777-8777-000000000001", revision: 1, kind: "item" as const, name: "Panel door",
      trade: "Carpentry" as const, unit: "each", pencePerUnit: 12_000, markupBasisPoints: 0 }];
    const check = (quantity: string | null) => priceFromBook([{ description: "Fit 3 panel doors", unit: "each", trade: "Carpentry",
      unitPricePence: null, quantity }], book)[0]!.source;
    expect(check("3")).toBe("price_book");
    expect(check("1")).toBe("needs_price");
    expect(check(null)).toBe("needs_price");
  });

  it("refuses an item or material name no quote line could match, as the matcher decides, and allows it for labour", () => {
    expect(problems(draft({ kind: "material", name: "Self-levelling compound", unit: "bag" }))).toEqual([NAME_CANNOT_MATCH]);
    expect(problems(draft({ kind: "material", name: "Tongue and groove", unit: "m2", trade: "Carpentry" }))).toEqual([NAME_CANNOT_MATCH]);
    expect(problems(draft({ name: "Double socket (white)" }))).toEqual([NAME_CANNOT_MATCH]);
    expect(problems(draft({ kind: "material", name: "Self levelling compound", unit: "bag" }))).toEqual([]);
    expect(problems(draft({ kind: "material", name: "4 × 2 timber", unit: "m", trade: "Carpentry" }))).toEqual([]);
    expect(problems(draft({ kind: "labour", name: "Strip-out day", unit: "day", trade: "Strip-out" }))).toEqual([]);
  });

  it("gives each kind of price its own rule, and each rule's examples do what the matcher does", () => {
    const rate = ({ id, ...o }: { name: string; kind: "item" | "material" | "labour"; unit: string; trade: "Electrics" | "Plastering"; id: string }) =>
      ({ rateId: `66666666-6666-4666-8666-${id}`, revision: 1, pencePerUnit: 1000, markupBasisPoints: 0, ...o });
    const book = [rate({ name: "Double socket", kind: "item", unit: "each", trade: "Electrics", id: "000000000001" }),
      rate({ name: "Plaster", kind: "material", unit: "bag", trade: "Plastering", id: "000000000002" }),
      rate({ name: "Plastering day", kind: "labour", unit: "day", trade: "Plastering", id: "000000000003" })];
    const fit = (description: string, unit: string, trade: string) => {
      const [line] = priceFromBook([{ description, unit, trade, unitPricePence: null }], book);
      return line!.source === "price_book" ? line!.rate.name : null;
    };
    expect(fitRule("item")).toContain("“Fit six double sockets”");
    expect(fit("Fit six double sockets", "each", "Electrics")).toBe("Double socket");
    expect(fit("Fit six double sockets in the kitchen", "each", "Electrics")).toBeNull();
    expect(fitRule("material")).toContain("“Supply plaster” for “Plaster”");
    expect(fit("Supply plaster", "bag", "Plastering")).toBe("Plaster");
    expect(fit("Fit plaster", "bag", "Plastering")).toBeNull();
    expect(fitRule("labour")).toContain("“Plastering the kitchen ceiling” priced by the day for “Plastering day”");
    expect(fit("Plastering the kitchen ceiling", "day", "Plastering")).toBe("Plastering day");
    expect(fit("Supply and plaster the kitchen ceiling", "day", "Plastering")).toBeNull();
  });

  it("turns a refusal code into a plain message, and an unknown one into a safe default", () => {
    expect(problemText("PRICE_BOOK_COMMAND_CONFLICT")).toContain("changed somewhere else");
    expect(problemText("FORBIDDEN")).toContain("Only someone who can edit");
    expect(problemText(undefined)).toBe("Your prices could not be reached. Nothing was changed. Try again in a moment.");
  });
});
