import { expect, it } from "vitest";
import { phoneCaptureOpen } from "./phone-capture-open";

// Outside review (Neon, 35ed304b): the V2 pilot's site-photo and diary routes refuse captures, so its pages must not
// offer them.
it("opens phone capture only with V2 on in synthetic_demo, never in the V2 pilot", () => {
  expect(phoneCaptureOpen({ JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "synthetic_demo" })).toBe(true);
  expect(phoneCaptureOpen({ JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "pilot_no_charge" })).toBe(false);
  expect(phoneCaptureOpen({ JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "production" })).toBe(false);
  expect(phoneCaptureOpen({ JOBGUARD_ENV: "synthetic_demo" })).toBe(false);
  expect(phoneCaptureOpen({})).toBe(false);
});
