// EP-A4a: the decision grid the authority freeze compares (see contractor-authority-freeze.test.ts). Not exported from the package.
import { contractorPermissionMatrix, contractorPermissions, contractorPermits, contractorRoles, contractorScopeV1, type ContractorGrant, type ContractorTarget } from "./contractor.js";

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

/**
 * Grant lists, not just single grants: no grants allow nothing; an unrelated grant beside a qualifying one, in either position,
 * changes nothing; and two grants never combine one's permission with the other's scope. Returns every case that breaks this.
 */
export function grantListViolations() {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const target = { tenantId: id(1), regionId: id(2), branchId: id(3), teamId: id(4), clientId: id(5), contractId: id(6) };
  const own: Record<string, string> = { tenant: target.tenantId, region: target.regionId, branch: target.branchId, team: target.teamId, client: target.clientId };
  const unrelated: ContractorGrant = { role: "read_only", scope: { kind: "team", id: id(97) }, contractId: null };
  const violations: string[] = [];
  for (const assigned of [false, true]) for (const awaiting of [false, true]) {
    const t: ContractorTarget = { ...target, assigned, awaitingClientDecision: awaiting };
    for (const permission of contractorPermissions) {
      if (contractorPermits([], permission, t)) violations.push(`empty|${permission}`);
      const lacking = contractorRoles.find(r => !contractorPermissionMatrix[r].includes(permission));
      for (const role of contractorRoles) for (const kind of contractorScopeV1.shape.kind.options) for (const contract of ["none", "own"] as const) {
        const grant: ContractorGrant = { role, scope: { kind, id: own[kind]! }, contractId: contract === "own" ? target.contractId : null };
        const single = contractorPermits([grant], permission, t), label = `${role}|${kind}|${contract}|${assigned}|${awaiting}|${permission}`;
        if (contractorPermits([grant, unrelated], permission, t) !== single || contractorPermits([unrelated, grant], permission, t) !== single) violations.push(`unrelated|${label}`);
        if (single && lacking) {
          const wrongScope: ContractorGrant = { ...grant, scope: { kind, id: id(99) } }, noPermission: ContractorGrant = { ...grant, role: lacking };
          if (contractorPermits([wrongScope, noPermission], permission, t) || contractorPermits([noPermission, wrongScope], permission, t)) violations.push(`split|${label}`);
        }
      }
    }
  }
  return violations;
}
