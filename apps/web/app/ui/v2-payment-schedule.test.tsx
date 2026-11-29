import React from "react";
import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { splitBelongsTo, taskLabel, V2PaymentSchedule } from "./v2-payment-schedule";
it("shows a loading state and the net practice boundary without invoice actions", () => {
  const html = renderToStaticMarkup(<V2PaymentSchedule jobId="11111111-1111-4111-8111-111111111111"/>);
  expect(html).toContain("Payment schedule");
  expect(html).toContain("Every amount here is ex-VAT");
  expect(html).toContain("No invoice is issued or sent");
  expect(html).toContain("nothing is sent or charged");
  expect(html).toContain("Loading payment schedule");
  expect(html).not.toContain("Send invoice");
});

it("names two custom-scope-item tasks apart by their title and quote line", () => {
  const a = taskLabel({ taskKey: "custom-scope-item", title: "Fit the extra socket", scopeDescription: "Extra double socket in the hall" });
  const b = taskLabel({ taskKey: "custom-scope-item", title: "Fit the extra socket", scopeDescription: "Extra double socket in the kitchen" });
  expect(a).not.toBe(b);
  expect(a).toBe("Fit the extra socket — Extra double socket in the hall");
  expect(taskLabel({ taskKey: "tile-splashback", title: "Tile the splashback", scopeDescription: "Tile the splashback" })).toBe("Tile the splashback");
  expect(taskLabel({ taskKey: "tile-splashback" })).toBe("tile-splashback");
});

it("sends a split only for the accepted quote editing began on", () => {
  const a = "a0000000-0000-4000-8000-000000000001", b = "b0000000-0000-4000-8000-000000000002";
  expect(splitBelongsTo(null, a)).toBe(true);
  expect(splitBelongsTo(a, a)).toBe(true);
  // A refresh brought quote B while the split was typed against A: the builder must see B's total first.
  expect(splitBelongsTo(a, b)).toBe(false);
});
