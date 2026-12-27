// Merge-speed: the V2 seed suite in parts (Ben, 15 Dec 2026: "yes lets go" to splitting the seed test).
//
// tools/v2/seed.integration.test.mjs is one long file. Its early tests share one scenario on the seeded job, but most
// of its time is spent in later blocks that build their own fresh jobs (K5, G1-G3, Q74, Q133, Q150, Q154 ...). CI runs
// the file once per part, each on its own fresh stack, with V2_SEED_PART set; each run keeps only its own part's tests.
//
// How a test gets its part: seedPart(n) in the file sets the part for every test registered after it, until the next
// seedPart. seedPart(EVERY_PART) marks tests that run in every part (catalog and firm-lock checks, which look at
// whatever rows that part's flows left). A FL-* "had a firm A row to prove" test needs the rows its flows write, so it
// runs only in the part FL_ROW_PARTS names for its slice; a new FL slice with such a test must be added there.
//
// Without V2_SEED_PART (a local run) every test runs, in file order, exactly as before.

import { readFileSync } from "node:fs";

export const SEED_PARTS = 4;
export const EVERY_PART = "every";

/** The part whose flows write each FL slice's firm A rows. */
export const FL_ROW_PARTS = Object.freeze({
  "FL-D1": 1, "FL-D3": 1, "FL-D4": 1, "FL-DF12": 1, "FL-DF7": 1, "FL-E1": 1, "FL-E2": 1, "FL-E3": 1, "FL-E6": 1,
  "FL-E7": 1, "FL-E8": 1, "FL-E9": 2, "FL-F1": 1,
  "FL-DF6A": 2, // the Q151 customer import tests
  "FL-Q144": 3, // the Q144 spoken extra tests
  "FL-CW22": 3, // the CW-22 practice job tests
});

/** Reads V2_SEED_PART: undefined (run everything) or a part number 1..SEED_PARTS. Anything else is refused. */
export function selectedPart(value = process.env.V2_SEED_PART) {
  if (value === undefined || value === "") return undefined;
  const part = Number(value);
  if (!Number.isInteger(part) || part < 1 || part > SEED_PARTS) {
    throw new Error(`V2_SEED_PART must be a whole number from 1 to ${SEED_PARTS}, not ${JSON.stringify(value)}`);
  }
  return part;
}

const FL_ROW_TEST = /^(FL-[A-Z0-9]+) firm check: .*had a firm A row to prove/u;

/**
 * Wraps node:test's test so that each registration is kept or skipped by its part.
 * Returns { test, seedPart }. `selected` is the part to run (undefined runs every test).
 */
export function seedParts(nodeTest, { selected = selectedPart(), rowParts = FL_ROW_PARTS } = {}) {
  let current = 1, finished = false;
  const registered = new Map([...Array.from({ length: SEED_PARTS }, (_, index) => [index + 1, 0]), [EVERY_PART, 0]]);
  let kept = 0;
  const seedPart = part => {
    if (part !== EVERY_PART && !(Number.isInteger(part) && part >= 1 && part <= SEED_PARTS)) {
      throw new Error(`seedPart: ${JSON.stringify(part)} is not a part (1..${SEED_PARTS} or EVERY_PART)`);
    }
    current = part;
  };
  const ownerOf = name => {
    const row = FL_ROW_TEST.exec(String(name));
    if (!row) return current;
    if (!(row[1] in rowParts)) throw new Error(`${row[1]}: name the part that writes its firm A rows in FL_ROW_PARTS (tools/v2/test/seed-parts.mjs)`);
    return rowParts[row[1]];
  };
  const test = (name, ...rest) => {
    const owner = ownerOf(name);
    const keep = selected === undefined || owner === EVERY_PART || owner === selected;
    registered.set(owner, registered.get(owner) + 1);
    if (keep) kept += 1;
    return keep ? nodeTest(name, ...rest) : nodeTest.skip(name, ...rest);
  };
  test.skip = nodeTest.skip;
  test.todo = nodeTest.todo;
  test.only = nodeTest.only;

  // SEED-REG (22 Dec 2026): a throw while the suite is still registering (a bad name, a check file that fails to load)
  // stops the file's top level, and node then runs only the tests registered so far and can still report 0 failures.
  // The suite calls registration.finish() on its last line and registration.check() in an after hook: a run that never
  // reached the last line, or registered fewer tests than the floor kept in the repo, fails and says so.
  const total = () => [...registered.values()].reduce((sum, n) => sum + n, 0);
  const registration = {
    finish: () => { finished = true; },
    counts: () => ({ total: total(), kept, parts: Object.fromEntries(registered), selected: selected ?? "all", finished }),
    summary: () => {
      const parts = [...registered].map(([part, n]) => `${part === EVERY_PART ? "every part" : `part ${part}`} ${n}`).join(", ");
      return `seed registration: ${total()} tests registered (${parts}); this run (${selected === undefined ? "every part" : `part ${selected}`}) runs ${kept}`;
    },
    problems: ({ floor, file = "the seed suite" } = {}) => {
      const found = [];
      if (!finished) found.push(`${file} stopped registering after ${total()} tests: its top level threw before its last line, `
        + "so every test after that point was dropped (the error is above, or in the run's uncaught-exception note)");
      if (floor !== undefined && total() < floor) found.push(`${file} registered ${total()} tests, below the floor of ${floor} `
        + "(tools/v2/test/seed-floor.json); a test was removed or never registered");
      return found;
    },
    check: options => {
      const found = registration.problems(options);
      if (found.length) throw new Error(found.join("\n"));
    },
  };
  return { test, seedPart, registration };
}

/** The floor on the seed suite's registered tests (tools/v2/test/seed-floor.json). It may only be raised. */
export function seedFloor() {
  return JSON.parse(readFileSync(new URL("./seed-floor.json", import.meta.url), "utf8")).registered;
}
