/**
 * Faster build plan, fix 3 and 4 (Ben, 21 Dec 2026 20:55 UTC): every pull request says who built it and how risky it is.
 *
 * A PR body carries two lines (Markdown bold is fine):
 *   Builder model: Opus 5.5        (or Sonnet 5.6, Codex, ...)
 *   Tier: RED                      (or routine / T2)
 *
 * RED is also worked out from the changed files and the title, so a wrong label can't avoid a full run or Ben's words:
 * migrations, sign-in and identity, money, and firm separation (RLS, tenancy, practice sessions) are RED whatever the
 * body says. Sonnet never builds RED. Opus building routine work is allowed, with a warning. Until META_REQUIRED_FROM a
 * missing line is a warning, so the ~120 PRs opened before the rule aren't blocked overnight; from then it is refused.
 *
 * Used by tools/ci-plan.mjs (RED pieces get a full run), the `pr-meta` CI job, and tools/merge-train.mjs.
 */
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const META_REQUIRED_FROM = "2027-01-04T00:00:00Z";

/** Changes that make a piece RED, whatever its stated tier. Markdown and lane files never do. */
const RED_PATHS = [
  /(?:^|\/)migrations\//u,
  /(?:^|\/)(?:auth|identity)(?:\/|[-_.])/u,
  /(?:^|\/|[-_])(?:sign-?in|session|practice-session|practice-access|tenan(?:t|cy)|rls|firm-lock|firm-isolation)(?:\/|[-_.])/u,
  /(?:^|\/|[-_])(?:money|invoice|invoices|payment|payments|billing|receipt|receipts|ledger|fee|fees|vat|final-account|stage-invoice|credit-note|recovery)(?:\/|[-_.])/u,
];
/** Test-setup files: changing them changes what "green" means, so the batch tool wants Ben's own words for them too. */
export const TEST_SETUP = [/^\.github\//u, /^tools\/ci-plan\.mjs$/u, /^tools\/merge-train\.mjs$/u, /^tools\/pr-meta\.mjs$/u];

const plain = (file) => file.endsWith(".md") || file.startsWith("config/lanes/");
export const redFiles = (files = []) => files.filter((file) => !plain(file) && RED_PATHS.some((pattern) => pattern.test(file)));
export const testSetupFiles = (files = []) => files.filter((file) => TEST_SETUP.some((pattern) => pattern.test(file)));

/** Families from another company than Anthropic: RED needs one of its two reviews from one of these. */
export const OTHER_COMPANY = ["codex", "gemini", "dot"];

/** Every model family a free-text reviewer note names ("Opus pre-review x2 + desktop Codex" -> opus, codex). */
export function modelFamilies(text) {
  const t = String(text ?? "").toLowerCase();
  const found = [];
  for (const [family, pattern] of [["sonnet", /\bsonnet\b/u], ["opus", /\bopus\b/u], ["haiku", /\bhaiku\b/u], ["fable", /\bfable\b/u],
    ["codex", /\bcodex\b|\bgpt\b/u], ["gemini", /\bgemini\b/u], ["dot", /\bdot\b/u]]) if (pattern.test(t)) found.push(family);
  return found;
}

/** Which model family a free-text name means. */
export function modelFamily(text) {
  const t = String(text ?? "").toLowerCase();
  if (/\bsonnet\b/u.test(t)) return "sonnet";
  if (/\bopus\b/u.test(t)) return "opus";
  if (/\bhaiku\b/u.test(t)) return "haiku";
  if (/\bfable\b/u.test(t)) return "fable";
  if (/\bcodex\b|\bgpt\b/u.test(t)) return "codex";
  if (/\bgemini\b/u.test(t)) return "gemini";
  if (/\bdot\b/u.test(t)) return "dot";
  return t.trim() ? "other" : null;
}

const line = (body, name) => String(body ?? "").match(new RegExp(`^\\s*(?:[-*]\\s*)?\\**${name}:?\\**:?\\s*(.+?)\\s*$`, "imu"))?.[1]?.replace(/\*+/gu, "").trim() || null;

/** Reads the two lines from a PR body. tier is "red", "routine" or null. */
export function parseMeta(body) {
  const builder = line(body, "Builder model");
  const tierText = line(body, "Tier");
  const tier = tierText === null ? null : /\bred\b/iu.test(tierText) ? "red" : /\b(?:routine|t[0-3])\b/iu.test(tierText) ? "routine" : null;
  return { builder, family: modelFamily(builder), tierText, tier };
}

/**
 * Pure: what a PR's metadata says, and what is wrong with it.
 * Returns { red, family, refusals, warnings }. red is true when the body, the title or the files say so.
 */
export function assessMeta({ body, title, files, now = new Date() }) {
  const meta = parseMeta(body);
  const fromFiles = redFiles(files);
  const titled = /^\s*\[RED\]/iu.test(String(title ?? ""));
  const refusals = [], warnings = [];
  // A path rule can misfire (a wording-only change to a money screen). An Opus builder may lower a RED that comes ONLY
  // from paths with a "Not RED because:" line; the reviewer sees the reason. Sonnet can't: its line is ignored. A stated
  // RED tier or a [RED] title is never lowered.
  const override = line(body, "Not RED because");
  let pathRed = fromFiles.length > 0;
  if (pathRed && override && meta.tier !== "red" && !titled) {
    if (meta.family === "opus") { pathRed = false; warnings.push(`path RED lowered by the Opus builder: ${override} (files: ${fromFiles.slice(0, 3).join(", ")})`); }
    else warnings.push(`"Not RED because:" is ignored: only an Opus builder can lower a RED that comes from the files`);
  }
  const red = meta.tier === "red" || titled || pathRed;
  const strict = now >= new Date(META_REQUIRED_FROM);
  const missing = (what) => (strict ? refusals : warnings).push(`the PR body has no "${what}:" line${strict ? "" : ` (refused from ${META_REQUIRED_FROM.slice(0, 10)})`}`);
  if (!meta.builder) missing("Builder model");
  if (!meta.tierText) missing("Tier");
  else if (!meta.tier) warnings.push(`Tier "${meta.tierText}" is neither RED nor routine`);
  if (meta.tier === "routine" && red && pathRed) warnings.push(`stated routine, but it is RED by ${fromFiles.length ? `its files (${fromFiles.slice(0, 3).join(", ")})` : "its title"}: it is treated as RED`);
  if (red && meta.family === "sonnet") refusals.push("RED work is built by Opus, never Sonnet: move it to an Opus builder");
  if (!red && meta.family === "opus") warnings.push("routine work built by Opus: Sonnet builds routine pieces");
  // No usable Tier line: the risk is unknown, so the piece never takes the routine shortcut (CI runs everything and the
  // batch tool wants its own green `checks`), even before the missing line becomes a refusal on 4 Jan.
  const unknownTier = meta.tier === null;
  return { red, unknownTier, fullRun: red || unknownTier, family: meta.family, builder: meta.builder, refusals, warnings, redFiles: fromFiles };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // CI (`pr-meta` job): the event's body, title and the changed files come in through env and a file list.
  const files = (process.env.PR_FILES ?? "").split("\n").filter(Boolean);
  const result = assessMeta({ body: process.env.PR_BODY, title: process.env.PR_TITLE, files });
  console.log(`PR metadata: builder ${result.builder ?? "(none)"}; ${result.red ? "RED" : "routine"}`);
  for (const warning of result.warnings) console.log(`::warning::${warning}`);
  for (const refusal of result.refusals) console.log(`::error::${refusal}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `red=${result.red}\n`);
  if (result.refusals.length) process.exit(1);
}
