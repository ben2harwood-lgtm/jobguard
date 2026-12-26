import { describe, expect, it } from "vitest";
import {
  askedAgainstApprovedSummary, classifyExtraWork, extraCommercialReadAllowed, extraCommercialReadsV1, extraWorkListItemV1, extraWorkListQueryV1, extraWorkStatesV1, extraClaimSearchQueryV1, extraClaimSearchItemV1, rejectionNoteV1,
  ExtraCommercialReadError, claimExportCanonicalJson, extraWorkActionWritersV1, clientEntitlementInputV1, extraWorkActionsV1, type ExtraWorkAction, type ExtraWorkInput,
} from "./extra-commercial-reads.js";
import { contractorPermissionMatrix, type ContractorRole } from "./contractor.js";

const member = "11111111-1111-4111-8111-111111111111", pricer = "22222222-2222-4222-8222-222222222222";
const p = (n: number | bigint, d: number | bigint = 1) => ({ numerator: String(n), denominator: String(d) });
const base = (over: Partial<ExtraWorkInput> = {}): ExtraWorkInput => ({
  version: "extra-work-input.v1", lifecycle: "awaiting_approval", evidence: { photoRequired: true, photoPresent: true, residentConfirmationRequired: false, residentConfirmationPresent: false },
  priced: true, request: { nextStep: { kind: "company", eligibleRoles: ["supervisor"] } },
  entitlement: { flags: null, validDecision: null }, duplicate: { unresolved: false, excludedMembershipIds: [] }, billing: null, ...over,
});
const logged = (over: Partial<ExtraWorkInput> = {}) => base({ lifecycle: "logged", request: null, ...over });
const exported = (billing: ExtraWorkInput["billing"]) => base({ lifecycle: "exported", billing });
const state = (input: ExtraWorkInput) => { const r = classifyExtraWork(input); return r.open ? r.state : `closed:${r.closedReason}`; };
const missingPhoto = { photoRequired: true, photoPresent: false, residentConfirmationRequired: false, residentConfirmationPresent: false };
const missingConfirmation = { photoRequired: false, photoPresent: false, residentConfirmationRequired: true, residentConfirmationPresent: false };

