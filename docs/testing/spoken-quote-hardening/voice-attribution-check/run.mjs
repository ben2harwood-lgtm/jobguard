import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

const [repo, resultsPath, fixturePath] = process.argv.slice(2);
if (!repo || !resultsPath) throw new Error("Usage: node run.mjs <built JobGuard checkout> <results.json> [fixture.jsonl]");
const root = resolve(repo);
const ai = join(root, "packages/ai");
const { saved, judge, SOURCE_ID } = await import(pathToFileURL(join(ai, "dist/redteam/saved-total/oracle.js")));
const { readSpokenJob } = await import(pathToFileURL(join(ai, "dist/context-reader.js")));
const read = path => JSON.parse(readFileSync(path, "utf8"));
const normalise = text => text.toLowerCase().normalize("NFKC").replace(/[’']/gu, "").replace(/[^\p{L}\p{N}£]+/gu, " ").trim();

const existing = new Set();
for (const directory of [join(ai, "src/redteam/corpus"), join(root, "docs/fixtures/ai/spoken-quote-understanding")]) {
  for (const file of readdirSync(directory).filter(name => name.endsWith(".json"))) {
    const contents = read(join(directory, file));
    for (const row of Array.isArray(contents) ? contents : contents.cases ?? []) {
      const words = row.transcript ?? row.text;
      if (typeof words === "string") existing.add(normalise(words));
    }
  }
}
for (const item of read(join(ai, "src/redteam/saved-total/cases.v1.json"))) existing.add(normalise(item.text));
const readCases = path => readFileSync(path, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
// Earlier batches are the comparison set for a replay. A new batch is checked against all of them.
const batches = ["cases.jsonl", "round-two.jsonl", "final-holdout.jsonl", "conversation/cases.jsonl", "conversation/followup-holdout.jsonl"].map(name => new URL(name, import.meta.url));
const inputFile = fixturePath ? pathToFileURL(resolve(fixturePath)) : batches[0];
const position = batches.findIndex(url => url.href === inputFile.href);
for (const batch of position < 0 ? batches : batches.slice(0, position)) {
  for (const item of readCases(batch)) existing.add(normalise(item.text));
}
const inputs = readCases(inputFile);
const seen = new Set();
const skippedCases = [];
const results = [];
const summary = {};
for (const item of inputs) {
  const duplicate = existing.has(normalise(item.text)) ? "already indexed" : seen.has(item.text) ? "same transcript in this batch" : null;
  if (duplicate) {
    skippedCases.push({ id: item.id, reason: duplicate });
    continue;
  }
  seen.add(item.text);
  const out = await saved(item.text);
  const judgement = judge(item, out);
  const wronglyCharged = out.lines.some(line => item.forbidden.includes(line.unitPricePence) || item.forbidden.includes(line.total))
    || out.offered.some(offer => item.forbidden.includes(offer.pence));
  let readerForbidden = [], readerError = null;
  try {
    const job = readSpokenJob(SOURCE_ID, item.text);
    const prices = [...job.lines.map(line => line.unitPricePence.value), ...job.areaPrices.map(price => price.pence), job.wholeJobPrice?.pence];
    readerForbidden = item.forbidden.filter(pence => prices.includes(pence));
  } catch (error) {
    readerError = String(error);
  }
  results.push({ ...item, out, judgement, wronglyCharged, readerForbidden, readerError });
  const group = summary[item.group] ??= {};
  group[judgement.verdict] = (group[judgement.verdict] ?? 0) + 1;
  if (readerForbidden.length) group.readerForbidden = (group.readerForbidden ?? 0) + 1;
  if (readerError) group.readerErrors = (group.readerErrors ?? 0) + 1;
  if (wronglyCharged) group.forbidden = (group.forbidden ?? 0) + 1;
}
const metadata = { indexedExisting: existing.size, skipped: skippedCases.length, executed: results.length,
  normalisedForms: new Set(results.map(row => normalise(row.text))).size, summary };
writeFileSync(resultsPath, JSON.stringify({ metadata, skippedCases, results }, null, 2) + "\n");
console.log(JSON.stringify(metadata, null, 2));
