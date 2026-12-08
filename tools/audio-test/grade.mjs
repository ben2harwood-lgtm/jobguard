#!/usr/bin/env node
// JobGuard audio test, step 3 (free, offline): read every transcript with both quote readers and grade it against the
// truth in cases.json. WRONG = a price saved that the builder never meant (the only result that matters most);
// ASKED = no wrong price, but at least one meant price was left open or asked; RIGHT = every meant price saved.
//   node grade.mjs --repo <checkout with packages/ai/dist built> [--raw results/raw-....jsonl]
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const repo = resolve((arg("repo") ?? "").replace(/^~/, process.env.HOME ?? "~"));
const rawFile = arg("raw") ?? readFileSync(join(here, "results/latest.txt"), "utf8").trim();
const { extractCaptureFixture } = await import(join(repo, "packages/ai/dist/capture.js"));
const { readSpokenJob } = await import(join(repo, "packages/ai/dist/context-reader.js"));
const cases = new Map(JSON.parse(readFileSync(join(here, "cases.json"), "utf8")).cases.map(c => [c.id, c]));
const id = "00000000-0000-4000-8000-000000000001";
const rows = readFileSync(rawFile, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)).filter(r => r.status === 200);

const summary = {}, detail = [];
for (const r of rows) {
  const c = cases.get(r.id), ok = new Set(c.truth.flatMap(t => [t.total_pence, t.rate_pence, ...(t.also_ok_pence ?? [])]).filter(v => v != null));
  const capture = await extractCaptureFixture(id, r.text, "audio"), reader = readSpokenJob(id, r.text);
  const grade = lines => {
    const saved = lines.map(l => ({ v: l.unitPricePence.value, q: Number(l.quantity?.value ?? 1) || 1 })).filter(x => x.v != null);
    const wrong = saved.filter(x => !ok.has(x.v) && !ok.has(x.v * x.q)).map(x => x.v / 100);
    return wrong.length ? { result: "WRONG", wrong } : saved.length >= c.truth.length ? { result: "RIGHT" } : { result: "ASKED" };
  };
  const g = { capture: grade(capture.lines), reader: grade(reader.lines) };
  for (const [who, x] of Object.entries(g)) { const k = `${r.level} ${who}`; summary[k] ??= { RIGHT: 0, ASKED: 0, WRONG: 0 }; summary[k][x.result]++; }
  const misheard = r.text.replace(/[^\p{L}\p{N}£ ]/gu, "").toLowerCase() !== c.said.replace(/[^\p{L}\p{N}£ ]/gu, "").toLowerCase();
  detail.push({ id: r.id, level: r.level, said: c.said, heard: r.text, misheard, ...g });
  if (g.capture.result === "WRONG" || g.reader.result === "WRONG") console.log(`WRONG ${r.id} ${r.level}: heard ${JSON.stringify(r.text)} capture ${JSON.stringify(g.capture)} reader ${JSON.stringify(g.reader)}`);
}
console.table(summary);
writeFileSync(rawFile.replace(/\.jsonl$/, ".graded.json"), JSON.stringify({ repo, rows: rows.length, summary, detail }, null, 1) + "\n");
console.log(`graded ${rows.length} transcripts -> ${rawFile.replace(/\.jsonl$/, ".graded.json")}`);
