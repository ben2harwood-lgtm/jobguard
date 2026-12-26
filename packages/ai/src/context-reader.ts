import { openUnsureUnderstanding, type UnsureSpan } from "./unsure-figures.js";
import { correctedReading, unresolvedChanges, type VoiceLine, type VoiceReading } from "./voice-correction.js";
import { checkUnderstandingNumbers, JOB_UNDERSTANDING_VERSION, jobUnderstandingV1, type JobTrade, type JobUnderstanding,
  type SpokenNumberReader } from "@jobguard/core";
import { excludedWorkLines, excludedWorkQuestion, retainedScheduledWork, documentRevision, CaptureFixtureError, allPricesGross, lotSaidFor, sharedLeadCount, saysMany, mentionsAmount, saidNumber, saysPriceNumber, groupCount, gluedPrice, amountPoints, grossQuestion, grossVat, grossVatBefore, paymentWords, amounts, correctionQuestion, invisibleFormat, leadingContentOffset, namedClause, mentionedAmounts, parseCaptureFixture, numberWords, plainDraft, plainItemBoundary, plainNextItem, plainRecognition, priceCondition, punctuatedWorkTitle, saidAmountOpen, spokenCorrection, startsWithCorrection, spokenCount, spokenVerb, spokenPounds, timing, total, trimSourceText, unpunctuatedSpeech, unplacedAmountQuestions, withdrawnWorkQuestions, visibleWorkText, workClause, type Cell, detachedOfferCondition, dictatedSpokenOffer, dictatedOfferMoney, correctionWorkClauses, correctionWorkQuestion, discountedLines, discountQuestion, wholeQuoteDiscountQuestion, estimatedPriceLines, estimatedPriceQuestion, revisedPriceLines, revisedPriceQuestion, withBareAmounts, bareAmountPrice, bareAmountQuestion } from "./capture-fixture-parser.js";
import { fieldPriceRecap, fieldRecapHolds, isHeldFieldPrice } from "./field-price-recap.js";
import { applyRateBasisHolds, rateBasisHolds } from "./rate-basis-holds.js";
import { applySupplierPriceHolds, supplierPriceHolds } from "./supplier-price-holds.js";
import { applyOptionPriceHolds, optionPriceHolds } from "./option-price-holds.js";
import { isHeldAmount, withoutHeldTotals, withPlacedAmounts, type HeldAmount } from "./held-prices.js";
import { applyMinimumChargeHolds, isMinimumChargeHeld, minimumChargeHolds, readingPlaced } from "./minimum-charge-holds.js";
import { applyAsidePriceHolds, asidePriceHolds, isAsidePriceHeld } from "./aside-price-holds.js";
import { namedPriceRecap } from "./named-price-recap.js";
import { hideRoomNumbers, markRoomMoves, misheardHallQuestion, misheardHalls, misheardHallSpans, roomLead, roomOnly, roomPart } from "./room-words.js";

/**
 * V2-SQ-C Reader A, the context reader. Code only: no model, no network, no spend. It reads one spoken
 * description into rooms and trade lines (job-understanding.v1). It carries a named room forward, maps words
 * to trades from a checked list and reads measures. Only an explicit correction naming one item in a spoken room
 * can revise a checked line. Other corrections and references stay open. Speech numbers pass `checkUnderstandingNumbers`;
 * sum-matched structured JOB/ITEM input is re-read exactly by the capture grammar.
 */
export const CONTEXT_READER_VERSION = "context-reader/1" as const;

