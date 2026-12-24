import * as React from "react";
Object.assign(globalThis, { React });
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import RootLayout from "./layout";

afterEach(() => vi.unstubAllEnvs());

it("CW-46: rehearsal keeps the practice notice", () => {
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  const html = renderToStaticMarkup(<RootLayout><main/></RootLayout>);
  expect(html).toContain("Practice sandbox — synthetic data; nothing is sent or charged");
});

it("CW-46: the V2 pilot says nothing is charged and never calls real jobs synthetic", () => {
  vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  const html = renderToStaticMarkup(<RootLayout><main/></RootLayout>);
  expect(html).toContain("Pilot — nothing is charged");
  expect(html).not.toContain("synthetic");
});
