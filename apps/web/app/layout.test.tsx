import * as React from "react";
Object.assign(globalThis, { React });
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import RootLayout from "./layout";
const path = vi.hoisted(() => ({ current: "/today" }));
vi.mock("next/navigation", () => ({ usePathname: () => path.current }));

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

it("CW-31: a customer opening their quote in the pilot never sees the builder's pilot notice", () => {
  vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  path.current = "/customer/quote";
  try { expect(renderToStaticMarkup(<RootLayout><main/></RootLayout>)).not.toMatch(/Pilot|nothing is charged|Practice/u); }
  finally { path.current = "/today"; }
});

it("CW-46: the notice is decided when each page is served, never baked in at build time", async () => {
  // The pilot image is built without JOBGUARD_ENV (compose sets it when the containers run), so a page Next.js
  // prerendered at build time, like /sign-in, would carry the practice notice and pilot=false into the pilot.
  const layout = await import("./layout");
  expect(layout.dynamic).toBe("force-dynamic");
});
