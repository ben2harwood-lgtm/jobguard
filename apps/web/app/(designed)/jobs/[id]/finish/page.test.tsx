import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("../../../jobs-screens", () => ({ DesignedJob: ({ children }: { children: React.ReactNode }) => children }));
import FinishAndBillPage from "./page";
import { FinishWalk } from "./finish-walk";

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
const walk = async () => {
  const page = await FinishAndBillPage({ params: Promise.resolve({ id: "job-1" }) }) as React.ReactElement<{ children: React.ReactElement<{ practice: boolean }> }>;
  const child = page.props.children;
  expect(child.type).toBe(FinishWalk);
  return child.props.practice;
};

it("G1 walk: the pilot's Finish and bill walk leaves out the Final Check practice tool; rehearsal keeps it", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
  expect(await walk()).toBe(false);
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  expect(await walk()).toBe(true);
});