describe("work list: one state per open extra", () => {
  const cases: [string, ExtraWorkInput, string, string[], string][] = [
    ["missing photo", logged({ evidence: missingPhoto, priced: false }), "waiting_for_evidence", ["operative", "supervisor"], "add_evidence"],
    ["missing resident confirmation", base({ evidence: missingConfirmation }), "waiting_for_evidence", ["operative", "supervisor"], "add_evidence"],
    ["logged unpriced", logged({ priced: false }), "waiting_for_pricing", ["surveyor"], "price"],
    ["submitted unpriced", base({ priced: false }), "waiting_for_pricing", ["surveyor"], "price"],
    ["flagged pending, no decision", base({ entitlement: { flags: ["manual_price"], validDecision: null } }), "waiting_for_entitlement_decision", ["surveyor"], "decide_entitlement"],
    ["flagged priced not submitted, no decision", logged({ entitlement: { flags: ["no_rate_code"], validDecision: null } }), "waiting_for_entitlement_decision", ["surveyor"], "decide_entitlement"],
    ["held rule step, flags unknown", base({ request: { nextStep: { kind: "contract_rule" } } }), "waiting_for_entitlement_decision", ["surveyor"], "decide_entitlement"],
    ["unclear decision", base({ entitlement: { flags: ["ancillary_rule"], validDecision: "unclear" } }), "held_unclear", ["surveyor"], "obtain_instruction"],
    ["included in order, pending", base({ entitlement: { flags: ["excess_over_order"], validDecision: "included_in_order" } }), "included_withdraw", ["supervisor", "surveyor", "commercial_manager"], "withdraw"],
    ["included in rate, logged", logged({ entitlement: { flags: ["ancillary_rule"], validDecision: "included_in_rate" } }), "included_withdraw", ["supervisor", "surveyor", "commercial_manager"], "withdraw"],
    ["priced not submitted", logged(), "priced_not_submitted", ["supervisor", "surveyor"], "submit"],
    ["additional decision, logged", logged({ entitlement: { flags: ["manual_price"], validDecision: "additional" } }), "priced_not_submitted", ["supervisor", "surveyor"], "submit"],
    ["duplicate pending", base({ duplicate: { unresolved: true, excludedMembershipIds: [member, pricer] } }), "duplicate_resolution_required", ["supervisor", "surveyor", "commercial_manager"], "resolve_duplicate"],
    ["duplicate approved before export", base({ lifecycle: "approved", duplicate: { unresolved: true, excludedMembershipIds: [member] } }), "duplicate_resolution_required", ["supervisor", "surveyor", "commercial_manager"], "resolve_duplicate"],
    ["contractor step", base({ request: { nextStep: { kind: "company", eligibleRoles: ["supervisor", "commercial_manager", "supervisor"] } } }), "waiting_for_contractor_approval", ["commercial_manager", "supervisor"], "approve_or_reject"],
    ["additional decision, pending company step", base({ entitlement: { flags: ["manual_price"], validDecision: "additional" } }), "waiting_for_contractor_approval", ["supervisor"], "approve_or_reject"],
    ["client step", base({ request: { nextStep: { kind: "client" } } }), "waiting_for_client_approval", ["client_approver"], "client_approve_or_reject"],
    ["rejected", base({ lifecycle: "rejected" }), "rejected", ["surveyor"], "revise"],
    ["approved", base({ lifecycle: "approved" }), "approved_not_exported", ["finance"], "export"],
    ["exported", exported({ billedNet: p(0), creditedNet: p(0), paidNet: p(0), rejected: false }), "exported_not_billed", ["finance"], "chase_billing"],
    ["billed", exported({ billedNet: p(24000), creditedNet: p(0), paidNet: p(0), rejected: false }), "billed_not_paid", ["finance"], "chase_payment"],
    ["part paid", exported({ billedNet: p(24000), creditedNet: p(0), paidNet: p(41667 * 24000, 124000), rejected: false }), "part_paid", ["finance"], "chase_balance"],
    ["part paid after credit and reversal", exported({ billedNet: p(24000), creditedNet: p(4000), paidNet: p(1000), rejected: false }), "part_paid", ["finance"], "chase_balance"],
  ];
  for (const [name, input, expected, roles, action] of cases) it(`${name} -> ${expected}`, () => {
    const r = classifyExtraWork(input);
    expect(r).toMatchObject({ open: true, state: expected, ownerRoles: roles, nextAction: action, precedence: extraWorkStatesV1.indexOf(expected as never) });
  });
  it("covers every state in the precedence table", () => {
    expect(new Set(cases.map(c => c[2]))).toEqual(new Set(extraWorkStatesV1));
  });
  // F4 release test (ENTERPRISE-R1-F section 4.4): every action offered is one its owner role can already perform, by the writer
  // checks in extraWorkActionWritersV1 (pinned against the live SQL by packages/db/test/extra-work-writers.integration.test.ts).
  const writers = extraWorkActionWritersV1;
  it("F4 owner table is frozen all the way down: the table, each entry and each role list", () => {
    expect(Object.isFrozen(writers)).toBe(true);
    for (const [action, w] of Object.entries(writers)) expect([action, Object.isFrozen(w), Object.isFrozen(w.roles)]).toEqual([action, true, true]);
    expect(() => { (writers.export.roles as string[]).push("owner"); }).toThrow(TypeError);
  });
  it("F4 release: every open extra has an owner and a next action that each owner role can already perform", () => {
  const correct = base({ entitlement: { flags: ["order_revised"], validDecision: null, needsReprice: true } });
    const offered = [...cases.map(c => c[1]), correct, base({ lifecycle: "rejected", entitlement: { flags: ["order_revised"], validDecision: null, needsReprice: true } })];
    const seen = new Set<string>();
    for (const input of offered) {
      const r = classifyExtraWork(input);
      if (!r.open) throw new Error("expected an open extra");
      expect(r.ownerRoles.length, r.state).toBeGreaterThan(0);
      seen.add(r.nextAction);
      const w = writers[r.nextAction];
      for (const role of r.ownerRoles) {
        expect(w.roles, `${r.state}: ${w.writer} does not accept ${role}`).toContain(role);
        expect(contractorPermissionMatrix[role as ContractorRole], `${r.state}: ${role} lacks ${w.permission} for ${w.writer}`).toContain(w.permission);
      }
    }
    expect(seen).toEqual(new Set(extraWorkActionsV1));
  });
  it("closes withdrawn, duplicate, paid, credited-in-full and billing-rejected extras", () => {
    expect(state(base({ lifecycle: "withdrawn" }))).toBe("closed:withdrawn");
    expect(state(base({ lifecycle: "duplicate", duplicate: { unresolved: true, excludedMembershipIds: [] } }))).toBe("closed:duplicate");
    expect(state(exported({ billedNet: p(24000), creditedNet: p(0), paidNet: p(24000), rejected: false }))).toBe("closed:paid");
    expect(state(exported({ billedNet: p(24000), creditedNet: p(4000), paidNet: p(20000), rejected: false }))).toBe("closed:paid");
    expect(state(exported({ billedNet: p(24000), creditedNet: p(24000), paidNet: p(0), rejected: false }))).toBe("closed:credited_in_full");
    expect(state(exported({ billedNet: p(24000), creditedNet: p(0), paidNet: p(0), rejected: true }))).toBe("closed:billing_rejected");
  });
  it("gives the exact outstanding balance on billed and part-paid extras", () => {
    expect(classifyExtraWork(exported({ billedNet: p(24000), creditedNet: p(4000), paidNet: p(0), rejected: false }))).toMatchObject({ balance: p(20000) });
    expect(classifyExtraWork(exported({ billedNet: p(24000), creditedNet: p(4000), paidNet: p(1, 3), rejected: false }))).toMatchObject({ balance: p(59999, 3) });
    expect(classifyExtraWork(base())).toMatchObject({ balance: null });
  });
  it("names who may not resolve a duplicate (reporter and pricer)", () => {
    expect(classifyExtraWork(base({ duplicate: { unresolved: true, excludedMembershipIds: [member, pricer] } }))).toMatchObject({ excludedMembershipIds: [member, pricer] });
    expect(classifyExtraWork(base({ request: { nextStep: { kind: "client" } } }))).toMatchObject({ excludedMembershipIds: [] });
  });
});

