// V2-CMD-CLAIM (migration 2359): app.begin_command with two practice firms. Both firms share one backing tenant, so a
// command naming a job was claimed for any job in the tenant. Each check calls the routine directly as each firm, with
// firm A's own claim as the positive control, and every probe runs in a transaction that is rolled back.
import { readFileSync } from "node:fs";

const MISSING = "00000000-0000-4000-8000-00000000c1a1";
const SIGNATURE = "app.begin_command(text,uuid,text,text,jsonb,jsonb,jsonb)";

export function register(helpers) {
  const { test, assert, admin, runtime, withTenant, contexts, acceptedJob } = helpers;
  const ROLLBACK = Symbol("rollback");
  // A repository command naming jobId, claimed as the context's bound actor, always rolled back.
  const claim = async (context, jobId) => {
    let answer;
    try {
      await withTenant(runtime, context, async db => {
        const { rows: [{ actor }] } = await db.$client.query("SELECT app.current_actor() AS actor");
        const command = crypto.randomUUID();
        const input = { version: "repository-command.v1", actorMembershipId: actor, input: {}, legacyJson: "{}" };
        try {
          const { rows: [row] } = await db.$client.query(
            "SELECT app.begin_command($1,$2,'job.parties',$3,$4::jsonb,'{}'::jsonb,$5::jsonb)->>'kind' AS kind", [input.version, command, command,
              JSON.stringify({ tenantId: context.tenantId, actorMembershipId: actor, subjectType: "job", subjectRef: jobId }), JSON.stringify(input)]);
          answer = row.kind;
        } catch (error) { answer = `${error.code} ${error.message}`; }
        throw ROLLBACK;
      });
    } catch (error) { if (error !== ROLLBACK) throw error; }
    return answer;
  };

  test("FL-CMD-CLAIM: firm B cannot claim a command naming firm A's job; each firm still claims its own", async () => {
    const { firmA, firmB } = await contexts();
    const jobA = await acceptedJob(), jobB = await acceptedJob("second-builder");
    assert.equal(await claim(firmA, jobA), "claim", "firm A claims a command on its own job");
    assert.equal(await claim(firmB, jobB), "claim", "firm B claims a command on its own job");
    assert.equal(await claim(firmB, jobA), "42501 FORBIDDEN", "firm B naming firm A's job");
    assert.equal(await claim(firmA, jobB), "42501 FORBIDDEN", "firm A naming firm B's job");
    // A job that doesn't exist yet is unchanged: writers that create a job claim its command first.
    assert.equal(await claim(firmB, MISSING), "claim", "a job that doesn't exist yet");
  });

  test("FL-CMD-CLAIM: 2359 keeps owner, definer, settings and grants, adds the rule once, and applies twice unchanged", async () => {
    const shape = async () => (await admin.query(`SELECT proowner::regrole::text AS owner, prosecdef, proconfig, proacl::text[] AS acl,
        (length(prosrc) - length(replace(prosrc, '-- V2-CMD-CLAIM:', ''))) / length('-- V2-CMD-CLAIM:') AS lines,
        has_function_privilege('jobguard_runtime', 'app.v2_job_hidden(uuid,text)', 'EXECUTE') AS runtime_helper,
        has_function_privilege('jobguard_command_writer', 'app.v2_job_hidden(uuid,text)', 'EXECUTE') AS writer_helper,
        (SELECT count(*)::int FROM pg_auth_members WHERE roleid = 'jobguard_command_writer'::regrole) AS writer_members
      FROM pg_proc WHERE oid = $1::regprocedure`, [SIGNATURE])).rows[0];
    const before = await shape();
    assert.deepEqual({ ...before, acl: undefined }, { owner: "jobguard_command_writer", prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"],
      acl: undefined, lines: 1, runtime_helper: false, writer_helper: true, writer_members: 0 });
    const sql = readFileSync(new URL("../../../packages/db/migrations/2359_v2_command_claim_firm_check.sql", import.meta.url), "utf8");
    await admin.query(sql);
    await admin.query(sql);
    assert.deepEqual(await shape(), before);
    // Second review P3: the marker alone no longer skips. A body that keeps the marker but lost the rule makes 2359 fail
    // instead of passing it over; the routine is then put back.
    const { rows: [{ definition }] } = await admin.query("SELECT pg_get_functiondef($1::regprocedure) AS definition", [SIGNATURE]);
    const lines = definition.split("\n");
    const at = lines.findIndex(line => line.includes("app.v2_job_hidden(t,p_resource->>'subjectRef')"));
    assert.ok(at > 0 && /RAISE EXCEPTION 'FORBIDDEN'/u.test(lines[at + 1]), "the patched body carries the rule");
    const rule = lines.slice(at, at + 2);
    try {
      await admin.query(definition.replace(`${rule.slice(0, 2).join("\n")}\n`, ""));
      await assert.rejects(admin.query(sql), /V2_CMD_CLAIM_GUARD_CHANGED/u);
    } finally {
      await admin.query("ROLLBACK").catch(() => undefined);
      await admin.query(definition);
    }
    assert.deepEqual(await shape(), before, "put back as it was");
  });
}
