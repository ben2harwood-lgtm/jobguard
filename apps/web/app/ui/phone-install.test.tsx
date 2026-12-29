import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { HomeScreenButton } from "./phone-install";
import DesignedLayout, { generateMetadata } from "../(designed)/layout";

vi.mock("react", async original => ({
  ...await original<typeof React>(), useEffect: (effect: () => void) => effect(),
}));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("registers the offline worker in practice only, keeping install available in pilot", () => {
  const register = vi.fn(async () => undefined);
  vi.stubGlobal("React", React);
  vi.stubGlobal("navigator", { serviceWorker: { register } });
  vi.stubGlobal("window", { addEventListener: vi.fn(), matchMedia: () => ({ matches: false }) });
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  const page = () => renderToStaticMarkup(<DesignedLayout><HomeScreenButton /></DesignedLayout>);
  vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
  expect(page()).toContain("Add to home screen");
  expect(register).not.toHaveBeenCalled();
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  page();
  expect(register).toHaveBeenCalledWith("/cw-worker.js");
});

it("evaluates the manifest for each request without reimporting the layout", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  expect(await generateMetadata()).toMatchObject({ manifest: "/complete-works.webmanifest" });
  vi.stubEnv("JOBGUARD_LOCAL_V2", "0");
  expect(await generateMetadata()).not.toHaveProperty("manifest");
});

it("even a previously installed worker makes no promise to send on offline reload", async () => {
  const listeners = new Map<string, (event: unknown) => void>();
  vi.stubGlobal("self", { location: { origin: "https://fictional.invalid" },
    addEventListener: (name: string, listener: (event: unknown) => void) => listeners.set(name, listener) });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const worker = "../../public/cw-worker.js";
  await import(worker);
  const respondWith = vi.fn();
  listeners.get("fetch")!({ request: { mode: "navigate", method: "GET", url: "https://fictional.invalid/jobs" }, respondWith });
  const html = await (await respondWith.mock.calls[0]![0] as Response).text();
  expect(html).toContain("No signal.");
  expect(html).not.toMatch(/send/i);
});
