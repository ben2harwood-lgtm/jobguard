import { describe, expect, it } from "vitest";
import { forwardedClientAddressTrusted, parseClientAddress, trustedClientAddress } from "./client-address.js";

const pilot = { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "pilot_no_charge", JOBGUARD_CLIENT_IP_HEADER: "cf-connecting-ip" };

describe("PH-2 client address for sign-in code allowances", () => {
  it("trusts CF-Connecting-IP only on Workers or the pilot stack with the exact setting", () => {
    expect(forwardedClientAddressTrusted({ JOBGUARD_HOSTING: "cloudflare" })).toBe(true);
    expect(forwardedClientAddressTrusted(pilot)).toBe(true);
    for (const env of [{}, { ...pilot, JOBGUARD_CLIENT_IP_HEADER: "x-forwarded-for" }, { ...pilot, JOBGUARD_ENV: "synthetic_demo" },
      { ...pilot, JOBGUARD_LOCAL_V2: "" }, { JOBGUARD_CLIENT_IP_HEADER: "cf-connecting-ip" }]) {
      expect(forwardedClientAddressTrusted(env)).toBe(false);
    }
  });
  it("gives each pilot client its own bucket, and null (the caller's fallback) for anything malformed", () => {
    expect(trustedClientAddress(pilot, "192.0.2.7")).toBe("192.0.2.7");
    expect(trustedClientAddress(pilot, "2001:0DB8:0:0:0:0:0:1")).toBe("2001:db8::1");
    expect(trustedClientAddress({}, "192.0.2.7")).toBeNull();
    for (const bad of [undefined, null, "", "192.0.2.1, 192.0.2.2", "192.0.2.256", "127.1", "[2001:db8::1]", "fe80::1%eth0"]) {
      expect(parseClientAddress(bad)).toBeNull();
    }
  });
});
