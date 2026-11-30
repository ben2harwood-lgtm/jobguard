import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { QuoteEditor } from "./quote-editor";

// V2-SQ-E: off local V2 the saved quote drops sections, so the editor must not offer the "Show as" switch.
const hooks = vi.hoisted(() => ({ at: new Map<number, unknown>(), cursor: 0 }));
vi.mock("react", async original => ({
 ...await original<typeof React>(),
 useState: (initial: unknown) => { const i = hooks.cursor++; return [hooks.at.has(i) ? hooks.at.get(i) : typeof initial === "function" ? initial() : initial, vi.fn()]; },
 useRef: (current: unknown) => ({ current }),
 useCallback: (fn: unknown) => fn,
 useMemo: (fn: () => unknown) => fn(),
 useEffect: () => undefined,
}));
afterEach(() => { hooks.at.clear(); hooks.cursor = 0; vi.unstubAllGlobals(); });
const jobId = "11111111-1111-4111-8111-111111111112";
const source = [{ id: "line", scopeItemId: "11111111-1111-4111-8111-111111111113", description: "Fictional bathroom tiling", quantity: "1", unit: "item", rate: 10000, origin: "human" as const, status: "accepted" as const, reason: "", category: "", room: "Bathroom" }];
const ROOM_LAYOUT = 25; // the 26th useState: the workspace's roomLayout flag
function html(roomLayout: boolean) {
 vi.stubGlobal("React", React);
 hooks.cursor = 0; hooks.at.set(ROOM_LAYOUT, roomLayout);
 return renderToStaticMarkup(<QuoteEditor jobId={jobId} source={source as never} questions={[]} back={() => undefined}/>);
}
it("shows no room switch or room sections when the workspace has no room layout", () => {
 const off = html(false);
 expect(off).toContain("Fictional bathroom tiling");
 expect(off).not.toContain("Show as");
 expect(off).not.toContain("quote-editor-room");
});
it("shows the room switch on local V2", () => {
 const on = html(true);
 expect(on).toContain('aria-label="Show Bathroom as"');
 expect(on).toContain('aria-label="Price Bathroom"');
});
const ROOM_MODES = 28; // the 29th useState: roomModes, set this session
it("#1132 review: a one-total room whose wording says a price is held back from preview, with the reason", () => {
 const priced = [{ ...source[0]!, description: "move two sockets ninety pounds" }];
 const render = (modes: Record<string, string>, rows = priced) => { vi.stubGlobal("React", React); hooks.cursor = 0; hooks.at.set(ROOM_LAYOUT, true); hooks.at.set(ROOM_MODES, modes);
  return renderToStaticMarkup(<QuoteEditor jobId={jobId} source={rows as never} questions={[]} back={() => undefined}/>); };
 const held = render({ Bathroom: "room_total" });
 expect(held).toContain('data-testid="room-price-wording"');
 expect(held).toContain("Bathroom is shown as one total, but “move two sockets ninety pounds” says a price.");
 expect(held).toContain("Reword “move two sockets ninety pounds”</button>");
 expect(render({ Bathroom: "itemised" })).not.toContain("room-price-wording");
 expect(render({ Bathroom: "room_total" }, [{ ...source[0]!, description: "Move two sockets" }])).not.toContain("room-price-wording");
 // Third desktop review P2-6: a unit that states a rate is named, and the fix is the unit (no reword button for the words).
 const unit = render({ Bathroom: "room_total" }, [{ ...source[0]!, description: "Labour", unit: "day (£180/day)" }]);
 expect(unit).toContain("Bathroom is shown as one total, but the unit “day (£180/day)” for “Labour” says a price. Change the unit, or show Bathroom item by item.");
 expect(unit).not.toContain("Reword “Labour”");
});
const SAVED = 27; // the 28th useState: the saved revision's layout
it("fourth desktop review P1-4: a revision saved without rooms reopens flat on V2, with no unsaved layout, until the builder lays it out by room", () => {
 const render = (modes: Record<string, string> = {}) => { vi.stubGlobal("React", React); hooks.cursor = 0; hooks.at.set(ROOM_LAYOUT, true);
  hooks.at.set(SAVED, { roomOf: {}, modes: {}, flat: true }); hooks.at.set(ROOM_MODES, modes);
  return renderToStaticMarkup(<QuoteEditor jobId={jobId} source={source as never} questions={[]} back={() => undefined}/>); };
 const flat = render();
 expect(flat).toContain('data-testid="quote-flat-kept"');
 expect(flat).toContain("Lay out by room</button>");
 expect(flat).not.toContain('aria-label="Show Bathroom as"');
 expect(flat).not.toContain("to keep the room layout before previewing");
 const chosen = render({ Bathroom: "itemised" });
 expect(chosen).not.toContain("quote-flat-kept");
 expect(chosen).toContain('aria-label="Show Bathroom as"');
 expect(chosen).toContain("to keep the room layout before previewing");
});
