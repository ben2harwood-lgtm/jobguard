import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import NewJobPage from "./jobs/new/page";
import { DesignedMore } from "./home-screens";
import { ReviewProposal } from "../ui/review-proposal";
import { RecoveryJourney } from "../ui/recovery-journey";
import type { CaptureWorkspaceResponse } from "@jobguard/api/capture-contracts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/" }));
vi.mock("./designed-ui", async original => ({
  ...await original<typeof import("./designed-ui")>(),
  Screen: ({ children }: { children: (workspace: unknown) => React.ReactNode }) => children({ tenantId: "practice", pending: 0, session: { principal: { displayName: "Builder" }, tenants: [{ id: "practice", name: "Practice firm" }] } }),
  useJobs: () => ({ jobs: [], failed: false }),
}));
afterEach(() => vi.unstubAllGlobals());

function render(element: React.ReactElement) {
  vi.stubGlobal("React", React);
  return renderToStaticMarkup(element);
}

it("the new-job page has no classic link", () => {
  const html = render(<NewJobPage/>);
  expect(html).toContain("Walk the job");
  expect(html).not.toContain('href="/classic"');
});

it("the existing capture review has no classic link", () => {
  // This base has no /jobs/[id]/review route; Work mounts ReviewProposal.
  const result: CaptureWorkspaceResponse = {
    version: 1, environment: "synthetic_demo", jobId: "11111111-1111-4111-8111-111111111111",
    captureId: "22222222-2222-4222-8222-222222222222", proposalId: "33333333-3333-4333-8333-333333333333",
    reviewId: "44444444-4444-4444-8444-444444444444", status: "draft",
    source: { text: "Practice job", kind: "text", version: 1, acquisition: null, audioByteLength: 0 },
    proposal: { title: "Practice job", lines: [], questions: [] }, review: null,
  };
  const html = render(<ReviewProposal result={result} back={() => {}}/>);
  expect(html).toContain("Confirm scope");
  expect(html).not.toContain('href="/classic"');
});

it("recovery starts another capture from Jobs", () => {
  const html = render(<RecoveryJourney jobId="11111111-1111-4111-8111-111111111111"/>);
  expect(html).toContain('href="/jobs">create another fresh capture from Jobs</a>');
  expect(html).not.toContain('href="/classic"');
});

it("the practice views list labels its Jobs destination accurately", () => {
  const html = render(<DesignedMore/>);
  expect(html).toContain('<strong>Jobs</strong>');
  expect(html).toContain('href="/jobs">Open');
  expect(html).not.toContain("The original home screen and guided tour");
  expect(html).not.toContain('href="/classic"');
});
