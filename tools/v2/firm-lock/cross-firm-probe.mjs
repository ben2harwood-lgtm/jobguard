// Cross-firm probe (for #1652, outside review A13.3): through jobguard_runtime, bound to each firm in turn, no firm
// reads or writes another firm's rows. It runs inside the caller's open transaction and leaves nothing behind: each
// firm's look runs in its own savepoint, rolled back, and the write attempts can only ever touch rows the firm
// already can't see, so an isolated database is unchanged.
//
// firms: [{ name, credential, tenantId }] where credential is the 64-hex digest a request binds with
// (control_plane.identity_practice_credential.token_digest for a linked pilot sign-in) and tenantId the backing
// tenant (the practice tenant 11111111-... for every linked firm). A firm whose sign-in has expired can't be bound;
// it is returned as unbound, not as a pass.
//
// Returns { problems, pending, unbound, unproven } (arrays of strings). problems empty means no cross-firm read or write
// was possible on any table the firm lock claims to cover. pending holds the same findings for tables a
// tools/v2/firm-lock/pending/*.json slice still names (known, not yet locked): an updater should compare it before and
// after each step rather than require it empty. unproven lists tables where no bound firm could see any row.
import { firmLockCatalog, pendingTables } from "./guard.mjs";

const quote = name => `"${name.replaceAll('"', '""')}"`;
const relationSql = relation => relation.split(".").map(part => quote(part.replace(/^"|"$/gu, ""))).join(".");

/** The key that says which job (or job-bound parent row) a row belongs to, as SQL over the table. */
function keyColumns(row, jobBound) {
  if (row.kind === "root") return ["id"];
  if (row.kind === "direct") return ["job_id"];
  const link = (row.foreign_keys ?? []).find(key => jobBound.has(key.parent));
  return link ? link.pairs.map(([child]) => child) : null;
}
const keySql = columns => columns.map(column => `coalesce(${quote(column)}::text, '')`).join(` || '/' || `);

async function asFirm(client, firm, work) {
  await client.query("SAVEPOINT cross_firm_probe");
  try {
    await client.query("SET LOCAL ROLE jobguard_runtime");
    try {
      await client.query("SELECT app.bind_request('practice', $1, $2)", [firm.credential, firm.tenantId]);
    } catch (error) {
      if (error.code === "42501") return { unbound: true };
      throw error;
    }
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [firm.tenantId]);
    return { result: await work() };
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT cross_firm_probe");
    await client.query("RELEASE SAVEPOINT cross_firm_probe");
  }
}

export async function crossFirmProblems(client, firms) {
  const catalog = await firmLockCatalog(client);
  const jobBound = new Set(catalog.map(row => row.relation));
  const tables = catalog.filter(row => row.runtime_access)
    .map(row => ({ relation: row.relation, columns: keyColumns(row, jobBound) }));
  const problems = [], unbound = [], unproven = [];
  for (const table of tables.filter(table => !table.columns)) problems.push(`${table.relation}: no job key to probe`);
  const probed = tables.filter(table => table.columns);

  // 1. What each firm can read, table by table.
  const seen = new Map();
  for (const firm of firms) {
    const look = await asFirm(client, firm, async () => {
      const keys = new Map();
      for (const table of probed) {
        const { rows } = await client.query(`SELECT DISTINCT ${keySql(table.columns)} AS key FROM ${relationSql(table.relation)}`);
        keys.set(table.relation, new Set(rows.map(row => row.key)));
      }
      return keys;
    });
    if (look.unbound) unbound.push(firm.name); else seen.set(firm.name, look.result);
  }
  const bound = firms.filter(firm => seen.has(firm.name));

  // 2. No two firms can read the same row.
  for (const table of probed) {
    const owners = new Map();
    let any = false;
    for (const firm of bound) {
      for (const key of seen.get(firm.name).get(table.relation)) {
        any = true;
        const first = owners.get(key);
        if (first && first !== firm.name) problems.push(`${table.relation}: ${first} and ${firm.name} both read row ${key}`);
        else owners.set(key, firm.name);
      }
    }
    if (!any) unproven.push(table.relation);
  }

  // 3. No firm can change or remove another firm's rows. RLS hides them, so each attempt must touch nothing.
  for (const firm of bound) {
    const others = table => bound.filter(other => other.name !== firm.name)
      .flatMap(other => [...seen.get(other.name).get(table.relation)]);
    const attempt = await asFirm(client, firm, async () => {
      const found = [];
      for (const table of probed) {
        const keys = others(table);
        if (keys.length === 0) continue;
        const where = `${keySql(table.columns)} = ANY($1::text[])`;
        const assignment = table.columns.map(column => `${quote(column)} = ${quote(column)}`).join(", ");
        for (const [verb, sql] of [["update", `UPDATE ${relationSql(table.relation)} SET ${assignment} WHERE ${where}`],
          ["delete", `DELETE FROM ${relationSql(table.relation)} WHERE ${where}`]]) {
          await client.query("SAVEPOINT cross_firm_write");
          try {
            const { rowCount } = await client.query(sql, [keys]);
            if (rowCount > 0) found.push(`${table.relation}: ${firm.name} could ${verb} ${rowCount} of another firm's rows`);
          } catch (error) {
            // A refusal (privilege, trigger, append-only) is not a leak; anything else is reported.
            if (!["42501", "P0001", "23503", "23514", "55000"].includes(error.code)) found.push(`${table.relation}: ${verb} probe failed: ${error.message}`);
          } finally {
            await client.query("ROLLBACK TO SAVEPOINT cross_firm_write");
            await client.query("RELEASE SAVEPOINT cross_firm_write");
          }
        }
      }
      return found;
    });
    if (!attempt.unbound) problems.push(...attempt.result);
  }
  const waiting = pendingTables();
  const isPending = text => waiting.has(text.slice(0, text.indexOf(":")));
  return { problems: problems.filter(text => !isPending(text)),
    pending: problems.filter(isPending).map(text => `${text} (pending ${waiting.get(text.slice(0, text.indexOf(":")))})`),
    unbound, unproven };
}

/** The pilot's linked firms with a sign-in that can still be bound: one current credential per firm owner. */
export async function linkedFirms(client) {
  const { rows } = await client.query(`
    SELECT DISTINCT ON (c.owner_digest) c.owner_digest AS name, c.token_digest AS credential,
      '11111111-1111-4111-8111-111111111111'::text AS "tenantId"
    FROM control_plane.identity_practice_credential c
    JOIN control_plane.practice_session p ON p.token_digest = c.token_digest
    WHERE p.revoked_at IS NULL AND p.expires_at > clock_timestamp()
    ORDER BY c.owner_digest, p.expires_at DESC`);
  return rows.map(row => ({ ...row, name: `firm ${row.name.slice(0, 8)}` }));
}
