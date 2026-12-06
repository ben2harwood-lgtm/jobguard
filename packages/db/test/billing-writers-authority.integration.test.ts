import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeWorkFixture, createWorkFixture, type WorkFixture } from "./job-work-state-fixtures.js";

// Billing writers, live side (#1228 Neon r1 LATER; #1225 P3-2). The F4 owner table says export and the chase actions belong to finance
// through app.cb_authority. This test proves, after every migration has run, that every routine writing a billing table is one of the
// pinned writers, and that each pinned writer and command step asks app.cb_authority for write authority before its first write.
// A new routine that writes billing rows, or a later redefinition that drops or moves the authority call, fails here.
let f: WorkFixture;
beforeAll(async () => { f = await createWorkFixture(); }, 240_000);
afterAll(async () => closeWorkFixture(f));

type Routine = { schema: string; name: string; secdef: boolean; config: string[] | null; publicExecute: boolean; body: string };
let routines: Routine[];
type Queryable = { query: <R extends object>(sql: string) => Promise<{ rows: R[] }> };
// Every function and procedure outside the system schemas and extensions: a billing writer in another schema, or a procedure, is swept too.
// The body is prosrc (the source between the dollar quotes); a BEGIN ATOMIC SQL body has no prosrc, so its definition is used.
async function loadRoutines(db: Queryable): Promise<Routine[]> {
  return (await db.query<Routine & { src: string; def: string }>(`SELECT n.nspname AS schema, p.proname AS name, p.prosecdef AS secdef, p.proconfig AS config,
      has_function_privilege('public', p.oid, 'EXECUTE') AS "publicExecute", p.prosrc AS src,
      CASE WHEN coalesce(p.prosrc,'')='' THEN pg_get_functiondef(p.oid) ELSE '' END AS def
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE p.prokind IN ('f','p') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_%'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')
    ORDER BY 1, 2`)).rows.map(({ src, def, ...r }) => ({ ...r, body: normalise(coalesce(src, def)) }));
}
const billingWriters = (list: Routine[]) => list.filter(r => [...r.body.matchAll(writes)].some(m => tablesOf(m).some(billingTable))).map(r => `${r.schema}.${r.name}`);
beforeAll(async () => { routines = await loadRoutines(f.admin as unknown as Queryable); });
function coalesce(src: string | null, def: string): string { return src && src.trim() !== "" ? src : def; }
// Comments removed and whitespace collapsed, so a commented-out call never counts and formatting changes do not break the checks.
// One pass, as PostgreSQL's scanner reads it: string literals, quoted names and dollar-quoted text are kept as they are (a '--' or
// '/*' inside one starts no comment), block comments nest, and a line comment inside a block comment is part of that comment.
function normalise(sql: string): string {
  let out = "", i = 0;
  while (i < sql.length) {
    if (sql.startsWith("--", i)) { const nl = sql.indexOf("\n", i); i = nl < 0 ? sql.length : nl; out += " "; continue; }
    if (sql.startsWith("/*", i)) {
      let depth = 0;
      do {
        if (sql.startsWith("/*", i)) { depth++; i += 2; } else if (sql.startsWith("*/", i)) { depth--; i += 2; } else i++;
      } while (depth > 0 && i < sql.length);
      out += " "; continue;
    }
    const ch = sql[i]!, prev = i > 0 ? sql[i - 1]! : " ", before = i > 1 ? sql[i - 2]! : " ";
    // A dollar quote cannot start inside an identifier (x$$ and v$a$b are names, not quotes).
    const tag = /[A-Za-z0-9_$]/.test(prev) ? undefined : /^\$(?:[A-Za-z_][A-Za-z_0-9]*)?\$/.exec(sql.slice(i))?.[0];
    if (ch === "'" && /[Ee]/.test(prev) && !/[A-Za-z0-9_$]/.test(before)) {
      // An escape string E'...': a backslash escapes the next character, and '' is still a quote.
      let end = i + 1;
      while (end < sql.length) {
        if (sql[end] === "\\") end += 2;
        else if (sql[end] === "'" && sql[end + 1] === "'") end += 2;
        else if (sql[end] === "'") { end++; break; }
        else end++;
      }
      out += sql.slice(i, end); i = end; continue;
    }
    if (ch === "'" || ch === '"' || tag) {
      const close = tag ?? ch;
      let end = sql.indexOf(close, i + close.length);
      // A doubled quote inside a literal or quoted name is an escaped quote, not the end.
      while (!tag && end >= 0 && sql[end + 1] === ch) end = sql.indexOf(close, end + 2);
      end = end < 0 ? sql.length : end + close.length;
      out += sql.slice(i, end); i = end; continue;
    }
    out += ch; i++;
  }
  return out.replace(/\s+/g, " ");
}
function one(name: string): Routine {
  const found = routines.filter(r => r.schema === "app" && r.name === name);
  expect(found, `app.${name} has exactly one definition`).toHaveLength(1);
  return found[0]!;
}
// Any write statement form, with or without a schema qualifier (a routine may run with app on its search path), ONLY, quoted names,
// space around the dot, and every table of a multi-table TRUNCATE.
const target = String.raw`(?:"?\w+"?\s*\.\s*)?"?\w+"?`;
const writes = new RegExp(String.raw`\b(?:(?:INSERT\s+INTO|UPDATE(?:\s+ONLY)?|DELETE\s+FROM(?:\s+ONLY)?|MERGE\s+INTO(?:\s+ONLY)?)\s+(${target})`
  + String.raw`|TRUNCATE(?:\s+TABLE)?\s+((?:ONLY\s+)?${target}(?:\s*\*)?(?:\s*,\s*(?:ONLY\s+)?${target}(?:\s*\*)?)*))`, "gi");
