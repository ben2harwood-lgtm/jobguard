import { readdirSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { JobRecordProposal, JobUnderstanding } from "@jobguard/core";
import { mentionedAmounts, parseCaptureFixture } from "../capture-fixture-parser.js";
import { checkSpokenNumbers, readSpokenJob } from "../context-reader.js";

export const ben = "in the kitchen take out the old units for four hundred pounds then fit six new doors and in the bathroom tile the floor for two hundred pounds and paint the hallway";
export const sourceId = "nopunc";
export type Output = JobRecordProposal | JobUnderstanding;
export const readers = {
  capture: (text: string): Output => parseCaptureFixture(sourceId, text),
  reader: (text: string): Output => readSpokenJob(sourceId, text),
  checked: (text: string): Output => {
    const { timeline: _timeline, ...understanding } = readSpokenJob(sourceId, text);
    return checkSpokenNumbers(understanding, text);
  },
};
export type Reader = keyof typeof readers;
// Sentence punctuation disappears. Decimal points and grouped-number commas are
// part of numeric literals, not sentence punctuation; removing them changes money.
// Hyphenated words become separate spoken words, apostrophes disappear.
export function withoutPunctuation(text: string): string {
  return text.toLowerCase().replace(/(?<=\d)[.,](?=\d)|['’]|[\p{P}\n\r]/gu,
    (mark, offset: number) => /[.,]/u.test(mark) && /\d/u.test(text[offset - 1] ?? "") && /\d/u.test(text[offset + 1] ?? "")
      ? mark : /['’]/u.test(mark) ? "" : " ").replace(/\s+/gu, " ").trim();
}
const load = (url: URL) => JSON.parse(readFileSync(url, "utf8")) as unknown;
export function transcriptCases(): { id: string; text: string }[] {
  const spoken = new URL("../../../../docs/fixtures/ai/spoken-quote-understanding/", import.meta.url);
  const corpus = new URL("./corpus/", import.meta.url);
  const cases: { id: string; text: string }[] = [];
  for (const [kind, directory] of [["spoken", spoken], ["corpus", corpus]] as const) {
    for (const file of readdirSync(directory).filter(file => file.endsWith(".json")).sort()) {
      const data = load(new URL(file, directory));
      const rows = (Array.isArray(data) ? data : (data as { cases: unknown[] }).cases) as { id: string; text?: string; transcript?: string }[];
      for (const row of rows) {
        const text = row.text ?? row.transcript;
        if (!text) throw new Error(`Missing transcript: ${file}/${row.id}`);
        cases.push({ id: `${kind}/${file}/${row.id}`, text });
      }
    }
  }
  const golden = load(new URL("../../../../docs/fixtures/ai/walkarounds.v1.json", import.meta.url)) as { cases: { id: string; text: string }[] };
  cases.push(...golden.cases.map(row => ({ ...row, id: `golden/${row.id}` })));
  cases.push({ id: "NOPUNC-F001", text: ben });
  return cases;
}
export const questionsOf = (output: Output) => output.questions.map(question => "text" in question ? question.text : question.question.value);
const normalize = (text: string) => withoutPunctuation(text).replace(/[^\p{L}\p{N}\s]/gu, "").replace(/\s+/gu, " ").trim();
const room = (output: Output, index: number) => "areas" in output
  ? output.areas.find(area => area.key === output.lines[index]!.areaKey)?.name.value.toLowerCase() : undefined;
export function comparisonIssues(original: Output, stripped: Output): string[] {
  const issues: string[] = [];
  if (stripped.lines.length !== original.lines.length) issues.push("line-count");
  const priced = (output: Output) => output.lines.filter(line => line.unitPricePence.value !== null).length;
  if (priced(stripped) < priced(original)) issues.push("fewer-priced-lines");
  const questions = questionsOf(stripped).join("\n").toLowerCase();
  for (const [index, line] of original.lines.entries()) {
    const actual = stripped.lines[index];
    if (!actual) continue;
    const open = actual.unitPricePence.value === null && /price|rate|split|which work/iu.test(questions);
    if (normalize(line.description.value) !== normalize(actual.description.value)) {
      if (!open) issues.push("description");
      else {
        const words = normalize(line.description.value).split(" ").filter(word => !/\d/u.test(word));
        const actualWords = new Set(normalize(actual.description.value).split(" "));
        if (words.some(word => !actualWords.has(word))) issues.push("open-work");
      }
    }
    if (!isDeepStrictEqual([line.unitPricePence.value, line.quantity.value, line.unit.value, room(original, index)],
      [actual.unitPricePence.value, actual.quantity.value, actual.unit.value, room(stripped, index)]) && !open) issues.push("fields");
  }
  return [...new Set(issues)].sort();
}
// Independent assertion of the contract, not a call to the production guard.
// Each mention needs its exact cited line/room/whole-job price or its literal words in a question.
export function missingAmounts(output: Output, text: string): string[] {
  const asked = questionsOf(output).join("\n").toLowerCase();
  const prices = [...output.lines.filter(line => line.unitPricePence.value !== null).map(line => line.unitPricePence.provenance),
    ...("areaPrices" in output ? [...output.areaPrices.map(price => price.provenance),
      ] : []),
    ...(output.wholeJobPrice ? [output.wholeJobPrice.provenance] : [])];
  return mentionedAmounts(text).filter(amount => !prices.some(provenance => provenance.kind === "extracted"
    && provenance.span.start === amount.index && provenance.span.end === amount.index + amount.text.length)
    && !asked.includes(amount.text.toLowerCase()) && !asked.includes(`source characters ${amount.index + 1}-${amount.index + amount.text.length}`)).map(amount => `${amount.index}:${amount.text}`);
}
