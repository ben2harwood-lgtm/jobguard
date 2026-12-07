// EP-A4a: "who is this user and what may they do" is FROZEN at v1 (docs/contracts/contractor-authority-freeze-v1.md).
// A failure here means a frozen role, permission, scope rule or decision changed. Do not edit the fixture to pass:
// add a v2 beside it and record the change in the freeze contract.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { contractorPermissionMatrix, contractorPermissions, contractorRoles, contractorScopeV1 } from "./contractor.js";
import { authorityDecisionGrid, grantListViolations } from "./contractor-authority-grid.js";
import { sha256 } from "./evidence-pack.js";

// Core has no Node types; load node:fs the way the other core file tests do.
const fileModule = "node:fs";
const { readFileSync } = await import(fileModule) as { readFileSync(path: URL, encoding: "utf8"): string };
const frozen = JSON.parse(readFileSync(new URL("./contractor-authority-freeze-v1.json", import.meta.url), "utf8")) as {
  version: string; roles: string[]; permissions: string[]; matrix: Record<string, string[]>; scope: unknown;
  decisions: { cases: number; allowedSha256: string; allowed: string[] };
};

const sha = (lines: string[]) => sha256(lines.join("\n"));

describe("EP-A4a contractor authority freeze v1", () => {
  it("the fixture is the v1 freeze", () => expect(frozen.version).toBe("contractor-authority-freeze.v1"));
  it("roles, permissions and the role-permission matrix are unchanged", () => {
    expect([...contractorRoles]).toEqual(frozen.roles);
    expect([...contractorPermissions]).toEqual(frozen.permissions);
    expect(Object.fromEntries(Object.entries(contractorPermissionMatrix).map(([r, p]) => [r, [...p]]))).toEqual(frozen.matrix);
  });
  it("the grant scope shape is unchanged", () => {
    expect(JSON.parse(JSON.stringify(z.toJSONSchema(contractorScopeV1)))).toEqual(frozen.scope);
  });
  it("every decision of contractorPermits over the full grant grid is unchanged", () => {
    const grid = authorityDecisionGrid();
    expect(grid.cases).toBe(frozen.decisions.cases);
    expect(grid.allowed).toEqual(frozen.decisions.allowed);
    expect(sha(grid.allowed)).toBe(frozen.decisions.allowedSha256);
  });
  it("the fixture's own hash matches its allowed list, so a hand edit is caught", () => {
    expect(sha(frozen.decisions.allowed)).toBe(frozen.decisions.allowedSha256);
  });
  it("grant lists: none allows nothing, an unrelated grant in either position changes nothing, and two grants never combine permission and scope", () => {
    expect(grantListViolations()).toEqual([]);
  });
});
