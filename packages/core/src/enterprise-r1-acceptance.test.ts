import { describe, expect, it } from "vitest";
import { referenceApprovalRulesV1 } from "./contractor.js";
import { sha256 } from "./evidence-pack.js";
import { evaluateExtraApprovalRequirement } from "./extra-approval.js";

// H3 acceptance suite, fixtures and expected outcomes (docs/planning/enterprise-r1-h3-acceptance-v1.md). The fixture names the H1
// shared scenario's cast and amounts once; this test proves its figures agree with each other and with the reference approval
// rules, that every family 1-12 is present with honest statuses, and that every cited evidence file exists.
const fileModule = "node:fs";
const { readFileSync, existsSync } = await import(fileModule) as { readFileSync(path: URL, encoding: "utf8"): string; existsSync(path: URL): boolean };
const root = new URL("../../../", import.meta.url);
type Case = { id: string; steps: number[]; expect: string; status: "covered" | "partial" | "pending"; evidence?: string[]; dependsOn?: string[] };
const fixture = JSON.parse(readFileSync(new URL("docs/fixtures/enterprise-r1-acceptance-v1.json", root), "utf8")) as {
  version: string; synthetic: boolean; approvalRules: string; scenario: { document: string; pinnedSha: string };
  extra: { firstRequestedNetPence: number; approvedNetPence: number; firstRequestOutcome: { decision: string; by: string }; approvedBy: string };
  billing: { invoiceLines: { netPence: number; vatPence: number }[]; payments: { ref: string; pence: number }[]; credits: { boundTo: string; pence: number }[];
    reversals: { boundTo: string; pence: number }[]; expected: { billedPence: number; paidPence: number; outstandingPence: number } };
  dashboard: { capturedPence: number; approvedPence: number; billedPence: number; paidPence: number; financeAnswer: string };
  feeStatement: { posts: boolean; forbidden: string[] };
  families: { family: number; title: string; cases: Case[] }[];
};
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const requirement = (pence: number) => evaluateExtraApprovalRequirement({ version: "extra-approval-input.v1", ruleVersionId: id(1), ruleDocumentHash: sha256(JSON.stringify(referenceApprovalRulesV1)),
  clientContractVersionId: id(2), revision: { id: id(3), hash: "b".repeat(64), net: { pence, currency: "GBP" } }, rules: referenceApprovalRulesV1 });

