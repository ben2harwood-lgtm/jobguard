import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

// CW-47: after a real pilot send the quote panel must not offer the practice delivery tools or practice wording.
const source = readFileSync(join(process.cwd(), "app/ui/quote-editor.tsx"), "utf8");

it("CW-47: the fake receipt and the pretend sending problems are never shown in the pilot", () => {
  expect(source).toContain('{!pilotModeNow()&&delivery==="outcome_unknown"&&<button onClick={()=>void advance("reconcile")}>Reconcile fake receipt</button>}');
  expect(source).toContain('{!pilotModeNow()&&!["not_issued","previewed"].includes(delivery)&&<fieldset><legend>Practice only: pretend sending problems</legend>');
  expect(source.match(/Reconcile fake receipt|pretend sending problems/gu)).toHaveLength(2);
});

it("CW-47: in the pilot the acceptance line says how the customer accepted, without practice words", () => {
  expect(source).toContain('(pilotModeNow()?"Accepted by your customer through the link you sent":"Customer authenticated through the practice customer link")');
  expect(source).toContain('(pilotModeNow()?"Recorded by you":"Builder-recorded practice acceptance — not an authenticated customer signature")');
});
