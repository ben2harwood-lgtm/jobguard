import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The V2 pilot: the Work page (and the older job page) mount the job workspace without its demo-only practice tools.
const seen = vi.hoisted(() => ({ stages: null as null | Record<string, React.ReactNode> }));
vi.mock("../../../jobs-screens", () => ({ DesignedJob: (props: { stages: Record<string, React.ReactNode> }) => { seen.stages = props.stages; return null; } }));
vi.mock("../../../../ui/workspace-shell", () => ({ WorkspaceShell: function WorkspaceShell() { return null; } }));
import JobWorkPage from "./page";
import { WorkspaceShell } from "../../../../ui/workspace-shell";

const shells = (node: React.ReactNode): Record<string, unknown>[] => {
  if (!React.isValidElement(node)) return Array.isArray(node) ? node.flatMap(shells) : [];
  const element = node as React.ReactElement<Record<string, unknown> & { children?: React.ReactNode }>;
  return [...(element.type === WorkspaceShell ? [element.props] : []), ...shells(element.props.children)];
};
const render = async (env: Record<string, string>) => {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const element = await JobWorkPage({ params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) }) as React.ReactElement<{ stages: Record<string, React.ReactNode> }>;
  return shells(element.props.stages.job);
};
beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("the Work page leaves the practice tools out in the pilot only", async () => {
  expect(await render({ JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "pilot_no_charge" })).toEqual([{ designed: true, pilot: true, jobId: "11111111-1111-4111-8111-111111111111", practiceTools: false }]);
  expect(await render({ JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "synthetic_demo" })).toEqual([{ designed: true, jobId: "11111111-1111-4111-8111-111111111111" }]);
});
