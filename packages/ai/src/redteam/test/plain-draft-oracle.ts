import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, expect } from "vitest";
import type { amounts, readInPart, parseCaptureFixture, plainDraft } from "../../capture-fixture-parser.js";
import { mentionedAmounts } from "../../capture-fixture-parser.js";
import type { readSpokenJob } from "../../context-reader.js";

const baseline = "bb3dd5768de3a314e8a8a9c677b74391ba14463b";
let oldCapture: typeof parseCaptureFixture;
let oldReader: typeof readSpokenJob;
let oldAmounts: typeof amounts;
let oldReadInPart: typeof readInPart;
let oldDraft: typeof plainDraft;
const directories: string[] = [];
export async function loadHistorical(ref: string) {
  const directory = mkdtempSync(join(tmpdir(), "rt-differential-"));
  directories.push(directory);
  for (const name of ["capture-fixture-parser", "context-reader", "room-words"]) {
    const source = execFileSync("git", ["show", `${ref}:packages/ai/src/${name}.ts`], { encoding: "utf8" });
    const compiled = transpileModule(source, { compilerOptions: { target: ScriptTarget.ES2023, module: ModuleKind.ESNext } }).outputText;
    writeFileSync(join(directory, `${name}.mjs`), compiled.replaceAll('"@jobguard/core"', JSON.stringify(import.meta.resolve("@jobguard/core")))
      .replaceAll('./capture-fixture-parser.js', './capture-fixture-parser.mjs').replaceAll('./room-words.js', './room-words.mjs'));
  }
  const load = (url: string) => import(/* @vite-ignore */ url) as Promise<Record<string, unknown>>;
  const parser = await load(pathToFileURL(join(directory, "capture-fixture-parser.mjs")).href);
  const reader = await load(pathToFileURL(join(directory, "context-reader.mjs")).href);
  return { capture: parser.parseCaptureFixture as typeof parseCaptureFixture,
    reader: reader.readSpokenJob as typeof readSpokenJob,
    checked: reader.checkSpokenNumbers as typeof import("../../context-reader.js").checkSpokenNumbers,
    amounts: parser.amounts as typeof amounts, draft: parser.plainDraft as typeof plainDraft,
    readInPart: parser.readInPart as typeof readInPart };
}
beforeAll(async () => {
  const old = await loadHistorical(baseline);
  oldCapture = old.capture; oldReader = old.reader; oldAmounts = old.amounts;
  oldDraft = old.draft; oldReadInPart = old.readInPart;
});
afterAll(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });

export { oldCapture, oldReader, oldAmounts, oldReadInPart, oldDraft };

export type OracleException = {
  id: string;
  finding: string;
  replacements: [path: (string | number)[], value: unknown][];
};
export type OracleCheck = "strict" | "b6-price" | "b6-work";
export type OpenFinding = { finding: string; check: OracleCheck; cases: string[] };
export type OracleRecords = { strictExceptions: OracleException[]; openFindings: OpenFinding[] };

type RecordValue = Record<string, unknown>;
const record = (value: unknown) => value as RecordValue;
const fieldValue = (value: unknown) => value && typeof value === "object" && "value" in value ? value.value : value;
const money = (value: unknown) => {
  if (!value || typeof value !== "object") return value;
  const field = record(value);
  // Money values AND source spans are strict. Explanatory defaulting notes are not citations.
  const { provenance, ...rest } = field;
  return { ...rest, span: provenance && record(provenance).span };
};

export const outcome = (read: () => unknown) => {
  try { return { output: read() }; }
  catch (error) {
    if (!(error instanceof Error)) throw error;
    return { error: "code" in error ? error.code : error.message };
  }
};

