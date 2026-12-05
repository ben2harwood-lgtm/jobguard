import { extraWorkActionWritersV1 } from "@jobguard/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeWorkFixture, createWorkFixture, type WorkFixture } from "./job-work-state-fixtures.js";

// F4 owner table, live side (#1225 pre-review P3-1). The core F4 test proves each work-list action's owner roles hold the permission
// in extraWorkActionWritersV1. This test proves the live writers make exactly those checks, after every migration has run, so a later
// migration that narrows or widens a writer's roles or permission fails here instead of leaving the table quietly wrong.
let f: WorkFixture;
beforeAll(async () => { f = await createWorkFixture(); }, 240_000);
afterAll(async () => closeWorkFixture(f));

async function bodies(name: string): Promise<string[]> {
  const [schema, proname] = name.split(".") as [string, string];
  return (await f.admin.query<{ d: string }>(`SELECT pg_get_functiondef(p.oid) d FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname=$1 AND p.proname=$2 ORDER BY p.oid`, [schema, proname])).rows.map(r => r.d);
}
// Every xa_covers call in a body, as [roles expression, permission literal].
const coversCalls = (body: string) => [...body.matchAll(/app\.xa_covers\(\s*\w+\s*,\s*(ARRAY\[[^\]]*\]|\w+)\s*,\s*[\w.]+\s*,\s*'([a-z_.]+)'\s*\)/g)].map(m => [m[1]!.replace(/\s+/g, ""), m[2]!]);
const literal = (roles: readonly string[]) => `ARRAY[${roles.map(r => `'${r}'`).join(",")}]`;

describe("F4 owner table matches the live extra writers", () => {
  const entries = Object.entries(extraWorkActionWritersV1);
  for (const [action, w] of entries.filter(([, w]) => w.check === "xa_covers")) {
    it(`${action}: ${w.writer} checks xa_covers(${w.roles.join("/")}, ${w.permission}) and nothing wider`, async () => {
      const found = await bodies(w.writer);
      expect(found, `${w.writer} exists once`).toHaveLength(1);
      // Exactly one cover check, with exactly these roles in this order and this permission.
      expect(coversCalls(found[0]!)).toEqual([[literal(w.roles), w.permission]]);
    });
  }
  it("approve_or_reject: xa_approve checks the approval step's own roles for extra.approve, and xa_reject_v2 goes through it", async () => {
    const w = extraWorkActionWritersV1.approve_or_reject;
    const [approve] = await bodies(w.writer);
    expect(coversCalls(approve!)).toEqual([["v_roles", w.permission]]);
    const [reject] = await bodies("app.xa_reject_v2");
    expect(reject).toMatch(/app\.xa_approve\(/);
    expect(coversCalls(reject!)).toEqual([]);
  });
  it("client_approve_or_reject: the client approver's role and client-scoped grant are read directly, and refusal is PERMISSION_DENIED", async () => {
    const w = extraWorkActionWritersV1.client_approve_or_reject;
    const [decide] = await bodies(w.writer);
    expect(decide).toContain("m.role='client_approver'");
    expect(decide).toContain("g.role='client_approver' AND g.scope_kind='client'");
    expect(decide).toMatch(/IF v_grant IS NULL THEN RAISE EXCEPTION 'PERMISSION_DENIED'/);
    expect(decide).toContain("IS DISTINCT FROM 'client_approver' THEN RAISE EXCEPTION 'STEP_OUT_OF_ORDER'");
    // The v2 entry point the API calls delegates to it.
    expect(await bodies("app.xa_client_decide_v2")).toEqual([expect.stringContaining("app.xa_client_decide(")]);
  });
  it("export and chase_*: app.cb_authority admits only an active finance member with a tenant-wide finance grant", async () => {
    const billing = entries.filter(([, w]) => w.writer === "app.cb_authority");
    expect(billing.map(([action]) => action).sort()).toEqual(["chase_balance", "chase_billing", "chase_payment", "export"]);
    for (const [, w] of billing) expect(w.roles).toEqual(["finance"]);
    const [authority] = await bodies("app.cb_authority");
    expect(authority).toContain("m.role='finance'");
    expect(authority).toContain("g.role='finance' AND g.scope_kind='tenant' AND g.scope_id=t");
    expect(authority).not.toMatch(/role\s*(=|IN)\s*\(?'(surveyor|supervisor|commercial_manager|operative|client_approver)'/);
  });
  it("every action is pinned by one of the checks above or is an application check", () => {
    expect(entries.filter(([, w]) => w.check === "application").map(([action]) => action)).toEqual(["add_evidence"]);
    expect(new Set(entries.map(([, w]) => w.check))).toEqual(new Set(["application", "xa_covers", "step_roles", "role_grant"]));
  });
});