describe("work list precedence", () => {
  it("evidence beats pricing, entitlement, duplicate and approval", () => {
    expect(state(base({ evidence: missingPhoto, priced: false, duplicate: { unresolved: true, excludedMembershipIds: [] } }))).toBe("waiting_for_evidence");
    expect(state(base({ evidence: missingPhoto, entitlement: { flags: ["manual_price"], validDecision: null } }))).toBe("waiting_for_evidence");
  });
  it("pricing beats entitlement and duplicate", () => {
    expect(state(logged({ priced: false, entitlement: { flags: ["no_rate_code"], validDecision: null }, duplicate: { unresolved: true, excludedMembershipIds: [] } }))).toBe("waiting_for_pricing");
  });
  it("entitlement beats submission, duplicate and approval; a decision moves it on", () => {
    const flagged = { flags: ["manual_price" as const], validDecision: null };
    expect(state(logged({ entitlement: flagged, duplicate: { unresolved: true, excludedMembershipIds: [] } }))).toBe("waiting_for_entitlement_decision");
    expect(state(base({ entitlement: flagged, request: { nextStep: { kind: "client" } } }))).toBe("waiting_for_entitlement_decision");
    expect(state(base({ entitlement: { ...flagged, validDecision: "additional" }, duplicate: { unresolved: true, excludedMembershipIds: [] } }))).toBe("duplicate_resolution_required");
  });
  it("submission beats duplicate resolution; duplicate beats contractor and client approval", () => {
    expect(state(logged({ duplicate: { unresolved: true, excludedMembershipIds: [] } }))).toBe("priced_not_submitted");
    expect(state(base({ duplicate: { unresolved: true, excludedMembershipIds: [] }, request: { nextStep: { kind: "client" } } }))).toBe("duplicate_resolution_required");
  });
  it("an empty flag list is unflagged; unknown flags never invent a hold", () => {
    expect(state(base({ entitlement: { flags: [], validDecision: null } }))).toBe("waiting_for_contractor_approval");
    expect(state(base({ entitlement: { flags: null, validDecision: null } }))).toBe("waiting_for_contractor_approval");
    expect(state(logged({ entitlement: { flags: null, validDecision: "unclear" } }))).toBe("priced_not_submitted");
  });
  it("a rejected item reads as Revise and an approved binding never reads as an entitlement action", () => {
    for (const validDecision of [null, "unclear", "included_in_order", "included_in_rate", "additional"] as const) {
      const entitlement = { flags: ["manual_price" as const, "ancillary_rule" as const], validDecision };
      expect(state(base({ lifecycle: "rejected", entitlement }))).toBe("rejected");
      expect(state(base({ lifecycle: "approved", entitlement }))).toBe("approved_not_exported");
      expect(state(exported({ billedNet: p(0), creditedNet: p(0), paidNet: p(0), rejected: false }))).toBe("exported_not_billed");
    }
  });
  it("evidence never holds an item after approval or rejection", () => {
    expect(state(base({ lifecycle: "rejected", evidence: missingPhoto }))).toBe("rejected");
    expect(state(base({ lifecycle: "approved", evidence: missingPhoto }))).toBe("approved_not_exported");
  });
  it("an included decision reads as withdraw only where withdrawal is permitted", () => {
    expect(state(logged({ entitlement: { flags: ["ancillary_rule"], validDecision: "included_in_order" } }))).toBe("included_withdraw");
    expect(state(base({ entitlement: { flags: ["ancillary_rule"], validDecision: "included_in_rate" } }))).toBe("included_withdraw");
    expect(state(base({ lifecycle: "rejected", entitlement: { flags: ["ancillary_rule"], validDecision: "included_in_rate" } }))).toBe("rejected");
  });
  it("CC-S2c: an unflagged extra the guard still holds needs a decision, and a stale price needs pricing again", () => {
    // A decision made before an order revision (or an inherited included/unclear hold) holds approval with no flag at all.
    expect(state(base({ entitlement: { flags: [], validDecision: null, reconsider: true } }))).toBe("waiting_for_entitlement_decision");
    expect(state(logged({ entitlement: { flags: [], validDecision: null, reconsider: true } }))).toBe("waiting_for_entitlement_decision");
    // A current unclear decision on an unflagged binding is held unclear, not sent to the supervisor (#1152 item 2).
    expect(state(base({ entitlement: { flags: [], validDecision: "unclear", reconsider: true } }))).toBe("held_unclear");
    expect(state(base({ entitlement: { flags: [], validDecision: "included_in_rate", reconsider: true } }))).toBe("included_withdraw");
    // No decision clears a price that no longer matches the current order: the surveyor prices again first.
    for (const validDecision of [null, "additional", "unclear"] as const) {
      expect(state(base({ entitlement: { flags: ["order_revised"], validDecision, needsReprice: true } }))).toBe("waiting_for_pricing");
      expect(state(logged({ entitlement: { flags: ["order_revised"], validDecision, needsReprice: true } }))).toBe("waiting_for_pricing");
    }
    // Neither applies once the outcome is final.
    expect(state(base({ lifecycle: "approved", entitlement: { flags: [], validDecision: null, reconsider: true, needsReprice: true } }))).toBe("approved_not_exported");
    expect(state(base({ lifecycle: "rejected", entitlement: { flags: [], validDecision: null, reconsider: true, needsReprice: true } }))).toBe("rejected");
    // Absent reads as false (the v1 input).
    expect(state(base({ entitlement: { flags: [], validDecision: null, reconsider: false, needsReprice: false } }))).toBe("waiting_for_contractor_approval");
  });
  it("#1158: a submitted stale price is corrected by the surveyor; an unsubmitted one is priced again", () => {
    const action = (input: ExtraWorkInput) => { const r = classifyExtraWork(input); return r.open ? [r.state, r.nextAction, [...r.ownerRoles]] : null; };
    expect(action(base({ entitlement: { flags: ["order_revised"], validDecision: null, needsReprice: true } }))).toEqual(["waiting_for_pricing", "correct_price", ["surveyor"]]);
    expect(action(logged({ entitlement: { flags: ["order_revised"], validDecision: null, needsReprice: true } }))).toEqual(["waiting_for_pricing", "price", ["surveyor"]]);
    expect(action(base({ priced: false }))).toEqual(["waiting_for_pricing", "price", ["surveyor"]]);
  });
  it("a rejected request with a stale price is corrected, even when the corrected net is unchanged; otherwise it is revised", () => {
    const action = (input: ExtraWorkInput) => { const r = classifyExtraWork(input); return r.open ? [r.state, r.nextAction, [...r.ownerRoles]] : null; };
    const stale = { flags: ["order_revised" as const], validDecision: null, needsReprice: true };
    expect(action(base({ lifecycle: "rejected", entitlement: stale }))).toEqual(["rejected", "correct_price", ["surveyor"]]);
    expect(action(base({ lifecycle: "rejected" }))).toEqual(["rejected", "revise", ["surveyor"]]);
    expect(action(base({ lifecycle: "rejected", entitlement: { ...stale, needsReprice: false } }))).toEqual(["rejected", "revise", ["surveyor"]]);
  });
  it("unknown evidence rules are not missing evidence", () => {
    expect(state(logged({ evidence: null }))).toBe("priced_not_submitted");
  });
});

