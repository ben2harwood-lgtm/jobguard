import * as React from "react";
import { afterEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ cookies: {} as Record<string, string> }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => name in state.cookies ? { value: state.cookies[name]! } : undefined }),
}));

import JobWorkPage from "./page";
import { WorkspaceShell } from "../../../../ui/workspace-shell";

afterEach(() => { state.cookies = {}; vi.unstubAllGlobals(); });

function findWorkspaceShell(node: React.ReactNode): React.ReactElement<{ designed?: boolean; companyOnly?: boolean; jobId?: string }> | undefined {
  if (Array.isArray(node)) return node.map(findWorkspaceShell).find(Boolean);
  if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return undefined;
  if (node.type === WorkspaceShell) return node as React.ReactElement<{ designed?: boolean; companyOnly?: boolean; jobId?: string }>;
  return findWorkspaceShell(node.props.children);
}

it.each([
  [{ jobguard_session: "company" }, true],
  [{ jobguard_session: "company", jg_session: "practice" }, false],
  [{ jg_session: "practice" }, false],
  [{}, false],
] as const)("JobWorkPage passes companyOnly=%s to WorkspaceShell for %j", async (jar, expected) => {
  vi.stubGlobal("React", React);
  state.cookies = { ...jar };
  const tree = await JobWorkPage({ params: Promise.resolve({ id: "10000000-0000-4000-8000-000000000001" }) });
  const shell = findWorkspaceShell(tree);
  expect(shell?.props).toMatchObject({ designed: true, companyOnly: expected });
});
