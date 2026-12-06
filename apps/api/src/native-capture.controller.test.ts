// E-b (plan #1271 G1/G3): the dark contractor-phone evidence route. No socket or PostgreSQL: the application is spied.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { RequestBindingRefusedError, ResumableEvidenceError } from "@jobguard/db";
import { NATIVE_CAPTURE_CHUNK_BYTES, NATIVE_CAPTURE_OPENAPI_BODIES, NativeCaptureController, decodeNativeCaptureBody, nativeCaptureEnabled } from "./native-capture.controller.js";
import { NativeCaptureUploadApplication, parseNativeCaptureRequest } from "./native-capture-upload.application.js";

const origin = "https://app.fictional.invalid";
const id = () => crypto.randomUUID();
const on = () => { vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); vi.stubEnv("JOBGUARD_NATIVE_CAPTURE_ENABLED", "true"); vi.stubEnv("JOBGUARD_ALLOWED_ORIGINS", origin); };
const append = (bytesBase64: unknown) => ({ version: "native-capture-upload.v1", uploadId: id(), jobId: id(), action: "append", offset: 0, bytesBase64 });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("E-b native capture route", () => {
  it("is off unless synthetic_demo and the exact flag are both set, and refuses before any database work", async () => {
    for (const [env, flag] of [["synthetic_demo", undefined], ["synthetic_demo", "1"], ["pilot_no_charge", "true"], ["production", "true"]] as const) {
      vi.stubEnv("JOBGUARD_ENV", env); if (flag === undefined) vi.stubEnv("JOBGUARD_NATIVE_CAPTURE_ENABLED", ""); else vi.stubEnv("JOBGUARD_NATIVE_CAPTURE_ENABLED", flag);
      expect(nativeCaptureEnabled(), `${env}/${flag}`).toBe(false);
      const pool = new Pool(), connect = vi.spyOn(pool, "connect"), query = vi.spyOn(pool, "query"), run = vi.spyOn(NativeCaptureUploadApplication.prototype, "transferAsContractor");
      await expect(new NativeCaptureController(pool).transfer(append("AAAA"), `jg_session=${id()}`, origin)).rejects.toMatchObject({ status: 403, response: { code: "MODE_FORBIDDEN" } });
      expect(run).not.toHaveBeenCalled(); expect(connect).not.toHaveBeenCalled(); expect(query).not.toHaveBeenCalled(); await pool.end();
    }
  });

  it.each([undefined, "null", "https://foreign.invalid"])("refuses Origin %s before the application, with no-store", async bad => {
    on(); const pool = new Pool(), run = vi.spyOn(NativeCaptureUploadApplication.prototype, "transferAsContractor");
    await expect(new NativeCaptureController(pool).transfer(append("AAAA"), `jg_session=${id()}`, bad)).rejects.toMatchObject({ status: 403, response: { code: "ORIGIN_FORBIDDEN" } });
    expect(run).not.toHaveBeenCalled();
    expect(Reflect.getMetadata("__headers__", NativeCaptureController.prototype.transfer)).toEqual(expect.arrayContaining([{ name: "Cache-Control", value: "no-store" }]));
    await pool.end();
  });

  it("decodes an append chunk to bytes and round-trips it unchanged; other actions pass through", () => {
    const chunk = new Uint8Array(NATIVE_CAPTURE_CHUNK_BYTES).map((_, i) => i % 251);
    const decoded = decodeNativeCaptureBody(append(Buffer.from(chunk).toString("base64"))) as { bytes: Uint8Array; bytesBase64?: string };
    expect(decoded.bytes).toEqual(chunk); expect("bytesBase64" in decoded).toBe(false);
    const status = { version: "native-capture-upload.v1", uploadId: id(), jobId: id(), action: "status" };
    expect(decodeNativeCaptureBody(status)).toBe(status);
  });

  it.each([
    ["empty", ""], ["oversized", Buffer.alloc(NATIVE_CAPTURE_CHUNK_BYTES + 1).toString("base64")], ["non-canonical padding", "AB=="], ["no padding", "AAA"],
    ["url-safe alphabet", "-_-_"], ["whitespace", "AAAA AAAA"], ["not a string", 12],
  ])("refuses a %s chunk as INVALID", (_why, value) => {
    expect(() => decodeNativeCaptureBody(append(value))).toThrow(expect.objectContaining({ status: 400, response: { code: "INVALID" } }));
  });
  it("refuses an append that smuggles raw bytes beside or instead of bytesBase64", () => {
    expect(() => decodeNativeCaptureBody({ ...append("AAAA"), bytes: [0] })).toThrow(expect.objectContaining({ status: 400 }));
    const { bytesBase64: _drop, ...noBase64 } = append("AAAA");
    expect(() => decodeNativeCaptureBody({ ...noBase64, bytes: [0] })).toThrow(expect.objectContaining({ status: 400 }));
  });

  it("hands the session and decoded body to the contractor path and maps refusals to one status each", async () => {
    on(); const pool = new Pool(), controller = new NativeCaptureController(pool), session = id();
    const run = vi.spyOn(NativeCaptureUploadApplication.prototype, "transferAsContractor").mockResolvedValue({ nextOffset: 3 } as never);
    await expect(controller.transfer(append("AAAA"), `other=1; jg_session=${session}`, origin)).resolves.toEqual({ nextOffset: 3 });
    expect(run).toHaveBeenCalledWith(session, expect.objectContaining({ action: "append", bytes: new Uint8Array([0, 0, 0]) }));
    for (const [error, status, code] of [
      [new ResumableEvidenceError("NOT_FOUND"), 404, "NOT_FOUND"], [new ResumableEvidenceError("DISABLED"), 403, "MODE_FORBIDDEN"],
      [{ code: "UNAUTHENTICATED" }, 401, "UNAUTHENTICATED"], [new RequestBindingRefusedError(), 401, "UNAUTHENTICATED"], [new Error("PostgreSQL detail"), 503, "UNAVAILABLE"],
    ] as const) {
      run.mockRejectedValueOnce(error);
      await expect(controller.transfer(append("AAAA"), `jg_session=${session}`, origin)).rejects.toMatchObject({ status, response: { code } });
    }
    await pool.end();
  });

  it("the contractor path refuses a missing or malformed session before any database work", async () => {
    on(); const pool = new Pool(), connect = vi.spyOn(pool, "connect"), query = vi.spyOn(pool, "query");
    const app = new NativeCaptureUploadApplication(pool, undefined, true);
    for (const session of [undefined, "", "not-a-uuid"]) await expect(app.transferAsContractor(session, { version: "native-capture-upload.v1", uploadId: id(), jobId: id(), action: "status" })).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(connect).not.toHaveBeenCalled(); expect(query).not.toHaveBeenCalled(); await pool.end();
  });
  it("the contractor path asks for contractor jobs only; the identity path keeps small-builder jobs", async () => {
    on(); const pool = new Pool(), app = new NativeCaptureUploadApplication(pool, undefined, true), session = id(), m = { tenantId: id(), membershipId: id(), identityUserId: id() };
    const { ContractorRepository } = await import("@jobguard/db");
    vi.spyOn(ContractorRepository.prototype, "resolveSession").mockResolvedValue(m as never);
    const db = await import("@jobguard/db");
    vi.spyOn(db, "contractorSessionContext").mockResolvedValue({ tenantId: m.tenantId } as never);
    const run = vi.spyOn(app as never as { run: (...a: unknown[]) => Promise<unknown> }, "run").mockResolvedValue({});
    await app.transferAsContractor(session, { version: "native-capture-upload.v1", uploadId: id(), jobId: id(), action: "status" });
    expect(run).toHaveBeenCalledWith({ tenantId: m.tenantId }, { membershipId: m.membershipId, identityUserId: m.identityUserId }, expect.objectContaining({ action: "status" }), true);
    await pool.end();
  });
  it("each published body schema lists exactly the fields the application requires, and its minimal example parses", () => {
    const sample: Record<string, unknown> = { version: "native-capture-upload.v1", uploadId: id(), jobId: id(), scopeItemId: null, capturedAtMs: 1, clientSha256: "0".repeat(64),
      expiresAtMs: 2, byteLength: 3, contentType: "audio/wav", offset: 0, bytesBase64: "AAAA", commandId: id() };
    expect(NATIVE_CAPTURE_OPENAPI_BODIES.map(b => b.properties.action.enum[0])).toEqual(["begin", "status", "append", "finalize"]);
    for (const body of NATIVE_CAPTURE_OPENAPI_BODIES) {
      const action = body.properties.action.enum[0]!, minimal = Object.fromEntries(body.required.map(k => [k, k === "action" ? action : sample[k]]));
      expect(Object.keys(body.properties).sort(), action).toEqual([...body.required].sort());
      expect(() => parseNativeCaptureRequest(decodeNativeCaptureBody(minimal)), action).not.toThrow();
      for (const key of body.required.filter(k => k !== "action")) {
        const { [key]: _drop, ...missing } = minimal;
        expect(() => parseNativeCaptureRequest(decodeNativeCaptureBody(missing)), `${action} without ${key}`).toThrow();
      }
    }
  });
});