describe("work list transitions", () => {
  it("walks the family-3 path: pending, rejected, revised pending, approved, exported, billed, part paid, paid", () => {
    const path = [
      base(), base({ lifecycle: "rejected" }), base(), base({ lifecycle: "approved" }),
      exported({ billedNet: p(0), creditedNet: p(0), paidNet: p(0), rejected: false }),
      exported({ billedNet: p(30000), creditedNet: p(0), paidNet: p(0), rejected: false }),
      exported({ billedNet: p(30000), creditedNet: p(0), paidNet: p(10000), rejected: false }),
      exported({ billedNet: p(30000), creditedNet: p(0), paidNet: p(30000), rejected: false }),
      // A later reversal reopens the balance.
      exported({ billedNet: p(30000), creditedNet: p(0), paidNet: p(20000), rejected: false }),
    ];
    expect(path.map(state)).toEqual(["waiting_for_contractor_approval", "rejected", "waiting_for_contractor_approval", "approved_not_exported", "exported_not_billed",
      "billed_not_paid", "part_paid", "closed:paid", "part_paid"]);
  });
  it("walks an entitlement hold: flagged, unclear, decided, then a new price revision needs a fresh decision", () => {
    const flags = ["manual_price" as const];
    expect([null, "unclear", "additional", null].map(d => state(base({ entitlement: { flags, validDecision: d as never } }))))
      .toEqual(["waiting_for_entitlement_decision", "held_unclear", "waiting_for_contractor_approval", "waiting_for_entitlement_decision"]);
  });
  it("walks late pricing and submission", () => {
    expect([logged({ priced: false }), logged(), base(), base({ request: { nextStep: { kind: "client" } } })].map(state))
      .toEqual(["waiting_for_pricing", "priced_not_submitted", "waiting_for_contractor_approval", "waiting_for_client_approval"]);
  });
  it("gives exactly one open state or one closed reason for every combination", () => {
    const lifecycles = ["logged", "awaiting_approval", "approved", "rejected", "withdrawn", "duplicate", "exported"] as const;
    const evidences = [null, missingPhoto, { ...missingPhoto, photoPresent: true }];
    const steps = [null, { kind: "company" as const, eligibleRoles: ["supervisor"] }, { kind: "client" as const }, { kind: "contract_rule" as const }];
    const flagSets = [null, [], ["manual_price" as const]];
    const decisions = [null, "additional", "unclear", "included_in_order", "included_in_rate"] as const;
    const billings = [{ billedNet: p(0), creditedNet: p(0), paidNet: p(0), rejected: false }, { billedNet: p(10), creditedNet: p(0), paidNet: p(5), rejected: false }];
    let checked = 0;
    for (const lifecycle of lifecycles) for (const evidence of evidences) for (const priced of [true, false]) for (const nextStep of steps)
      for (const flags of flagSets) for (const validDecision of decisions) for (const unresolved of [true, false]) for (const billing of billings) {
        const input = base({ lifecycle, evidence, priced, request: lifecycle === "logged" ? null : { nextStep }, entitlement: { flags, validDecision },
          duplicate: { unresolved, excludedMembershipIds: [] }, billing: lifecycle === "exported" ? billing : null });
        try {
          const r = classifyExtraWork(input);
          if (r.open) expect(extraWorkStatesV1).toContain(r.state); else expect(r.closedReason).toBeTruthy();
          if (r.open && ["approved", "rejected", "exported"].includes(lifecycle)) expect(["waiting_for_entitlement_decision", "held_unclear", "included_withdraw"]).not.toContain(r.state);
          checked++;
        } catch (error) { expect(error).toMatchObject({ code: "INCONSISTENT_WORK_INPUT" }); }
      }
    expect(checked).toBeGreaterThan(1000);
  });
});

