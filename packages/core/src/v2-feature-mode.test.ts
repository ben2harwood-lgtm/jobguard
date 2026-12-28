import { describe, expect, it } from "vitest";
import { v2FeatureMode, v2FeaturesAllowed } from "./v2-feature-mode.js";

describe("P4 v2 feature gate", () => {
  it("names rehearsal and pilot only with the local V2 switch", () => {
    expect(v2FeatureMode({ JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "synthetic_demo" })).toBe("rehearsal");
    expect(v2FeatureMode({ JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "pilot_no_charge" })).toBe("pilot");
    expect(v2FeatureMode({ JOBGUARD_ENV: "pilot_no_charge" })).toBeNull();
    expect(v2FeatureMode({ JOBGUARD_LOCAL_V2: "true", JOBGUARD_ENV: "synthetic_demo" })).toBeNull();
    for (const env of ["production", "production_billing", "provider_sandbox", "pilot", "", undefined]) {
      expect(v2FeatureMode({ JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: env })).toBeNull();
    }
  });

  it("opens every site in rehearsal and only open sites in pilot", () => {
    const rehearsal = { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "synthetic_demo" };
    const pilot = { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "pilot_no_charge" };
    expect(v2FeaturesAllowed(rehearsal, "open")).toBe(true);
    expect(v2FeaturesAllowed(rehearsal, "closed")).toBe(true);
    expect(v2FeaturesAllowed(pilot, "open")).toBe(true);
    expect(v2FeaturesAllowed(pilot, "closed")).toBe(false);
    expect(v2FeaturesAllowed({ JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "production" }, "open")).toBe(false);
    expect(v2FeaturesAllowed({}, "open")).toBe(false);
  });
});
