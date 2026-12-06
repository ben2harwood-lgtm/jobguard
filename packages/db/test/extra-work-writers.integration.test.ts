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
    // The four lists together are every action, so a new action cannot skip the live checks below.
    expect([...actionsWith(w => w.check === "application"), ...actionsWith(w => w.check === "step_roles"), ...actionsWith(w => w.check === "role_grant"),
      ...actionsWith(w => w.check === "xa_covers")].sort()).toEqual(entries.map(([action]) => action).sort());
    // Frozen all the way down: the table, each entry and each role list.
    expect(Object.isFrozen(extraWorkActionWritersV1)).toBe(true);
    for (const [action, w] of entries) expect([action, Object.isFrozen(w), Object.isFrozen(w.roles)]).toEqual([action, true, true]);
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
    expect(rules.replace(/\s+/g, "")).toContain(`step->>'role'=ANY(${literal(w.roles)})`);
    const roleLists = [...rules.matchAll(/ARRAY\[\s*('[a-z_]+'(?:\s*,\s*'[a-z_]+')*)\s*\]/g)].map(m => `ARRAY[${m[1]!.replace(/\s+/g, "")}]`).filter(list => !list.includes("'pence'"));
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

// #1228 Neon r1 LATER: app.lp5b_contractor_permission runs before the extra writers on the command path. If it were narrower than the
// owner table, the work list would offer an action the gate always refuses; if a role list drifted, the two checks would disagree.
describe("the command gate app.lp5b_contractor_permission agrees with the owner table", () => {
  // Each command type with a literal cover arm, and every work-list action that reaches its writer through that command
  // (correctHeldExtra sends ReviseExtra; obtaining an instruction is an entitlement decision).
  const commandActions: Record<string, ExtraWorkAction[]> = { PriceExtra: ["price"], ReviseExtra: ["revise", "correct_price"],
    DecideExtraEntitlement: ["decide_entitlement", "obtain_instruction"], SubmitExtra: ["submit"], WithdrawExtra: ["withdraw"], MarkDuplicate: ["resolve_duplicate"] };
  const cover = (action: ExtraWorkAction) => `app.xa_covers(p_actor,${literal(extraWorkActionWritersV1[action].roles)},p_job,'${extraWorkActionWritersV1[action].permission}')`;
  // Comments removed and whitespace collapsed, so formatting changes do not matter but every token of each arm does.
  const gateArms = async () => {
    const gate = (await body("app.lp5b_contractor_permission"))
      // One left-to-right pass, as PostgreSQL lexes: a string literal is kept, and whichever comment starts first wins, so a /* inside
      // a line comment starts nothing. A nested block comment leaves its tail in the text, which then fails the exact pins (fails closed).
      .replace(/'(?:''|[^'])*'|--[^\n]*|\/\*[\s\S]*?\*\//g, m => (m[0] === "'" ? m : " ")).replace(/\s+/g, " ");
    const arms = new Map<string, string>(), expressions: string[] = [];
    for (const m of gate.matchAll(/WHEN ((?:'\w+',\s?)*'\w+') THEN allowed:=([^;]*);/g)) {
      expressions.push(m[2]!.trim());
      for (const type of m[1]!.split(",").map(t => t.trim().replace(/'/g, ""))) {
        expect(arms.has(type), `${type} has one arm`).toBe(false);
        arms.set(type, m[2]!.trim());
      }
    }
    return { gate, arms, expressions };
  };
  it("every xa_covers action in the table reaches the gate through exactly one listed command", () => {
    expect(Object.values(commandActions).flat().sort()).toEqual(actionsWith(w => w.check === "xa_covers"));
  });
  it("each pure cover arm is exactly the table's cover check IS NOT NULL, for every action routed through it", async () => {
    const { arms } = await gateArms();
    // The direct assignment arms are exactly these six commands plus RevokeClientApproval, which is the owner alone and no work-list
    // action (the approval and client arms assign after a lookup).
    expect([...arms.keys()].sort()).toEqual([...Object.keys(commandActions), "RevokeClientApproval"].sort());
    expect(arms.get("RevokeClientApproval")).toBe("role_name='owner'");
    for (const [type, actions] of Object.entries(commandActions).filter(([type]) => type !== "SubmitExtra")) {
      for (const action of actions) expect([type, action, arms.get(type)]).toEqual([type, action, `${cover(action)} IS NOT NULL`]);
    }
  });
  it("SubmitExtra is the table's cover check or the extra's own operative on a server-priced capture, and nothing else", async () => {
    const { arms } = await gateArms();
    // app.xa_submit carries the same operative route (0158); the gate admits nothing wider.
    expect(arms.get("SubmitExtra")).toBe(`${cover("submit")} IS NOT NULL OR (role_name='operative' AND EXISTS(SELECT 1 FROM app.extra_origin o JOIN app.extra_sor_revision s `
      + "ON(s.tenant_id,s.job_id,s.variation_id)=(o.tenant_id,o.job_id,o.variation_id) WHERE o.tenant_id=t AND o.job_id=p_job AND o.variation_id=(v->>'extraId')::uuid "
      + "AND o.raising_membership_id=p_actor) AND coalesce(app.contractor_job_allowed(p_actor,'extra.log',p_job),false))");
  });
  it("approve and reject use the step's roles for extra.approve and never admit the client approver, and the gate makes no other cover check", async () => {
    const { gate, expressions } = await gateArms();
    // The CASE p_type body, split into its three parts by the two arm headers, each of which appears once: the direct arms, the
    // approval arm and the client arm with the ELSE. Every part is pinned, so together they cover the whole body (#1251 Neon LATER).
    const caseStart = gate.indexOf(" CASE p_type "), caseEnd = gate.indexOf(" END CASE;");
    expect(caseStart > 0 && caseEnd > caseStart && gate.indexOf(" CASE p_type ", caseStart + 1) < 0, "one CASE p_type").toBe(true);
    const caseBody = gate.slice(caseStart + " CASE p_type ".length, caseEnd);
    const approvalHeader = "WHEN 'ApproveExtraStep','RejectExtra' THEN", clientHeader = "WHEN 'ClientDecideExtra' THEN";
    const approvalAt = caseBody.indexOf(approvalHeader), clientAt = caseBody.indexOf(clientHeader);
    expect([caseBody.split(approvalHeader).length, caseBody.split(clientHeader).length], "each arm header appears once").toEqual([2, 2]);
    expect(approvalAt > 0 && clientAt > approvalAt, "direct arms, then the approval arm, then the client arm").toBe(true);
    // #1249 Neon LATER: the direct arms are nothing but WHEN ... THEN allowed:=...; statements, back to back.
    const direct = caseBody.slice(0, approvalAt).trim();
    expect([...direct.matchAll(/WHEN (?:'\w+',\s?)*'\w+' THEN allowed:=[^;]*;/g)].map(m => m[0]).join(" ")).toBe(direct);
    // #1237 Neon r2 LATER: the whole approval arm, from the request lookup to its one assignment, so a wider role lookup, a dropped
    // client_approver guard or a second assignment inside the arm fails here.
    expect(caseBody.slice(approvalAt, clientAt).trim()).toBe(approvalHeader + " "
      + "SELECT * INTO req FROM app.extra_approval_request WHERE tenant_id=t AND job_id=p_job AND id=(v->>'requestId')::uuid; "
      + "IF req.id IS NULL THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF; "
      + "step:=(req.requirement->'steps')->(v->>'stepIndex')::integer; "
      + "roles:=ARRAY[(step->>'role')]; "
      + "IF EXISTS(SELECT 1 FROM app.extra_escalation_fact WHERE tenant_id=t AND request_id=req.id AND step_index=(v->>'stepIndex')::integer) THEN "
      + "roles:=roles||(step->>'escalationRole')||ARRAY(SELECT jsonb_array_elements_text(step->'alternateRoles')); END IF; "
      + "allowed:=(step->>'kind')='human' AND (step->>'role')<>'client_approver' AND app.xa_covers(p_actor,roles,p_job,'extra.approve') IS NOT NULL;");
    // The client arm and the ELSE, exactly.
    expect(caseBody.slice(clientAt)).toBe(clientHeader + " "
      + "PERFORM app.xa_client_view_authority(p_job,(v->>'requestId')::uuid,p_actor,(v->>'email')); "
      + "IF NOT EXISTS(SELECT 1 FROM app.extra_client_link WHERE tenant_id=t AND job_id=p_job AND request_id=(v->>'requestId')::uuid "
      + "AND approver_membership_id=p_actor AND token_hash=(v->>'token')) THEN RAISE EXCEPTION 'LINK_INVALID' USING ERRCODE='42501'; END IF; "
      + "allowed:=true; ELSE RAISE EXCEPTION 'AUTHORIZATION_INVALID' USING ERRCODE='23514';");
    // In any case or form, allowed appears in the CASE only as each arm's one assignment.
    expect((caseBody.match(/\ballowed\b/gi) ?? []).length).toBe(expressions.length + 2);
    expect(gate.slice(caseEnd)).toMatch(/^ END CASE; IF allowed IS DISTINCT FROM true THEN RAISE EXCEPTION 'PERMISSION_DENIED' USING ERRCODE='42501'; END IF; END; END \$function\$ ?$/);
    // Every cover check in the gate is one of the six arms or that approval check.
    const literalCalls = coversCalls(gate).filter(([roles]) => roles !== "roles").map(c => c.join(" ")).sort();
    expect(literalCalls).toEqual(expressions.flatMap(expression => coversCalls(expression).map(c => c.join(" "))).sort());
    expect(coversCalls(gate).filter(([roles]) => roles === "roles")).toEqual([["roles", extraWorkActionWritersV1.approve_or_reject.permission]]);
  });
});
