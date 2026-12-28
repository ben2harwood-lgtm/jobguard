import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it } from "vitest";
import { PilotModeProvider } from "./pilot-mode";
import { V2PaymentSchedule } from "./v2-payment-schedule";
import { PILOT_EXTRAS_NOTE } from "./job-variations";

(globalThis as { React?: typeof React }).React = React;
const job = "11111111-1111-4111-8111-111111111111";
afterEach(() => { renderToStaticMarkup(<PilotModeProvider pilot={false}>{null}</PilotModeProvider>); });

it("CW-46 pilot wording: the payment schedule drops the practice-sandbox line in the pilot only", () => {
  expect(renderToStaticMarkup(<V2PaymentSchedule jobId={job}/>)).toContain("Practice sandbox");
  const pilot = renderToStaticMarkup(<PilotModeProvider pilot><V2PaymentSchedule jobId={job}/></PilotModeProvider>);
  expect(pilot).not.toMatch(/practice|synthetic|sandbox/iu);
  expect(pilot).toContain("No invoice is issued or sent");
});

it("CW-46 pilot wording: the extras note tells a real builder how customer agreement shows, with no practice words", () => {
  expect(PILOT_EXTRAS_NOTE).toContain("through the link you sent");
  expect(PILOT_EXTRAS_NOTE).not.toMatch(/practice|synthetic|made-up|authenticated/iu);
});
