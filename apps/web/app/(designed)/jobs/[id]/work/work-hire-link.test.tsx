import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// G1 walk: "Hired kit" in More points at #hire-items, which sits inside a closed stage fold. It has to open it.
vi.mock("../../../jobs-screens", () => ({ DesignedJob: function DesignedJob() { return null; } }));
import JobWorkPage from "./page";
import { revealHash } from "./work-stages";
import { featureMenu } from "../../../more/feature-menu";

const jobId = "11111111-1111-4111-8111-111111111111";
const hasId = (node: React.ReactNode, id: string): boolean => {
  if (Array.isArray(node)) return node.some(child => hasId(child, id));
  if (!React.isValidElement(node)) return false;
  const props = (node as React.ReactElement<{ id?: string; children?: React.ReactNode }>).props;
  return props.id === id || hasId(props.children, id);
};
beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it.each(["pilot_no_charge", "synthetic_demo"])("the More link's section is in the folded 'More for this job' stage (%s)", async env => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", env);
  const page = await JobWorkPage({ params: Promise.resolve({ id: jobId }) }) as React.ReactElement<{ stages: Record<string, React.ReactNode> }>;
  const href = featureMenu(jobId).flatMap(stage => stage.items).find(item => item.label === "Hired kit")!.href!;
  expect(hasId(page.props.stages.more, href.split("#")[1]!)).toBe(true);
});

it("opens every closed fold around the section and scrolls to it", () => {
  const outer = { open: false, parentElement: null };
  const inner = { open: false, parentElement: { closest: () => outer } };
  const scrollIntoView = vi.fn();
  const target = { parentElement: { closest: () => inner }, scrollIntoView };
  const getElementById = vi.fn((id: string) => id === "hire-items" ? target : null);
  vi.stubGlobal("document", { getElementById });
  revealHash("#hire-items")();
  expect([inner.open, outer.open]).toEqual([true, true]);
  expect(scrollIntoView).toHaveBeenCalledOnce();
});
