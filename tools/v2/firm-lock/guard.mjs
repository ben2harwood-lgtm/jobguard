// V2-FL guard: every job-bound app table that jobguard_runtime can touch must carry
// a working v2_practice_firm lock, unless a pending slice file still names it.
// A direct table with a nullable job_id may instead lock its NOT NULL firm_key, with a separate
// restrictive v2_practice_job checking the job whenever one is set (K6 inbound mail).
import { existsSync, readdirSync, readFileSync } from "node:fs";

const pendingDir = new URL("./pending/", import.meta.url);

export function pendingTables() {
  const tables = new Map();
  // Git keeps no empty folder: once the last slice locks its tables, pending/ is gone.
  if (!existsSync(pendingDir)) return tables;
  for (const file of readdirSync(pendingDir).filter(name => name.endsWith(".json")).sort()) {
    const { slice, tables: names } = JSON.parse(readFileSync(new URL(file, pendingDir), "utf8"));
    for (const name of names) tables.set(name, slice);
  }
  return tables;
}

// Direct: tenant_id + job_id. Indirect: no job_id, with a foreign key into a direct table.
// app.job itself has no job_id; it is the root every other lock joins to.
export async function firmLockCatalog(admin) {
  const { rows } = await admin.query(`
    WITH direct AS (
      SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'app' AND c.relkind IN ('r', 'p')
        AND EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'job_id' AND NOT a.attisdropped)
        AND EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
    ), indirect AS (
      SELECT DISTINCT k.conrelid AS oid FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE k.contype = 'f' AND n.nspname = 'app' AND c.relkind IN ('r', 'p') AND k.confrelid IN (SELECT oid FROM direct)
        AND NOT EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'job_id' AND NOT a.attisdropped)
    ), targets AS (
      SELECT oid, CASE WHEN oid = 'app.job'::regclass THEN 'root' ELSE 'indirect' END AS kind FROM indirect
      UNION ALL SELECT oid, 'direct' FROM direct
    )
    SELECT t.oid::regclass::text AS relation, t.kind, c.relrowsecurity AS rls,
      (SELECT jsonb_agg(jsonb_build_object('parent', k.confrelid::regclass::text, 'pairs',
         (SELECT jsonb_agg(jsonb_build_array(ca.attname, pa.attname) ORDER BY x.n)
          FROM unnest(k.conkey, k.confkey) WITH ORDINALITY AS x(child, parent, n)
          JOIN pg_attribute ca ON ca.attrelid = k.conrelid AND ca.attnum = x.child
          JOIN pg_attribute pa ON pa.attrelid = k.confrelid AND pa.attnum = x.parent)))
       FROM pg_constraint k WHERE k.conrelid = t.oid AND k.contype = 'f') AS foreign_keys,
      has_table_privilege('jobguard_runtime', t.oid, 'SELECT,INSERT,UPDATE,DELETE') AS runtime_access,
      EXISTS (SELECT FROM pg_policy p WHERE p.polrelid = t.oid AND p.polpermissive
        AND ('jobguard_runtime'::regrole::oid = ANY (p.polroles) OR p.polroles = '{0}')) AS runtime_permissive,
      (SELECT jsonb_build_object('restrictive', NOT p.polpermissive, 'command', p.polcmd::text,
         'roles', (SELECT array_agg(r::regrole::text) FROM unnest(p.polroles) r),
         'using', pg_get_expr(p.polqual, p.polrelid), 'check', pg_get_expr(p.polwithcheck, p.polrelid))
       FROM pg_policy p WHERE p.polrelid = t.oid AND p.polname = 'v2_practice_firm') AS firm_policy,
      (SELECT jsonb_build_object('restrictive', NOT p.polpermissive, 'command', p.polcmd::text,
         'roles', (SELECT array_agg(r::regrole::text) FROM unnest(p.polroles) r),
         'using', pg_get_expr(p.polqual, p.polrelid), 'check', pg_get_expr(p.polwithcheck, p.polrelid))
       FROM pg_policy p WHERE p.polrelid = t.oid AND p.polname = 'v2_practice_job') AS job_policy,
      (SELECT jsonb_object_agg(a.attname, a.attnotnull) FROM pg_attribute a
       WHERE a.attrelid = t.oid AND a.attname IN ('job_id', 'firm_key') AND NOT a.attisdropped) AS not_null,
      (SELECT jsonb_object_agg(a.attname, a.attnotnull) FROM pg_attribute a
       WHERE a.attrelid = t.oid AND NOT a.attisdropped AND a.attnum IN (SELECT unnest(k.conkey) FROM pg_constraint k
         WHERE k.conrelid = t.oid AND k.contype = 'f')) AS key_not_null
    FROM targets t JOIN pg_class c ON c.oid = t.oid ORDER BY 1`);
  return rows;
}

