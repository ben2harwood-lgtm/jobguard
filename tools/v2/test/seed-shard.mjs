// V2 seed shards (merge-speed fix 2, 13 Dec 2026). The seed suite is one file of ~330 top-level tests that run one after
// another for about 100 minutes. CI splits it into contiguous parts, each on its own fresh stack, so a run takes about
// 30 minutes. Parts are contiguous, not round-robin, so a test still runs after the neighbours written beside it.
//
// V2_SEED_SHARD=<part>/<parts>, e.g. 2/4. Unset runs every test, as before (local runs, the Mac).
// A part starts at a boundary named in SEED_SHARD_BOUNDARIES, matched against a top-level test's exact name. The
// registered-tests check below fails the part if a boundary was renamed or removed, so a part can never run empty.

/** First test of parts 2, 3 and 4, chosen from the 13 Dec run's timings (about 26 minutes of tests each). */
export const SEED_SHARD_BOUNDARIES = Object.freeze([
  "Q99 knock-on: a customer of one firm's V2 job can't reach the other firm's job by any customer path",
  "G1 replay and conflict; main's own event route still works and shows person not recorded",
  "Q74 B2: an observation scope shows the worker only its own job, in its own transaction, while the namespace is live; it writes nothing",
]);

export function parseSeedShard(value, boundaries = SEED_SHARD_BOUNDARIES) {
  if (value === undefined || value === "") return undefined;
  const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(value);
  if (!match) throw new Error(`V2_SEED_SHARD must look like 2/4, not ${JSON.stringify(value)}`);
  const part = Number(match[1]), parts = Number(match[2]);
  if (parts !== boundaries.length + 1) throw new Error(`V2_SEED_SHARD has ${parts} parts; the seed suite is split into ${boundaries.length + 1}`);
  if (part > parts) throw new Error(`V2_SEED_SHARD part ${part} is above ${parts}`);
  return { part, parts };
}

/**
 * Wraps node:test's test(). Only top-level tests are counted; subtests (t.test) run inside their parent as before.
 * Returns { test, check }. Call check() from an after() hook: it throws when a boundary never appeared, or when a
 * boundary appeared out of order, so a renamed test fails every part instead of silently moving tests between parts.
 */
export function shardSeedTests(nodeTest, value, boundaries = SEED_SHARD_BOUNDARIES) {
  const shard = parseSeedShard(value, boundaries);
  if (!shard) return { test: nodeTest, check: () => {}, shard };
  let current = 1;
  let mine = 0;
  const seen = [];
  const wrapped = (name, ...rest) => {
    const at = boundaries.indexOf(name);
    if (at !== -1) {
      if (at !== current - 1) throw new Error(`V2 seed shard boundary out of order: ${JSON.stringify(name)}`);
      seen.push(name);
      current += 1;
    }
    if (current === shard.part) { mine += 1; return nodeTest(name, ...rest); }
    const options = typeof rest[0] === "object" && rest[0] !== null && typeof rest[0] !== "function" ? rest[0] : {};
    const fn = typeof rest[0] === "function" ? rest[0] : rest[1];
    return nodeTest(name, { ...options, skip: `V2 seed part ${current}/${shard.parts}` }, fn ?? (() => {}));
  };
  const check = () => {
    if (seen.length !== boundaries.length) {
      const missing = boundaries.filter((name) => !seen.includes(name));
      throw new Error(`V2 seed shard boundaries not found (renamed or removed?): ${JSON.stringify(missing)}`);
    }
    if (mine === 0) throw new Error(`V2 seed part ${shard.part}/${shard.parts} has no tests`);
  };
  return { test: wrapped, check, shard };
}
