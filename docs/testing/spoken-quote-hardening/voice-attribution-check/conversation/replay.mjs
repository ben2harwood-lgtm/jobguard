import { readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

const [checkout, fixtures, output, recordings] = process.argv.slice(2);
if (!output) throw Error("Usage: node replay.mjs <built checkout> <cases.jsonl> <results.jsonl> [recorded-transcripts.json]");
const root = resolve(checkout, "packages/ai");
const ai = path => import(pathToFileURL(join(root, "dist", path)));
const { saved, judge, SOURCE_ID } = await ai("redteam/saved-total/oracle.js");
const { CaptureFixtureError } = await ai("capture-fixture-parser.js");
const { AiGatewayError } = await ai("errors.js");
const { readSpokenJob, understoodLabels } = await ai("context-reader.js");
const { parseQuantity, money, calculateNetLine } = await import(pathToFileURL(join(root,"../core/dist/index.js")));
const cases = readFileSync(fixtures, "utf8").trim().split("\n").map(line => JSON.parse(line));

const small = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const tens = "zero ten twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
function number(n) {
  if (n < 20) return small[n];
  if (n < 100) return tens[Math.floor(n/10)] + (n%10 ? " " + small[n%10] : "");
  const scale = n >= 1000 ? 1000 : 100;
  return number(Math.floor(n/scale)) + (scale === 1000 ? " thousand" : " hundred") + (n%scale ? (n%scale < 100 ? " and " : " ") + number(n%scale) : "");
}
function speakCurrency(text) {
  return text.replace(/£\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{2}))?(?![\d\w]|\.\d|,\d)/gu, (raw, pounds, pence) => {
    const n = Number(pounds.replaceAll(",", ""));
    if (n > 999999) return raw;
    return number(n) + (n === 1 ? " pound" : " pounds") + (Number(pence) ? " and " + number(Number(pence)) + " pence" : "");
  });
}
// Keep decimal points, digits, ranges and negation. The comparison isolates loss of punctuation and case.
const flatten = text => text.toLowerCase().replace(/(?<!\d)\.|\.(?!\d)|(?<!\d),|,(?!\d)|[!?;:“”"]/gu, " ").replace(/\s+/gu, " ").trim();
const tidy = s => s.toLowerCase().normalize("NFKC").replace(/[’']/gu,"").replace(/[^\p{L}\p{N}]+/gu," ").trim();
const roomKey = s => tidy(s).replace(/^(?:the|in the) /u, "").replace(/\bhallway\b/gu, "hall");
function totalPrice(quantity, rate) {
  if (quantity === null || rate === null) return null;
  const parsed = parseQuantity(quantity);
  return parsed.scaled > 0n ? calculateNetLine(parsed, money(rate)).pence : null;
}
function verdict(item, out) {
  const decision = judge(item, out);
  const forbidden = item.forbidden.filter(price => out.lines.some(row => row.unitPricePence === price || row.total === price) || out.offered.some(row => row.pence === price));
  const reasons = decision.reasons.join(" ");
  let category = decision.verdict;
  if (forbidden.length || /saved £|kept £|offers £|prices swapped/u.test(reasons)) category = "incorrect money";
  else if (category === "lost" || /no row|total is short/u.test(reasons)) category = "missing work";
  else if (category === "wrong" && /no question|missing the required question/u.test(reasons)) category = "missing clarification";
  // Separately report spatial observations. An absent row cannot prove a misassignment.
  const roomIssues = [];
  for (const [i, expected] of (item.rowRooms ?? []).entries()) {
    if (!expected) continue;
    const anchor = tidy(item.works[i]);
    const candidates = out.lines.filter(l => tidy(l.description).includes(anchor));
    const priced = candidates.filter(l => item.lines[i] !== null && l.total === item.lines[i]);
    const possible = priced.length ? priced : candidates;
    if (possible.length && possible.every(l => !l.room || roomKey(l.room) !== roomKey(expected)))
      roomIssues.push({ work:item.works[i], expected, observed:[...new Set(possible.map(l => l.room))] });
  }
  return {category, oracle:decision.verdict, reasons:decision.reasons, forbidden, roomIssues, missingRooms:decision.roomMiss};
}
async function test(item, variant, text) {
  const input = { ...item, text };
  const capture = await saved(text);
  const context = { lines: [], questions: [], offered: [], rooms: [] };
  try {
    const job = readSpokenJob(SOURCE_ID, text);
    const areas = new Map(job.areas.map(area => [area.key, area.name.value]));
    const positions = capture.lines.map(line => ({ start: line.at, description: line.description }));
    const labels = understoodLabels(SOURCE_ID, text, positions, job);
    capture.lines.forEach((line, i) => { line.room = labels[i].room; });
    context.lines = job.lines.map(line => ({
      description: line.description.value,
      room: areas.get(line.areaKey) ?? "Whole job",
      quantity: line.quantity.value,
      unitPricePence: line.unitPricePence.value,
      total: totalPrice(line.quantity.value, line.unitPricePence.value),
      at: line.description.provenance.kind === "extracted" ? line.description.provenance.span.start : null,
    }));
    context.questions = job.questions.map(question => question.text);
    // The saved-total oracle obtains these review offers and room names from readSpokenJob.
    context.offered = capture.offered;
    context.rooms = capture.rooms;
  } catch (error) {
    if (error instanceof CaptureFixtureError || error instanceof AiGatewayError) context.refused = String(error);
    else context.crash = String(error);
  }
  return {
    id: item.id, group: item.group, split: item.split, variant, text,
    capture: verdict(input, capture), context: verdict(input, context),
    captureOutput: capture, contextOutput: context,
  };
}
const clips = recordings ? JSON.parse(readFileSync(recordings, "utf8")) : null;
const results = [];
let skipped = 0;
const seen = new Set(cases.map(row=>row.text));
for (const row of cases) {
  if (clips) {
    for (const clip of clips.filter(c=>c.source_id === row.id)) results.push(await test(row,clip.condition,clip.transcript));
    continue;
  }
  results.push(await test(row,"authored",row.text));
  for (const [variant,text] of [["unpunctuated",flatten(row.text)],["spoken pounds",speakCurrency(row.text)]]) {
    if (seen.has(text)) { skipped++; continue; }
    seen.add(text);
    results.push(await test(row,variant,text));
  }
}
writeFileSync(output, results.map(row => JSON.stringify(row)).join("\n") + "\n");
console.log(JSON.stringify({executed:results.length,skippedEquivalentVariants:skipped}));