describe("unpriced submission under a contract rule", () => {
  // An unbounded band with steps: [] makes xa_requirement add a contract_rule step, which xa_open_request completes only
  // when priced. Submitting unpriced therefore leaves a pending contract_rule step: a valid state, waiting for pricing.
  it("classifies an unpriced extra on a pending contract_rule step as waiting for pricing, whatever the flags", () => {
    for (const flags of [null, [], ["no_rate_code" as const]]) for (const unresolved of [false, true]) {
      expect(classifyExtraWork(base({ priced: false, request: { nextStep: { kind: "contract_rule" } }, entitlement: { flags, validDecision: null },
        duplicate: { unresolved, excludedMembershipIds: [] } }))).toMatchObject({ open: true, state: "waiting_for_pricing", ownerRoles: ["surveyor"], nextAction: "price" });
    }
  });
});

describe("work list refusals", () => {
  const code = (input: unknown) => { try { classifyExtraWork(input); return "ok"; } catch (e) { return (e as ExtraCommercialReadError).code; } };
  it("refuses impossible snapshots instead of guessing", () => {
    expect(code(logged({ request: { nextStep: null } }))).toBe("INCONSISTENT_WORK_INPUT");
    expect(code(base({ request: null }))).toBe("INCONSISTENT_WORK_INPUT");
    expect(code(base({ request: { nextStep: null } }))).toBe("INCONSISTENT_WORK_INPUT");
    expect(code(base({ lifecycle: "approved", billing: { billedNet: p(0), creditedNet: p(0), paidNet: p(0), rejected: false } }))).toBe("INCONSISTENT_WORK_INPUT");
    expect(code(base({ lifecycle: "exported", billing: null }))).toBe("INCONSISTENT_WORK_INPUT");
    expect(code(base({ request: { nextStep: { kind: "contract_rule" } }, entitlement: { flags: null, validDecision: "additional" } }))).toBe("INCONSISTENT_WORK_INPUT");
  });
  it("refuses malformed or widened input", () => {
    expect(code({ ...base(), tenantId: member })).toBe("INVALID_QUERY");
    expect(code({ ...base(), version: "extra-work-input.v2" })).toBe("INVALID_QUERY");
    expect(code(base({ entitlement: { flags: ["duplicate" as never], validDecision: null } }))).toBe("INVALID_QUERY");
    expect(code(base({ request: { nextStep: { kind: "company", eligibleRoles: [] } } }))).toBe("INVALID_QUERY");
  });
});

