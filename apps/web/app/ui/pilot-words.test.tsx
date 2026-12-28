import * as React from "react";
Object.assign(globalThis, { React });
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PilotModeProvider, PracticeOnly } from "./pilot-mode";
import { PILOT_DELIVERY_LINE, PILOT_EMAIL_RULE, PILOT_FOOTER, PILOT_SIGNED_OUT_LINE, PILOT_SIGNED_OUT_TITLE } from "./pilot-words";

// PILOT-WORDS (G1 walk 28 Dec, faults 1 and 2): in the pilot every page says what is true (the builder's own real
// records, an email only on their tap, nothing charged), and never "practice", "fictional" or "nothing sent".
const read = (path: string) => readFileSync(join(process.cwd(), "app", path), "utf8");
const untrue = /practice|fictional|made-up|simulated|nothing (?:real )?(?:is |was )?sent|no real/iu;

describe("PILOT-WORDS", () => {
  it("the shared pilot words say only what is true in the pilot", () => {
    for (const words of [PILOT_FOOTER, PILOT_DELIVERY_LINE, PILOT_EMAIL_RULE, PILOT_SIGNED_OUT_TITLE, PILOT_SIGNED_OUT_LINE]) expect(words).not.toMatch(untrue);
    expect(PILOT_FOOTER).toMatch(/real/u);
    expect(PILOT_FOOTER).not.toMatch(/pilot/iu); // design rule: no word "pilot" on screen
    expect(PILOT_FOOTER).toMatch(/only when you tap Send/u);
    expect(PILOT_FOOTER).toMatch(/nothing is charged/u);
  });

  it("the designed footer shows the shared pilot words in the pilot and the practice words elsewhere", () => {
    const source = read("(designed)/designed-ui.tsx");
    expect(source).toContain("<PracticeOnly pilot={<span data-testid=\"pilot-footer\">{PILOT_FOOTER}</span>}><span>Practice workspace · fictional records · no real messages, invoices or payments sent</span></PracticeOnly>");
    const footer = <PracticeOnly pilot={<span>{PILOT_FOOTER}</span>}><span>Practice workspace</span></PracticeOnly>;
    expect(renderToStaticMarkup(<PilotModeProvider pilot>{footer}</PilotModeProvider>)).toBe(`<span>${PILOT_FOOTER}</span>`);
    expect(renderToStaticMarkup(<PilotModeProvider pilot={false}>{footer}</PilotModeProvider>)).toBe("<span>Practice workspace</span>");
  });

  it("the quote panel's delivery facts give the pilot's own words, not the practice delivery state", () => {
    const source = read("ui/quote-editor.tsx");
    expect(source).toContain("{!pilotModeNow()&&<><p>Provider accepted: no</p><p>Delivered: no</p></>}");
    expect(source).toContain("data-testid=\"quote-delivery\">{pilotModeNow()?PILOT_DELIVERY_LINE:delivery===\"queued\"");
    expect(source).toContain("{pilotModeNow()?\"Record acceptance\":\"Record practice acceptance\"}");
    expect(source).toContain("{pilotModeNow()?\"Supporting evidence: optional; none attached.\":");
  });

  it("review P2s: Sent, Settings, Search, signed-out and Start have pilot words", () => {
    const ui = read("(designed)/designed-ui.tsx"), editor = read("ui/quote-editor.tsx");
    for (const line of [
      "{pilotModeNow() ? \"Sent to your customer\" : \"Practice, not really sent\"}",
      "text={pilotModeNow() ? \"Quotes you send to your customers are listed under Sent.\"",
      "{pilotModeNow() ? \"When you send a quote it appears here.\"",
      "title={pilotModeNow() ? \"Your firm\"",
      "text={pilotModeNow() ? \"Your own real records. Nothing is charged.\"",
      "text={pilotModeNow() ? \"Search your jobs.\"",
      ": signedOutPilot ? <Card title={PILOT_SIGNED_OUT_TITLE}>",
      "useEffect(() => { if (signedOutPilot) window.location.replace(\"/sign-in\"); }, [signedOutPilot]);",
    ]) expect(ui).toContain(line);
    expect(editor.split("{pilotModeNow()?\"Start this job\":\"Start this practice job\"}").length).toBe(3);
  });
});
