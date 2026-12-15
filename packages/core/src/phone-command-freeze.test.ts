// EP-A4b: the phone's command interface is FROZEN at v1 (docs/contracts/phone-command-freeze-v1.md).
// A failure here means a frozen command, reply or offline policy changed. Do not edit the fixture to pass:
// add a v2 beside it and record the change in the freeze contract.
import { describe, expect, it } from "vitest";
import { logSiteExtraV1, offlineUploadResultV1, offlineUploadV1, siteExtraLoggedV1 } from "./index.js";
import { phoneCommandShapes } from "./phone-command-freeze-shapes.js";

// Core has no Node types; load node:fs the way the other core file tests do.
const fileModule = "node:fs";
const { readFileSync } = await import(fileModule) as { readFileSync(path: URL, encoding: "utf8"): string };
const frozen = JSON.parse(readFileSync(new URL("./phone-command-freeze-v1.json", import.meta.url), "utf8")) as { version: string; schemas: Record<string, unknown>; offlinePolicy: unknown };
const live = phoneCommandShapes();
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("EP-A4b phone command freeze v1", () => {
  it("the fixture is the v1 freeze and names every frozen schema", () => {
    expect(frozen.version).toBe("phone-command-freeze.v1");
    expect(Object.keys(live.schemas).sort()).toEqual(Object.keys(frozen.schemas).sort());
  });
  it.each(Object.keys(frozen.schemas))("%s is unchanged", name => expect(live.schemas[name]).toEqual(frozen.schemas[name]));
  it("the offline policy is unchanged", () => expect(live.offlinePolicy).toEqual(frozen.offlinePolicy));
  it("the frozen shapes still accept a known-good command and reply, and refuse an extra field", () => {
    const body = { version: "log-site-extra.v1", commandId: id(1), note: "Extra skirting board on landing", description: "Skirting" };
    expect(logSiteExtraV1.parse(body)).toEqual(body);
    const upload = { version: "offline-upload.v1", commandId: id(1), jobId: id(2), payloadHash: "a".repeat(64), expectedRevision: null, body };
    expect(offlineUploadV1.safeParse(upload).success).toBe(true);
    expect(offlineUploadV1.safeParse({ ...upload, extra: 1 }).success).toBe(false);
    const result = { version: "offline-upload-result.v1", commandId: id(1), state: "acknowledged", code: "RECORDED", realExternalActions: 0 };
    expect(offlineUploadResultV1.safeParse(result).success).toBe(true);
    expect(siteExtraLoggedV1.safeParse({}).success).toBe(false);
  });
});