describe("asked against approved", () => {
  const id = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;
  it("family 3: £500 rejected as price_too_high then £300 approved keeps both figures", () => {
    const s = askedAgainstApprovedSummary([
      { requestId: id(2), requestRevision: 2, netPence: 30000, outcome: { kind: "approved", reasonCode: null } },
      { requestId: id(1), requestRevision: 1, netPence: 50000, outcome: { kind: "rejected", reasonCode: "price_too_high" } },
    ]);
    expect(s).toEqual({ firstRequestedNetPence: 50000, firstRequestedRequestId: id(1), pendingNetPence: null, pendingRequestId: null, latestUnpricedPending: false,
      approvedNetPence: 30000, approvedRequestId: id(2), differencePence: -20000 });
  });
  it("keeps a pending revision apart from the earlier approved amount", () => {
    const s = askedAgainstApprovedSummary([
      { requestId: id(1), requestRevision: 1, netPence: 40000, outcome: { kind: "approved", reasonCode: null } },
      { requestId: id(2), requestRevision: 2, netPence: 45000, outcome: null },
    ]);
    expect(s).toMatchObject({ approvedNetPence: 40000, pendingNetPence: 45000, differencePence: 0 });
  });
  it("unpriced and old records stay unknown, never zero", () => {
    expect(askedAgainstApprovedSummary([{ requestId: id(1), requestRevision: 1, netPence: null, outcome: null }]))
      .toMatchObject({ firstRequestedNetPence: null, pendingNetPence: null, latestUnpricedPending: true, approvedNetPence: null, differencePence: null });
    expect(askedAgainstApprovedSummary([])).toMatchObject({ firstRequestedNetPence: null, approvedNetPence: null, differencePence: null, latestUnpricedPending: false });
  });
  it("late pricing: an unpriced first request is not the first requested figure", () => {
    expect(askedAgainstApprovedSummary([
      { requestId: id(1), requestRevision: 1, netPence: null, outcome: null },
      { requestId: id(2), requestRevision: 2, netPence: 12000, outcome: { kind: "approved", reasonCode: null } },
    ])).toMatchObject({ firstRequestedNetPence: 12000, approvedNetPence: 12000, differencePence: 0 });
  });
  it("refuses duplicate revisions and malformed amounts", () => {
    expect(() => askedAgainstApprovedSummary([{ requestId: id(1), requestRevision: 1, netPence: 1, outcome: null }, { requestId: id(2), requestRevision: 1, netPence: 2, outcome: null }])).toThrow("INCONSISTENT_WORK_INPUT");
    for (const netPence of [0, -1, 1.5, 1_000_000_000_001]) expect(() => askedAgainstApprovedSummary([{ requestId: id(1), requestRevision: 1, netPence, outcome: null }])).toThrow("INVALID_QUERY");
  });
});

