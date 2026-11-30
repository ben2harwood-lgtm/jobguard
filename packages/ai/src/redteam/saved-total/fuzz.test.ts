// SQ-1000 property test: thousands of seeded random quotes, built from random jobs, amounts said in random
// forms, room headings, filler, joiners and recogniser damage (lower case, lost punctuation). The property is the
// money rule: the saved total is the said total, or the reader asks. Known faults are pinned by case id with a
// finding in fuzz-baseline.v1.json: any other failing case fails, and fixed ones are reported (SQ1000_UPDATE=1 drops them).
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { SavedTotalCase } from "./cases.js";
import { judge, MONEY_FAULTS, saved } from "./oracle.js";
import { grouped, random, words } from "./words.js";

const RUNS = Number(process.env.SQ1000_FUZZ_RUNS ?? 2000);
const SEED = Number(process.env.SQ1000_FUZZ_SEED ?? 20261130);
const baselineUrl = new URL("./fuzz-baseline.v1.json", import.meta.url);
const works = ["fit a new worktop", "take out the old units", "tile the floor", "fit a new basin", "paint the walls", "replace the skirting boards",
  "lay a new carpet", "plaster the ceiling", "lay a new patio", "board out the loft", "fit a new front door", "rewire the garage", "fit a new shower"];
// Distractors never name generated work (no ceiling, garage or radiators), so a reader that honours one is never penalised.
const rooms = ["Kitchen", "Bathroom", "Hallway", "Bedroom", "Landing", "Living room", "Garden", "Loft"];
const things = [["sockets", "socket"], ["doors", "door"], ["radiators", "radiator"], ["downlights", "downlight"]] as const;
const fillers = ["um, ", "er, ", "so, ", "right, ", "basically ", "you know, ", "like, ", "okay, "];

export function fuzzCase(index: number, seed = SEED): SavedTotalCase {
  const rng = random(seed + index * 7919);
  const money = (pounds: number) => {
    const forms = [`£${pounds}`, `£${grouped(pounds)}`, `${words(pounds)} pounds`, `${words(pounds, { hyphen: true })} pounds`, `${grouped(pounds)} pounds`];
    return rng.pick(forms);
  };
  const jobsCount = rng.int(1, 4), parts: string[] = [], lines: number[] = [];
  let lastRoom = "";
  for (let j = 0; j < jobsCount; j++) {
    let sentence = "";
    if (rng.chance(0.5)) { const room = rng.pick(rooms); if (room !== lastRoom) { sentence += rng.pick([`${room}. `, `In the ${room.toLowerCase()}, `, `${room}: `]); lastRoom = room; } }
    if (rng.chance(0.2)) sentence += rng.pick(fillers);
    if (rng.chance(0.25)) {
      const count = rng.int(2, 12), rate = rng.pick([25, 35, 40, 50, 60, 85, 90, 120, 150]), [many, one] = rng.pick(things);
      const c = rng.chance(0.5) ? words(count) : String(count);
      sentence += rng.pick([`fit ${c} ${many} at ${money(rate)} each`, `fit ${c} ${many} at ${money(rate)} per ${one}`, `fit ${c} ${many}, ${money(rate)} each`]);
      lines.push(count * rate * 100);
    } else {
      const pounds = rng.chance(0.7) ? rng.int(1, 60) * rng.pick([5, 10, 25, 50]) : rng.int(1, 25000);
      sentence += rng.pick([`${rng.pick(works)} for ${money(pounds)}`, `${rng.pick(works)}, ${money(pounds)}`, `${rng.pick(works)}, that's ${money(pounds)}`]);
      lines.push(pounds * 100);
    }
    parts.push(sentence);
  }
  let text = parts.map((part, i) => i === 0 ? part.charAt(0).toUpperCase() + part.slice(1) : part)
    .reduce((all, part) => all ? `${all}${rng.pick([". ", ". Then ", ". And ", ". Next, "])}${part}` : part, "");
  text += rng.pick([".", ".", " yeah.", ", cheers."]);
  if (rng.chance(0.3)) text = text.toLowerCase();
  if (rng.chance(0.2)) text = text.replace(/[.,:]/gu, "").replace(/\s+/gu, " ").trim();
  return { id: `fuzz-${seed}-${index}`, group: "fuzz", text, lines };
}