// The bare table names one write statement names.
const tablesOf = (m: RegExpMatchArray) => (m[1] ?? m[2]!).split(",")
  .map(t => t.replace(/^\s*ONLY\s+/i, "").replace(/\s*\*\s*$/, "").split(".").pop()!.replace(/"/g, "").trim());
const billingTable = (table: string) => /^billing_/i.test(table) || table.toLowerCase() === "contractor_receipt_line_allocation";

const writers = ["cb_delivery", "cb_derive", "cb_export", "cb_ingest"];
// Command steps that write the shared receipt or the delivery outbox for a billing command, and must hold the same authority.
const steps = ["cb_begin", "cb_complete", "cb_delivery_step"];
const writeCall = /app\.cb_authority\(\s*p_session\s*,\s*p_job\s*,\s*true\s*\)/;

describe("billing writers ask app.cb_authority first", () => {
  it("the routines that write billing tables are exactly the pinned writers", () => {
    expect(billingWriters(routines)).toEqual(writers.map(name => `app.${name}`));
  });
  for (const name of [...writers, ...steps]) {
    it(`app.${name} runs as definer on a fixed search path, is not executable by PUBLIC, and asks for write authority before its first write`, () => {
      const r = one(name);
      expect(r.secdef).toBe(true);
      expect(r.config).toContain("search_path=pg_catalog");
      expect(r.publicExecute).toBe(false);
      const body = r.body;
      const call = body.search(writeCall);
      expect(call, `app.${name} calls ${writeCall}`).toBeGreaterThan(0);
      const firstWrite = body.search(writes);
      expect(firstWrite, `app.${name} writes something`).toBeGreaterThan(0);
      expect(call, `app.${name} checks authority before its first write`).toBeLessThan(firstWrite);
    });
  }
  it("negative control: an unpinned writer in another schema, as a procedure, unqualified, quoted, MERGE, BEGIN ATOMIC or multi-table TRUNCATE, is found (rolled back)", async () => {
    const client = await f.admin.connect();
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA zz_probe;
        CREATE PROCEDURE zz_probe.p1() LANGUAGE plpgsql SET search_path=pg_catalog,app AS $$ BEGIN INSERT INTO billing_fact DEFAULT VALUES; END $$;
        CREATE FUNCTION zz_probe.f2() RETURNS void LANGUAGE plpgsql AS $$ BEGIN UPDATE ONLY app."billing_fact" SET payload=payload WHERE false; END $$;
        CREATE FUNCTION zz_probe.f3() RETURNS void LANGUAGE plpgsql AS $$ BEGIN MERGE INTO app.billing_quarantine q USING (SELECT 1) s ON false WHEN MATCHED THEN DO NOTHING; END $$;
        CREATE FUNCTION zz_probe.f4() RETURNS void LANGUAGE plpgsql AS $$ BEGIN /* INSERT INTO app.billing_fact */ PERFORM 1; END $$;
        CREATE FUNCTION zz_probe.f5() RETURNS void LANGUAGE sql BEGIN ATOMIC DELETE FROM app.billing_fact WHERE false; END;
        CREATE FUNCTION zz_probe.f6() RETURNS void LANGUAGE plpgsql AS $$ BEGIN TRUNCATE app.audit_event, ONLY app . "billing_fact"; END $$;
        CREATE FUNCTION zz_probe.f7() RETURNS void LANGUAGE plpgsql AS $$ BEGIN MERGE INTO ONLY app.billing_quarantine q USING (SELECT 1) s ON false WHEN MATCHED THEN DO NOTHING; END $$;
        CREATE FUNCTION zz_probe.f8() RETURNS void LANGUAGE plpgsql AS $$ BEGIN /* outer /* nested */ INSERT INTO app.billing_fact DEFAULT VALUES; */ PERFORM 1; END $$;
        CREATE FUNCTION zz_probe.f9() RETURNS void LANGUAGE plpgsql AS $$ BEGIN PERFORM '/*'; INSERT INTO app.billing_fact DEFAULT VALUES; PERFORM '*/ -- '; END $$;
        CREATE FUNCTION zz_probe.f10() RETURNS void LANGUAGE plpgsql AS $$ BEGIN PERFORM E'it\\'s /*'; INSERT INTO app.billing_fact DEFAULT VALUES; PERFORM '*/'; END $$;`);
      const probes = (await loadRoutines(client as unknown as Queryable)).filter(r => r.schema === "zz_probe");
      // The BEGIN ATOMIC body has no prosrc, so it is read from its definition.
      expect(probes.find(r => r.name === "f5")?.body).toMatch(/DELETE FROM app\.billing_fact/);
      expect(billingWriters(probes)).toEqual(["zz_probe.f10", "zz_probe.f2", "zz_probe.f3", "zz_probe.f5", "zz_probe.f6", "zz_probe.f7", "zz_probe.f9", "zz_probe.p1"]);
    } finally { await client.query("ROLLBACK"); client.release(); }
  });
  it("a commented-out authority call does not count", () => {
    expect(normalise("BEGIN -- a:=app.cb_authority(p_session,p_job,true);\n INSERT INTO app.billing_fact VALUES (1); END").search(writeCall)).toBe(-1);
    expect(normalise("BEGIN /* app.cb_authority(p_session,p_job,true) */ INSERT INTO app.billing_fact VALUES (1); END").search(writeCall)).toBe(-1);
    expect(normalise("BEGIN a := app.cb_authority( p_session,\n p_job, true ); END").search(writeCall)).toBeGreaterThan(0);
    // Block comments nest, and a comment marker inside a string literal starts no comment.
    expect(normalise("BEGIN /* a /* b */ a:=app.cb_authority(p_session,p_job,true); */ END").search(writeCall)).toBe(-1);
    expect(normalise("BEGIN PERFORM '--'; a:=app.cb_authority(p_session,p_job,true); END").search(writeCall)).toBeGreaterThan(0);
    expect(normalise("BEGIN PERFORM 'it''s /*'; a:=app.cb_authority(p_session,p_job,true); END").search(writeCall)).toBeGreaterThan(0);
    // Escape strings: \' does not end the literal, and \\ then ' does.
    expect(normalise(String.raw`BEGIN PERFORM E'it\'s /*'; a:=app.cb_authority(p_session,p_job,true); END`).search(writeCall)).toBeGreaterThan(0);
    expect(normalise(String.raw`BEGIN PERFORM E'\''; /* a:=app.cb_authority(p_session,p_job,true); */ END`).search(writeCall)).toBe(-1);
    expect(normalise(String.raw`BEGIN PERFORM e'\\'; /* a:=app.cb_authority(p_session,p_job,true); */ END`).search(writeCall)).toBe(-1);
    // Dollar-quoted text and quoted names keep comment markers; a line comment inside a block comment ends with the block.
    expect(normalise("BEGIN PERFORM $q$/*$q$; a:=app.cb_authority(p_session,p_job,true); END").search(writeCall)).toBeGreaterThan(0);
    expect(normalise('BEGIN PERFORM 1 AS "/*"; a:=app.cb_authority(p_session,p_job,true); END').search(writeCall)).toBeGreaterThan(0);
    expect(normalise("BEGIN /* -- */ a:=app.cb_authority(p_session,p_job,true); END").search(writeCall)).toBeGreaterThan(0);
    // A $ inside a name starts no dollar quote, so a later comment is still stripped.
    expect(normalise("BEGIN x$$ := 1; v$a$b := 2; /* a:=app.cb_authority(p_session,p_job,true); */ END").search(writeCall)).toBe(-1);
  });
  it("app.cb_authority runs as definer on a fixed search path, refuses with BILLING_FORBIDDEN, and the write path takes the tenant lock before checking the finance grant and its revocation again", () => {
    const r = one("cb_authority");
    expect([r.secdef, r.publicExecute]).toEqual([true, false]);
    expect(r.config).toContain("search_path=pg_catalog");
    const body = r.body;
    expect(body).toMatch(/IF a IS NULL THEN RAISE EXCEPTION 'BILLING_FORBIDDEN'/);
    const writePath = body.slice(body.indexOf("IF p_write THEN"));
    expect(writePath).toContain("pg_advisory_xact_lock_shared(hashtextextended(t::text,54))");
    expect(writePath).toContain("g.role='finance' AND g.scope_kind='tenant' AND g.scope_id=t");
    const recheck = writePath.search(/NOT EXISTS\(SELECT 1 FROM app\.role_grant_revocation r WHERE\(r\.tenant_id,r\.grant_id\)=\(t,g\.id\)\)\) THEN RAISE EXCEPTION 'BILLING_FORBIDDEN'/);
    expect(recheck, "the write path re-checks revocation").toBeGreaterThan(0);
    expect(writePath.indexOf("pg_advisory_xact_lock_shared(hashtextextended(t::text,54))"), "the lock comes before the re-check").toBeLessThan(recheck);
  });
});
