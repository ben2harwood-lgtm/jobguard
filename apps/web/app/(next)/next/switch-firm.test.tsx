import * as React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsPanel, type Workspace } from "../../(designed)/designed-ui";

type Node = React.ReactElement<{ children?: React.ReactNode; onClick?: () => void; "aria-pressed"?: boolean }>;
const buttons = (node: React.ReactNode): Node[] => React.Children.toArray(node).flatMap(child => !React.isValidElement(child) ? []
  : [...(child.type === "button" ? [child as Node] : []), ...buttons((child as Node).props.children)]);
const workspace = { session: { principal: { displayName: "Sam" }, tenants: [{ id: "firm-one", name: "Bramble" }, { id: "firm-two", name: "Thistle" }] },
  tenantId: "firm-one", pending: 0, decisions: null } as unknown as Workspace;

afterEach(() => vi.unstubAllGlobals());

// The panel has no state of its own, so it is called directly and its second button pressed. A browser switch between
// two real firms is not covered: the local fixture has no person with two firms.
describe("DB-C1b switching firm from the new Your firm screen", () => {
  it("stores the second firm and reloads the address the builder is on", () => {
    const setItem = vi.fn(), location = { pathname: "/next/firm", reload: vi.fn(), assign: vi.fn() };
    vi.stubGlobal("React", React);
    vi.stubGlobal("localStorage", { setItem });
    vi.stubGlobal("window", { location });
    const [first, second] = buttons(SettingsPanel({ workspace, close: vi.fn() }));
    expect(first!.props["aria-pressed"]).toBe(true);
    expect(second!.props["aria-pressed"]).toBe(false);
    second!.props.onClick!();
    expect(setItem).toHaveBeenCalledWith("jobguard-designed-workspace", "firm-two");
    expect(location.reload).toHaveBeenCalledOnce();
    expect(location.assign).not.toHaveBeenCalled();
    expect(location.pathname).toBe("/next/firm");
  });
});