// A small parser for pg_get_expr output. A lock only counts when its joins are mandatory: the expression
// must be nothing but EXISTS joins combined with AND, and each join nothing but column equalities.
const squash = text => text.replace(/\s+/gu, " ").replace(/\( /gu, "(").replace(/ \)/gu, ")").trim();

function closeOf(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    if (text[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

function unwrap(text) {
  let out = text.trim();
  while (out.startsWith("(") && closeOf(out, 0) === out.length - 1) out = out.slice(1, -1).trim();
  return out;
}

// Split on a keyword at parenthesis depth 0 only.
function splitTop(text, keyword) {
  const parts = [];
  let depth = 0;
  let last = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    else if (text[i] === ")") depth -= 1;
    else if (depth === 0 && text.startsWith(` ${keyword} `, i)) { parts.push(text.slice(last, i)); last = i + keyword.length + 2; }
  }
  return [...parts, text.slice(last)].map(unwrap);
}

/** The EXISTS joins of a lock as [{ parent, pairs: [[child, parentKey]] }], or null when any part is optional or extra. */
export function mandatoryJoins(expression, table) {
  const joins = [];
  for (const conjunct of splitTop(unwrap(squash(expression)), "AND")) {
    const exists = conjunct.match(/^EXISTS \(SELECT FROM (\S+) (\w+) WHERE (.*)\)$/u);
    if (!exists || closeOf(conjunct, "EXISTS ".length) !== conjunct.length - 1) return null;
    const [, parent, alias, where] = exists;
    const pairs = [];
    for (const condition of splitTop(unwrap(where), "AND")) {
      const equal = condition.match(/^(\w+)\.(\w+) = (\w+)\.(\w+)$/u);
      if (!equal || equal[1] !== alias || equal[3] !== table) return null;
      pairs.push([equal[4], equal[2]]);
    }
    joins.push({ parent, pairs });
  }
  return joins;
}

// Exact set equality: no pair may be missing or repeated in place of another.
const pairKey = ([child, key]) => `${child}=${key}`;
const samePairs = (a, b) => {
  const left = new Set(a.map(pairKey));
  const right = new Set(b.map(pairKey));
  return left.size === a.length && right.size === b.length && left.size === right.size && [...left].every(pair => right.has(pair));
};

// app.job's own lock, exactly as 2001 writes it.
// 2001's rule as 2106 (Q89) left it: a session job is its digest's firm's; an imported job in the shared practice
// tenant is the firm's only through the owned-job walk.
const ROOT_LOCK = `CASE WHEN (practice_session_digest IS NOT NULL) THEN (app.current_firm_profile_key() = ('practice:'::text || (practice_session_digest)::text))
  WHEN (((provenance)::text = 'imported'::text) AND (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid)) THEN app.v2_firm_owns_imported_job(tenant_id, id)
  ELSE true END`;

// 2229 (Q74 B2) widens only the practice arm of app.job's USING with the pinned observation-scope check; WITH CHECK
// stays 2001's rule as 2106 left it, so a write still needs the bound firm.
const ROOT_PRACTICE = "(app.current_firm_profile_key() = ('practice:'::text || (practice_session_digest)::text))";
const ROOT_OBSERVED_LOCK = squash(ROOT_LOCK).replace(`THEN ${ROOT_PRACTICE}`,
  `THEN (${ROOT_PRACTICE} OR app.v2_observation_job(tenant_id, id, (practice_session_digest)::text))`);

// The empty-key form for an indirect table (see lockProblems): the shared practice tenant hides such a row from every firm.
const NULL_KEY_LOCK = /^CASE WHEN \((\w+) IS NULL\) THEN \(tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid\) ELSE (.*) END$/u;

// The foreign keys into job-bound parents that no mandatory join matches exactly (empty when all are).
// Each must read a firm-locked parent: a row naming two jobs (job_link) needs both to be visible.
function unmatchedParentKeys(row, joins, jobBound, lockedParents) {
  const keys = (row.foreign_keys ?? []).filter(({ parent }) => jobBound.has(parent));
  const matched = keys.filter(({ parent, pairs }) => lockedParents.has(parent)
    && joins.some(join => join.parent === parent && samePairs(join.pairs, pairs)));
  // A key whose columns sit inside a matched key is covered by it (job_link's job ids sit inside its binding keys).
  const covered = ({ pairs }) => matched.some(other => pairs.every(([child]) => other.pairs.some(([c]) => c === child)));
  return keys.filter(key => !covered(key)).map(({ parent, pairs }) => `${parent}(${pairs.map(([child]) => child).join(", ")})`);
}

// The firm-key lock, for a direct table whose job_id may be NULL (mail not yet filed to a job).
const FIRM_KEY_LOCK = "(firm_key = app.current_firm_profile_key())";

// Shape problems shared by both named policies: restrictive, ALL commands, runtime only.
function policyShape(name, policy) {
  const problems = [];
  if (!policy.restrictive) problems.push(`${name} is permissive`);
  if (policy.command !== "*") problems.push(`${name} covers ${policy.command}, not ALL`);
  if (JSON.stringify(policy.roles) !== JSON.stringify(["jobguard_runtime"])) problems.push(`${name} is not for jobguard_runtime only`);
  return problems;
}

const isJobJoin = joins => joins && joins.length === 1 && joins[0].parent === "app.job"
  && samePairs(joins[0].pairs, [["tenant_id", "tenant_id"], ["job_id", "id"]]);

// A nullable-job table: v2_practice_firm is exactly the firm-key lock on a NOT NULL firm_key, and a separate
// restrictive v2_practice_job is exactly "job_id IS NULL OR <mandatory app.job join on (tenant_id, job_id)>".
function firmKeyLockProblems(row, table) {
  const problems = [];
  if (row.not_null?.firm_key !== true) problems.push("the firm-key lock needs a NOT NULL firm_key");
  const job = row.job_policy;
  if (!job) return [...problems, "the firm-key lock needs a separate v2_practice_job policy"];
  problems.push(...policyShape("v2_practice_job", job));
  const using = job.using ?? "";
  const parts = splitTop(unwrap(squash(using)), "OR");
  if (!(parts.length === 2 && parts[0] === "job_id IS NULL" && isJobJoin(mandatoryJoins(parts[1], table)))) {
    problems.push("v2_practice_job is not job_id IS NULL OR a mandatory app.job join on (tenant_id, job_id)");
  }
  if (job.check !== null && job.check !== using) problems.push("v2_practice_job has a different WITH CHECK");
  return problems;
}

// The reasons a table is not truly firm-locked (empty when it is).
// jobBound: every catalog relation. lockedParents: those that carry a v2_practice_firm policy themselves.
export function lockProblems(row, lockedParents = new Set(), jobBound = lockedParents) {
  const problems = [];
  const policy = row.firm_policy;
  if (!row.rls) problems.push("row security is off, so no policy applies");
  if (!row.runtime_permissive) problems.push("no permissive runtime policy, so zero rows would only look locked");
  if (!policy) return [...problems, "no v2_practice_firm policy"];
  problems.push(...policyShape("v2_practice_firm", policy));
  const using = policy.using ?? "";
  const table = row.relation.replace(/^app\./u, "");
  // Only a direct table whose job_id is nullable may use the firm-key form; a NOT NULL job_id must join the job.
  if (row.kind === "direct" && row.not_null?.job_id === false && squash(using) === FIRM_KEY_LOCK) {
    problems.push(...firmKeyLockProblems(row, table));
    if (policy.check !== null && policy.check !== using) problems.push("v2_practice_firm has a different WITH CHECK");
    return problems;
  }
  // An indirect table may lock a row whose nullable parent key is empty by its tenant alone (a refused contractor import
  // row names no work order revision): in the shared practice tenant such a row is hidden from every firm, and elsewhere
  // the tenant policy decides as before. Every other row must still join every job-bound parent on its full key.
  let joined = using;
  const nullKey = row.kind === "indirect" ? squash(using).match(NULL_KEY_LOCK) : null;
  if (nullKey) {
    const [, column, rest] = nullKey;
    if (row.key_not_null?.[column] !== false) problems.push(`the empty-key form needs a nullable parent key column, and ${column} is not one`);
    else if (!(row.foreign_keys ?? []).some(({ parent, pairs }) => jobBound.has(parent) && pairs.some(([child]) => child === column))) {
      problems.push(`the empty-key form's ${column} is in no foreign key to a job-bound parent`);
    }
    joined = rest;
  }
  const joins = row.kind === "root" ? [] : mandatoryJoins(joined, table);
  if (joins === null) problems.push("v2_practice_firm is not only mandatory EXISTS joins on column equalities (an OR or extra condition)");
  if (row.kind === "direct" && joins && !isJobJoin(joins)) {
    problems.push("v2_practice_firm does not join app.job on (tenant_id, job_id)");
  }
  // app.job is the root: 2001's rule compares the job's own practice digest with the session's firm (2106 adds imports).
  if (row.kind === "root") {
    if (![squash(ROOT_LOCK), ROOT_OBSERVED_LOCK].includes(squash(using))) problems.push("app.job's v2_practice_firm is not 2001's firm rule as 2106 left it");
    if (squash(policy.check ?? using) !== squash(ROOT_LOCK)) problems.push("v2_practice_firm has a different WITH CHECK");
    return problems;
  }
  // An indirect lock must reach the job through a firm-locked parent it has a foreign key to, on that key's every column.
  if (row.kind === "indirect" && joins) {
    const unmatched = unmatchedParentKeys(row, joins, jobBound, lockedParents);
    if (unmatched.length > 0) problems.push(`v2_practice_firm does not join every job-bound parent on its full key: ${unmatched.join("; ")}`);
  }
  if (policy.check !== null && policy.check !== using) problems.push("v2_practice_firm has a different WITH CHECK");
  return problems;
}

/** Tables that fail the guard, with reasons. Pending slices and tables runtime can't touch pass. */
export async function firmLockFailures(admin) {
  const pending = pendingTables();
  const catalog = await firmLockCatalog(admin);
  const lockedParents = new Set(catalog.filter(row => row.firm_policy).map(row => row.relation));
  const jobBound = new Set(catalog.map(row => row.relation));
  return catalog
    .filter(row => row.runtime_access && !pending.has(row.relation))
    .map(row => ({ relation: row.relation, kind: row.kind, problems: lockProblems(row, lockedParents, jobBound) }))
    .filter(row => row.problems.length > 0);
}

// Q98 V2-FL-CATALOG: every relation runtime can read, beyond the job-bound catalog above.
export function practiceCatalogClasses() {
  const { about: _about, auditSubjects: _subjects, ...classes } = JSON.parse(readFileSync(new URL("./practice-catalog.json", import.meta.url), "utf8"));
  return classes;
}

// practice-catalog.json's auditSubjects: every audit subject type the code writes, by how 2106 resolves it.
export function auditSubjects() {
  return JSON.parse(readFileSync(new URL("./practice-catalog.json", import.meta.url), "utf8")).auditSubjects ?? {};
}

// Every audit subject type the code writes: subjectType literals in the db package and the API (tests left out), and
// the ones SQL routines write (customer_portal). A new one fails the catalog test until it is classed.
export function codeAuditSubjects(root) {
  const found = new Set(["customer_portal"]);
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== "dist") walk(path); continue; }
      if (!/\.ts$/u.test(entry.name) || /\.test\.ts$/u.test(entry.name)) continue;
      for (const match of readFileSync(path, "utf8").matchAll(/subjectType: ?"([a-z_-]+)"/gu)) found.add(match[1]);
    }
  };
  for (const dir of ["packages/db/src", "apps/api/src"]) walk(`${root}/${dir}`);
  return [...found].sort();
}

