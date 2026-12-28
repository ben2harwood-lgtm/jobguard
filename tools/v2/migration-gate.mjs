// Merge-speed fix 1 follow-up (pre-review P2 on #1431, 13 Dec 2026): what counts as a V2 migration.
//
// A V2 migration is exempt from the shared runner's "above the base's highest" number rule only because it does
// nothing outside the V2 rehearsal database. So the WHOLE file must be one gated block: after comments are removed,
// the file is an optional BEGIN; then one or more DO $tag$ ... END $tag$; blocks, then an optional COMMIT;, and each
// block's first statement is the gate  IF current_database() <> 'jobguard_v2_local' [OR ...] THEN RETURN;  (only OR may follow
// the literal; a DECLARE section may not call anything). Nested block comments are handled as PostgreSQL does.
// Gate text inside a comment, or any SQL outside the block, does not count.

export const V2_DATABASE = "jobguard_v2_local";

/** Removes -- line comments and slash-star block comments (outside single-quoted strings and dollar quotes). */
export function stripSqlComments(sql) {
  let out = "";
  for (let i = 0; i < sql.length;) {
    const rest = sql.slice(i);
    if (rest.startsWith("--")) { const end = sql.indexOf("\n", i); i = end === -1 ? sql.length : end; continue; }
    if (rest.startsWith("/*")) {
      // PostgreSQL block comments nest: /* a /* b */ still a comment */.
      let depth = 1, j = i + 2;
      while (j < sql.length && depth > 0) {
        if (sql.startsWith("/*", j)) { depth += 1; j += 2; } else if (sql.startsWith("*/", j)) { depth -= 1; j += 2; } else j += 1;
      }
      i = j; out += " "; continue;
    }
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

// The block's first statement must be the gate, and the gate must return outside V2 whatever else it says:
// IF current_database() <> 'jobguard_v2_local'  followed directly by OR (more reasons to return) or THEN RETURN;.
// AND, ||, a cast or anything else after the literal could weaken it, so they are refused.
const GATE = new RegExp(String.raw`^BEGIN\s+IF\s+current_database\(\)\s*<>\s*'${V2_DATABASE}'(?:\s+OR\b[^;]*?\bTHEN|\s+THEN)\s+RETURN\s*;`, "iu");

/**
 * Same length as the input, with quoted text blanked so that nothing inside it can be matched: '...' (with ''),
 * E'...' (with backslash escapes), $tag$...$tag$ and "quoted identifiers". Comments are already gone.
 */
export function blankQuoted(text) {
  let out = "";
  for (let i = 0; i < text.length;) {
    const escaped = /[Ee]/u.test(text[i]) && text[i + 1] === "'" && !/[A-Za-z0-9_$]/u.test(text[i - 1] ?? "");
    if (text[i] === "'" || escaped) {
      let j = i + (escaped ? 2 : 1);
      while (j < text.length) {
        if (escaped && text[j] === "\\") { j += 2; continue; }
        if (text[j] === "'") { if (text[j + 1] === "'") { j += 2; continue; } break; }
        j += 1;
      }
      out += " ".repeat(Math.min(j + 1, text.length) - i); i = j + 1; continue;
    }
    if (text[i] === '"') {
      let j = i + 1;
      while (j < text.length && !(text[j] === '"' && text[j + 1] !== '"')) j += text[j] === '"' ? 2 : 1;
      out += " ".repeat(Math.min(j + 1, text.length) - i); i = j + 1; continue;
    }
    const dollar = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(text.slice(i));
    if (dollar && !/[A-Za-z0-9_]/u.test(text[i - 1] ?? "")) {
      const end = text.indexOf(dollar[0], i + dollar[0].length);
      const stop = end === -1 ? text.length : end + dollar[0].length;
      out += " ".repeat(stop - i); i = stop; continue;
    }
    out += text[i]; i += 1;
  }
  return out;
}

/**
 * True when a DO body opens with the gate. An optional DECLARE section may only declare: it ends at the outer
 * BEGIN, holds no nested BEGIN, and its initializers hold no bracket (so no function call or sub-select) and no FROM,
 * because PL/pgSQL runs initializers before the gate. A type modifier such as numeric(10,2) is fine.
 */
export function opensWithGate(body) {
  const text = body.trim();
  const blank = blankQuoted(text);
  let rest = text;
  if (/^DECLARE\b/iu.test(blank)) {
    const begin = /\bBEGIN\b/iu.exec(blank);
    if (!begin) return false;
    const declarations = blank.slice("DECLARE".length, begin.index);
    if (/\b(?:SELECT|FROM|BEGIN|DO|EXECUTE|PERFORM)\b/iu.test(declarations)) return false;
    for (const declaration of declarations.split(";")) {
      // Split each declaration at its initializer (:=, = or DEFAULT). The type may carry a numeric modifier such as
      // numeric(10,2); the initializer may hold no bracket at all, so it can't call anything.
      const at = /:=|=|\bDEFAULT\b/iu.exec(declaration);
      const type = at ? declaration.slice(0, at.index) : declaration;
      const initializer = at ? declaration.slice(at.index) : "";
      if (initializer.includes("(") || type.replace(/\(\s*\d+(?:\s*,\s*\d+)?\s*\)/gu, "").includes("(")) return false;
    }
    rest = text.slice(begin.index);
  }
  return GATE.test(rest);
}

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
    if (close === -1 || !opensWithGate(body.slice(open[0].length, close))) return false;
    body = body.slice(close + tag.length).replace(/^\s*;/u, "").trim();
    blocks += 1;
  }
  return blocks > 0;
}

/** True when a file mentions the V2 database at all (outside comments). */
export const mentionsV2Database = (sql) => typeof sql === "string" && stripSqlComments(sql).includes(`'${V2_DATABASE}'`);
