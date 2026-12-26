import * as React from "react";
Object.assign(globalThis, { React });
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PilotModeProvider, PracticeOnly, pilotModeNow } from "./pilot-mode";
import { PilotQuoteSend } from "./pilot-quote-send";

describe("CW-47 pilot mode on screens", () => {
  it("keeps practice-only controls and wording everywhere but the pilot, and shows no Send screen there", () => {
    const html = renderToStaticMarkup(<PilotModeProvider pilot={false}><PracticeOnly pilot={<b>Pilot quote</b>}><i>Simulate sending this quote</i></PracticeOnly><PilotQuoteSend jobId="j"/></PilotModeProvider>);
    expect(html).toBe("<i>Simulate sending this quote</i>");
    expect(pilotModeNow()).toBe(false);
  });
  it("swaps them for the pilot's own in the pilot", () => {
    const html = renderToStaticMarkup(<PilotModeProvider pilot><PracticeOnly pilot={<b>Pilot quote</b>}><i>Simulate sending this quote</i></PracticeOnly></PilotModeProvider>);
    expect(html).toBe("<b>Pilot quote</b>");
    expect(pilotModeNow()).toBe(true);
  });
});