// Practice-tenant audit events 2106 can't resolve to a firm: no job, no decision, authorization or outbox action that
// resolves to jobs, and no firm-owned record. Runs 2106's own resolvers, copied into this session's temporary schema as
// the admin (who reads every row), so the check can't drift from the policy. setup runs first in the same rolled-back
// transaction, for negative controls.
export async function unresolvedAuditEvents(admin, tenantId, excludeActor, setup = async () => {}) {
  const client = await admin.connect();
  const probes = ["v2_row_jobs(uuid, uuid)", "v2_decision_jobs(uuid, text, uuid)", "v2_audit_event_jobs(uuid, text, jsonb, uuid)",
    "v2_audit_event_firm(uuid, text, text)", "v2_audit_event_record_firm(uuid, uuid)"];
  try {
    await client.query("BEGIN");
    for (const signature of probes) {
      const { rows: [{ def }] } = await client.query("SELECT pg_get_functiondef($1::regprocedure) AS def", [`app.${signature}`]);
      await client.query(def.replace(/\bapp\.(v2_row_jobs|v2_decision_jobs|v2_audit_event_jobs|v2_audit_event_firm|v2_audit_event_record_firm)\b/gu, "pg_temp.$1_probe")
        .replace(/\bSECURITY DEFINER\b/u, ""));
    }
    await setup(client);
    const { rows } = await client.query(`WITH named AS (
        SELECT e.id AS event, lower(m.id[1])::uuid AS ref FROM app.audit_event e,
          regexp_matches(e.subject_ref || ' ' || coalesce(e.payload::text, ''), '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', 'gi') AS m(id)
        WHERE e.tenant_id = $1),
      actions AS (
        SELECT n.event, d.id AS decision FROM named n JOIN app.decision d ON d.tenant_id = $1 AND d.id = n.ref
        UNION ALL SELECT n.event, a.decision_id FROM named n JOIN app.action_authorization a ON a.tenant_id = $1 AND a.id = n.ref
        UNION ALL SELECT n.event, a.decision_id FROM named n JOIN app.action_outbox o ON o.tenant_id = $1 AND o.id = n.ref
          JOIN app.action_authorization a ON a.tenant_id = o.tenant_id AND a.id = o.authorization_id)
      SELECT DISTINCT e.subject_type, e.event_type FROM app.audit_event e
      WHERE e.tenant_id = $1 AND e.actor_ref <> $2
        AND pg_temp.v2_audit_event_jobs_probe(e.tenant_id, e.subject_ref, e.payload, e.id) IS NULL
        AND NOT (EXISTS (SELECT 1 FROM actions x WHERE x.event = e.id)
          AND NOT EXISTS (SELECT 1 FROM actions x JOIN app.decision d ON d.tenant_id = $1 AND d.id = x.decision
            WHERE x.event = e.id AND pg_temp.v2_decision_jobs_probe(d.tenant_id, d.subject_ref, d.id) IS NULL))
        AND pg_temp.v2_audit_event_firm_probe(e.tenant_id, e.subject_type, e.subject_ref) IS NULL
        AND pg_temp.v2_audit_event_record_firm_probe(e.tenant_id, e.id) IS NULL
        AND NOT (e.subject_type = 'audit-export' AND e.subject_ref = e.tenant_id::text)
      ORDER BY 1, 2`, [tenantId, excludeActor]);
    return rows.map(row => `${row.subject_type} ${row.event_type}`);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

// H1 AU-01: the same rule from the other side. unresolvedAuditEvents runs 2106's resolvers as the admin, who reads every
// row, so it can't see a resolver that the table's row security hides rows from (the definers run as their owner,
// jobguard_migration). Here each firm reads through its own bound runtime connection, and every event the admin copy
// resolves to that firm must be one it reads. firms: [{ key, read: async sql => rows }], read running sql as that
// firm's runtime. Returns "<firm> <subject_type> <event_type>" for each event its own firm can't read.
export async function runtimeUnresolvedAuditEvents(admin, tenantId, excludeActor, firms) {
  const client = await admin.connect();
  let owned;
  try {
    await client.query("BEGIN");
    for (const signature of ["v2_audit_event_firm(uuid, text, text)", "v2_audit_event_record_firm(uuid, uuid)"]) {
      const { rows: [{ def }] } = await client.query("SELECT pg_get_functiondef($1::regprocedure) AS def", [`app.${signature}`]);
      await client.query(def.replace(/\bapp\.(v2_audit_event_firm|v2_audit_event_record_firm)\b/gu, "pg_temp.$1_probe")
        .replace(/\bSECURITY DEFINER\b/u, ""));
    }
    ({ rows: owned } = await client.query(`SELECT id::text AS id, subject_type, event_type,
        coalesce(pg_temp.v2_audit_event_firm_probe(tenant_id, subject_type, subject_ref), pg_temp.v2_audit_event_record_firm_probe(tenant_id, id)) AS firm
      FROM app.audit_event WHERE tenant_id = $1 AND actor_ref <> $2`, [tenantId, excludeActor]));
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  const problems = new Set();
  for (const firm of firms) {
    const mine = owned.filter(row => row.firm === firm.key);
    const seen = new Set((await firm.read("SELECT id::text AS id FROM app.audit_event WHERE id = ANY ($1::uuid[])", [mine.map(row => row.id)])).map(row => row.id));
    for (const row of mine) if (!seen.has(row.id)) problems.add(`${firm.key} ${row.subject_type} ${row.event_type}`);
  }
  return [...problems].sort();
}

export async function runtimeReadable(admin) {
  const { rows } = await admin.query(`
    SELECT c.oid::regclass::text AS relation, c.relkind::text AS kind,
      coalesce('security_invoker=true' = ANY (c.reloptions), false) AS invoker,
      coalesce((SELECT array_agg(pg_get_expr(p.polqual, p.polrelid)) FROM pg_policy p WHERE p.polrelid = c.oid
        AND NOT p.polpermissive AND p.polcmd IN ('r', '*') AND 'jobguard_runtime'::regrole::oid = ANY (p.polroles)), '{}') AS restrictive,
      coalesce((SELECT array_agg(pg_get_expr(p.polqual, p.polrelid)) FROM pg_policy p WHERE p.polrelid = c.oid
        AND p.polpermissive AND p.polcmd IN ('r', '*') AND ('jobguard_runtime'::regrole::oid = ANY (p.polroles) OR p.polroles = '{0}')), '{}') AS permissive
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND (has_table_privilege('jobguard_runtime', c.oid, 'SELECT') OR has_any_column_privilege('jobguard_runtime', c.oid, 'SELECT'))
    ORDER BY 1`);
  return rows;
}

// A runtime read rule names the bound firm when its text calls one of these.
const firmRule = /current_firm_profile_key|firm_profile_access|practice_material_digest|final_check_request_scope|app\.v2_\w+_hidden/u;

/** The reasons the catalog doesn't hold (empty when it does). practiceRows(relation) counts a relation's practice rows. */
export async function practiceCatalogProblems(rows, jobBound, classes, practiceRows) {
  const problems = [];
  const named = new Map();
  for (const [kind, entries] of Object.entries(classes)) {
    for (const relation of Object.keys(entries)) {
      if (named.has(relation)) problems.push(`${relation}: in both ${named.get(relation)} and ${kind}`);
      named.set(relation, kind);
    }
  }
  const seen = new Set();
  for (const row of rows) {
    seen.add(row.relation);
    const kind = named.get(row.relation);
    if (jobBound.has(row.relation)) {
      if (kind) problems.push(`${row.relation}: job-bound, so the firm-lock guard checks it; drop it from ${kind}`);
      continue;
    }
    if (!kind) problems.push(`${row.relation}: unclassified`);
    else if (kind === "views" && !(row.kind === "v" && row.invoker)) problems.push(`${row.relation}: not a security_invoker view`);
    else if (kind === "firm" && !(row.restrictive.some(rule => firmRule.test(rule))
      || (row.permissive.length > 0 && row.permissive.every(rule => firmRule.test(rule))))) {
      problems.push(`${row.relation}: no runtime read rule names the bound firm`);
    } else if (kind === "practiceEmpty") {
      const n = await practiceRows(row.relation);
      if (n !== 0) problems.push(`${row.relation}: ${n} practice rows`);
    }
  }
  for (const [relation, kind] of named) if (!seen.has(relation)) problems.push(`${relation}: in ${kind} but runtime can't read it`);
  return problems;
}
