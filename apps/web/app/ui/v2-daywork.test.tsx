import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DraftLock, dayworkPounds, dayworkSheetFromDraft } from "./v2-daywork";

describe("V2 daywork card", () => {
  it("turns typed pounds into pence and drops empty rows", () => {
    expect(dayworkSheetFromDraft({ workDate: "2026-12-07", note: " ",
      labour: [{ who: "Fictional joiner", hours: "7.5", rate: "32.50" }, { who: "", hours: "", rate: "" }],
      materials: [{ description: "Fictional timber", quantity: "3", unit: "length", price: "12.34" }] })).toEqual({ sheet: {
      workDate: "2026-12-07", labour: [{ who: "Fictional joiner", hours: "7.5", ratePence: 3250 }],
      materials: [{ description: "Fictional timber", quantity: "3", unit: "length", unitPricePence: 1234 }] } });
  });
  it("says what to fix", () => {
    expect(dayworkSheetFromDraft({ workDate: "2026-12-07", note: "", labour: [{ who: "", hours: "", rate: "" }], materials: [] }))
      .toEqual({ problem: "Add at least one line of hours or materials." });
    expect(dayworkSheetFromDraft({ workDate: "2026-12-07", note: "", labour: [{ who: "x", hours: "1", rate: "32.5.0" }], materials: [] }))
      .toEqual({ problem: "Enter prices in pounds, like 32.50." });
  });
  it("shows pounds exactly", () => {
    expect([dayworkPounds(0), dayworkPounds(5), dayworkPounds(29077), dayworkPounds(123456789)]).toEqual(["£0.00", "£0.05", "£290.77", "£1,234,567.89"]);
  });
  // Desktop Codex P2: inputs, add-row buttons and Cancel can't change the draft while a save is in flight.
  it("locks every draft control while saving and frees them after", () => {
    const form = (busy: boolean) => renderToStaticMarkup(<DraftLock busy={busy}><input value="7.5" readOnly/><button type="button">Add hours</button>
      <button type="button">Cancel</button></DraftLock>);
    expect(form(true)).toMatch(/^<fieldset disabled=""/u);
    expect(form(false)).not.toContain("disabled");
  });
});
