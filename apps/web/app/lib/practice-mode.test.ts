import { expect, it } from "vitest";
import { practiceModeOpen } from "./practice-mode";

it("CW-46: practice sessions are read in rehearsal and the V2 pilot only", () => {
  expect(practiceModeOpen({ JOBGUARD_ENV: "synthetic_demo" })).toBe(true);
  expect(practiceModeOpen({ JOBGUARD_ENV: "pilot_no_charge", JOBGUARD_LOCAL_V2: "1" })).toBe(true);
  expect(practiceModeOpen({ JOBGUARD_ENV: "pilot_no_charge" })).toBe(false);
  expect(practiceModeOpen({ JOBGUARD_ENV: "production", JOBGUARD_LOCAL_V2: "1" })).toBe(false);
  expect(practiceModeOpen({})).toBe(false);
});
