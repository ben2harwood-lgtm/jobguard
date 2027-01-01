import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { FirstJobTrial } from "../../../ui/first-job-trial";
import TrialPage from "./page";

vi.stubGlobal("React", React);
afterEach(() => vi.unstubAllEnvs());

const render = (mode: "pilot_no_charge" | "synthetic_demo" | null) => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", mode === null ? "" : "1");
  vi.stubEnv("JOBGUARD_ENV", mode ?? "");
  return TrialPage({ params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) });
};

it("says the pilot is free and shows no practice card or code", async () => {
  const page = await render("pilot_no_charge");
  expect(page.type).not.toBe(FirstJobTrial);
  const html = renderToStaticMarkup(createElement(() => page));
  expect(html).toContain("The pilot is free. Nothing is charged.");
  expect(html).toContain('href="/jobs/11111111-1111-4111-8111-111111111111"');
  for (const word of ["card", "Synthetic", "fictional", "SYNTHETIC"]) expect(html).not.toContain(word);
});

it.each(["synthetic_demo", null] as const)("is unchanged outside the pilot (%s)", async mode => {
  expect((await render(mode)).type).toBe(FirstJobTrial);
});
