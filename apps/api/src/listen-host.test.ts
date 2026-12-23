import { describe, expect, it } from "vitest";
import { apiListenHost } from "./listen-host.js";
import { servesOpenApi } from "./bootstrap.js";

const pilot = { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "pilot_no_charge" };
const rehearsal = { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "synthetic_demo" };

describe("apiListenHost", () => {
  it("keeps Nest's default outside V2", () => {
    expect(apiListenHost({})).toBeUndefined();
    expect(apiListenHost({ JOBGUARD_API_HOST: "0.0.0.0" })).toBeUndefined();
  });
  it("keeps the rehearsal stack on loopback, whatever is asked", () => {
    expect(apiListenHost(rehearsal)).toBe("127.0.0.1");
    expect(apiListenHost({ ...rehearsal, JOBGUARD_API_HOST: "127.0.0.1" })).toBe("127.0.0.1");
    expect(() => apiListenHost({ ...rehearsal, JOBGUARD_API_HOST: "0.0.0.0" })).toThrow("API_LISTEN_HOST_REFUSED");
  });
  it("lets only the pilot listen on every interface of its own network", () => {
    expect(apiListenHost(pilot)).toBe("127.0.0.1");
    expect(apiListenHost({ ...pilot, JOBGUARD_API_HOST: "0.0.0.0" })).toBe("0.0.0.0");
    expect(() => apiListenHost({ JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "production", JOBGUARD_API_HOST: "0.0.0.0" })).toThrow("API_LISTEN_HOST_REFUSED");
  });
  it("refuses any other address", () => {
    for (const host of ["::", "10.0.0.5", "api", " 0.0.0.0"]) {
      expect(() => apiListenHost({ ...pilot, JOBGUARD_API_HOST: host })).toThrow("API_LISTEN_HOST_REFUSED");
    }
  });
});

describe("servesOpenApi", () => {
  it("hides the schema page only on the pilot", () => {
    expect(servesOpenApi({ JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "pilot_no_charge" })).toBe(false);
    for (const env of [{}, { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "synthetic_demo" }, { JOBGUARD_ENV: "pilot_no_charge" }]) expect(servesOpenApi(env)).toBe(true);
  });
});
