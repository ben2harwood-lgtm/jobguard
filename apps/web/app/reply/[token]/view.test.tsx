import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ReplyView, shown } from "./view";
it("confirms a free-text answer in the customer's own words", () => {
  expect(shown({ other: "Charcoal grout please" })).toBe("Charcoal grout please");
  expect(shown({ choice: "White grout", other: false })).toBe("White grout");
  expect(shown({ arrangement: "Side gate" })).toBe("Side gate");
});

// H1 OF-04: an expired link may already have been answered, so the page never says nothing was recorded.
it("an expired or cancelled link doesn't claim nothing was recorded", () => {
  // view.tsx relies on the automatic JSX runtime, which this test environment provides as a global.
  Object.assign(globalThis, { React });
  const html = renderToStaticMarkup(<ReplyView token={"A".repeat(43)} view={null} failure="refused"/>);
  expect(html).toContain("This link has expired or was cancelled.");
  expect(html).toContain("If you already answered, your builder has your answer.");
  expect(html).not.toContain("Nothing was recorded");
});
