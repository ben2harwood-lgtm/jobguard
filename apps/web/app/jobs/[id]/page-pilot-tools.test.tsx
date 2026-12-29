import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The older job page: in the V2 pilot it mounts the job workspace without the demo-only practice tools.
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@jobguard/db", () => ({ CaptureRepository: class {}, JobWorkStateRepository: class {} }));
vi.mock("@jobguard/api/identity", () => ({ createIdentityApplication: vi.fn() }));
vi.mock("@jobguard/api/workspace", () => ({ MeterWorkStateApplication: class {} }));
vi.mock("../../lib/synthetic-server", () => ({ syntheticPool: vi.fn() }));
vi.mock("../../ui/merchant-order", () => ({ MerchantOrder: function MerchantOrder() { return null; } }));
vi.mock("../../ui/job-work-state", () => ({ JobWorkState: function JobWorkState() { return null; } }));
vi.mock("../../ui/workspace-shell", () => ({ WorkspaceShell: function WorkspaceShell() { return null; } }));
import JobPage from "./page";
import { WorkspaceShell } from "../../ui/workspace-shell";

const shell = async (env: Record<string, string>) => {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const page = await JobPage({ params: Promise.resolve({ id: "job" }), searchParams: Promise.resolve({}) }) as React.ReactElement<{ children: React.ReactNode[] }>;
  return React.Children.toArray(page.props.children).filter(child => React.isValidElement(child) && child.type === WorkspaceShell)
    .map(child => (child as React.ReactElement).props);
};
beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("leaves the practice tools out in the V2 pilot only", async () => {
  expect(await shell({ JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "pilot_no_charge" })).toEqual([{ jobId: "job", practiceTools: false }]);
  expect(await shell({ JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "synthetic_demo" })).toEqual([{ jobId: "job" }]);
});
