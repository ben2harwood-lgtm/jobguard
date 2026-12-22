import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PilotModeProvider } from "./pilot-mode";
import { CustomerMessages } from "./job-sources";

(globalThis as { React?: typeof React }).React = React;
const job = "00000000-0000-4000-8000-000000000002";

it("CW-46: the pilot's customer messages panel says it isn't switched on, with no made-up customer form", () => {
  const pilot = renderToStaticMarkup(<PilotModeProvider pilot><CustomerMessages jobId={job}/></PilotModeProvider>);
  expect(pilot).toContain('data-testid="customer-messages-pilot"');
  expect(pilot).toContain("switched on in the pilot yet");
  expect(pilot).not.toMatch(/made-up|practice|sandbox|<textarea|<input/iu);
  const practice = renderToStaticMarkup(<PilotModeProvider pilot={false}><CustomerMessages jobId={job}/></PilotModeProvider>);
  expect(practice).toContain("Made-up customer name");
  expect(practice).toContain('data-testid="customer-messages"');
});