describe("read roles and queries", () => {
  it("keeps every read to contractor reader roles and never the client or operative", () => {
    for (const read of extraCommercialReadsV1) for (const role of ["client_approver", "operative", "admin", "read_only", "anything"]) expect(extraCommercialReadAllowed(role, read)).toBe(false);
    // DB-E14: the owner has the work list and no other read.
    for (const read of extraCommercialReadsV1) expect(extraCommercialReadAllowed("owner", read), read).toBe(read === "work_list");
    expect(extraCommercialReadAllowed("finance", "entitlement_context")).toBe(false);
    for (const read of ["asked_against_approved", "work_list", "claim_record"] as const) expect(extraCommercialReadAllowed("finance", read)).toBe(true);
    for (const role of ["supervisor", "surveyor", "commercial_manager"]) for (const read of extraCommercialReadsV1) expect(extraCommercialReadAllowed(role, read)).toBe(true);
  });
  it("accepts only the stated filters", () => {
    expect(extraWorkListQueryV1.safeParse({ version: "extra-work-list-query.v1", states: ["rejected"], orderReference: "WO-1", rateCode: "R1", clientContractId: member, teamId: pricer,
      raisedFrom: "2026-11-01T00:00:00Z", raisedTo: "2026-11-30T00:00:00Z" }).success).toBe(true);
    for (const extra of [{ tenantId: member }, { residentEmail: "x@y.invalid" }, { membershipId: member }, { states: ["paid"] }, { raisedFrom: "2026-12-01T00:00:00Z", raisedTo: "2026-11-01T00:00:00Z" }])
      expect(extraWorkListQueryV1.safeParse({ version: "extra-work-list-query.v1", ...extra }).success, JSON.stringify(extra)).toBe(false);
  });
  it("a rejection note counts code points like PostgreSQL and refuses notes that read blank or carry bidi marks (#1161 LATER 7 and 8)", () => {
    const ok = (note: string) => rejectionNoteV1.safeParse(note).success;
    expect(ok("Need a photo of the finished work.")).toBe(true);
    expect(ok("Line one\n\tline two")).toBe(true);
    expect(ok("x".repeat(500))).toBe(true);
    expect(ok("x".repeat(501))).toBe(false);
    // 300 emoji are 300 characters to char_length but 600 UTF-16 units: accepted, as the database would.
    expect(ok("\u{1F600}".repeat(300))).toBe(true);
    expect(ok("\u{1F600}".repeat(500))).toBe(true);
    expect(ok("\u{1F600}".repeat(501))).toBe(false);
    expect(ok("")).toBe(false);
    for (const blank of [" \t\n", "\u200B", "\u200C\u200D", " \u2060 ", "\uFEFF\n"]) expect(ok(blank), JSON.stringify(blank)).toBe(false);
    // A visible character with a zero-width joiner inside is a real note.
    expect(ok("a\u200Db")).toBe(true);
    for (const mark of ["\u061C", "\u200E", "\u202E", "\u2066", "\u0007", "\u007F"]) expect(ok(`note ${mark} here`), JSON.stringify(mark)).toBe(false);
    // Unicode whitespace alone reads blank too (NBSP, em space, narrow NBSP, ideographic space).
    for (const blank of ["\u00A0", "\u2003 ", "\u202F\u3000"]) expect(ok(blank), JSON.stringify(blank)).toBe(false);
    expect(ok("a\u00A0b")).toBe(true);
    // A lone surrogate cannot be stored by PostgreSQL.
    for (const lone of ["note \uD800", "\uDC00 note"]) expect(ok(lone), JSON.stringify(lone)).toBe(false);
    // An oversized note is refused by its UTF-16 length before any per-character work, quickly.
    // Build the note first so only the check is timed.
    const huge = "x".repeat(5_000_000), started = performance.now();
    expect(ok(huge)).toBe(false);
    expect(performance.now() - started).toBeLessThan(200);
    // 499 emoji and two letters are exactly 1,000 UTF-16 units but 501 code points: the length bound passes and the code-point count refuses it.
    const boundary = "\u{1F600}".repeat(499) + "xx";
    expect(boundary.length).toBe(1000);
    expect(ok(boundary)).toBe(false);
    expect(ok("\u{1F600}".repeat(499) + "x")).toBe(true);
  });
  it("a work-list item always states its approved amount: whole pence or null, never zero or missing", () => {
    const item = { jobId: member, extraId: pricer, description: "Fictional", orderReference: "WO-1", rateCode: null, clientContractId: member, teamId: null, raisedAt: "2026-11-01T00:00:00.000Z",
      state: "approved_not_exported", precedence: 10, ownerRoles: ["finance"], nextAction: "export", excludedMembershipIds: [], balance: null, stateSince: "2026-11-02T00:00:00.000Z", ageSeconds: 1, onClientOrder: false };
    for (const approvedNetPence of [1, 24000, null]) expect(extraWorkListItemV1.safeParse({ ...item, approvedNetPence }).success, String(approvedNetPence)).toBe(true);
    for (const approvedNetPence of [0, -1, 1.5, "24000", undefined]) expect(extraWorkListItemV1.safeParse({ ...item, approvedNetPence }).success, String(approvedNetPence)).toBe(false);
    expect(extraWorkListItemV1.safeParse({ ...item, approvedNetPence: 1, onClientOrder: undefined }).success).toBe(false);
  });
  it("claim search accepts only the stated filters and a bounded limit, and an item is open with a state or closed with a reason", () => {
    expect(extraClaimSearchQueryV1.safeParse({ version: "extra-claim-search-query.v1", status: "closed", orderReference: "WO-1", rateCode: "R1", clientContractId: member,
      teamId: pricer, raisedFrom: "2026-11-01T00:00:00Z", raisedTo: "2026-11-30T00:00:00Z", limit: 200 }).success).toBe(true);
    for (const extra of [{ tenantId: member }, { residentEmail: "x@y.invalid" }, { states: ["rejected"] }, { status: "everything" }, { limit: 0 }, { limit: 201 }, { limit: 1.5 },
      { limit: "10" }, { raisedFrom: "2026-12-01T00:00:00Z", raisedTo: "2026-11-01T00:00:00Z" }])
      expect(extraClaimSearchQueryV1.safeParse({ version: "extra-claim-search-query.v1", ...extra }).success, JSON.stringify(extra)).toBe(false);
    const base = { jobId: member, extraId: pricer, description: "Fictional", orderReference: "WO-1", rateCode: null, clientContractId: member, teamId: null, raisedAt: "2026-11-01T00:00:00.000Z" };
    expect(extraClaimSearchItemV1.safeParse({ ...base, open: true, state: "rejected", nextAction: "revise" }).success).toBe(true);
    expect(extraClaimSearchItemV1.safeParse({ ...base, open: false, closedReason: "paid" }).success).toBe(true);
    expect(extraClaimSearchItemV1.safeParse({ ...base, open: false, state: "rejected", nextAction: "revise" }).success).toBe(false);
    expect(extraClaimSearchItemV1.safeParse({ ...base, open: true, closedReason: "paid" }).success).toBe(false);
    expect(extraClaimSearchItemV1.safeParse({ ...base, open: false, closedReason: "paid", netPence: 100 }).success).toBe(false);
  });
  it("the client projection input carries no amount, actor or tenant", () => {
    const ok = { version: "extra-customer.v1", action: "entitlement", jobId: member, requestId: pricer };
    expect(clientEntitlementInputV1.safeParse(ok).success).toBe(true);
    for (const key of ["netPence", "actorMembershipId", "tenantId", "clientId", "extraId"]) expect(clientEntitlementInputV1.safeParse({ ...ok, [key]: member }).success).toBe(false);
  });
});