// Compare prices independently of the historical strict/open-finding registry.
// Multiplicity matters: reusing an existing value on an extra line is a gain.
// Both work boundaries and the exact price citation must match. An open work
// finding cannot authorize moving money onto different work, even with the same span.
export function priceFacts(result: unknown) {
  const output = record(record(result).output ?? {});
  const facts: { kind: string; pence: number; span: unknown; workStart?: unknown; workEnd?: unknown; workText?: string }[] = [];
  const add = (kind: string, value: unknown, description?: RecordValue) => {
    if (!value || typeof value !== "object") return;
    const field = record(value), pence = field.value ?? field.pence;
    if (typeof pence !== "number") return;
    const provenance = field.provenance as RecordValue | undefined;
    const workSpan = (description?.provenance as RecordValue | undefined)?.span as RecordValue | undefined;
    facts.push({ kind, pence, span: provenance?.span, ...(description === undefined ? {} : {
      workStart: workSpan?.start, workEnd: workSpan?.end, workText: workWords(String(description.value)).join(" "),
    }) });
  };
  for (const line of (output.lines ?? []) as RecordValue[]) {
    add("line", line.unitPricePence, record(line.description));
  }
  add("whole-job", output.wholeJobPrice);
  for (const area of (output.areaPrices ?? []) as RecordValue[]) add(`room:${String(area.areaKey)}`, area);
  return facts;
}

export function priceChanges(actual: unknown, original: unknown) {
  const before = priceFacts(original), after = priceFacts(actual);
  const difference = (a: typeof before, b: typeof before, attributed = false, work = true) => {
    const remaining = [...b];
    return a.filter(fact => {
      const index = remaining.findIndex(other => fact.kind === other.kind && fact.pence === other.pence
        && (!attributed || isDeepStrictEqual(fact.span, other.span)
          && (!work || fact.workStart === other.workStart && fact.workEnd === other.workEnd && fact.workText === other.workText)));
      if (index < 0) return true;
      remaining.splice(index, 1);
      return false;
    });
  };
  // Cancel exact facts first, so repeated equal prices cannot make a retained
  // citation appear lost while hiding the citation that was actually opened.
  const added = difference(after, before, true, false), removed = difference(before, after, true, false);
  return { gained: difference(added, removed), lost: difference(removed, added),
    newlyAttributed: difference(after, before, true) };
}

function strictFields(result: unknown): unknown {
  const output = record(result).output;
  if (!output || !Array.isArray(record(output).lines)) return result; // Errors/draft shape remain strict.
  const { questions: _questions, lines, areaPrices, wholeJobPrice, ...rest } = record(output);
  return { ...rest, lineCount: (lines as unknown[]).length,
    lines: (lines as RecordValue[]).map(line => {
      const { description: _description, quantity, unit, ...fields } = line;
      return Object.fromEntries(Object.entries({ ...fields, quantity: fieldValue(quantity), unit: fieldValue(unit) })
        .map(([key, value]) => [key, /pence|price|total/iu.test(key) && key !== "priceBasis" ? money(value) : value]));
    }),
    areaPrices: Array.isArray(areaPrices) ? areaPrices.map(money) : areaPrices,
    wholeJobPrice: money(wholeJobPrice),
  };
}

