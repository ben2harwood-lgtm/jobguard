import { afterEach, describe, expect, it } from "vitest";
import { assertV2Recipient, v2PilotCustomerAction } from "./v2-local-catcher.js";

const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; });
const pilot = () => Object.assign(process.env, { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "pilot_no_charge" });
const rehearsal = () => Object.assign(process.env, { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "synthetic_demo" });
const link = { adapter: "brevo_customer_link", actionType: "customer_portal.signin.send", policyVersion: "customer-link.pilot.v1" };
const quoteRecord = { adapter: "fake_quote_delivery", actionType: "quote.send", policyVersion: "quote-send.v1" };

describe("CW-47: which sends may name a pilot builder's real customer", () => {
  it("admits only the quote's own send record and the one real customer link, and only in the V2 pilot", () => {
    pilot();
    expect(v2PilotCustomerAction(link)).toBe(true);
    expect(v2PilotCustomerAction(quoteRecord)).toBe(true);
    for (const other of [{ ...link, policyVersion: "customer-signin.synthetic.v1" }, { ...link, adapter: "fake_email" },
      { adapter: "fake_email", actionType: "friday_update.send", policyVersion: "x" }, { adapter: "fake_sms", actionType: "crew.day_list.send", policyVersion: "x" },
      { ...quoteRecord, actionType: "customer_invoice.send" }]) expect(v2PilotCustomerAction(other)).toBe(false);
  });

  it("keeps rehearsal and every other environment on the catcher list", () => {
    for (const set of [rehearsal, () => Object.assign(process.env, { JOBGUARD_LOCAL_V2: undefined, JOBGUARD_ENV: "pilot_no_charge" }),
      () => Object.assign(process.env, { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "production" })]) {
      process.env = { ...saved }; set();
      expect(v2PilotCustomerAction(link)).toBe(false);
      expect(v2PilotCustomerAction(quoteRecord)).toBe(false);
    }
    rehearsal();
    expect(() => assertV2Recipient("sam@example.com")).toThrow("V2_RECIPIENT_BLOCKED");
    expect(() => assertV2Recipient("customer@jobguard-v2.invalid")).not.toThrow();
  });

  it("still blocks a real address on any other send in the pilot", () => {
    pilot();
    expect(() => assertV2Recipient("sam@example.com")).toThrow("V2_RECIPIENT_BLOCKED");
  });
});
