import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), notFound: () => { throw new Error("NOT_FOUND"); } }));
vi.mock("../designed-ui", async original => ({
  ...await original<typeof import("../designed-ui")>(),
  Screen: ({ children }: { children: (workspace: unknown) => React.ReactNode }) => children({ tenantId: "practice" }),
  Shell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
import { HELP_EMAIL, NeedHelpScreen, helpJob, helpLead } from "./need-help-screen";
import NeedHelpPage from "./page";

const jobId = "11111111-1111-4111-8111-111111111111";
beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("FM-M1b I need help", () => {
  it("shows the address as a mail link the builder taps themselves, and nothing is sent for them", () => {
    const html = renderToStaticMarkup(<NeedHelpScreen/>);
    expect(HELP_EMAIL).toBe("hello@completeworkshq.co.uk");
    expect(html).toContain(`href="mailto:${HELP_EMAIL}"`);
    expect(html).toContain("and we&#x27;ll get back to you.");
    expect(html).not.toMatch(/<form|<textarea|<input/u);
  });
  it("says it was noted only when the pilot counted it", () => {
    expect(helpLead("noted")).toBe("We've noted you need a hand.");
    expect(helpLead("not-pilot")).toBe("");
    expect(helpLead("failed")).toBe("");
  });
  it("passes on only a job id from More, nothing else", () => {
    expect(helpJob(`?job=${jobId}`)).toBe(jobId);
    expect(helpJob("?job=../../x")).toBeNull();
    expect(helpJob("")).toBeNull();
  });
  it("opens on Complete Works in rehearsal and the pilot only", () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    expect(() => NeedHelpPage()).not.toThrow();
    vi.stubEnv("JOBGUARD_ENV", "production");
    expect(() => NeedHelpPage()).toThrow("NOT_FOUND");
    vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
    vi.stubEnv("JOBGUARD_LOCAL_V2", "");
    expect(() => NeedHelpPage()).toThrow("NOT_FOUND");
  });
});