describe("H3 acceptance fixtures v1", () => {
  it("is the synthetic H1 scenario, pinned to the agreed scenario text", () => {
    expect(fixture).toMatchObject({ version: "enterprise-r1-acceptance.v1", synthetic: true, approvalRules: "referenceApprovalRulesV1",
      scenario: { document: "docs/planning/enterprise-r1-shared-scenario-v1.md" } });
    expect(fixture.scenario.pinnedSha).toMatch(/^[0-9a-f]{40}$/u);
  });

  it("family 3: under Harbour's reference rules both £500 and £300 go to the commercial manager (surveyor alternate), above the proceed limit, with no client approval", () => {
    expect(referenceApprovalRulesV1.proceedLimit.pence).toBe(25000);
    for (const pence of [fixture.extra.firstRequestedNetPence, fixture.extra.approvedNetPence]) {
      const r = requirement(pence);
      expect(r.comparisons).toEqual({ withinProceedLimit: false, aboveClientThreshold: false, aboveClientBeforeWorkThreshold: false });
      expect(r.companySteps.map(s => [s.role, s.alternateRoles])).toEqual([["commercial_manager", ["surveyor"]]]);
    }
    expect(fixture.extra.firstRequestOutcome).toEqual({ decision: "rejected", by: "commercial_manager" });
    expect(fixture.extra.approvedBy).toBe("commercial_manager");
    // £250 itself is within the limit and goes to the supervisor: the scenario sits on the far side of the boundary.
    expect(requirement(25000).companySteps.map(s => s.role)).toEqual(["supervisor"]);
    expect(requirement(25000).comparisons.withinProceedLimit).toBe(true);
  });

  it("family 5: the billing facts give billed £250, paid £200 and £50 outstanding, and the dashboard figures agree", () => {
    const b = fixture.billing;
    const invoiced = b.invoiceLines.reduce((n, l) => n + l.netPence + l.vatPence, 0);
    const billed = invoiced - b.credits.reduce((n, c) => n + c.pence, 0);
    const paid = b.payments.reduce((n, p) => n + p.pence, 0) - b.reversals.reduce((n, r) => n + r.pence, 0);
    expect({ billedPence: billed, paidPence: paid, outstandingPence: billed - paid }).toEqual(b.expected);
    expect(invoiced).toBe(fixture.extra.approvedNetPence);
    for (const r of b.reversals) expect(b.payments.map(p => p.ref)).toContain(r.boundTo);
    expect(b.credits.map(c => c.boundTo)).toEqual(["invoice-line-1"]);
    expect(fixture.dashboard).toEqual({ capturedPence: fixture.extra.approvedNetPence, approvedPence: fixture.extra.approvedNetPence,
      billedPence: b.expected.billedPence, paidPence: b.expected.paidPence, financeAnswer: "NOT_FOUND" });
  });

  it("family 10: the R1 fee statement posts nothing of any kind", () => {
    expect(fixture.feeStatement).toEqual({ posts: false, forbidden: ["accrual", "top_up", "platform_invoice", "collection"] });
  });

  it("every family 1-12 is present once, with unique case ids, H1 steps 1-14, and honest statuses", () => {
    expect(fixture.families.map(f => f.family)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const cases = fixture.families.flatMap(f => f.cases.map(c => ({ ...c, family: f.family })));
    expect(new Set(cases.map(c => c.id)).size).toBe(cases.length);
    for (const c of cases) {
      expect(c.id, c.id).toMatch(new RegExp(`^H3-${c.family}\\.\\d+$`, "u"));
      expect(c.steps.length, c.id).toBeGreaterThan(0);
      for (const step of c.steps) expect(step, c.id).toSatisfy((n: number) => Number.isInteger(n) && n >= 1 && n <= 14);
      expect(c.expect.trim().length, c.id).toBeGreaterThan(20);
      // covered: evidence and no open dependency; partial: evidence and a named dependency; pending: a named dependency and no evidence claim.
      if (c.status === "covered") { expect(c.evidence?.length, c.id).toBeGreaterThan(0); expect(c.dependsOn, c.id).toBeUndefined(); }
      if (c.status === "partial") { expect(c.evidence?.length, c.id).toBeGreaterThan(0); expect(c.dependsOn?.length, c.id).toBeGreaterThan(0); }
      if (c.status === "pending") { expect(c.evidence, c.id).toBeUndefined(); expect(c.dependsOn?.length, c.id).toBeGreaterThan(0); }
    }
  });

  it("every cited evidence file exists in the repository", () => {
    const cited = [...new Set(fixture.families.flatMap(f => f.cases.flatMap(c => c.evidence ?? [])))];
    expect(cited.length).toBeGreaterThan(0);
    expect(cited.filter(path => !existsSync(new URL(path, root)))).toEqual([]);
  });

  it("the H3 document lists every case id with its status", () => {
    const doc = readFileSync(new URL("docs/planning/enterprise-r1-h3-acceptance-v1.md", root), "utf8");
    // #1528 LATER: the summary line counts the fixture's statuses, so it cannot drift.
    const count = (status: string) => fixture.families.flatMap(f => f.cases).filter(c => c.status === status).length;
    expect(doc).toContain(`Today: ${count("covered")} covered, ${count("partial")} partial, ${count("pending")} pending.`);
    for (const c of fixture.families.flatMap(f => f.cases)) expect(doc, c.id).toMatch(new RegExp(`\\| ${c.id.replace(".", "\\.")} \\|[^\\n]*\\| ${c.status} \\|`, "u"));
  });
});
