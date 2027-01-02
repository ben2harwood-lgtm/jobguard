import React from "react";
import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { V2DataKeeping, keepingSentence } from "./v2-data-keeping";

it("shows a loading state under its heading", () => {
  const html = renderToStaticMarkup(<V2DataKeeping jobId="11111111-1111-4111-8111-111111111111"/>);
  expect(html).toContain("Keeping this job&#x27;s records");
  expect(html).toContain("Loading");
});

it("says how long the job is kept, before and after it ends", () => {
  expect(keepingSentence({ contractForm: "simple", endedOn: null, keepUntil: null }))
    .toBe("This job's records and saved spoken words are kept for 6 years after the job ends.");
  expect(keepingSentence({ contractForm: "deed", endedOn: "2026-12-08", keepUntil: "2038-12-08" }))
    .toBe("This job's work is finished, with its last work record dated 8 December 2026. Its records and saved spoken words are kept until 8 December 2038, 12 years (the contract was signed as a deed) after that date.");
});
