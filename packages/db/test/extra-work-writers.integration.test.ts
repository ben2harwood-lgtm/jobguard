import { extraWorkActionWritersV1, type ExtraWorkAction } from "@jobguard/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeWorkFixture, createWorkFixture, type WorkFixture } from "./job-work-state-fixtures.js";

// F4 owner table, live side (#1225 pre-review P3-1). The core F4 test proves each work-list action's owner roles hold the permission
// in extraWorkActionWritersV1. This test proves the live writers make exactly those checks, after every migration has run, so a later
// migration that narrows or widens a writer's roles or permission fails here instead of leaving the table quietly wrong.
let f: WorkFixture;
beforeAll(async () => { f = await createWorkFixture(); }, 240_000);
afterAll(async () => closeWorkFixture(f));

// The one live definition of a routine: a second overload (which could check something else) fails the test rather than being skipped.
async function body(name: string): Promise<string> {
  const [schema, proname] = name.split(".") as [string, string];
  const rows = (await f.admin.query<{ d: string }>(`SELECT pg_get_functiondef(p.oid) d FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname=$1 AND p.proname=$2`, [schema, proname])).rows;
  expect(rows, `${name} has exactly one definition`).toHaveLength(1);
  return rows[0]!.d;
}
// Every xa_covers call in a body, as [roles expression, permission literal]. Every mention of xa_covers must be one of these calls,
// so a call in another form (a cast, a variable permission) fails instead of slipping past the pattern.
function coversCalls(text: string): string[][] {
  const calls = [...text.matchAll(/app\.xa_covers\(\s*\w+\s*,\s*(ARRAY\[[^\]]*\]|\w+)\s*,\s*[\w.]+\s*,\s*'([a-z_.]+)'\s*\)/g)].map(m => [m[1]!.replace(/\s+/g, ""), m[2]!]);
  expect(calls.length, "every xa_covers mention is a recognised call").toBe((text.match(/\bxa_covers\b/g) ?? []).length);
  return calls;
}
const literal = (roles: readonly string[]) => `ARRAY[${roles.map(r => `'${r}'`).join(",")}]`;
const entries = Object.entries(extraWorkActionWritersV1) as Array<[ExtraWorkAction, (typeof extraWorkActionWritersV1)[ExtraWorkAction]]>;
const actionsWith = (pick: (w: (typeof extraWorkActionWritersV1)[ExtraWorkAction]) => boolean) => entries.filter(([, w]) => pick(w)).map(([action]) => action).sort();

describe("F4 owner table matches the live extra writers", () => {
  it("every action has exactly one kind of check, and each kind covers exactly the actions pinned below", () => {
    expect(actionsWith(w => w.check === "application")).toEqual(["add_evidence"]);
    expect(actionsWith(w => w.check === "step_roles")).toEqual(["approve_or_reject"]);
    expect(actionsWith(w => w.check === "role_grant")).toEqual(["chase_balance", "chase_billing", "chase_payment", "client_approve_or_reject", "export"]);
    expect(actionsWith(w => w.check === "xa_covers")).toEqual(["correct_price", "decide_entitlement", "obtain_instruction", "price", "resolve_duplicate", "revise", "submit", "withdraw"]);
    expect(Object.isFrozen(extraWorkActionWritersV1)).toBe(true);
  });
  for (const [action, w] of entries.filter(([, w]) => w.check === "xa_covers")) {
    it(`${action}: ${w.writer} checks xa_covers(${w.roles.join("/")}, ${w.permission}) and nothing wider`, async () => {
      // Exactly one cover check, with exactly these roles in this order and this permission.
      expect(coversCalls(await body(w.writer))).toEqual([[literal(w.roles), w.permission]]);
    });
  }
  it("approve_or_reject: xa_approve checks the step's own roles for extra.approve, a company step can name only the table's roles, and xa_reject_v2 goes through it", async () => {
    const w = extraWorkActionWritersV1.approve_or_reject;
    expect(w.writer).toBe("app.xa_approve");
    expect(coversCalls(await body(w.writer))).toEqual([["v_roles", w.permission]]);
    // The step roles come from rules validated by app.valid_approval_rules: every role list it accepts is exactly the table's roles.
    const rules = await body("app.valid_approval_rules");
    expect(rules).toContain(`step->>'role'=ANY(${literal(w.roles)})`);
    const roleLists = [...rules.matchAll(/ARRAY\[('[a-z_]+'(?:,'[a-z_]+')*)\]/g)].map(m => `ARRAY[${m[1]}]`).filter(list => !list.includes("'pence'"));
    expect(new Set(roleLists)).toEqual(new Set([literal(w.roles)]));
    const reject = await body("app.xa_reject_v2");
    expect(reject).toMatch(/app\.xa_approve\(/);
    expect(coversCalls(reject)).toEqual([]);
  });
  it("client_approve_or_reject: only the client approver, through its client-scoped grant, and refusal is PERMISSION_DENIED", async () => {
    const w = extraWorkActionWritersV1.client_approve_or_reject;
    expect(w).toMatchObject({ writer: "app.xa_client_decide", roles: ["client_approver"], permission: "extra.approve" });
    const decide = await body(w.writer);
    expect(decide).toContain("m.role='client_approver'");
    expect(decide).toContain("g.role='client_approver' AND g.scope_kind='client'");
    expect(decide).toMatch(/IF v_grant IS NULL THEN RAISE EXCEPTION 'PERMISSION_DENIED'/);
    expect(decide).toContain("IS DISTINCT FROM 'client_approver' THEN RAISE EXCEPTION 'STEP_OUT_OF_ORDER'");
    // No other role can satisfy the decision writer: it names no role but client_approver and makes no cover check.
    expect(new Set([...decide.matchAll(/role\s*=\s*'([a-z_]+)'/g)].map(m => m[1]))).toEqual(new Set(["client_approver"]));
    expect(coversCalls(decide)).toEqual([]);
    // The v2 entry point the API calls delegates to it.
    expect(await body("app.xa_client_decide_v2")).toContain("app.xa_client_decide(");
  });
  it("export and chase_*: app.cb_authority admits only an active finance member with a tenant-wide finance grant", async () => {
    const billing = entries.filter(([, w]) => w.check === "role_grant" && w.writer !== "app.xa_client_decide");
    expect(billing.map(([, w]) => w.writer)).toEqual(billing.map(() => "app.cb_authority"));
    for (const [, w] of billing) expect(w.roles).toEqual(["finance"]);
    const authority = await body("app.cb_authority");
    expect(authority).toContain("m.role='finance'");
    expect(authority).toContain("g.role='finance' AND g.scope_kind='tenant' AND g.scope_id=t");
    expect(new Set([...authority.matchAll(/role\s*=\s*'([a-z_]+)'/g)].map(m => m[1]))).toEqual(new Set(["finance"]));
    expect(coversCalls(authority)).toEqual([]);
  });
});