// ---- Numbers, read by the same parsers as the transcript (`amounts`, `spokenPounds`) ------------------------
const digitAmount = /^£?((?:0|[1-9]\d{0,10}|[1-9]\d{0,2}(?:,\d{3})+)(?:\.\d{1,2})?)$/u;
const toPence = (digits: string) => {
  const [whole, minor = ""] = digits.replace(/,/gu, "").split(".");
  return Number(BigInt(whole!) * 100n + BigInt(minor.padEnd(2, "0")));
};
/** "6 grand", "4.5k", "six grand": thousands only when the words are exactly one such amount. */
function thousands(words: string): number | null {
  const digits = /^(\d{1,4})(?:\.(\d{1,3}))?\s*(?:grand|k)$/iu.exec(words);
  if (digits) return Number(BigInt(digits[1]!) * 100_000n + BigInt((digits[2] ?? "").padEnd(3, "0")) * 100n);
  const spoken = /^(.+?)\s+grand$/iu.exec(words);
  const value = spoken && !/\d/u.test(spoken[1]!) ? spokenPounds(spoken[1]!) : null;
  return value !== null && value > 0 && value < 1000 ? value * 100_000 : null;
}
/** Keep number checks inside the same item boundaries that the context reader passes to plainDraft. */
function itemClauses(text: string): string[] {
  const clauses: string[] = [];
  const recognition = plainRecognition(text);
  const isNextItem = (next: string, from: number) => plainNextItem(next, isWork, isTiming, recognition.totalAt(from));
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const separator = plainItemBoundary(text, i, start, isNextItem, recognition);
    if (separator) {
      clauses.push(text.slice(start, i)); start = i + separator; i = start - 1;
    }
  }
  clauses.push(text.slice(start));
  return clauses;
}
export const spokenNumbers: SpokenNumberReader = {
  namedPrices: text => {
    const scheduled = retainedScheduledWork(text);
    if (scheduled?.chunk.recap) return [scheduled.chunk.recap];
    const named = namedPriceRecap(text, amounts);
    if (named.length) return named;
    return fieldPriceRecap(text, amounts)?.chunks.flatMap(chunk => chunk.recap ? [chunk.recap] : []) ?? [];
  },
  money(words) {
    if (invisibleFormat.test(words)) return null;
    const text = words.trim();
    const found = amounts(text);
    if (found.length === 1 && found[0]!.text === text) return found[0]!.pence;
    if (found.length) return null;
    const bare = digitAmount.exec(text);
    if (bare) return toPence(bare[1]!);
    // Q137: a bare spoken amount the reader placed as a price ("Fit new toilet, one hundred and fifty") checks like a
    // bare digit price ("…, 150"): the words must be one well-formed amount.
    const grand = thousands(text);
    if (grand !== null) return grand;
    const spoken = /^[\p{L}\s'’-]+$/u.test(text) ? spokenPounds(text) : null;
    return spoken === null ? null : spoken * 100;
  },
  count(words) {
    const text = words.trim().toLowerCase();
    if (/^(?:0|[1-9]\d{0,5})(?:\.\d{1,3})?$/u.test(text)) return Number(text);
    if (!/^[a-z]+(?:[\s-][a-z]+)?$/u.test(text) || /pounds|quid|hundred|thousand/u.test(text)) return null;
    return spokenPounds(text);
  },
  // The same said-amount guards as the reader's own line prices (V2-SQ-M), on the amount's own work clause only:
  // another item in the same sentence ("…, fit a handle for twenty pounds and fifty pence") never opens this one.
  open: (before, after, unit) => {
    let ownBefore = itemClauses(before).at(-1) ?? before;
    // A source window without its punctuation may split "I could also tile" at "also".
    // Keep the adjacent offer wording so the numeric checker sees who declined this job.
    const optional = /\b(?:(?:i|we)\s+)?could\s+also\s+$/iu.exec(before.slice(0, before.length - ownBefore.length));
    if (optional) ownBefore = optional[0] + ownBefore;
    let ownAfter = itemClauses(after)[0] ?? after;
    // "paint wall £300 cancel that door": a withdrawal naming other work belongs to that work (the draft resolves
    // it), never to this amount. One that names this work ("… cancel that wall") still opens it.
    // RT-FIX-19 round 6: "cancel the door at £100" names the door although it repeats a price.
    const named = /^\s*(?:and\s+|then\s+)?(?:scratch|scrap|forget|cancel)\s+(?:that|the|this)?\s*([\p{L}\s'-]+?)\s*(?:[.,;!?]|$|\s(?:at|for)\s+(?:£|\d)|£|\d)/iu.exec(ownAfter);
    const stop = new Set(["that", "the", "this", "a", "an", "one", "bit", "item", "line", "price", "it", "and", "then"]);
    const nouns = (value: string) => (value.toLowerCase().match(/\p{L}+/gu) ?? []).filter(word => !stop.has(word));
    // RT-FIX-19 round 5: the whole name decides ("… back door £120 cancel the front door" names other work).
    // RT-FIX-19 round 7: a name that also fits an earlier item ("cancel the door" after the front door and the back
    // door) is ambiguous: it is asked about, never applied to this amount.
    const earlierItems = itemClauses(before).slice(0, -1);
    if (named && nouns(named[1]!).length && (!nouns(named[1]!).every(word => nouns(ownBefore).includes(word))
      || earlierItems.some(item => nouns(named[1]!).every(word => nouns(item).includes(word))))) ownAfter = "";
    return saidAmountOpen(ownBefore, ownAfter, unit === undefined ? "open" : "line", unit);
  },
};
/** Structural equality: the same values whatever the key order (a re-serialised draft is still the same draft). */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const keys = Object.keys(a).filter(key => (a as Record<string, unknown>)[key] !== undefined);
  const other = Object.keys(b).filter(key => (b as Record<string, unknown>)[key] !== undefined);
  return keys.length === other.length && keys.every(key => Object.hasOwn(b, key) && sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}
/** The rate, supplier and option holds over the text, reading the room totals placed so far as amounts too. */
const heldAmountsIn = (text: string, placed: readonly { pence: number; provenance: Parameters<typeof isHeldAmount>[2] }[]): HeldAmount[] => {
  const read = withPlacedAmounts(amounts, placed.map(price => ({ value: price.pence, provenance: price.provenance })));
  return [...rateBasisHolds(text, read), ...supplierPriceHolds(text, read), ...optionPriceHolds(text, read)];
};
/** Reader B (SQ-G) passes its output through the same check. */
export const checkSpokenNumbers = (understanding: JobUnderstanding, sourceText: string, options?: { unsure?: readonly UnsureSpan[] }) => {
  // The review flag is never authority. Only the exact reading reconstructed from the source can
  // bind numbers across sentences. Otherwise open the changed line, and ask about it, before the normal checks.
  const flagged = understanding.lines.find((line: VoiceLine) => line.correctedByVoice || line.correctionSpans);
  if (flagged) {
    const words = flagged.unitPricePence.provenance;
    if (words.kind === "extracted") {
      // FV-01 (#1435 review 2, finding 3): the money, quantities, bases and citations decide, as for the structured
      // reading below. The reader's own timeline and an added review question never change them, so a second check of
      // a checked reading gives the same result.
      const { timeline: _, questions: own, ...record } = readSpokenJob(words.span.sourceId, sourceText, options);
      const { timeline: _given, questions: asked, ...money } = understanding as JobUnderstanding & { timeline?: unknown };
      if (sameValue(money, record)) {
        const merged = [...own, ...asked.filter(question => !own.some(item => sameValue(item, question)))];
        if (merged.length <= 200) return { ...record, questions: merged };
      }
    }
    // FV-01 (finding 1): an opened line always asks. Its description is inferred once the count was corrected, so no
    // later lookup by its words would ask for it.
    const questions = [...understanding.questions];
    const lines = understanding.lines.map(({ correctedByVoice, correctionSpans, ...line }: VoiceLine, lineIndex) => {
      if (!correctedByVoice && !correctionSpans) return line;
      const said = correctionSpans?.[1];
      const text = correctionQuestion(said ? sourceText.slice(said.start, said.end) : line.description.value);
      if (!questions.some(question => question.lineIndex === lineIndex && question.text === text)) {
        const question = { text, lineIndex };
        if (questions.length < 200) questions.push(question);
        else questions[questions.length - 1] = question;
      }
      return openNumbers(line);
    });
    understanding = { ...understanding, lines, questions };
  }
  // Only an exact re-parse of the entire structured result can bypass the speech checker.
  // A mutated draft (including its questions/citations) still takes the normal fail-closed check.
  const provenance = understanding.title.provenance;
  const structured = provenance.kind === "extracted" ? structuredTitleTotal(provenance.span.sourceId, sourceText) : null;
  // RT-FIX-19 round 6: the money, quantities, bases and citations decide; an added review question never changes them.
  if (structured) {
    const { questions: asked, ...money } = understanding, { questions: own, ...record } = structured;
    if (sameValue(understanding, structured)) return structured;
    if (sameValue(money, record)) {
      const merged = [...own, ...asked.filter(question => !own.some(item => sameValue(item, question)))];
      // RT-FIX-19 round 7 (P3): the merged questions keep the contract's 200-question limit.
      if (merged.length > 200) throw new CaptureFixtureError("FIXTURE_STRUCTURE_REQUIRED");
      return { ...structured, questions: merged };
    }
  }
  // Reader B must also reject retracted numbers, even when its own proposed output kept them.
  // Reuse the draft's correction targets, including back-references across sentences.
  const check = (candidate: JobUnderstanding) => {
    const dictated = dictatedSpokenOffer(sourceText);
    const useDictated = dictated && !spokenNumbers.namedPrices?.(sourceText).length;
    const reader: SpokenNumberReader = useDictated ? {
      ...spokenNumbers,
      namedPrices: () => [dictated.binding],
      money: words => words === sourceText.slice(dictated.binding.priceStart, dictated.binding.priceEnd)
        ? dictatedOfferMoney(words) : spokenNumbers.money(words),
    } : spokenNumbers;
    const output = checkUnderstandingNumbers(candidate, sourceText, reader);
    const fieldHolds = fieldRecapHolds(sourceText, amounts);
    if (fieldHolds.length) {
      output.lines = output.lines.map(line => isHeldFieldPrice(fieldHolds, line.unitPricePence.value, line.unitPricePence.provenance)
        ? { ...line, priceBasis: "none", unitPricePence: { value: null,
          provenance: { kind: "defaulted", note: "Confirm whether this named work is in scope before quoting" } } } : line);
      output.areaPrices = output.areaPrices.filter(price => !isHeldFieldPrice(fieldHolds, price.pence, price.provenance));
      if (output.wholeJobPrice && isHeldFieldPrice(fieldHolds, output.wholeJobPrice.pence, output.wholeJobPrice.provenance))
        output.wholeJobPrice = null;
      output.questions.push(...fieldHolds.map(item => ({ text: item.question })));
    }
    // XM-1 rate basis, XM-6 supplier and XM-4 option holds, the same as the capture reader's. A held amount is never kept as
    // a line, room or whole-job price; each hold's question is asked once. #1398 desktop review P2-6: the amounts read
    // include this reader's own placed figures.
    const placedSpans = () => [...output.lines.map(line => line.unitPricePence),
      ...output.areaPrices.map(price => ({ value: price.pence, provenance: price.provenance })),
      ...(output.wholeJobPrice ? [{ value: output.wholeJobPrice.pence, provenance: output.wholeJobPrice.provenance }] : [])];
    type Line = (typeof output.lines)[number];
    const hold = <H extends HeldAmount>(holds: H[], apply: (holds: H[], lines: Line[], open: (line: Line) => Line) => { lines: Line[]; questions: string[] }, note: string) => {
      const held = apply(holds, output.lines, line => ({ ...line, priceBasis: "none" as const,
        unitPricePence: { value: null, provenance: { kind: "defaulted" as const, note } } }));
      output.lines = held.lines;
      output.questions.push(...[...held.questions, ...withoutHeldTotals(output, holds).filter(text => !held.questions.includes(text))].map(text => ({ text })));
    };
    hold(rateBasisHolds(sourceText, withPlacedAmounts(amounts, placedSpans())), applyRateBasisHolds, "The price basis was not settled; confirm the price");
    hold(supplierPriceHolds(sourceText, withPlacedAmounts(amounts, placedSpans())), applySupplierPriceHolds, "A supplier's price or uncharged material; confirm the price");
    // #1398 desktop round 2 P1-3: the option holds read the amounts said with money words, not every placed room or
    // whole-job figure.
    // #1399 desktop round 2 P2-7: this reader also places bare figures ("Fit the oak door for 110") that the amount reader
    // leaves out, so its own extracted line prices are read as amounts too.
    const optionAmounts = (value: string) => {
      const read = amounts(value);
      const extra = output.lines.flatMap(({ unitPricePence: price }) => {
        if (price.value === null || price.provenance.kind !== "extracted") return [];
        const { start, end } = price.provenance.span;
        return end > value.length || read.some(amount => amount.index < end && amount.index + amount.text.length > start) ? []
          : [{ text: value.slice(start, end), index: start, pence: price.value as number | null }];
      });
      return extra.length ? [...read, ...extra].sort((a, b) => a.index - b.index) : read;
    };
    hold(optionPriceHolds(sourceText, optionAmounts), applyOptionPriceHolds, "One of several options not yet chosen; confirm the price");
    // XM-5: the same minimum-charge, excess and deposit holds as the capture reader.
    const minimumHolds = minimumChargeHolds(sourceText, readingPlaced(amounts, [...output.lines.map(line => line.unitPricePence),
      ...output.areaPrices.map(price => ({ value: price.pence, provenance: price.provenance })),
      ...(output.wholeJobPrice ? [{ value: output.wholeJobPrice.pence, provenance: output.wholeJobPrice.provenance }] : [])]));
    const minimumHeld = applyMinimumChargeHolds(minimumHolds, output.lines, line => ({ ...line, priceBasis: "none" as const,
      unitPricePence: { value: null, provenance: { kind: "defaulted" as const, note: "A minimum charge, excess or deposit; confirm the price" } } }));
    output.lines = minimumHeld.lines;
    output.questions.push(...minimumHeld.questions.map(text => ({ text })));
    // Desktop review P1-5: a room or whole-job total read from the same held amount is dropped and asked once.
    const heldTotals = new Set<string>();
    output.areaPrices = output.areaPrices.filter(price => {
      const hold = isMinimumChargeHeld(minimumHolds, price.pence, price.provenance);
      if (hold) heldTotals.add(hold.question);
      return !hold;
    });
    const wholeHold = output.wholeJobPrice && isMinimumChargeHeld(minimumHolds, output.wholeJobPrice.pence, output.wholeJobPrice.provenance);
    if (wholeHold) { heldTotals.add(wholeHold.question); output.wholeJobPrice = null; }
    output.questions.push(...[...heldTotals].filter(text => !minimumHeld.questions.includes(text)).map(text => ({ text })));
    // XM-9: the same aside holds as the capture reader.
    // Desktop review P2-6: this reader also places bare figures ("Fit a door for 300, free of charge") that the amount
    // reader leaves out, so its own extracted prices are read as amounts too.
    const asideSpans = [...output.lines.map(line => line.unitPricePence), ...output.areaPrices.map(price => ({ value: price.pence, provenance: price.provenance })),
      ...(output.wholeJobPrice ? [{ value: output.wholeJobPrice.pence, provenance: output.wholeJobPrice.provenance }] : [])];
    const asideHolds = asidePriceHolds(sourceText, value => {
      const read = amounts(value);
      const extra = asideSpans.flatMap(price => {
        if (price.value === null || price.provenance.kind !== "extracted") return [];
        const { start, end } = price.provenance.span;
        return read.some(amount => amount.index < end && amount.index + amount.text.length > start) ? []
          : [{ text: value.slice(start, end), index: start, pence: price.value as number | null }];
      });
      return extra.length ? [...read, ...extra].sort((a, b) => a.index - b.index) : read;
    });
    const asideHeld = applyAsidePriceHolds(asideHolds, output.lines, line => ({ ...line, priceBasis: "none" as const,
      unitPricePence: { value: null, provenance: { kind: "defaulted" as const, note: "An amount said as an aside; confirm the price" } } }));
    output.lines = asideHeld.lines;
    output.questions.push(...asideHeld.questions.map(text => ({ text })));
    // Desktop review P2-7: a room or whole-job total read from the same held amount is dropped and asked once.
    const asideTotals = new Set<string>();
    output.areaPrices = output.areaPrices.filter(price => {
      const hold = isAsidePriceHeld(asideHolds, price.pence, price.provenance);
      if (hold) asideTotals.add(hold.question);
      return !hold;
    });
    const wholeAside = output.wholeJobPrice && isAsidePriceHeld(asideHolds, output.wholeJobPrice.pence, output.wholeJobPrice.provenance);
    if (wholeAside) { asideTotals.add(wholeAside.question); output.wholeJobPrice = null; }
    output.questions.push(...[...asideTotals].filter(text => !asideHeld.questions.includes(text)).map(text => ({ text })));
    const placedPrices = [...output.lines.map(line => line.unitPricePence),
      ...output.areaPrices.map(price => ({ value: price.pence, provenance: price.provenance })),
      ...(output.wholeJobPrice ? [{ value: output.wholeJobPrice.pence, provenance: output.wholeJobPrice.provenance }] : [])];
    output.questions.push(...unplacedAmountQuestions(sourceText, placedPrices,
      output.questions.map(question => question.text)).map(text => ({ text })));
    output.questions.push(...withdrawnWorkQuestions(sourceText, output.lines, output.questions.map(question => question.text)).map(text => ({ text })));
    if (output.questions.length > 200) throw new CaptureFixtureError("FIXTURE_STRUCTURE_REQUIRED");
    return output;
  };
  const corrections = spokenCorrection.test(sourceText) || documentRevision(sourceText) || /\b(?:corrected\s+quote|current\b[^.;!?]{0,60}\bprice)\b/iu.test(sourceText) ? plainDraft(sourceText, isWork, isTiming).corrections : [];
  corrections.push(...unresolvedChanges(sourceText, understanding.lines));
  if (!corrections.length) return check(understanding);
  const questions = [...understanding.questions];
  const corrected = (provenance: JobUnderstanding["lines"][number]["description"]["provenance"]) => provenance.kind === "extracted"
    ? corrections.find(chunk => chunk.start < provenance.span.end && chunk.start + chunk.value.length > provenance.span.start) : undefined;
  const ask = (chunk: Cell, lineIndex?: number) => {
    const text = correctionQuestion(chunk.correction!);
    if (questions.some(question => question.text === text && question.lineIndex === lineIndex)) return;
    const question = { text, ...(lineIndex === undefined ? {} : { lineIndex }) };
    if (questions.length < 200) questions.push(question);
    else {
      const at = questions.findIndex(item => item.lineIndex === lineIndex);
      questions[at >= 0 ? at : questions.length - 1] = question;
    }
  };
  const lines = understanding.lines.map((line, index) => {
    const chunk = corrected(line.description.provenance);
    if (!chunk) return line;
    ask(chunk, index);
    return openNumbers(line);
  });
  const areaPrices = understanding.areaPrices.filter(price => {
    const chunk = corrected(price.provenance);
    if (chunk) ask(chunk);
    return !chunk;
  });
  let wholeJobPrice = understanding.wholeJobPrice;
  const whole = wholeJobPrice && corrected(wholeJobPrice.provenance);
  if (whole) { ask(whole); wholeJobPrice = null; }
  for (const chunk of corrections) if (total.test(chunk.value)) ask(chunk);
  const uniquePriceQuestions = questions.filter(question => !/^Confirm price:/u.test(question.text)
    || !questions.some(correction => correction.lineIndex === question.lineIndex && /^A spoken correction/u.test(correction.text)
      && mentionedAmounts(question.text).every(amount => correction.text.includes(amount.text))));
  return check({ ...understanding, lines, areaPrices, wholeJobPrice, questions: uniquePriceQuestions });
};

// ---- Rooms ---------------------------------------------------------------------------------------------------
const OUTSIDE = /^(?:.*\s)?(?:garden|roof|back|front|outside)$/iu;
const roomMention = new RegExp(`(?<![\\p{L}])(?:out the (?:back|front)|${roomPart}(?:\\s+and\\s+(?:the\\s+)?${roomPart})?)(?![\\p{L}])(?!\\s+(?:walls?|fences?|gates?|sheds?|paths?|taps?)\\b)`, "iu");
const indoorSurface = new RegExp(`(?<![\\p{L}])(${roomPart})\\s+(?:walls?|ceilings?)(?![\\p{L}])`, "iu");
const leadingRoom = new RegExp(`^${roomLead}(${roomPart}(?:\\s+and\\s+(?:the\\s+)?${roomPart})?|back|front)[\\s,:-]+`, "iu");
/** "new suite supply and fit 3200": a verb with no object of its own finishes the item before it. */
const bareVerb = /^(?:supply and fit|supply and install|supply|fit|install|fitted|supplied)(?:\s+(?:£?\d[\d,.]*(?:\s*(?:grand|k))?|for\b.*|at\b.*))?$/iu;
/** A bare room at the end of continuous speech ("… fit new units bathroom", "… then the kitchen") opens the next item's room. */
const trailingRoomWords = new RegExp(`\\s+((?:and\\s+)?then\\s+(?:the\\s+)?)?(${roomPart}(?:\\s+and\\s+(?:the\\s+)?${roomPart})?)$`, "iu");
const tiedWord = /(?:^|\s)(?:the|a|an|old|new|existing|of|to|for|with|from|into|out|up|down|in|on|my|your|their|his|her|this|that)$/iu;
function trailingRoom(value: string): RegExpExecArray | null {
  const match = trailingRoomWords.exec(value);
  if (!match || match.index === 0) return null;
  return match[1] || !tiedWord.test(value.slice(0, match.index)) ? match : null;
}

const roomName = (words: string) => {
  const name = words.trim().replace(/\s+/gu, " ").replace(/^out the /iu, "");
  const lower = name.toLowerCase().replace(/\bwc\b/gu, "WC");
  return lower.charAt(0).toUpperCase() + lower.slice(1);
};
const keyOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "").slice(0, 80) || "area";
function stripLeadingRoom(value: string, alreadyVisible = false): { room: string; rest: string; offset: number } | null {
  const leading = leadingContentOffset(value);
  const match = leadingRoom.exec(value.slice(leading));
  if (!match) return null;
  // "the kitchen first take out …", "Downstairs WC just a new toilet": filler words before the work.
  const filler = /^(?:(?:first|next|then|now|also|just)\s+)+/iu.exec(value.slice(leading + match[0].length))?.[0] ?? "";
  const rest = value.slice(leading + match[0].length + filler.length);
  // "Kitchen refit", "Loft conversion": a job title, not work in a room.
  if (/^(?:refit|re-fit|refurb(?:ishment)?|job|conversion|renovation|makeover|works?)\b[\s.]*$/iu.test(rest)) return null;
  return rest && (isVerb(rest, alreadyVisible) || filler && /^a\s+new\b/iu.test(rest)) ? { room: roomName(match[1]!), rest, offset: leading + match[0].length + filler.length } : null;
}
/** The reader's extra work verbs; "make that eight" or "it's four" are corrections, never work. */
const extraVerb = /^(?:box(?:ing)? in|add|re-?(?:plaster|paint|tile|wire|skim|point|place|felt|grout|hang|fit)|dig|move|get the|have the|knock|take|swap|put|run|board)\b/iu;
function isVerb(value: string, alreadyVisible = false) {
  value = alreadyVisible ? value : visibleWorkText(value);
  return !startsWithCorrection(value) && (workClause(value, true) || extraVerb.test(value));
}
/** "Mrs Patel 14 Orchard Road full rewire of the house five thousand two hundred": the work starts at the verb. */
function lateWorkAt(value: string): number | null {
  const at = /\s(?:(?:full|complete|whole)\s+)?(?=(?:re-?wire|rewiring|re-?plaster|strip|rip|fit|paint|tile|plaster|skim|lay|build|replace|decorate)\b)/iu.exec(value);
  if (!at || visibleWorkText(value.slice(0, at.index)).trimEnd().split(/\s+/u).length < 2 || isVerb(value)) return null;
  return /\d|\b(?:hundred|thousand|grand|pounds|quid)\b/iu.test(value.slice(at.index)) ? at.index + 1 : null;
}
const isWork = (value: string, alreadyVisible = false) => isVerb(value, alreadyVisible) || stripLeadingRoom(value, alreadyVisible) !== null;
/** "take down the old fence" is work, not a timing note. */
const isTiming = (value: string, alreadyVisible = false) => {
  const visible = alreadyVisible ? value : visibleWorkText(value);
  return timing.test(visible);
};

// ---- Trades ---------------------------------------------------------------------------------------------------
/** Checked word list; the first match wins. Strip-out is the verb at the start. */
const TRADE_WORDS: [JobTrade, RegExp][] = [
  ["Strip-out", /^(?:rip(?:ping)? out|strip(?:ping)? out|strip|remove|removing|clear|take out|knock out|demolish)\b/iu],
  ["Carpentry", /\b(?:box(?:ing)? in|(?:loft )?ladders?)\b/iu],
  ["Flooring", /\bboard(?:ing)? (?:it )?out\b/iu],
  ["Electrics", /\b(?:sparky|electrician|sockets?|switch(?:es)?|consumer unit|fuse ?box|rewire|wiring|lights?|lighting|spotlights?|downlights?|extractor fan)\b/iu],
  ["Plumbing", /\b(?:plumber|suite|basin|sink|toilet|wc|radiators?|vanity|boiler|taps?|shower|bath|pipes?|pipework|waste)\b/iu],
  ["Tiling", /\b(?:tiles?|tiling|tiled|grout|splashback)\b/iu],
  ["Plastering", /\b(?:skim|plaster(?:ing)?|plasterboard|board(?:ing)?|render)\b/iu],
  ["Decorating", /\b(?:paint(?:ing)?|coats?|gloss|emulsion|decorat(?:e|ing)|wallpaper|undercoat|prime)\b/iu],
  ["Kitchen fitting", /\b(?:units?|worktops?|cabinets?|base units|wall units|kitchen)\b/iu],
  ["Carpentry", /\b(?:doors?|skirting|architraves?|handrails?|banisters?|frames?|shelves|shelving|stud wall|joists?|stairs)\b/iu],
  ["Flooring", /\b(?:laminate|carpet|vinyl|lvt|floorboards|flooring|engineered oak)\b/iu],
  ["Roofing", /\b(?:roof|velux|roof windows?|slates?|gutters?|guttering|flashing|fascias?|soffits?|chimney)\b/iu],
  ["Brickwork", /\b(?:brick(?:s|work)?|pointing|repoint|block ?work|lintel)\b/iu],
  ["Groundworks", /\b(?:dig|footings?|foundations?|drainage|patio|driveway|slab)\b/iu],
];
export function tradeOf(description: string, room: string | null): { trade: JobTrade; word: string | null } {
  for (const [trade, words] of TRADE_WORDS) {
    const match = words.exec(visibleWorkText(description));
    if (match) return { trade, word: match[0] };
  }
  // "fit new ones" in the kitchen: the room says what is being fitted.
  if (room && /kitchen/iu.test(room) && /^(?:fit|install|supply)\b/iu.test(visibleWorkText(description))) return { trade: "Kitchen fitting", word: "kitchen" };
  // "supply and fit" in a bathroom: the room says the suite is being fitted. ("strip out" already matched Strip-out.)
  if (room && /\b(?:bath ?room|en[- ]?suite|wc|cloakroom)\b/iu.test(room) && /^(?:fit|install|supply)\b/iu.test(visibleWorkText(description))) return { trade: "Plumbing", word: "bathroom" };
  return { trade: "Other", word: null };
}

// ---- Lines ----------------------------------------------------------------------------------------------------
const numberWord = `(?:${Object.keys(numberWords).sort((a, b) => b.length - a.length).join("|")})`;
const reference = /\b(?:same again|same as|ditto|the same in)\b/iu;
/** After a comma, more work is fine; another amount, an alternative or a correction leaves the price open. */
const plainCommaTail = /^\s*,(?![^]*(?:\d|\b(?:or|no|nah|actually|sorry|make that|maybe|could be|one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|grand|quid|pounds?)\b))/iu;
const measure = new RegExp(`(?:(about|around|roughly|approximately)\\s+)?(\\d{1,4}(?:\\.\\d{1,2})?|${numberWord})\\s+(square\\s+met(?:re|er)s?|sq(?:uare)?\\.?\\s?m|m2|m²|linear\\s+met(?:re|er)s?|met(?:re|er)s?)(?![\\p{L}])`, "iu");
const perMetre = new RegExp(`(?:\\bat|,)\\s+(£?\\d[\\d,]*(?:\\.\\d{1,2})?(?:\\s*(?:pounds|quid))?|${numberWord}(?:[\\s-]+(?:and\\s+)?(?:${numberWord}|hundred)){0,12}\\s+(?:pounds|quid))\\s+(?:a|per|each)\\s+(?:square\\s+|linear\\s+)?met(?:re|er)\\b`, "iu");
// "for 2400", "at 300", ", 650" at the end: a bare figure in a price position is a price in pounds.
const pricedBare = /(?:\b(?:for|at)\s+|,\s*)(£?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?(?:\s*(?:grand|k))?)(?=\s*(?:each|apiece|a piece)?\s*$|\s*,|\s+(?:a|an|per)\s+[\p{L}-]+\s*$)/iu;
const strayNumber = /(?<![\p{L}\p{N}£.,])(\d{2,}(?:,\d{3})*(?:\.\d{1,2})?|\d+\s*(?:grand|k))(?![\p{L}\p{N}])/iu;
const strayWords = new RegExp(`(?:(?:${numberWord}|a)[\\s-]+(?:and\\s+)?){1,12}(?:hundred|thousand|grand)(?:[\\s-]+(?:and\\s+)?(?:${numberWord}|hundred)){0,12}`, "iu");
// VAT words after a price never change the number; they add a VAT question (the parser's rule, #1033).
const vatTail = "(?:\\s+(?:plus|\\+|inc|incl|including|inclusive\\s+of|ex|excl|excluding|exclusive\\s+of|no)\\.?(?:\\s+vat)?)";
const vatWords = /\bvat\b|\b(?:inc|incl|ex|excl)\.?$/iu;
const vatOnly = new RegExp(`^[\\s,]*${vatTail}\\.?$`, "iu");
const includedTail = /^[\s,]*(?:plus(?:\s+materials)?|labour only)\s*$/iu;
const eachAfter = new RegExp(`^\\s*(?:each|apiece|a piece)${vatTail}?\\.?\\s*$`, "iu");
const perAfter = new RegExp(`^\\s+(?:per|an?)\\s+([\\p{L}-]+)${vatTail}?\\.?$`, "iu");
/** "a door" or "per door" is per-item only for the line's own counted thing: "six doors at fifty pounds a door". */
// Rate qualifier guard: "a/an/per <noun>" right after an amount is a rate whatever follows it.
const perAnyAfter = /^\s+(?:per|an?)\s+([\p{L}-]+)(?![\p{L}])/iu;
const countedBefore = new RegExp(`(?:\\d{1,4}|${numberWord})\\s+(?:[\\p{L}-]+\\s+){0,2}([\\p{L}-]+)\\s+(?:for|at)\\s*$`, "iu");
function sameUnit(unit: string, perWord: string): boolean {
  const a = unit.toLowerCase(), b = perWord.toLowerCase();
  return [a, `${a}s`, `${a}es`].includes(b) || [`${b}s`, `${b}es`].includes(a);
}
const vatQuestion = (value: string) => `Confirm VAT: you said “${value.slice(0, 400)}”. The price is kept as said; VAT is not added or taken off.`;
// #1132 pre-review 7309821189 P1-3: a number followed by price words ("eighty including parts", "250 cash", "300 labour")
// may be the price, never a count: it is left for the price question.
const notCounted = /^(?:coats?|days?|weeks?|hours?|men|lads|pounds|quid|grand|hundred|thousand|times|layers|percent|metres?|meters?|square|sq|m2|m²|of|the|a|an|and|or|to|in|on|for|at)$/iu;
// RT-FIX-21 fail-safe round: a price word after a number ("eighty including parts", "250 cash") is not a count, and
// a describing word ("2 fitted wardrobes") may hide one. Either way the number is never kept and a later number is
// never taken in its place (pre-review 7310501904 P1-3/P1-4): a number above one before these words asks.
const priceOrDescribingWord = /^(?:cash|labou?r|including|inc|incl|plus|parts|materials?|all|total|ex|excl|excluding|vat|net|gross|odd|ish|only|flat|fixed|supplied|fitted|altogether|each|apiece|per|quote|quoted|tops|max|maximum|minimum|min)$/iu;

type Field<T> = { value: T; provenance: { kind: "extracted"; span: { sourceId: string; sourceVersion: 1; start: number; end: number } }
  | { kind: "inferred" | "defaulted"; note: string } };
type Built = { line: JobUnderstanding["lines"][number]; questions: string[] };

function readLine(sourceId: string, chunk: Cell, areaKey: string, room: string | null, holdPrice: boolean, sharedCount = false, afterChunk = ""): Built {
  const cite = (start: number, length: number) => ({ kind: "extracted" as const, span: { sourceId, sourceVersion: 1 as const, start: chunk.start + start, end: chunk.start + start + length } });
  const value = chunk.value, questions: string[] = [];
  let descriptionEnd = value.length;
  let quantity: Field<string | null> = { value: null, provenance: { kind: "defaulted", note: "Not said; confirm before quoting" } };
  let unit: Field<string | null> = { value: null, provenance: { kind: "defaulted", note: "Not said; confirm before quoting" } };
  let price: Field<number | null> = { value: null, provenance: { kind: "defaulted", note: "Price not said exactly; never invented" } };
  let priceBasis: JobUnderstanding["lines"][number]["priceBasis"] = "none";
  let perWord: string | null = null, perCountAt = -1, keptCountAt = -1, vatSaid = false;
  const label = () => value.slice(0, descriptionEnd).trim().replace(/[\s,]+$/u, "").slice(0, 160);

  const m = measure.exec(value);
  if (m) {
    const at = m.index + (m[1] ? m[0].indexOf(m[2]!, m[1].length) : 0);
    quantity = { value: String(spokenNumbers.count(m[2]!) ?? ""), provenance: cite(at, m[2]!.length) };
    if (!quantity.value) quantity = { value: null, provenance: { kind: "defaulted", note: "Measure not read exactly" } };
    unit = { value: /square|sq|m2|m²/iu.test(m[3]!) ? "m²" : "m", provenance: cite(m.index + m[0].length - m[3]!.length, m[3]!.length) };
    if (m[1]) questions.push(`You said “${m[0]}” for “${value.slice(0, m.index).trim().slice(0, 120)}”. Confirm the measured quantity.`);
    // RT-FIX-21 repair 4: a range or fraction before the measure ("10 to 12 square metres", "1/2 metre") is not one quantity.
    const rangeBefore = new RegExp(`(?:\\d|\\b(?:${numberWord}))\\s*(?:to|or|-|–|—|/)\\s*$|/\\s*$`, "iu").test(value.slice(Math.max(0, m.index - 24), m.index));
    if (rangeBefore) {
      quantity = { value: null, provenance: { kind: "defaulted", note: "A range or fraction was said; confirm the quantity" } };
      questions.push(`You said “${value.slice(0, 300)}”. Confirm the measured quantity: a range or fraction was said.`);
    }
    const rate = rangeBefore ? null : perMetre.exec(value);
    if (rate && !holdPrice) {
      const pence = spokenNumbers.money(rate[1]!);
      // A second rate or a correction after this one ("60 a metre, or 80 a metre") leaves the rate open.
      const tail = value.slice(rate.index + rate[0].length);
      const vat = vatOnly.test(tail);
      const at = rate.index + rate[0].indexOf(rate[1]!);
      // RT-FIX-21 item 10: "30 square metres at 25 a linear metre": the rate is for a different unit, so it stays open.
      const mismatch = /square|sq|m2|m²/iu.test(m[3]!) ? /\blinear\s|\bper\s+met(?:re|er)\b/iu.test(rate[0]) : /^linear/iu.test(m[3]!) && /\bsquare\s/iu.test(rate[0]);
      if (pence !== null && mismatch) questions.push(`Confirm the rate and its unit: ${value.slice(0, 430)}`);
      else if (pence !== null && saidAmountOpen(hideRoomNumbers(value).slice(0, at), hideRoomNumbers(value).slice(at + rate[1]!.length), "line")) questions.push(`Confirm the rate: ${value.slice(0, 450)}`);
      else if (pence !== null && !vat && !plainCommaTail.test(`,${tail}`) && tail.trim().replace(/^[.,;]$/u, ""))
        questions.push(`Confirm the rate: ${value.slice(0, 450)}`);
      else if (pence !== null) {
        price = { value: pence, provenance: cite(rate.index + rate[0].indexOf(rate[1]!), rate[1]!.length) }; priceBasis = "per_unit";
        if (vat) vatSaid = true;
      }
    }
    // "14 square metres of vinyl at 32 a metre": words after the measure still name the work.
    const between = value.slice(m.index + m[0].length, rate?.index ?? value.length);
    descriptionEnd = /\p{L}{3,}/u.test(between.replace(/^\s*(?:of|in|on)\b/iu, "x")) && /^\s*(?:of|in)\s/iu.test(between) ? (rate?.index ?? value.length) : Math.min(m.index, rate?.index ?? m.index);
  } else if (!holdPrice) {
    const said = amounts(value);
    const bare = pricedBare.exec(value);
    const candidates: { text: string; at: number; pence: number | null }[] = said.map(found => ({ text: found.text, at: found.index, pence: found.pence }));
    if (bare && !said.some(found => found.index <= bare.index + bare[0].length && bare.index <= found.index + found.text.length)) {
      const text = bare[1]!;
      candidates.push({ text, at: bare.index + bare[0].length - text.length, pence: spokenNumbers.money(text) });
    }
    // Every said-amount guard, the same function the draft path and the totals call (V2-SQ-M: "up to £200" is asked about).
    // "bedroom two £300": the room's number is its name, not a second number (V2-SQ-L).
    const shown = hideRoomNumbers(value);
    const open = (found: { text: string; at: number }) => saidAmountOpen(shown.slice(0, found.at), shown.slice(found.at + found.text.length), "line");
    if (candidates.length === 1 && candidates[0]!.pence !== null && !open(candidates[0]!)) {
      const found = candidates[0]!;
      const tail = value.slice(found.at + found.text.length);
      const after = tail.replace(/^[\s,]+/u, " ");
      const whole = perAfter.exec(after), counted = countedBefore.exec(value.slice(0, found.at));
      const per = whole ?? perAnyAfter.exec(after);
      const each = eachAfter.test(after) || !!per && !!counted && sameUnit(counted[1]!, per[1]!);
      const vat = vatOnly.test(after);
      if (after.trim() && chunk.pricedScopeStart === undefined && !each && !vat && !includedTail.test(after) && !plainCommaTail.test(tail)) questions.push(`Confirm price: ${value.slice(0, 450)}`);
      // SQ-26: the shared estimate check only sees amounts(), which omits bare digits.
      else if (!said.length && /\bprovisional\b/iu.test(value)) {
        descriptionEnd = found.at;
        questions.push(estimatedPriceQuestion(value, label()));
      } else {
        price = { value: found.pence!, provenance: cite(found.at, found.text.length) };
        priceBasis = each ? "each" : "line";
        descriptionEnd = chunk.pricedScopeEnd ?? found.at;
        // Checked again after the count is read: the count kept must be the thing "a <noun>" names.
        // "a piece" is "each" and names no counted thing.
        if (each && per && counted && !eachAfter.test(after)) { perWord = per[1]!; perCountAt = counted.index; }
        if (vatWords.test(after)) vatSaid = true;
        else if (includedTail.test(after)) questions.push(`Confirm price: ${value.slice(0, 440)}; confirm what the stated amount includes.`);
        // "a door including hinges": per door, but the words after it are not part of the line, so they are asked about.
        if (each && per && !whole && !eachAfter.test(after)) questions.push(`Check “${value.slice(0, 400)}”: the words after the price were not read into this line.`);
      }
    } else if (candidates.length) questions.push(`Confirm price: ${value.slice(0, 450)}`);
    else {
      const stray = strayNumber.exec(value);
      const words = stray ? null : strayWords.exec(value);
      if (stray) questions.push(`Is ${stray[1]} the price for “${value.slice(0, stray.index).trim().slice(0, 160)}”?`);
      else if (words) questions.push(`Is “${words[0].trim()}” the price for “${value.slice(0, words.index).trim().slice(0, 160)}”?`);
    }
  }
  // Trim the price words ("for", "at", a comma) left at the end of the description; it stays a prefix of the source.
  const scopeStart = price.value === null ? 0 : chunk.pricedScopeStart ?? 0;
  let description = value.slice(scopeStart, descriptionEnd);
  let trimEnd = description.length;
  // Scan backwards once; a failed suffix must not retry every partition of a whitespace run.
  while (trimEnd > 0) {
    if (/[\s,]/u.test(description[trimEnd - 1]!)) { trimEnd--; continue; }
    // RT-FIX-21: "tiling the floor, that's £200": the "that's" before a price is a price word too.
    const priceWord = /\s(?:for|at|that['’]?s|that is|which is|it['’]s|that['’]ll be|that will be|call it)$/iu.exec(description.slice(Math.max(0, trimEnd - 13), trimEnd));
    if (!priceWord) break;
    trimEnd -= priceWord[0].length;
  }
  description = description.slice(0, trimEnd);
  if (!description) description = value;
  description = description.slice(0, 500);

  if (!m && !chunk.fieldRecap) {
    // A said count ("move two sockets", "fit six base units"), kept unless a price is for several.
    const counted = new RegExp(`(?<![\\p{L}\\p{N}£.,])(\\d{1,4}|${numberWord})\\s+((?:[\\p{L}-]+\\s+){0,2}[\\p{L}-]+)`, "giu");
    for (const match of description.matchAll(counted)) {
      const words = match[2]!.split(/\s+/u);
      const cut = words.findIndex(word => /^(?:for|at|and|in|on|to|with|then|of|no|or)$/iu.test(word));
      const counted = (cut === -1 ? words : words.slice(0, cut)).join(" ");
      const count = spokenNumbers.count(match[1]!);
      // "three no four wall units": a count corrected while speaking is never resolved.
      if (/^(?:no|or|sorry|actually|make)$/iu.test(words[0]!) || /\b(?:no|or|sorry|actually)\s+$/iu.test(description.slice(0, match.index))) {
        questions.push(`You said “${match[0]}”. Check how many for “${label()}”; corrections are not applied.`);
        break;
      }
      if (counted && count !== null && priceOrDescribingWord.test(words[0]!)) {
        // Pre-review 7310926890: "two each side, £80 each" asks nothing new (P2-5; 7311344930 P1-5: only when the price is said each), and a count of one stops too, so a
        // later number for another noun is never taken ("one fitted wardrobe, three doors on each").
        if (count > 1 && price.value !== null && !(/^(?:each|plus)$/iu.test(words[0]!) && priceBasis === "each")) questions.push(`Check how many for “${label()}”: “${match[0].trim()}” may be a count or part of the price.`);
        break;
      }
      if (!counted || notCounted.test(words[0]!) || count === null || count < 1 || /^(?:one)$/iu.test(match[1]!) && /^(?:of|more)$/iu.test(words[0]!)) continue;
      // A count sits directly before what it counts, in the same item. Unsure which thing it belongs to: open and ask.
      const before = description.slice(0, match.index);
      // "fit wardrobes along one wall": a number after a preposition places the work; it does not count it.
      if (/\b(?:along|on|in|into|across|over|under|around|round|from|by|with|at|onto|behind|between|of)\s+$/iu.test(before)) continue;
      if (/^\d+$/u.test(match[1]!) && count > 99 || /\d|\b(?:hundred|thousand|grand|pounds|quid)\b/iu.test(before)
        || /\b(?:and the|and get|needs? to|then)\s/iu.test(before)) {
        questions.push(`Check how many for “${label()}”: “${match[1]} ${counted}” may belong to another item.`);
        break;
      }
      if (price.value !== null && priceBasis === "line" && count > 1) {
        // SQ-ST-09: without each, per or a lot word the price is opened and asked about below.
        if (lotSaidFor(value, afterChunk)) questions.push(`Check “${label()}”: the price is kept for the whole line, not for each.`);
        break;
      }
      quantity = { value: String(count), provenance: cite(scopeStart + match.index, match[1]!.length) };
      keptCountAt = match.index;
      unit = { value: counted.slice(0, 40), provenance: cite(scopeStart + match.index + match[0].indexOf(counted, match[1]!.length), Math.min(counted.length, 40)) };
      break;
    }
    // "six doors and two windows at fifty pounds a window" or "six doors and two doors at fifty pounds a door":
    // the count kept is not the one the price was read against, so the price stays open.
    if (perWord && !(quantity.value !== null && unit.value && keptCountAt === perCountAt
      && sameUnit(unit.value.split(/\s+/u).at(-1)!, perWord))) {
      price = { value: null, provenance: { kind: "defaulted", note: "Price not said exactly; never invented" } };
      priceBasis = "none"; vatSaid = false;
      questions.push(`Confirm price: ${value.slice(0, 450)}`);
      descriptionEnd = value.length;
      description = value.replace(/(?:\s+(?:for|at)|[\s,]+)+$/iu, "").slice(0, 500);
    }
    if (priceBasis === "each" && quantity.value === null) questions.push(`Confirm how many: “${label()}” is priced each.`);
  }
  // RT-FIX-21 P1-2: a price said including VAT is a gross figure, never stored as a net rate; it stays open.
  const grossSaid = vatSaid && price.value !== null ? grossVat.exec(value.slice(descriptionEnd)) : null;
  // RT-FIX-21 repair 2 (P1-5): "Paint the walls including VAT for £300": VAT words before the amount count too.
  const grossBefore = !grossSaid && price.value !== null && grossVatBefore.test(value.slice(0, descriptionEnd));
  if (grossSaid || grossBefore) {
    price = { value: null, provenance: { kind: "defaulted", note: "Said including VAT; the price before VAT was not said" } };
    questions.push(grossSaid ? grossQuestion(value.slice(descriptionEnd, descriptionEnd + grossSaid.index)) : grossQuestion(value.slice(descriptionEnd)));
  } else if (vatSaid) questions.push(vatQuestion(value));
  // RT-FIX-21 repair 4: the same open rules as capture. Money already paid or a deposit is never this work's price;
  // words run together after a price hide where it belongs; a count at a price without "each" may be per item or for all.
  if (price.value !== null && paymentWords.test(value)) {
    price = { value: null, provenance: { kind: "defaulted", note: "A payment or deposit is not a work price" } };
    questions.push(`You said “${value.slice(0, 400)}”. Is this money already paid, a deposit or up-front? It is not counted as a work price; confirm before quoting.`);
  }
  if (price.value !== null && gluedPrice.test(value)) {
    price = { value: null, provenance: { kind: "defaulted", note: "Words run together after the price" } };
    questions.push(`Check “${value.slice(0, 400)}”: words run together after a price, so the price is not read. Confirm each price before quoting.`);
  }
  // RT-FIX-21 repair 5 (#1132 P1-5): "@" is "at"; "x3", "a pair of", "both", "a couple of", "a dozen" are counts too.
  if (price.value !== null && priceBasis === "line" && /(?:\bat|@)\s*$/iu.test(value.slice(0, descriptionEnd))
    && (() => { const said = new RegExp(`(?:^|\\s)((?:\\d{1,4}|${numberWord})(?:[\\s-]+${numberWord})?)\\s+\\p{L}`, "iu").exec(value.slice(0, descriptionEnd));
      return !!said && !/^(?:1|one)$/iu.test(said[1]!) || groupCount.test(value.slice(0, descriptionEnd)); })()) {
    price = { value: null, provenance: { kind: "defaulted", note: "Each or for all was not said" } };
    questions.push(`Check “${value.slice(0, 200)}”: is the price for each or for all of them? Confirm before quoting.`);
  }
  // SQ-ST-09: "three blinds, forty quid": a count above one with no each, per, lot or "all in" is never read either way.
  // Codex P2-4: a count said before the line in its sentence counts too, the same as the capture reader.
  if (price.value !== null && priceBasis === "line" && (saysMany(value.slice(0, descriptionEnd)) || sharedCount) && !lotSaidFor(value, afterChunk)) {
    price = { value: null, provenance: { kind: "defaulted", note: "Each or for all was not said" } };
    questions.push(`Check “${value.slice(0, 200)}”: is the price each or for all of them? Confirm before quoting.`);
  }
  // #1127 review 7307404489: an opening kept only for its source never fixes a price.
  if (chunk.openPrice && price.value !== null) {
    price = { value: null, provenance: { kind: "defaulted", note: "Opening work kept for review; price not fixed" } };
    questions.push(`Confirm price: ${value.slice(0, 450)}`);
  }
  // Codex P1-3: a recapped price is restored only when no each-or-all question is open for it.
  if (chunk.recap && saysMany(value) && !lotSaidFor(value, afterChunk)) {
    price = { value: null, provenance: { kind: "defaulted", note: "Each or for all was not said" } };
    const asked = `Check “${value.slice(0, 200)}”: is the price each or for all of them? Confirm before quoting.`;
    if (!questions.includes(asked)) questions.push(asked);
  } else if (chunk.recap) {
    price = { value: chunk.recap.pence, provenance: { kind: "extracted", span: { sourceId, sourceVersion: 1, start: chunk.recap.priceStart, end: chunk.recap.priceEnd } } };
    priceBasis = "line";
  }
  const { trade, word } = tradeOf(description, room);
  return {
    line: {
      description: { value: description, provenance: chunk.inferred ? { kind: "inferred", note: "Assembled around a customer clause; check the source" } : cite(scopeStart, description.length) },
      quantity, unit, unitPricePence: price, areaKey,
      trade: { value: trade, provenance: { kind: "inferred", note: word ? `Trade from the word “${word.slice(0, 60)}”` : "No trade word; check it" } },
      priceBasis,
    },
    questions,
  };
}

// ---- Room and whole-job prices -----------------------------------------------------------------------------------
// SQ-ST-06: the same said forms the capture reader reads ("a thousand an' forty-five quid", "a hunner").
const priceNear = new RegExp(`£?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d{1,2})?(?:\\s*(?:grand|k|pounds|quid))?|(?:a|${numberWord})(?:[\\s-]+(?:(?:and|an['’]?)\\s+)?(?:${numberWord}|hundred|hunner|thousand)){0,12}\\s+(?:pounds|quid|grand)`, "giu");
type TotalPrice = { start: number; end: number; pence: number | null; room: string | null; text: string; clauseStart: number; clauseEnd: number; tail: string;
  /** Where the spoken total starts and ends ("the bathroom all in 4500"); line words are cut before it. */
  phraseStart: number; phraseEnd: number };
const besideBefore = /^[\s,]*(?:(?:all in|in total|altogether|total|is|comes to|for|the|about)[\s,]*)*$/iu;
const besideAfter = /^[\s,]*(?:(?:all in|in total|altogether|for|for the|the)[\s,]*)*$/iu;
function totals(text: string): TotalPrice[] {
  const found: TotalPrice[] = [];
  const points = amountPoints(text);
  const recognition = plainRecognition(text);
  const nextWork = (next: string) => isWork(next, true);
  // A clause ends at punctuation, never at the point or comma inside a number ("4.5k", "1,200").
  // RT-FIX-21 repair 2 (P1-5): "inc. VAT" is one phrase, so a total's VAT words reach its gross-price check.
  const boundary = (at: number) => /[.!?;\n,]/u.test(text[at] ?? "") && !points.has(at)
    && !(text[at] === "," && /\d/u.test(text[at - 1] ?? "") && /\d/u.test(text[at + 1] ?? ""))
    && !(text[at] === "." && /\b(?:inc|incl|ex|excl)$/iu.test(text.slice(Math.max(0, at - 5), at)) && /^\s{0,3}vat\b/iu.test(text.slice(at + 1, at + 8)));
  let previousEnd = -1;
  for (const phrase of text.matchAll(new RegExp(total.source, "giu"))) {
    // Scan an extended clause once: rescanning its tail must never rescue one of several overlapping amounts.
    if (phrase.index < previousEnd) continue;
    let clauseStart = phrase.index;
    while (clauseStart > 0 && !boundary(clauseStart - 1)) clauseStart--;
    let clauseEnd = phrase.index;
    while (clauseEnd < text.length && !boundary(clauseEnd) && !plainItemBoundary(text, clauseEnd, clauseStart, nextWork, recognition)) clauseEnd++;
    // A comma before a qualifier/correction stays with the total. A new work item still ends it.
    while (text[clauseEnd] === "," && !plainItemBoundary(text, clauseEnd, clauseStart, nextWork, recognition)) {
      clauseEnd++;
      while (clauseEnd < text.length && !boundary(clauseEnd) && !plainItemBoundary(text, clauseEnd, clauseStart, nextWork, recognition)) clauseEnd++;
    }
    previousEnd = clauseEnd;
    const clause = text.slice(clauseStart, clauseEnd);
    // RT-FIX-21 repair 5 (#1132 P1-3): money paid or handed over ("They have paid £300 in total", "Customer gave us £500
    // altogether") is never the whole-job price; its amount is asked about.
    if (paymentWords.test(clause)) continue;
    const phraseAt = phrase.index - clauseStart, phraseEnd = phraseAt + phrase[0].length;
    // A measure or a count ("12 square metres", "6 doors") is never a total price.
    // "Bedroom 2 £500": the room's ordinal is never one of the clause's prices (V2-SQ-L). Same length, same indexes.
    const read = hideRoomNumbers(clause);
    const prices = [...read.matchAll(priceNear)].filter(match => /\d|pounds|quid|grand/iu.test(match[0])
      && !/^\s*(?:square|sq\b|m2|m²|met(?:re|er)s?|linear|mm|cm|coats?|days?|weeks?|hours?|units?|doors?|items?|rooms?)/iu.test(clause.slice(match.index + match[0].length)));
    // The price said with the total words: the one nearest them.
    const price = prices.length ? prices.reduce((best, match) => Math.min(Math.abs(match.index - phraseEnd), Math.abs(match.index + match[0].length - phraseAt))
      < Math.min(Math.abs(best.index - phraseEnd), Math.abs(best.index + best[0].length - phraseAt)) ? match : best) : null;
    const words = trimSourceText(price?.[0] ?? "");
    const priceAt = price ? price.index + price[0].indexOf(words) : phraseAt, priceEnd = price ? priceAt + words.length : phraseEnd;
    const lo = Math.min(priceAt, phraseAt), hi = Math.max(priceEnd, phraseEnd);
    const wholeJob = /whole job|the lot|everything/iu.test(phrase[0]);
    const mentions = wholeJob ? [] : [...clause.matchAll(new RegExp(roomMention.source, "giu"))];
    const room = mentions.filter(match => match.index + match[0].length <= lo ? besideBefore.test(clause.slice(match.index + match[0].length, lo))
      : match.index >= hi && besideAfter.test(clause.slice(hi, match.index))).at(-1);
    const phraseStart = clauseStart + Math.min(lo, room?.index ?? lo);
    const phraseStop = clauseStart + Math.max(hi, room && room.index >= hi ? room.index + room[0].length : hi);
    // "all in about 4500", "all in 4500, no, make that 5000": approximate or corrected totals stay open and are asked about.
    const single = !!price && prices.length === 1;
    // Totals call the same function as line prices (saidAmountOpen), with the words of the same clause either side:
    // "a quarter of a thousand pounds", "five hundred pounds or six hundred", "500 pounds per day" all stay open and
    // are asked about with the whole phrase, including comma-separated qualifications and corrections.
    const qualifier = detachedOfferCondition.exec(text.slice(clauseEnd, clauseEnd + 100));
    // A comma can put “Pending approval, …” just outside the total's own item boundary.
    const leadingApproval = /(?:^|[.;!?])\s*(?:pending|subject\s+to)\s+(?:approval|confirmation)\s*,\s*$/iu
      .test(text.slice(Math.max(0, clauseStart - 80), clauseStart));
    const partial = !!price && (saidAmountOpen(read.slice(0, priceAt), read.slice(priceEnd)) || qualifier?.index === 0 || leadingApproval);
    const pence = single && !partial ? spokenNumbers.money(words) : null;
    found.push({ start: clauseStart + priceAt, end: clauseStart + priceEnd, pence: price ? pence : null, room: room ? roomName(room[0]) : null,
      text: clause.trim(), tail: clause.slice(priceEnd), clauseStart: phraseStart, clauseEnd: phraseStop, phraseStart, phraseEnd: phraseStop });
  }
  return found;
}

// ---- The reader ---------------------------------------------------------------------------------------------------
// A whitespace run is entered only at its start (never re-scanned from every space inside a long run).
const sameAgain = new RegExp(`(?<!\\s)\\s+(?=(?:(?:the\\s+)?${roomPart}\\s+)?(?:same again|the same as|same as)\\b)`, "iu");
/** A corrected line keeps its words but none of its numbers: which one stands is the builder's call. */
const openNumbers = (line: JobUnderstanding["lines"][number]): JobUnderstanding["lines"][number] => ({ ...line,
  quantity: { value: null, provenance: { kind: "defaulted", note: "Corrected when said; never resolved" } },
  unit: line.quantity.value === null ? line.unit : { value: null, provenance: { kind: "defaulted", note: "Corrected when said; never resolved" } },
  unitPricePence: { value: null, provenance: { kind: "defaulted", note: "Corrected when said; never resolved" } }, priceBasis: "none" });
const priceOnly = new RegExp(`^(?:call it|say|make it|that'?s|thats|it'?s|about|around|roughly)?\\s*(?:£?\\d[\\d,]*(?:\\.\\d{1,2})?(?:\\s*(?:pounds|quid|grand|k))?|(?:(?:${numberWord}|a)[\\s-]+(?:and\\s+)?){0,12}(?:${numberWord}|hundred|thousand)\\s+(?:pounds|quid|grand))(?:\\s+(?:a|per)\\s+[\\p{L}]+|\\s+each)?[.\\s]*$`, "iu");
type Timeline = { start: number; name: string }[];
function splitWithin(chunk: Cell): Cell[] {
  // "…3200, and get the sparky to move two sockets": a new item the v1 splitter keeps with the last.
  // "… for 400 second bedroom same again": a reference starts its own item.
  const at = /(?<![\s,]),?\s+and\s+(?=(?:get|have|ask)\s+the\b)/iu.exec(chunk.value) ?? sameAgain.exec(chunk.value);
  if (!at || at.index === 0 || priceCondition.test(chunk.value.slice(0, at.index)) || chunk.inferred || !isWork(chunk.value.slice(0, at.index))) return [chunk];
  const head = chunk.value.slice(0, at.index), tailStart = at.index + at[0].length;
  return [{ value: head, start: chunk.start }, ...splitWithin({ value: chunk.value.slice(tailStart), start: chunk.start + tailStart })];
}

// Structured ITEM rates/quantities use the capture grammar, not natural-language per-item cues.
function structuredTitleTotal(sourceId: string, text: string): JobUnderstanding | null {
  // RT-FIX-19 round 5: the capture parser's record recognition (leading spaces allowed).
  if (!/^\s*JOB:/mu.test(text) || !/^\s*ITEM:/mu.test(text)) return null;
  const proposal = parseCaptureFixture(sourceId, text);
  // RT-FIX-19 round 5: a record of only JOB and ITEM lines whose title amount is a deposit or part payment reads as the
  // capture grammar reads it ("JOB: Kitchen refit £300 deposit" is asked about, never a speech line priced £300).
  const recordOnly = text.split(/\r?\n/u).every(line => !line.trim() || /^\s*(?:JOB|ITEM):/u.test(line));
  // Merge of rt-fix-17 (#1127): any header amount that is not a plain stated total is asked about the same way
  // ("JOB: Kitchen refit £300" without a total cue), never read as a spoken line priced £300.
  if (!proposal.wholeJobPrice && !(recordOnly && mentionedAmounts(proposal.title.value).length)) return null;
  // A room named in the job title ("Kitchen refit") is where the items are, as the speech reader would place them.
  const titled = proposal.title.provenance.kind === "extracted" ? roomMention.exec(proposal.title.value) : null;
  const room = titled && proposal.title.provenance.kind === "extracted" ? { name: roomName(titled[0]), start: proposal.title.provenance.span.start + titled.index, length: titled[0].length } : null;
  const area = room ? { key: keyOf(room.name), name: { value: room.name, provenance: { kind: "extracted" as const, span: { sourceId, sourceVersion: 1 as const, start: room.start, end: room.start + room.length } } },
    kind: room.name === "Whole job" ? "whole_job" as const : OUTSIDE.test(room.name) ? "outside" as const : "room" as const }
    : { key: "whole-job", name: { value: "Whole job", provenance: { kind: "defaulted" as const, note: "Structured job items" } }, kind: "whole_job" as const };
  // RT-FIX-19 round 5: an item that names its own room ("Tile the bathroom floor") is in that room; the title's room
  // is only the fallback.
  const areas = [area];
  const areaOf = (line: (typeof proposal.lines)[number]) => {
    const own = line.description.provenance.kind === "extracted" ? roomMention.exec(line.description.value) : null;
    if (!own || line.description.provenance.kind !== "extracted") return area.key;
    const name = roomName(own[0]), key = keyOf(name), start = line.description.provenance.span.start + own.index;
    if (!areas.some(item => item.key === key)) areas.push({ key, name: { value: name, provenance: { kind: "extracted" as const, span: { sourceId, sourceVersion: 1 as const, start, end: start + own[0].length } } },
      kind: OUTSIDE.test(name) ? "outside" as const : "room" as const });
    return key;
  };
  const placed = proposal.lines.map(areaOf);
  return jobUnderstandingV1.parse({ version: JOB_UNDERSTANDING_VERSION,
    title: proposal.title,
    areas: areas.filter(item => placed.includes(item.key) || item === area && !placed.length),
    lines: proposal.lines.map((line, index) => ({ ...line, areaKey: placed[index]!, priceBasis: "per_unit",
      trade: { value: tradeOf(line.description.value, null).trade, provenance: { kind: "inferred", note: "Check the work trade" } } })),
    areaPrices: [], wholeJobPrice: proposal.wholeJobPrice ?? null,
    questions: proposal.questions.map(question => ({ text: question.question.value })),
  });
}

export function readSpokenJob(sourceId: string, text: string, options?: { unsure?: readonly UnsureSpan[] }): VoiceReading {
  const unsure = options?.unsure ?? [];
  // FV-01 (#1435 review 2, finding 2): a correction whose own words (its item, room, count or price) were heard unsure
  // is never applied silently. The ordinary reading keeps it as a spoken correction, which asks.
  const corrected = () => {
    const reading = correctedReading(sourceId, text, spokenNumbers, readSpokenNote);
    const said = reading?.lines.find(line => line.correctionSpans)?.correctionSpans?.[1];
    return said && unsure.some(span => span.start < said.end && said.start < span.end) ? null : reading;
  };
  const understanding = withBareAmounts(text, () => corrected() ?? readSpokenNote(sourceId, text));
  return options?.unsure?.length ? openUnsureUnderstanding(text, understanding, options.unsure) : understanding;
}

function readSpokenNote(sourceId: string, text: string): JobUnderstanding & { timeline: Timeline } {
  const structured = structuredTitleTotal(sourceId, text);
  if (structured) return { ...structured, timeline: [] };
  const runOn = unpunctuatedSpeech(text);
  const halls = runOn ? misheardHalls(text) : [];
  const hallSpans = runOn ? misheardHallSpans(text) : [];
  text = markRoomMoves(text, runOn);
  const draft = plainDraft(text, isWork, isTiming);
  const areas: JobUnderstanding["areas"] = [];
  const timeline: Timeline = [];
  // Keep the first spoken label and its real citation. Only the two unqualified names are synonyms.
  const spokenAreaKey = (name: string) => {
    const key = keyOf(name);
    if (key !== "hall" && key !== "hallway") return key;
    return areas.find(area => area.key === "hall" || area.key === "hallway")?.key ?? key;
  };
  const openArea = (name: string, start: number, at: number, length: number) => {
    const key = spokenAreaKey(name);
    const existing = areas.find(area => area.key === key);
    // A room read from the recogniser's "whole" was not said as written: it is inferred, citing the original word.
    const heard = hallSpans.find(span => at < span.end && span.start < at + length);
    if (!existing) areas.push({ key, name: { value: name, provenance: heard
      ? { kind: "inferred", note: `Heard “whole” at characters ${heard.start}-${heard.end}; read as the hall` }
      : { kind: "extracted", span: { sourceId, sourceVersion: 1, start: at, end: at + length } } }, kind: name === "Whole job" ? "whole_job" : OUTSIDE.test(name) ? "outside" : "room" });
    timeline.push({ start, name: existing?.name.value ?? name });
    return key;
  };
  const wholeJob = () => {
    if (!areas.some(area => area.key === "whole-job")) areas.push({ key: "whole-job", name: { value: "Whole job", provenance: { kind: "defaulted", note: "No room was named before this work" } }, kind: "whole_job" });
    return "whole-job";
  };
  const lines: JobUnderstanding["lines"] = [];
  const questions: JobUnderstanding["questions"] = [];
  for (const said of halls) questions.push({ text: misheardHallQuestion(said) });
  let current: { key: string; name: string } | null = null;
  // "Loft conversion.", "Kitchen job for the Hendersons.": a room in the job's title is where the work starts.
  const titled = draft.title && !isWork(draft.title.value) ? roomMention.exec(draft.title.value) : null;
  if (titled && draft.title) current = { key: openArea(roomName(titled[0]), draft.title.start, draft.title.start + titled.index, titled[0].length), name: roomName(titled[0]) };
  let pendingRoom: { name: string; start: number; length: number } | null = null;
  const priced = draft.lineCoversTotal || draft.openWalkthrough ? [] : totals(text);
  const chunks: Cell[] = [];
  for (let chunk of draft.openWalkthrough ? draft.chunks : draft.chunks.flatMap(splitWithin)) {
    const cut = priced.find(price => price.phraseStart > chunk.start && price.phraseStart < chunk.start + chunk.value.length);
    if (cut && !chunk.inferred) chunk = { ...chunk, value: chunk.value.slice(0, cut.phraseStart - chunk.start).replace(/(?:[\s,]+(?:the|for the|for|and))*[\s,]*$/iu, ""), start: chunk.start };
    if (!chunk.value || priced.some(price => chunk.start >= price.phraseStart && chunk.start + chunk.value.length <= price.phraseEnd + 1)) continue;
    const before = chunks[chunks.length - 1];
    const gap = before ? text.slice(before.start + before.value.length, chunk.start) : "";
    // "board and skim the ceiling": a lone verb joined by "and" stays one line; under-splitting beats inventing.
    const loneVerb = before && /^[\p{L}-]+$/u.test(visibleWorkText(before.value)) && isVerb(before.value) && /^\s+and\s+$/iu.test(gap);
    // "new front door supplied by the customer, we just fit it, 250": "fit it" is the same item.
    const sameItem = before && /^\s*$/u.test(gap) && /(?:^|\s)(?:just|we|i|we'll|i'll|they|then we)$/iu.test(visibleWorkText(before.value)) && /^[\p{L}-]+\s+(?:it|them|that|those)\b/iu.test(visibleWorkText(chunk.value));
    if (before && !before.areaHeading && !chunk.areaHeading && !before.inferred && !chunk.inferred && (/^\s*$/u.test(gap) && bareVerb.test(visibleWorkText(chunk.value)) || loneVerb || sameItem) && !roomOnly.test(visibleWorkText(before.value))) {
      chunks[chunks.length - 1] = { value: text.slice(before.start, chunk.start + chunk.value.length), start: before.start };
    } else chunks.push(chunk);
  }
  // "lay laminate, about 22 square metres, 38 a metre": a measure said after a comma belongs to the item before it.
  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index]!, end = chunk.start + chunk.value.length;
    const nextStart = chunks[index + 1]?.start ?? text.length;
    const gap = text.slice(end, nextStart);
    if (draft.openWalkthrough || chunk.inferred || !/^[\s,]*(?:(?:about|around|roughly|approximately)\s+)?\d[\d.]*\s+(?:square|sq\b|m2|m²|linear|met(?:re|er)s?\b)/iu.test(gap)) continue;
    let stop = gap.length;
    for (let at = 0; at < gap.length; at++) if (/[;!?\n]/u.test(gap[at]!) || gap[at] === "." && !(/\d/u.test(gap[at - 1] ?? "") && /\d/u.test(gap[at + 1] ?? ""))) { stop = at; break; }
    chunks[index] = { ...chunk, value: text.slice(chunk.start, end + stop).replace(/[\s,]+$/u, ""), start: chunk.start };
  }
  // The first clause is the title unless work starts inside it after a name ("Mrs Patel 14 Orchard Road full rewire …").
  let titleCell = draft.title;
  const titleClause = draft.title ? text.slice(draft.title.start, chunks[0]?.start ?? text.length).split(/[.!?;\n]|,(?!\d)/u)[0]!.replace(/[\s,]+(?:and|then)?\s*$/iu, "") : "";
  const late = draft.title && !(total.test(titleClause) && spokenCorrection.test(titleClause))
    && (chunks[0]?.start ?? -1) !== draft.title.start ? lateWorkAt(titleClause) : null;
  if (draft.title && late !== null) {
    const workEnd = draft.title.start + titleClause.trimEnd().length;
    titleCell = { value: trimSourceText(titleClause.slice(0, late)), start: draft.title.start };
    const head = { value: text.slice(draft.title.start + late, workEnd), start: draft.title.start + late };
    chunks.splice(0, chunks.filter(chunk => chunk.start < workEnd).length, head);
  }
  const seenWork = new Set<number>();
  for (let index = 0; index < chunks.length; index++) {
    let chunk = chunks[index]!;
    // "Call it 800 pounds a room": a price said on its own is not work. Asked about, never placed.
    if (!chunk.inferred && priceOnly.test(chunk.value.slice(leadingContentOffset(chunk.value)))) {
      questions.push({ text: `You said “${chunk.value.trim().slice(0, 200)}”. Check which work this price is for; it was not placed on a line.` });
      continue;
    }
    // "And downstairs": a place word on its own, not work.
    if (!chunk.inferred && /^(?:and\s+|then\s+)?(?:upstairs|downstairs|outside|inside)[\s,.]*$/iu.test(visibleWorkText(chunk.value))) continue;
    // #1260: "Now, the hall": a room-change word cut off by a comma is not work either.
    if (!chunk.inferred && /^(?:and\s+)?(?:now|next|then|right|okay|ok|so)[\s,.]*$/iu.test(visibleWorkText(chunk.value))) continue;
    if (chunk.areaHeading) {
      pendingRoom = { name: roomName(chunk.areaHeading.value), start: chunk.areaHeading.start, length: chunk.areaHeading.value.length };
      continue;
    }
    const leading = leadingContentOffset(chunk.value);
    const only = chunk.inferred ? null : roomOnly.exec(chunk.value.slice(leading));
    if (only) {
      const name = roomName(only[1]!);
      pendingRoom = { name, start: chunk.start + leading + only.index + only[0].indexOf(only[1]!), length: only[1]!.length };
      continue;
    }
    if (pendingRoom) { current = { key: openArea(pendingRoom.name, chunk.start, pendingRoom.start, pendingRoom.length), name: pendingRoom.name }; pendingRoom = null; }
    const lead = chunk.inferred ? null : stripLeadingRoom(chunk.value);
    if (lead) {
      const roomAt = chunk.start + chunk.value.toLowerCase().indexOf(lead.room.toLowerCase());
      current = { key: openArea(lead.room, chunk.start, roomAt, lead.room.length), name: lead.room };
      chunk = { ...chunk, value: lead.rest, start: chunk.start + lead.offset };
    } else {
      // RT-FIX-21: "paint the hallway walls": an indoor room's own walls or ceiling place the work in that room
      // (outdoor "garden walls" and "bathroom taps" keep the existing rule).
      const ownSurface = indoorSurface.exec(chunk.value);
      const mention = roomMention.exec(chunk.value) ?? (ownSurface && !OUTSIDE.test(roomName(ownSurface[1]!)) ? Object.assign([ownSurface[1]!], { index: ownSurface.index, input: chunk.value }) as RegExpExecArray : null);
      if (mention && !trailingRoom(chunk.value)) {
        const name = roomName(mention[0]);
        current = { key: openArea(name, chunk.start, chunk.start + mention.index, mention[0].length), name };
      }
    }
    // Continuous speech: a bare room at the very end ("… new units bathroom") belongs to the next item.
    const trailing = chunk.inferred || index === chunks.length - 1 ? null : trailingRoom(chunk.value);
    const nextChar = text.slice(chunk.start + chunk.value.length).match(/^\s*(\S)/u)?.[1] ?? "";
    if (trailing && !/[.,;!?]/u.test(nextChar) && trailing.index > 0) {
      const name = roomName(trailing[2]!);
      pendingRoom = { name, start: chunk.start + trailing.index + trailing[0].lastIndexOf(trailing[2]!), length: trailing[2]!.length };
      chunk = { ...chunk, value: chunk.value.slice(0, trailing.index), start: chunk.start };
    }
    const areaKey = current?.key ?? wholeJob();
    const inTotal = priced.some(price => chunk.start < price.phraseEnd && chunk.start + chunk.value.length > price.phraseStart);
    const built = readLine(sourceId, chunk, areaKey, current?.name ?? null, inTotal || !!draft.openWalkthrough,
      sharedLeadCount(text, chunk.start, chunk.value), text.slice(chunk.start + chunk.value.length, chunk.start + chunk.value.length + 40));
    lines.push(chunk.correction ? openNumbers(built.line) : built.line);
    const lineIndex = lines.length - 1;
    questions.push(...built.questions.filter(question => !chunk.correction || !/^Confirm price:/u.test(question))
      .map(question => ({ text: question.slice(0, 500), lineIndex })));
    if (chunk.correction) questions.push({ text: correctionQuestion(chunk.correction), lineIndex });
    // #1127 reviews 7308140484, 7308415369: ordinary work said inside this correction ("make that opening wider") stays
    // an open line right after it, in the room being described when it was said.
    for (const work of chunk.correction ? correctionWorkClauses(text, [chunk], seenWork) : []) {
      if (lines.some(line => line.description.provenance.kind === "extracted" && line.description.provenance.span.start === work.start)) continue;
      const builtWork = readLine(sourceId, { value: work.text, start: work.start }, areaKey, current?.name ?? null, false);
      lines.push(openNumbers(builtWork.line));
      questions.push({ text: correctionWorkQuestion(work.text), lineIndex: lines.length - 1 });
    }
    if (!chunk.correction && draft.spokenJoins && built.line.unitPricePence.value === null && !built.questions.some(question => /price|rate/iu.test(question)))
      questions.push({ text: `Confirm price: ${built.line.description.value.slice(0, 450)}`, lineIndex });
    if (reference.test(chunk.value)) questions.push({ text: `You said “${chunk.value.trim().slice(0, 200)}”. Check what this repeats; nothing was copied.`, lineIndex });
  }
  if (!lines.length) {
    const description = trimSourceText(text).slice(0, 500);
    const start = text.indexOf(description);
    lines.push({ description: { value: description, provenance: { kind: "extracted", span: { sourceId, sourceVersion: 1, start, end: start + description.length } } },
      quantity: { value: null, provenance: { kind: "defaulted", note: "Not said" } }, unit: { value: null, provenance: { kind: "defaulted", note: "Not said" } },
      unitPricePence: { value: null, provenance: { kind: "defaulted", note: "Price not said; never invented" } }, areaKey: wholeJob(),
      trade: { value: tradeOf(description, null).trade, provenance: { kind: "inferred", note: "One line; check it" } }, priceBasis: "none" });
    questions.push({ text: "Check this line. Use Split to make separate work items, then edit and accept each one.", lineIndex: 0 });
  }
  const areaPrices: JobUnderstanding["areaPrices"] = [];
  let wholeJobPrice: JobUnderstanding["wholeJobPrice"] = null;
  let wholeJobConflict = false;
  const grossRooms: string[] = [];
  for (const price of priced) {
    if (price.pence === null) {
      // An unresolved whole-job total cannot leave another total looking definite.
      if (!price.room) wholeJobConflict = true;
      questions.push({ text: `You said “${price.text.slice(0, 300)}”. Check that price; it was not read exactly.` }); continue;
    }
    const provenance = { kind: "extracted" as const, span: { sourceId, sourceVersion: 1 as const, start: price.start, end: price.end } };
    const tail = price.tail;
    // RT-FIX-21 repair 1 (P1-4): a room or whole-job price said including VAT is gross: never offered as a net price.
    // #1156 review 7309804065 P2: the gross figure still competes, so no other total for that room (or job) is offered.
    if (grossVat.test(tail.slice(0, 40))) {
      questions.push({ text: `You said “${price.text.slice(0, 300)}”. That price includes VAT; confirm the price before VAT.` });
      if (price.room) grossRooms.push(keyOf(price.room)); else wholeJobConflict = true;
      continue;
    }
    if (vatWords.test(tail)) questions.push({ text: vatQuestion(price.text) });
    else if (includedTail.test(tail)) questions.push({ text: `Confirm price: ${price.text.slice(0, 400)}; confirm what the stated amount includes.` });
    // "the WC all in 1100" after "Downstairs WC": the room already open whose name ends with the said words.
    const pricedRoomKey = price.room ? spokenAreaKey(price.room) : null;
    const room = price.room ? areas.find(area => area.key === pricedRoomKey) ?? areas.find(area => area.key.endsWith(`-${keyOf(price.room!)}`)) : undefined;
    if (price.room && !room) {
      const key = keyOf(price.room);
      areas.push({ key, name: { value: price.room, provenance }, kind: OUTSIDE.test(price.room) ? "outside" : "room" });
      areaPrices.push({ areaKey: key, pence: price.pence, provenance });
    } else if (room) areaPrices.push({ areaKey: room.key, pence: price.pence, provenance });
    else if (!wholeJobPrice) wholeJobPrice = { pence: price.pence, provenance };
    else if (wholeJobPrice.pence !== price.pence) {
      // Two different whole-job figures: neither is offered; the builder says which applies.
      wholeJobConflict = true;
      questions.push({ text: `You said more than one whole-job price (“${price.text.slice(0, 200)}”). Check which applies.` });
    }
  }
  if (wholeJobConflict) wholeJobPrice = null;
  for (const gross of grossRooms) {
    const held = areaPrices.filter(price => price.areaKey === spokenAreaKey(gross) || price.areaKey.endsWith(`-${gross}`));
    if (!held.length) continue;
    questions.push({ text: `You said more than one price for ${areas.find(area => area.key === held[0]!.areaKey)?.name.value ?? gross}, one including VAT. Check which applies.`.slice(0, 500), areaKey: held[0]!.areaKey });
    areaPrices.splice(0, areaPrices.length, ...areaPrices.filter(price => !held.includes(price)));
  }
  let heldHere: ReturnType<typeof minimumChargeHolds> | undefined;
  let heldOther: HeldAmount[] | undefined;
  // Two different totals for one room ("Bathroom all in 500 pounds. Bathroom all in 600 pounds."): neither is offered.
  // The same figure said twice is kept once.
  for (const key of new Set(areaPrices.map(price => price.areaKey))) {
    const said = areaPrices.filter(price => price.areaKey === key);
    if (said.length < 2) continue;
    // #1365 desktop review round 3 P2-7: a held figure (an excess, a minimum, a deposit) never competes with the room's own
    // total; it stays for the hold to drop and ask about.
    heldHere ??= minimumChargeHolds(text, readingPlaced(amounts, areaPrices.map(price => ({ value: price.pence, provenance: price.provenance }))));
    const held = said.filter(price => isMinimumChargeHeld(heldHere!, price.pence, price.provenance));
    const own = said.filter(price => !held.includes(price));
    if (own.length < 2) continue;
    // #1398 desktop review P2-7: the builder's own saying is kept, not a supplier's (or other held) figure said first.
    heldOther ??= heldAmountsIn(text, areaPrices);
    const first = own.find(price => !isHeldAmount(heldOther!, price.pence, price.provenance)) ?? own[0]!;
    const keep = new Set(own.map(price => price.pence)).size === 1 ? [first] : [];
    if (!keep.length) questions.push({ text: `You said more than one price for ${areas.find(area => area.key === key)?.name.value ?? key}. Check which applies.`.slice(0, 500), areaKey: key });
    areaPrices.splice(0, areaPrices.length, ...areaPrices.filter(price => price.areaKey !== key || keep.includes(price) || held.includes(price)));
  }
  const opening = lines[0];
  if (opening && runOn && !isWork(opening.description.value) && (wholeJobPrice || areaPrices.length))
    questions.push({ text: `Check the opening work: “${opening.description.value.slice(0, 350)}”. Use Split if this includes more than one item before confirming the total price.`, lineIndex: 0 });
  for (const note of draft.notes) if (/^(?:Confirm (?:timing|cancellation|the comparison figure|the proposed work and price|the quantity, rate and stated line total|the offer terms:|inclusions:)|Check the surrounding site notes:|Check site note:|What does “|Does “)/u.test(note)) questions.push({ text: note.slice(0, 500) });
  for (const { index, said } of revisedPriceLines(text, lines.map(line => ({ description: line.description.value, pence: line.unitPricePence.value,
      count: Number(line.quantity?.value ?? 1) || 1, start: line.description.provenance.kind === "extracted" ? line.description.provenance.span.start : text.indexOf(line.description.value) })))) {
    const line = lines[index]!;
    lines[index] = { ...line, priceBasis: "none", unitPricePence: { value: null, provenance: { kind: "defaulted", note: "The price was changed or left unsure; confirm it" } } };
    questions.push({ text: revisedPriceQuestion(said, line.description.value), lineIndex: index });
  }
  // RT-FIX-21 repair 4 (#1132 P1-3, 7303228521): "All prices include VAT" makes every said price gross: no line, room or
  // whole-job price is kept as net; each is asked about.
  if (allPricesGross.test(text) && (lines.some(line => line.unitPricePence.value !== null) || areaPrices.length || wholeJobPrice)) {
    for (const [index, line] of lines.entries()) if (line.unitPricePence.value !== null)
      lines[index] = { ...line, unitPricePence: { value: null, provenance: { kind: "defaulted", note: "All prices were said to include VAT" } } };
    areaPrices.length = 0; wholeJobPrice = null;
    questions.push({ text: "You said every price includes VAT, so none is kept as a price before VAT. Confirm each price before VAT." });
  }
  for (const { index, said } of excludedWorkLines(text, lines.map(line => line.unitPricePence.value === null ? null : { description: line.description.value, pence: line.unitPricePence.value }))) {
    const line = lines[index]!;
    lines[index] = { ...line, priceBasis: "none", unitPricePence: { value: null, provenance: { kind: "defaulted", note: "Said to be outside the job; confirm before pricing" } } };
    questions.push({ text: excludedWorkQuestion(said, line.description.value), lineIndex: index });
  }
  const wholeQuoteDiscounts: string[] = [];
  for (const { index, said } of discountedLines(text, lines.map(line => line.unitPricePence.value === null ? null : { description: line.description.value, pence: line.unitPricePence.value,
    start: line.description.provenance.kind === "extracted" ? line.description.provenance.span.start : -1 }), wholeQuoteDiscounts)) {
    const line = lines[index]!;
    lines[index] = { ...line, priceBasis: "none", unitPricePence: { value: null, provenance: { kind: "defaulted", note: "A discount was said; confirm the price after it" } } };
    questions.push({ text: discountQuestion(said, line.description.value), lineIndex: index });
  }
  for (const said of new Set(wholeQuoteDiscounts)) questions.push({ text: wholeQuoteDiscountQuestion(said) });
  // RT-FIX-21 repair 4 (SQK-14): every line left without a price gets a price question of its own.
  for (const [index, line] of lines.entries()) {
    if (line.unitPricePence.value !== null) continue;
    const words = line.description.value.trim().slice(0, 60);
    // Only a row whose own words say a number or currency (a price that was said but not read: "two fifty", "for 5",
    // "six hundred bounds", "£ 300"); a row said with no price keeps the existing behaviour (its pins).
    if (!saysPriceNumber(line.description.value)) continue;
    // A row whose amount is already asked about (by its words or its source position) needs no second question.
    // A recognised amount is asked about by the amount check after this, so only unread numbers are asked here.
    if (mentionedAmounts(line.description.value).length) continue;
    if (words && !questions.some(item => item.text.includes(words))) questions.push({ text: `Confirm price: ${line.description.value.slice(0, 450)}`, lineIndex: index });
  }
  for (const { index, said } of estimatedPriceLines(text, lines.map(line => ({ pence: line.unitPricePence.value, count: Number(line.quantity?.value ?? 1) || 1,
    start: line.description.provenance.kind === "extracted" ? line.description.provenance.span.start : text.indexOf(line.description.value) })))) {
    const line = lines[index]!;
    lines[index] = { ...line, priceBasis: "none", unitPricePence: { value: null, provenance: { kind: "defaulted", note: "An allowance, estimate or range was said; confirm the price" } } };
    questions.push({ text: estimatedPriceQuestion(said, line.description.value), lineIndex: index });
  }
  for (const [index, line] of lines.entries()) {
    const price = line.unitPricePence, span = price.provenance.kind === "extracted" ? price.provenance.span : null;
    if (price.value !== null && span && bareAmountPrice(text.slice(span.start, span.end)))
      questions.push({ text: bareAmountQuestion(text.slice(span.start, span.end), price.value, line.description.value), lineIndex: index });
  }
  const title = titleCell && titleCell.value && !amounts(titleCell.value).length && (titleCell !== draft.title || punctuatedWorkTitle(text, titleCell) || !isWork(text))
    && (!unpunctuatedSpeech(text) || namedClause(titleCell.value)) ? titleCell : null;
  const understanding = jobUnderstandingV1.parse({
    version: JOB_UNDERSTANDING_VERSION,
    title: title ? { value: title.value.slice(0, 200), provenance: { kind: "extracted", span: { sourceId, sourceVersion: 1, start: title.start, end: title.start + Math.min(200, title.value.length) } } }
      : { value: "Work described in your words", provenance: { kind: "defaulted", note: "No job title was stated" } },
    areas, lines, areaPrices, wholeJobPrice, questions: questions.slice(0, 200),
  });
  return { ...checkSpokenNumbers(understanding, text), timeline };
}

/**
 * The room and trade for lines already proposed from the same words (the review screen's rows), by where each
 * line's words start in the source. A line before any named room is "Whole job".
 */
export function understoodLabels(sourceId: string, text: string, lines: { start: number | null; description: string }[],
  // RT-FIX-21 item 12: a caller that already read the job passes it, so a saved-job view reads the source once.
  job: ReturnType<typeof readSpokenJob> = readSpokenJob(sourceId, text)): { room: string; category: JobTrade; roomInferred: boolean }[] {
  const { timeline, lines: understood, areas } = job;
  const names = new Map(areas.map(area => [area.key, area.name.value]));
  return lines.map(line => {
    const same = line.start === null ? undefined : understood.find(item => {
      const span = item.correctionSpans?.[0] ?? (item.description.provenance.kind === "extracted" ? item.description.provenance.span : null);
      return span && span.start <= line.start! && line.start! < span.end + 1;
    });
    // A room is "said" only when this line's own item sits in an area whose name the builder spoke.
    const said = same && areas.find(area => area.key === same.areaKey)?.name.provenance.kind === "extracted";
    if (same) return { room: names.get(same.areaKey) ?? "Whole job", category: same.trade.value, roomInferred: !said };
    const room = line.start === null ? null : [...timeline].reverse().find(entry => entry.start <= line.start!)?.name ?? null;
    return { room: room ?? "Whole job", category: tradeOf(line.description, room).trade, roomInferred: true };
  });
}
