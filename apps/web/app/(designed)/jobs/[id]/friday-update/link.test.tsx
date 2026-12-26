import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { FridayUpdateLink, fridayUpdateOpen } from "./link";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("CW-05: the link is open exactly where the Friday update page is", () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  expect(fridayUpdateOpen()).toBe(true);
  vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge"); // CW-47: the pilot opens the page, so the link shows too.
  expect(fridayUpdateOpen()).toBe(true);
  vi.stubEnv("JOBGUARD_ENV", "production");
  expect(fridayUpdateOpen()).toBe(false);
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); vi.stubEnv("JOBGUARD_LOCAL_V2", "");
  expect(fridayUpdateOpen()).toBe(false);
});

it("CW-05: the link is a normal secondary button to the job's Friday update", () => {
  vi.stubGlobal("React", React);
  const html = renderToStaticMarkup(<FridayUpdateLink jobId="11111111-1111-4111-8111-111111111111"/>);
  expect(html).toContain('class="btn" href="/jobs/11111111-1111-4111-8111-111111111111/friday-update"');
  expect(html).toContain("Friday update for the customer →");
});
