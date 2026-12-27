import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Load } from "../designed-ui";

// CW-40e follow-up (Codex P2 on #1595): which sessions get the designed shell and which keep the plain form.
const state = vi.hoisted(() => ({ load: { state: "loading" } as Load }));
vi.mock("../designed-ui", async original => ({ ...await original<typeof import("../designed-ui")>(), useWorkspace: () => [state.load, vi.fn()] }));
import { DesignedFirmDetails } from "./firm-details-screen";
import { FirmDetailsScreen } from "../../firm-details/firm-details";
import { Shell, StateScreen } from "../designed-ui";

beforeEach(() => { vi.stubGlobal("React", React); });
afterEach(() => { state.load = { state: "loading" }; vi.unstubAllGlobals(); });
const tree = () => DesignedFirmDetails() as React.ReactElement<{ children?: React.ReactNode; load?: Load }>;
const form = (node: React.ReactElement<{ children?: React.ReactNode }>) => React.Children.toArray(node.props.children)[0] as React.ReactElement<{ designed?: boolean }>;

describe("firm details for every session that may edit them", () => {
  it("shows the designed form inside the shell for a practice session", () => {
    state.load = { state: "ready", workspace: { session: {}, tenantId: "t", pending: 0, decisions: null } } as unknown as Load;
    const node = tree();
    expect(node.type).toBe(Shell);
    expect(form(node).type).toBe(FirmDetailsScreen);
    expect(form(node).props.designed).toBe(true);
  });
  it.each(["signed-out", "error"] as const)("keeps the plain form when /api/session refuses (%s): a contractor session, or an identity session with no linked practice session", status => {
    state.load = { state: status };
    const node = tree();
    expect(node.type).toBe("main");
    expect(form(node).type).toBe(FirmDetailsScreen);
    expect(form(node).props.designed).toBeUndefined();
  });
  it.each(["loading", "changed"] as const)("shows the shell's own %s state, not a form", status => {
    state.load = { state: status };
    const node = tree();
    expect(node.type).toBe(StateScreen);
    expect(node.props.load).toEqual({ state: status });
  });
});
