// EP-A4a: the decision grid the authority freeze compares (see contractor-authority-freeze.test.ts). Not exported from the package.
import { contractorPermissions, contractorPermits, contractorRoles, contractorScopeV1, type ContractorGrant, type ContractorTarget } from "./contractor.js";

/** Every grant shape against one fixed target: each scope kind matching or not, contract binding, assignment, pending client decision. */
export function authorityDecisionGrid() {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const target = { tenantId: id(1), regionId: id(2), branchId: id(3), teamId: id(4), clientId: id(5), contractId: id(6) };
  const own: Record<string, string> = { tenant: target.tenantId, region: target.regionId, branch: target.branchId, team: target.teamId, client: target.clientId };
  const allowed: string[] = []; let cases = 0;
  for (const role of contractorRoles) for (const kind of contractorScopeV1.shape.kind.options) for (const match of ["own", "other"] as const)
    for (const contract of ["none", "own", "other"] as const) for (const assigned of [false, true]) for (const awaiting of [false, true]) for (const permission of contractorPermissions) {
      const grant: ContractorGrant = { role, scope: { kind, id: match === "own" ? own[kind]! : id(99) }, contractId: contract === "none" ? null : contract === "own" ? target.contractId : id(98) };
      const t: ContractorTarget = { ...target, assigned, awaitingClientDecision: awaiting };
      cases++;
      if (contractorPermits([grant], permission, t)) allowed.push([role, kind, match, contract, assigned ? "assigned" : "-", awaiting ? "awaiting" : "-", permission].join("|"));
    }
  return { cases, allowed };
}
