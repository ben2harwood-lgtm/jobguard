// Merge-speed fix 1 follow-up (pre-review P2 on #1431, 13 Dec 2026): what counts as a V2 migration.
//
// A V2 migration is exempt from the shared runner's "above the base's highest" number rule only because it does
// nothing outside the V2 rehearsal database. So the WHOLE file must be one gated block: after comments are removed,
// the file is an optional BEGIN; then one or more DO $tag$ ... END $tag$; blocks, then an optional COMMIT;, and each
// block's first statement is the gate  IF current_database() <> 'jobguard_v2_local' ... THEN RETURN;  (other OR conditions allowed).
// Gate text inside a comment, or any SQL outside the block, does not count.

export const V2_DATABASE = "jobguard_v2_local";

/** Removes -- line comments and slash-star block comments (outside single-quoted strings and dollar quotes). */
export function stripSqlComments(sql) {
  let out = "";
  for (let i = 0; i < sql.length;) {
    const rest = sql.slice(i);
    if (rest.startsWith("--")) { const end = sql.indexOf("\n", i); i = end === -1 ? sql.length : end; continue; }
    if (rest.startsWith("/*")) { const end = sql.indexOf("*/", i + 2); i = end === -1 ? sql.length : end + 2; out += " "; continue; }
    if (sql[i] === "'") {
      let j = i + 1;
      while (j < sql.length && !(sql[j] === "'" && sql[j + 1] !== "'")) j += sql[j] === "'" ? 2 : 1;
      out += sql.slice(i, j + 1); i = j + 1; continue;
    }
    const dollar = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(rest);
    if (dollar) {
      // Keep a dollar-quoted body whole, but strip comments inside it too: they are comments in PL/pgSQL as well.
      const tag = dollar[0], end = sql.indexOf(tag, i + tag.length);
      const inner = end === -1 ? sql.slice(i + tag.length) : sql.slice(i + tag.length, end);
      out += tag + stripSqlComments(inner) + (end === -1 ? "" : tag);
      i = end === -1 ? sql.length : end + tag.length; continue;
    }
    out += sql[i]; i += 1;
  }
  return out;
}

const GATE_FIRST = new RegExp(String.raw`^\s*(?:DECLARE\b[\s\S]*?)?\bBEGIN\s+IF\s+current_database\(\)\s*<>\s*'${V2_DATABASE}'[^;]*?\bTHEN\s+RETURN\s*;`, "iu");

/** True only when the whole migration is one or more DO blocks, each starting with the V2 gate, and nothing else. */
export function isWhollyGatedV2(sql) {
  if (typeof sql !== "string") return false;
  let body = stripSqlComments(sql).trim();
  body = body.replace(/^BEGIN\s*;/iu, "").replace(/COMMIT\s*;$/iu, "").trim();
  let blocks = 0;
  while (body) {
    const open = /^DO\s+(\$[A-Za-z_][A-Za-z0-9_]*\$|\$\$)/iu.exec(body);
    if (!open) return false; // SQL outside a gated block
    const tag = open[1];
    const close = body.indexOf(tag, open[0].length);
    if (close === -1 || !GATE_FIRST.test(body.slice(open[0].length, close))) return false;
    body = body.slice(close + tag.length).replace(/^\s*;/u, "").trim();
    blocks += 1;
  }
  return blocks > 0;
}

/** True when a file mentions the V2 database at all (outside comments). */
export const mentionsV2Database = (sql) => typeof sql === "string" && stripSqlComments(sql).includes(`'${V2_DATABASE}'`);
