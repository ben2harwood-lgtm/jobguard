import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeWorkFixture, createWorkFixture, type WorkFixture } from "./job-work-state-fixtures.js";

// EP-A4c / EP-D3: the live side of the connector intake SQL freeze (docs/contracts/connector-intake-freeze-v1.md).
// After every migration has run, the catalog itself must show the frozen signatures and callers. A check of the
// migration text could miss an ALTER, a DROP or a grant made another way, so this reads pg_proc and the ACLs.
const frozen = {
  "connector.intake": { args: "binding_id uuid, token text, input jsonb", caller: "jobguard_connector" },
  "connector.machine_stage": { args: "c uuid, token text, expected jsonb, key_ref text, nonce text, stamp bigint, input jsonb", caller: "jobguard_machine" },
} as const;
let f: WorkFixture;
beforeAll(async () => { f = await createWorkFixture(); }, 240_000);
afterAll(async () => closeWorkFixture(f));

describe("EP-A4c connector intake SQL freeze v1, live catalog", () => {
  for (const [name, want] of Object.entries(frozen)) {
    const [schema, proname] = name.split(".") as [string, string];
    it(`${name} has exactly one overload with the frozen arguments, returning jsonb, owned by jobguard_migration`, async () => {
      const rows = (await f.admin.query(`SELECT pg_get_function_arguments(p.oid) args,pg_get_function_result(p.oid) result,pg_get_userbyid(p.proowner) owner
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND p.proname=$2`, [schema, proname])).rows;
      expect(rows).toEqual([{ args: want.args, result: "jsonb", owner: "jobguard_migration" }]);
    });
    it(`${name} is executable by ${want.caller} and by no other service role or PUBLIC`, async () => {
      const roles = (await f.admin.query(`SELECT rolname FROM pg_roles WHERE rolname LIKE 'jobguard\\_%' AND rolname<>'jobguard_migration' ORDER BY rolname`)).rows.map(r => r.rolname as string);
      expect(roles).toEqual(expect.arrayContaining(["jobguard_connector", "jobguard_machine", "jobguard_runtime"]));
      const allowed = (await f.admin.query(`SELECT r.rolname FROM pg_roles r CROSS JOIN pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname=$1 AND p.proname=$2 AND r.rolname=ANY($3::text[]) AND has_function_privilege(r.oid,p.oid,'EXECUTE') ORDER BY r.rolname`, [schema, proname, roles])).rows.map(r => r.rolname);
      expect(allowed).toEqual([want.caller]);
      // The exact ACL, with the default ACL when none is stored (a NULL proacl means PUBLIC may execute): beyond the owner,
      // exactly one entry, for the frozen caller, EXECUTE only, with no grant option. No PUBLIC (grantee 0) and no other role.
      const acl = (await f.admin.query(`SELECT CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END grantee,a.privilege_type privilege,a.is_grantable grantable
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        WHERE n.nspname=$1 AND p.proname=$2 AND a.grantee<>p.proowner ORDER BY 1,2`, [schema, proname])).rows;
      expect(acl).toEqual([{ grantee: want.caller, privilege: "EXECUTE", grantable: false }]);
    });
  }
  it("the connector cannot stage as a machine, and the machine cannot use the connector's intake", async () => {
    const can = async (role: string, fn: string) => (await f.admin.query(`SELECT has_function_privilege($1,p.oid,'EXECUTE') ok FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='connector' AND p.proname=$2`, [role, fn])).rows[0].ok;
    expect(await can("jobguard_connector", "machine_stage")).toBe(false);
    expect(await can("jobguard_machine", "intake")).toBe(false);
  });
});
