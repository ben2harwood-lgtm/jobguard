import * as React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FinishWalk } from "./finish-walk";
import { FinalCheckReveal } from "../../../../ui/final-check-reveal";

// Codex outside review BA5 P2: the Finish walk passes its pilot setting on to the Final Check step, so the pilot's
// step never falls back to the practice default. The job's state is a locked account, so the Final Check step is open.
const state = vi.hoisted(() => ({ calls: 0 }));
vi.mock("react", async original => {
  const actual = await original<typeof React>();
  return { ...actual, useEffect: () => undefined, useCallback: (fn: unknown) => fn,
    useState: (initial: unknown) => [state.calls++ === 0 ? { finished: true, locked: true, closed: false } : initial, () => undefined] };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));


type El = React.ReactElement<Record<string, unknown>>;
const kids = (node: React.ReactNode): El[] => Array.isArray(node) ? node.flatMap(kids)
  : React.isValidElement<Record<string, unknown>>(node) ? [node, ...kids(node.props.children as React.ReactNode)] : [];
const checkStep = (practice?: boolean) => {
  state.calls = 0;
  const walk = FinishWalk({ jobId: "00000000-0000-4000-8000-0000000000aa", ...(practice === undefined ? {} : { practice }) }) as El;
  expect(walk.props.current).toBe("check");
  return kids((walk.props.body as (id: string) => React.ReactNode)("check")).find(node => node.type === FinalCheckReveal)!;
};
afterEach(() => vi.unstubAllGlobals());

describe("BA5: the Finish walk's Final Check step", () => {
  it("passes the pilot setting on, and keeps the practice default elsewhere", () => {
    vi.stubGlobal("React", React);
    expect(checkStep(false).props.practice).toBe(false);
    expect(checkStep(true).props.practice).toBe(true);
    expect(checkStep().props.practice).toBe(true);
  });
});
