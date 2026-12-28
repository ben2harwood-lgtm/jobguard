import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PilotModeProvider } from "./pilot-mode";
import { CustomerMessages } from "./job-sources";
import { V2HireItems } from "./v2-hire-items";
import { ASKING_OFF, V2FactReplies } from "./v2-fact-replies";
import { V2CalendarFeed } from "./v2-calendar-feed";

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

it("CW-46: in the pilot, hire items and replies use the builder's own words, never practice or fictional ones", () => {
  const pilot = renderToStaticMarkup(<PilotModeProvider pilot><V2HireItems jobId={job}/><V2FactReplies jobId={job} pilot/></PilotModeProvider>);
  expect(pilot).toContain("Hire supplier");
  expect(pilot).toContain("Only you see these");
  // v2/main's run area (e0bb80739) words the pilot replies panel; the work page passes pilot to it.
  expect(pilot).toContain(ASKING_OFF.replace("'", "&#x27;"));
  expect(pilot).not.toMatch(/practice|sandbox|synthetic|fictional|catcher/iu);
  const practice = renderToStaticMarkup(<PilotModeProvider pilot={false}><V2HireItems jobId={job}/><V2FactReplies jobId={job}/></PilotModeProvider>);
  expect(practice).toContain("Fictional hire supplier");
  expect(practice).toContain("Practice sandbox: fictional contacts only.");
});

it("CW-46: in the pilot, the calendar link panel has no practice line and says plainly the links are off", () => {
  const pilot = renderToStaticMarkup(<PilotModeProvider pilot><V2CalendarFeed jobId={job}/></PilotModeProvider>);
  expect(pilot).toContain("Calendar links aren&#x27;t switched on yet.");
  expect(pilot).not.toContain("Make calendar link");
  expect(pilot).not.toMatch(/practice|sandbox|synthetic|fictional/iu);
  const practice = renderToStaticMarkup(<PilotModeProvider pilot={false}><V2CalendarFeed jobId={job}/></PilotModeProvider>);
  expect(practice).toContain("Practice sandbox — synthetic data; nothing is sent or charged. Builder only.");
});
