import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The practice job is off in the V2 pilot for now: More's rendered menu (not only featureMenu) leaves its entry out.
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("../designed-ui", async original => ({
  ...await original<typeof import("../designed-ui")>(),
  Screen: ({ children }: { children: (workspace: unknown) => React.ReactNode }) => children({ tenantId: "practice", pending: 0,
    session: { principal: { displayName: "Builder" }, tenants: [{ id: "practice", name: "Practice firm" }] } }),
  Shell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
  useJobs: () => ({ jobs: [], failed: false }),
}));
import { DesignedMore } from "../home-screens";

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => vi.unstubAllGlobals());

it("More lists the practice job unless it is switched off, and keeps every other entry", () => {
  const on = renderToStaticMarkup(<DesignedMore v2/>), off = renderToStaticMarkup(<DesignedMore v2 practice={false}/>);
  expect(on).toContain('href="/practice-job"');
  expect(off).not.toContain('href="/practice-job"');
  expect(off).not.toContain("Try it with a practice job");
  expect(off.match(/<strong>/gu)?.length).toBe((on.match(/<strong>/gu)?.length ?? 0) - 1);
});

it("More opens account deletion, in the pilot too", () => {
  for (const html of [renderToStaticMarkup(<DesignedMore v2/>), renderToStaticMarkup(<DesignedMore v2 practice={false}/>)]) {
    expect(html).toContain('href="/delete-account"');
    expect(html).toContain("Delete my account");
  }
});
