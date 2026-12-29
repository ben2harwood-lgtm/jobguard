import { afterEach, describe, expect, it } from "vitest";
import { quotePreviewCommandV1 } from "./contracts.js";

// CW-47 (pilot landing walk, 22 Dec): the builder's quote editor previews for the saved customer. In the pilot that is
// a real address, so the preview contract must take it there; everywhere else it stays made-up addresses only. The
// repository still refuses a real address unless the database is the marked pilot.
const preview = (recipient: string) => quotePreviewCommandV1.safeParse({ version: "quote-preview-command.v1", recipient, expectedRevision: 1 }).success;
const saved = { env: process.env.JOBGUARD_ENV, local: process.env.JOBGUARD_LOCAL_V2 };
afterEach(() => { process.env.JOBGUARD_ENV = saved.env; process.env.JOBGUARD_LOCAL_V2 = saved.local; });

describe("quote preview recipient", () => {
  it("takes the saved real customer in the pilot", () => {
    process.env.JOBGUARD_ENV = "pilot_no_charge"; process.env.JOBGUARD_LOCAL_V2 = "1";
    expect(preview("mrs.patel@example.com")).toBe(true);
    expect(preview("practice-customer@example.invalid")).toBe(true);
    expect(preview("not an email")).toBe(false);
  });
  it("keeps made-up addresses only outside the pilot", () => {
    process.env.JOBGUARD_ENV = "synthetic_demo"; process.env.JOBGUARD_LOCAL_V2 = "1";
    expect(preview("mrs.patel@example.com")).toBe(false);
    expect(preview("practice-customer@example.invalid")).toBe(true);
    process.env.JOBGUARD_ENV = "pilot_no_charge"; delete process.env.JOBGUARD_LOCAL_V2;
    expect(preview("mrs.patel@example.com")).toBe(false);
  });
});