// Work words = the baseline description's lowercase Unicode letter/number tokens,
// after removing currency/numeric tokens, English number words (zero..nineteen,
// tens, hundred/thousand/million/billion, half/quarter), price/rate vocabulary,
// and the explicit stop words below. No stemming, substring matching or parser
// helpers: every remaining distinct token must occur as a whole token in the new
// description. Format/default-ignorable characters are removed before tokenizing
// (pa<ZWSP>int is paint). Even filler tokens not in this list must be preserved.
const numberWords = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million billion half quarter";
const priceWords = "pound pounds quid p pence each per price prices priced rate rates cost costs total approx approximately";
const stopWords = new Set((numberWords + " " + priceWords + " a an the and or of to for in on at by with from as is it its this that these those be been being was were are then actually sorry no instead").split(" "));
const visible = (text: string) => text.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "");
const tokens = (text: string) => visible(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
export const workWords = (text: string) => [...new Set(tokens(text).filter(token => !/\d/u.test(token) && !stopWords.has(token)))];
const amount = `(?:\\d+(?:[,.]\\d+)*|(?:${numberWords.split(" ").join("|")}|a)(?:[\\s-]+(?:and|a|${numberWords.split(" ").join("|")}))*)`;
const amountWithCurrency = new RegExp(`\\b${amount}\\s*(?:pounds?|quid|pence|p)\\b`, "iu");
const rateWithAmount = new RegExp(`(?:\\b(?:each|per)\\b[^,;.!?]*?\\b${amount}\\b|\\b${amount}\\s*(?:each|per)\\b)`, "iu");
export const hasDescriptionPrice = (text: string) => {
  const clean = visible(text);
  return /£/u.test(clean) || amountWithCurrency.test(clean) || rateWithAmount.test(clean);
};

// #1127 review 7307348658: question wording may change from the baseline, but no said amount may lose its handling.
// Every amount occurrence the baseline kept as a price or quoted in a question is still kept or quoted now.
function moneyHandled(result: unknown, text: string): Set<number> {
  const output = record(result).output;
  if (!output) return new Set();
  const spans: { start: number; end: number }[] = [];
  const walk = (value: unknown, key = ""): void => {
    if (Array.isArray(value)) { value.forEach(item => walk(item, key)); return; }
    if (!value || typeof value !== "object") return;
    const field = record(value), provenance = field.provenance as RecordValue | undefined;
    if (/pence|price|total/iu.test(key) && provenance?.kind === "extracted" && provenance.span) spans.push(provenance.span as { start: number; end: number });
    for (const [child, inner] of Object.entries(field)) if (child !== "provenance") walk(inner, /pence|price|total/iu.test(key) ? key : child);
  };
  walk(output);
  const questions = (Array.isArray(record(output).questions) ? record(output).questions as unknown[] : [])
    .map(item => typeof item === "string" ? item : JSON.stringify(item)).join("\n");
  const handled = new Set<number>();
  for (const amount of mentionedAmounts(text)) {
    const end = amount.index + amount.text.length;
    if (spans.some(span => span.start <= amount.index && end <= span.end) || questions.includes(amount.text)) handled.add(amount.index);
  }
  return handled;
}
export function moneyLossIssues(actual: unknown, original: unknown, text: string) {
  const now = moneyHandled(actual, text);
  return [...moneyHandled(original, text)].filter(at => !now.has(at))
    .map(at => ({ check: "strict" as const, detail: `said amount at ${at} was handled by the baseline and is now silent` }));
}

export function fieldSplitIssues(actual: unknown, original: unknown, exception?: OracleException) {
  const expected = structuredClone(original);
  const descriptionOverrides = new Set<number>();
  if (exception) {
    expect(exception.finding).toBeTruthy();
    expect(exception.replacements.length).toBeGreaterThan(0);
    const paths = new Set<string>();
    for (const [path, value] of exception.replacements) {
      expect(paths.has(JSON.stringify(path)), `${exception.id}: duplicate field`).toBe(false);
      paths.add(JSON.stringify(path));
      let parent = record(expected);
      for (const key of path.slice(0, -1)) parent = record(parent[key]);
      const key = path.at(-1)!;
      expect(Object.hasOwn(parent, key), `${exception.id}: field exists`).toBe(true);
      expect(value, `${exception.id}: stale field ${path.join(".")}`).not.toStrictEqual(parent[key]);
      let actualField = actual;
      for (const key of path) actualField = record(actualField)[key];
      expect(actualField, `${exception.id}: exact exception ${path.join(".")}`).toStrictEqual(value);
      parent[key] = value;
      // A whole-line replacement is an exact pinned regression, including its
      // descriptions. Money attribution is still checked independently.
      if (path.length === 2 && path[0] === "output" && path[1] === "lines" && Array.isArray(value))
        value.forEach((_line, index) => descriptionOverrides.add(index));
      if (path.length === 5 && path[1] === "lines" && path[3] === "description" && path[4] === "value") descriptionOverrides.add(Number(path[2]));
    }
  }
  const issues: { check: OracleCheck; detail: string }[] = [];
  if (!isDeepStrictEqual(strictFields(actual), strictFields(expected))) issues.push({ check: "strict", detail: "money/structure/citations differ from bb3dd576" });
  const oldLines = record(record(original).output ?? {}).lines as RecordValue[] | undefined;
  const newLines = record(record(actual).output ?? {}).lines as RecordValue[] | undefined;
  for (const [index, line] of (newLines ?? []).entries()) {
    const before = oldLines?.[index];
    const description = String(fieldValue(line.description));
    if (descriptionOverrides.has(index) || (before && fieldValue(before.description) === description)) continue;
    if (hasDescriptionPrice(description)) issues.push({ check: "b6-price", detail: `line ${index}: currency/rate in ${JSON.stringify(description)}` });
    const present = new Set(tokens(description));
    const missing = before ? workWords(String(fieldValue(before.description))).filter(word => !present.has(word)) : [];
    if (missing.length) issues.push({ check: "b6-work", detail: `line ${index}: missing work words ${missing.join(", ")}` });
  }
  return issues;
}

// Open findings store case IDs and failed contracts, never approved bad values.
// Each listed failure must still occur; a repair (or an additional failure) flips
// this assertion. Strict fields and B6 are checked independently on every case.
export function expectHistoricalOutcome(id: string, actual: unknown, original: unknown, records: OracleRecords,
  allowedAttributions: ReturnType<typeof priceChanges>["newlyAttributed"] = [], text?: string) {
  expect(priceChanges(actual, original).newlyAttributed, `${id}: no price changes owner or source`).toEqual(allowedAttributions);
  // Independent of strict/open findings and gain allowances: priced work must
  // still be the work in its source citation, not just use the same endpoints.
  if (allowedAttributions.length) expect(text, `${id}: source text required for attribution allowance`).toBeTypeOf("string");
  if (text !== undefined) for (const fact of priceFacts(actual)) {
    if (fact.kind !== "line" || typeof fact.workStart !== "number" || typeof fact.workEnd !== "number") continue;
    expect(fact.workText, `${id}: priced work matches cited span`)
      .toBe(workWords(text.slice(fact.workStart, fact.workEnd)).join(" "));
  }
  const exception = records.strictExceptions.find(entry => entry.id === id);
  const issues = [...fieldSplitIssues(actual, original, exception), ...(text === undefined ? [] : moneyLossIssues(actual, original, text))];
  const actualChecks = [...new Set(issues.map(issue => issue.check))].sort();
  const expectedChecks = records.openFindings.filter(finding => finding.cases.includes(id)).map(finding => finding.check).sort();
  expect(actualChecks, `${id}: ${JSON.stringify(issues)}`).toEqual(expectedChecks);
  return actualChecks;
}

export function expectOracleRecords(records: OracleRecords, ids: string[], exceptionCount: number, openCount: number) {
  const valid = new Set(ids);
  expect(records.strictExceptions).toHaveLength(exceptionCount);
  expect(new Set(records.strictExceptions.map(entry => entry.id)).size).toBe(exceptionCount);
  const openIds = new Set(records.openFindings.flatMap(entry => entry.cases));
  expect(openIds.size).toBe(openCount);
  for (const entry of records.strictExceptions) expect(valid.has(entry.id), entry.id).toBe(true);
  for (const finding of records.openFindings) {
    expect(finding.finding).toBeTruthy();
    expect(new Set(finding.cases).size).toBe(finding.cases.length);
    for (const id of finding.cases) expect(valid.has(id), id).toBe(true);
  }
}
