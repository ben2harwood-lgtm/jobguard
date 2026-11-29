import * as React from "react";
import { afterEach, expect, it, vi } from "vitest";

// Desktop P1 on e3036c11: typing a rate one key at a time keeps what was typed while the field has focus.
const state = vi.hoisted(() => ({ slot: undefined as unknown, set(value: unknown) {
  state.slot = typeof value === "function" ? (value as (old: unknown) => unknown)(state.slot) : value; } }));
vi.mock("react", async original => {
  const actual = await original<typeof import("react")>();
  return { ...actual, useState: (initial: unknown) => { if (state.slot === undefined) state.slot = initial; return [state.slot, state.set]; } };
});
vi.stubGlobal("React", React);
const { RateInput } = await import("./quote-editor");
afterEach(() => { state.slot = undefined; });

type Input = React.ReactElement<{ value: string; onFocus(): void; onBlur(): void; onChange(event: { target: { value: string } }): void;
  "aria-invalid"?: boolean }>;
function field(shown: string, onPence: (pence: number | null) => void) {
  const tree = RateInput({ "aria-label": "Unit rate Parking permit", value: shown, onPence }) as React.ReactElement<{ children: React.ReactNode[] }>;
  const [input, note] = React.Children.toArray(tree.props.children) as [Input, React.ReactElement | undefined];
  return { input, note };
}

it("keeps 4 then 45 as typed while focused, and formats on blur", () => {
  const prices: (number | null)[] = [];
  let shown = "";
  const record = (pence: number | null) => { prices.push(pence); shown = pence === null ? "" : `${Math.floor(pence / 100)}.${String(pence % 100).padStart(2, "0")}`; };
  field(shown, record).input.props.onFocus();
  for (const typed of ["4", "45", "45.", "45.0", "45.00"]) {
    const { input } = field(shown, record);
    expect(input.props.value).toBe(typed.slice(0, -1) || "");
    input.props.onChange({ target: { value: typed } });
  }
  expect(prices).toEqual([400, 4500, 4500, 4500, 4500]);
  expect(field(shown, record).input.props.value).toBe("45.00");
  field(shown, record).input.props.onBlur();
  expect(field(shown, record).input.props.value).toBe("45.00");
  expect(field(shown, record).note).toBeUndefined();
});

it("keeps text that isn't a price visible and marked after blur, with no price", () => {
  const prices: (number | null)[] = [];
  field("", pence => prices.push(pence)).input.props.onFocus();
  field("", pence => prices.push(pence)).input.props.onChange({ target: { value: "4.005" } });
  field("", pence => prices.push(pence)).input.props.onBlur();
  const { input, note } = field("", pence => prices.push(pence));
  expect(prices).toEqual([null]);
  expect(input.props.value).toBe("4.005");
  expect(input.props["aria-invalid"]).toBe(true);
  expect(note).toBeDefined();
});
