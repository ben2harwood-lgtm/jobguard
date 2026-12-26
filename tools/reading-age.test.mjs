// CW-20: the reading-age scorer and its allow-list, checked in the checks job (no stack needed). The screens themselves
// are scored by tools/v2/reading-age.browser.test.mjs in the V2 seed job.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { allowListProblems, readingAge, READING_AGE_LIMIT, sentences, syllables } from "./v2/reading-age.mjs";

const allowEntries = JSON.parse(readFileSync(new URL("./v2/reading-age-allow.json", import.meta.url), "utf8"));
const allow = allowEntries.map(entry => entry.word);
const ceilings = JSON.parse(readFileSync(new URL("./v2/reading-age-baseline.json", import.meta.url), "utf8"));

test("CW-20 counts syllables the way a reader says them, near enough", () => {
  for (const [word, count] of [["job", 1], ["make", 1], ["makes", 1], ["saved", 1], ["quote", 1], ["needed", 2], ["boxes", 2],
    ["prices", 2], ["table", 2], ["payment", 2], ["update", 2], ["customer", 3], ["reconciliation", 5]]) {
    assert.equal(syllables(word), count, word);
  }
});

test("CW-20 each shown item is a line, and full stops inside one start another", () => {
  assert.deepEqual(sentences(["Check my draft", "Save it. Then send it!", "£1,610.00"]), ["Check my draft", "Save it.", "Then send it!"]);
});

test("CW-20 plain builder words read well under the limit; office words read well over it", () => {
  const plain = readingAge(["Say a new job", "Check my draft", "What the customer owes", "Send the quote for a yes by link", "Your prices"], allow);
  assert.ok(plain.age <= READING_AGE_LIMIT, `plain words scored ${plain.age}`);
  const office = readingAge(["Reconciliation of variation authorisations", "Commercial integrity determination"], allow);
  assert.ok(office.age > READING_AGE_LIMIT, `office words scored ${office.age}`);
  assert.deepEqual(office.hardWords.slice(0, 3), ["authorisations", "determination", "reconciliation"]);
});

test("CW-20 putting \"Reconciliation\" back on a plain screen pushes it over the limit", () => {
  const screen = ["Money", "What the customer owes", "Payments in", "Add a payment"];
  assert.ok(readingAge(screen, allow).age <= READING_AGE_LIMIT);
  assert.ok(readingAge([...screen, "Reconciliation"], allow).age > READING_AGE_LIMIT);
});

test("CW-20 an allow-listed trade or legal term is left out of the score, possessive or not", () => {
  assert.equal(readingAge(["Electrician's certificate"], allow).words, 0);
  assert.ok(readingAge(["Electrician's certificate"], []).age > READING_AGE_LIMIT);
});

test("CW-20 the allow-list gives a reason for every word, once each", () => {
  assert.deepEqual(allowListProblems(allowEntries), []);
  assert.deepEqual(allowListProblems([{ word: "Synergy", reason: "" }, { word: "vat", reason: "Legal tax name used everywhere." }, { word: "vat", reason: "Legal tax name used everywhere." }]),
    ["not one lower-case word: \"Synergy\"", "no reason for Synergy", "listed twice: vat"]);
});

test("CW-20 ceilings only list screens over the limit, at a half-year step", () => {
  for (const [screen, ceiling] of Object.entries(ceilings)) {
    assert.ok(ceiling > READING_AGE_LIMIT && ceiling * 2 === Math.round(ceiling * 2), `${screen}: ${ceiling}`);
  }
});
