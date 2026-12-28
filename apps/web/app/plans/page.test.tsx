import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import PlansPage from "./page";
import { PlanScreen } from "./plan-screen";

vi.stubGlobal("React", React);
afterEach(() => vi.unstubAllEnvs());

const render = (mode: "pilot_no_charge" | "synthetic_demo" | null) => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", mode === null ? "" : "1");
  vi.stubEnv("JOBGUARD_ENV", mode ?? "");
  return PlansPage();
};

// PLANS-PILOT: the pilot charges nothing and no price has been approved, so it shows none and reads no subscription.
it("says the pilot is free, shows no figures and does not load the plan screen", () => {
  const page = render("pilot_no_charge");
  expect(page.type).not.toBe(PlanScreen);
  const html = renderToStaticMarkup(createElement(() => page));
  expect(html).toContain("The pilot is free. Nothing is charged.");
  expect(html).toContain("Prices will be confirmed before sales open.");
  expect(html).toContain('href="/sign-in"');
  for (const word of ["£", "per month", "Solo", "Builder", "Subscription", "Synthetic"]) expect(html).not.toContain(word);
});

it.each(["synthetic_demo", null] as const)("is unchanged outside the pilot (%s)", mode => {
  expect(render(mode).type).toBe(PlanScreen);
});