// Distractors: words a builder says between jobs that must never add money (times, payments, negated work,
// house numbers, sizes, VAT notes on before-VAT prices). Each one is spoken as its own sentence.
const distractors = ["Start at 8:30", "We'll be back on the 12th", "It'll take 2 days", "They've already paid £100", "She's paid a £250 deposit",
  "We won't do the porch roof for £90", "Not doing the shed, that was £400", "The house is number 42", "It's a 3 metre run",
  "All prices are plus VAT", "I'll need £200 up front", "Leave the fireplace, that would be £350", "Two coats on everything",
  "The skip is the customer's, so no £180 for that", "Done by 5pm", "Ignore the bit about the conservatory"];

export function hostileCase(index: number, seed = SEED): SavedTotalCase {
  const base = fuzzCase(index, seed), rng = random(seed ^ (index * 104729));
  const sentences = base.text.split(/(?<=\.) /u);
  const at = rng.int(0, sentences.length), said = rng.pick(distractors);
  const flat = base.text === base.text.toLowerCase();
  sentences.splice(at, 0, `${flat ? said.toLowerCase() : said}.`);
  return { ...base, id: `hostile-${seed}-${index}`, group: "hostile", text: sentences.join(" ") };
}

describe("SQ-1000 seeded property test", () => {
  for (const [kind, make] of [["fuzz", fuzzCase], ["hostile", hostileCase]] as const) it(`${RUNS} ${kind} quotes never save a wrong total outside the known cases`, async () => {
    type Known = { seed: number; runs: number; cases: Record<string, string> };
    const all = (() => { try { return JSON.parse(readFileSync(baselineUrl, "utf8")) as Record<string, Known>; } catch { return {}; } })();
    const known = all[kind]?.seed === SEED && all[kind]?.runs === RUNS ? all[kind]!.cases : null;
    const faults = new Map<string, string>(), verdicts = new Map<string, number>();
    for (let i = 0; i < RUNS; i++) {
      const item = make(i), judged = judge(item, await saved(item.text));
      verdicts.set(judged.verdict, (verdicts.get(judged.verdict) ?? 0) + 1);
      if (MONEY_FAULTS.includes(judged.verdict)) faults.set(item.id, `${item.text} | expected ${JSON.stringify(item.lines)} | ${judged.reasons.join("; ")}`);
    }
    const fresh = [...faults].filter(([id]) => !known?.[id]), fixed = Object.keys(known ?? {}).filter(id => !faults.has(id));
    process.stdout.write(`SQ-1000 ${kind} (${RUNS} runs, seed ${SEED}): ${JSON.stringify(Object.fromEntries(verdicts))}${fixed.length ? `; now safe: ${fixed.length}` : ""}\n`);
    if (process.env.SQ1000_UPDATE === "1") {
      all[kind] = { seed: SEED, runs: RUNS, cases: Object.fromEntries([...faults.keys()].map(id => [id, known?.[id] ?? "UNTRIAGED"])) };
      writeFileSync(baselineUrl, `${JSON.stringify(all, null, 1)}\n`);
      return;
    }
    expect(fresh.map(([id, why]) => `${id} | ${why}`), known ? "new money faults" : "no baseline for this seed and run count: every money fault fails").toEqual([]);
    expect(Object.entries(known ?? {}).filter(([, finding]) => !/^(?:SQK|FZ)-\d{2}$/u.test(finding)).map(([id]) => id), "untriaged fuzz baseline entries").toEqual([]);
    // 2,000 full reads take a few seconds alone but up to 15 s beside the whole @jobguard/ai suite in CI.
  }, 120_000);
});
