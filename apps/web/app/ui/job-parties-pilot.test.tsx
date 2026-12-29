import { describe, expect, it } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JobParties } from "./job-parties";
import { ProofStage } from "./proof-stage";
(globalThis as { React?: typeof React }).React = React;

// CW-46 quote area: a pilot builder enters their own real customer, so the practice wording and the fictional
// underway-job import are not shown; rehearsal keeps them word for word.
describe("JobParties pilot wording", () => {
  it("pilot: real-customer wording, no fictional instruction and no practice underway import", () => {
    const html = renderToStaticMarkup(<JobParties jobId="00000000-0000-4000-8000-000000000001" designed pilot/>);
    expect(html).toContain("Enter your customer&#x27;s details. Saving them sends nothing to anyone.");
    expect(html).not.toMatch(/fictional|Bring in the practice job|practice job that/iu);
  });
  it("rehearsal: unchanged", () => {
    const html = renderToStaticMarkup(<JobParties jobId="00000000-0000-4000-8000-000000000001" designed/>);
    expect(html).toContain("Use the supplied fictional details only.");
    expect(html).toContain("Bring in the practice job already under way");
  });
});

describe("ProofStage pilot wording", () => {
  it("pilot: no generated practice image and no fictional instruction; says attaching is not switched on yet", () => {
    const html = renderToStaticMarkup(<ProofStage jobId="00000000-0000-4000-8000-000000000001" designed pilot/>);
    expect(html).toContain("Attaching photos and certificates isn&#x27;t switched on in the pilot yet.");
    expect(html).not.toMatch(/generated practice image|fictional|Practice proof|Practice example/iu);
  });
  it("rehearsal: unchanged", () => {
    const html = renderToStaticMarkup(<ProofStage jobId="00000000-0000-4000-8000-000000000001" designed/>);
    expect(html).toContain("Attach generated practice image");
    expect(html).toContain("Use the supplied fictional image.");
  });
});
