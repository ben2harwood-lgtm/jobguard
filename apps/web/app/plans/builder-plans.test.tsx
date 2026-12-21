import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./plan-screen", () => ({ PlanScreen: () => <p>Solo £29 per month</p> }));
import { featureMenu } from "../(designed)/more/feature-menu";
import PlansPage from "./page";
import SignInPage from "../sign-in/page";

beforeEach(() => { vi.stubGlobal("React", React); vi.stubEnv("JOBGUARD_LOCAL_V2", ""); vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("F-1 the builder app shows only builder things", () => {
  it.each([["JOBGUARD_LOCAL_V2", "1"], ["JOBGUARD_ENV", "pilot_no_charge"]])("shows no price at the Plans address with %s=%s", (name, value) => {
    vi.stubEnv(name, value);
    const html = renderToStaticMarkup(<PlansPage/>);
    expect(html).toContain("Prices aren’t set yet");
    expect(html).not.toMatch(/£|per month|per year/u);
  });
  it("links to no Plans page from sign-in in the builder app", () => {
    expect(SignInPage().props.plansLink).toBe(true);
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    expect(SignInPage().props.plansLink).toBe(false);
  });
  it("leaves the older builds as they were", () => {
    expect(renderToStaticMarkup(<PlansPage/>)).toContain("Solo £29");
  });
  it("has no Enterprise, contractor or Plans entry in More, and no price", () => {
    const menu = JSON.stringify(featureMenu("11111111-1111-4111-8111-111111111111"));
    expect(menu).not.toMatch(/enterprise|contractor|\/plans|£/iu);
  });
});
