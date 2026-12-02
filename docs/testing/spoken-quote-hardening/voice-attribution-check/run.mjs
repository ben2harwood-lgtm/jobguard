import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

const [repo, resultsPath] = process.argv.slice(2);
if (!repo || !resultsPath) throw new Error("Usage: node run.mjs <built JobGuard checkout> <results.json>");
const root = resolve(repo);
const ai = join(root, "packages/ai");
const { saved, judge } = await import(pathToFileURL(join(ai, "dist/redteam/saved-total/oracle.js")));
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
const inputs = readFileSync(new URL("./cases.jsonl", import.meta.url), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
const seen = new Set();
const results = [];
const summary = {};
for (const item of inputs) {
  if (existing.has(normalise(item.text)) || seen.has(item.text)) continue;
  seen.add(item.text);
  const out = await saved(item.text);
  const judgement = judge(item, out);
  const wronglyCharged = out.lines.some(line => item.forbidden.includes(line.unitPricePence) || item.forbidden.includes(line.total))
    || out.offered.some(offer => item.forbidden.includes(offer.pence));
  results.push({ ...item, out, judgement, wronglyCharged });
  const group = summary[item.group] ??= {};
  group[judgement.verdict] = (group[judgement.verdict] ?? 0) + 1;
  if (wronglyCharged) group.forbidden = (group.forbidden ?? 0) + 1;
}
const metadata = { indexedExisting: existing.size, skipped: inputs.length - results.length, executed: results.length,
  normalisedForms: new Set(results.map(row => normalise(row.text))).size, summary };
writeFileSync(resultsPath, JSON.stringify({ metadata, results }, null, 2) + "\n");
console.log(JSON.stringify(metadata, null, 2));
