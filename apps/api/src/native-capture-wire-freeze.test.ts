// EP-A4b: the server accepts exactly the phone evidence requests frozen in apps/mobile/src/phone-wire-freeze-v1.json
// (docs/contracts/phone-command-freeze-v1.md). A server-side change that would break phones fails here.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { nativeCaptureRequestV1 } from "./native-capture-upload.application.js";

const frozen = JSON.parse(readFileSync(new URL("../../mobile/src/phone-wire-freeze-v1.json", import.meta.url), "utf8")) as { version: string; captureRequests: Array<Record<string, unknown>> };
// The fixture names the begin digest instead of holding the hex (see the phone test); the phone sends sha256 of bytes 1, 2, 3.
const wire = (r: Record<string, unknown>) => Array.isArray(r.bytes) ? { ...r, bytes: Uint8Array.from(r.bytes as number[]) }
  : r.clientSha256 === "sha256(bytes)" ? { ...r, clientSha256: createHash("sha256").update(Uint8Array.of(1, 2, 3)).digest("hex") } : r;

describe("EP-A4b phone evidence wire, server side", () => {
  it("is the v1 freeze and covers every action", () => {
    expect(frozen.version).toBe("phone-wire-freeze.v1");
    expect(frozen.captureRequests.map(r => r.action)).toEqual(["begin", "status", "append", "finalize"]);
  });
  it.each(["begin", "status", "append", "finalize"])("the server request schema accepts the frozen %s request", action => {
    const request = frozen.captureRequests.find(r => r.action === action)!;
    expect(nativeCaptureRequestV1.safeParse(wire(request)).success).toBe(true);
    // Strict: a field the phone never sends is refused.
    expect(nativeCaptureRequestV1.safeParse({ ...wire(request), tenantId: "x" }).success).toBe(false);
  });
});