describe("CC-X1 claim export digest form (extra-claim-export-v1 section 2.1)", () => {
  it("sorts keys by UTF-16 code unit, never locale order, drops undefined members and keeps arrays in order", () => {
    expect(claimExportCanonicalJson({ a: 1, Z: [2, { b: null, B: "x" }] })).toBe('{"Z":[2,{"B":"x","b":null}],"a":1}');
    // Locale order would put "é" before "z"; code-unit order puts it after (U+00E9 > U+007A).
    expect(claimExportCanonicalJson({ "é": 1, z: 2, gone: undefined })).toBe('{"z":2,"é":1}');
    expect(claimExportCanonicalJson([3, "two", null, true])).toBe('[3,"two",null,true]');
    expect(claimExportCanonicalJson("plain")).toBe('"plain"');
  });
  it("gives the same text for the same record whatever order its keys were built in", () => {
    const a = { record: { extraId: "x", events: [{ at: "2026-12-05", kind: "logged" }] }, version: 1 };
    const b = { version: 1, record: { events: [{ kind: "logged", at: "2026-12-05" }], extraId: "x" } };
    expect(claimExportCanonicalJson(a)).toBe(claimExportCanonicalJson(b));
  });
  it("refuses values JSON cannot hold exactly, instead of digesting something else (#1227 Neon note)", () => {
    // Each of these used to give non-JSON text, a non-string, or a silent stand-in ("{}" for a Date, "null" for NaN).
    for (const bad of [undefined, [undefined], [1, undefined], Number.NaN, Number.POSITIVE_INFINITY, { n: -Infinity }, 1n, () => 1, Symbol("s"),
      new Date(0), { at: new Date(0) }, new Map([["a", 1]]), new (class Point { x = 1; })(),
      // Sparse arrays: map would skip the hole and give "[1,,3]" or "[]".
      // eslint-disable-next-line no-sparse-arrays
      [1, , 3], new Array(1), new (class Items extends Array<number> {})()]) {
      expect(() => claimExportCanonicalJson(bad), String(typeof bad)).toThrow(TypeError);
    }
    const cyclic: Record<string, unknown> = { a: 1 }; cyclic.self = cyclic;
    expect(() => claimExportCanonicalJson(cyclic)).toThrow(TypeError);
    // A shared (not cyclic) child is fine.
    const shared = { x: 1 };
    expect(claimExportCanonicalJson({ a: shared, b: [shared] })).toBe('{"a":{"x":1},"b":[{"x":1}]}');
    // Plain objects with no prototype are still plain JSON objects.
    expect(claimExportCanonicalJson(Object.assign(Object.create(null) as object, { b: 1, a: [0, -0.5] }))).toBe('{"a":[0,-0.5],"b":1}');
  });
});
