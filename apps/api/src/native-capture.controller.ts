import { Body, Controller, Header, Headers, HttpCode, HttpException, Post } from "@nestjs/common";
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { Pool } from "pg";
import { ZodError } from "zod";
import { RequestBindingRefusedError, ResumableEvidenceError } from "@jobguard/db";
import { AuthError } from "./auth/auth-provider.js";
import { NativeCaptureUploadApplication } from "./native-capture-upload.application.js";

/** One append chunk on the wire: the phone's `chunkBytes` (32 KiB). */
export const NATIVE_CAPTURE_CHUNK_BYTES = 32 * 1024;
const canonicalBase64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const sessionOf = (cookie?: string) => cookie?.split(";").map(x => x.trim()).find(x => x.startsWith("jg_session="))?.slice(11);
/** Off unless this exact flag is set, and only in synthetic_demo (the application checks the mode again). */
export const nativeCaptureEnabled = (env: NodeJS.ProcessEnv = process.env) => env.JOBGUARD_ENV === "synthetic_demo" && env.JOBGUARD_NATIVE_CAPTURE_ENABLED === "true";

/** Decodes `append`'s `bytesBase64` into the application's `bytes`. Non-canonical, empty or oversized chunks are INVALID. */
export function decodeNativeCaptureBody(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || (raw as { action?: unknown }).action !== "append") return raw;
  const { bytesBase64, ...rest } = raw as Record<string, unknown>;
  if ("bytes" in rest || typeof bytesBase64 !== "string" || bytesBase64.length === 0 || bytesBase64.length > Math.ceil(NATIVE_CAPTURE_CHUNK_BYTES / 3) * 4
    || !canonicalBase64.test(bytesBase64)) throw new HttpException({ code: "INVALID" }, 400);
  const bytes = Buffer.from(bytesBase64, "base64");
  if (bytes.length === 0 || bytes.length > NATIVE_CAPTURE_CHUNK_BYTES || bytes.toString("base64") !== bytesBase64) throw new HttpException({ code: "INVALID" }, 400);
  return { ...rest, bytes: new Uint8Array(bytes) };
}

const nativeIdentity = { version: { type: "string", enum: ["native-capture-upload.v1"] }, uploadId: { type: "string", format: "uuid" }, jobId: { type: "string", format: "uuid" } };
const nativeIdentityKeys = ["version", "uploadId", "jobId", "action"];
/** One schema per action, each with the fields the application requires (#1285 desktop Codex P2). */
export const NATIVE_CAPTURE_OPENAPI_BODIES = [
  { type: "object", additionalProperties: false, required: [...nativeIdentityKeys, "scopeItemId", "capturedAtMs", "clientSha256", "expiresAtMs", "byteLength", "contentType"], properties: { ...nativeIdentity,
    action: { type: "string", enum: ["begin"] }, scopeItemId: { type: "string", format: "uuid", nullable: true }, capturedAtMs: { type: "integer", minimum: 0 },
    clientSha256: { type: "string", pattern: "^[0-9a-f]{64}$" }, expiresAtMs: { type: "integer", minimum: 0 }, byteLength: { type: "integer", minimum: 1, maximum: 98304 },
    contentType: { type: "string", enum: ["image/png", "image/jpeg", "image/webp", "audio/wav"] } } },
  { type: "object", additionalProperties: false, required: nativeIdentityKeys, properties: { ...nativeIdentity, action: { type: "string", enum: ["status"] } } },
  { type: "object", additionalProperties: false, required: [...nativeIdentityKeys, "offset", "bytesBase64"], properties: { ...nativeIdentity, action: { type: "string", enum: ["append"] },
    offset: { type: "integer", minimum: 0, maximum: 98304 }, bytesBase64: { type: "string", description: "Canonical base64, 1 to 32768 bytes" } } },
  { type: "object", additionalProperties: false, required: [...nativeIdentityKeys, "commandId"], properties: { ...nativeIdentity, action: { type: "string", enum: ["finalize"] }, commandId: { type: "string", format: "uuid" } } },
];

@ApiTags("native-captures")
@Controller("native")
export class NativeCaptureController {
  private readonly application: NativeCaptureUploadApplication;
  constructor(private readonly pool: Pool) { this.application = new NativeCaptureUploadApplication(pool, undefined, nativeCaptureEnabled()); }

  @Post("captures") @HttpCode(200) @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "DARK E-b synthetic resumable evidence for the contractor phone: begin, status, append (base64 chunk of at most 32 KiB) or finalize, under the contractor practice session; job cover is re-checked on every action" })
  @ApiBody({ schema: { oneOf: NATIVE_CAPTURE_OPENAPI_BODIES } })
  @ApiResponse({ status: 200, description: "The step's answer, or { outcome: conflict | rejected | retry }" })
  @ApiResponse({ status: 400, description: "INVALID: malformed request or chunk" })
  @ApiResponse({ status: 401, description: "UNAUTHENTICATED" })
  @ApiResponse({ status: 403, description: "ORIGIN_FORBIDDEN or MODE_FORBIDDEN (route disabled), before any database work" })
  @ApiResponse({ status: 404, description: "NOT_FOUND: the same answer for an unknown upload or job, another company and lost cover" })
  @ApiResponse({ status: 503, description: "UNAVAILABLE: unknown outcome; repeat the same step" })
  async transfer(@Body() raw: unknown, @Headers("cookie") cookie: string | undefined, @Headers("origin") origin: string | undefined) {
    if (!nativeCaptureEnabled()) throw new HttpException({ code: "MODE_FORBIDDEN" }, 403);
    const allowed = (process.env.JOBGUARD_ALLOWED_ORIGINS ?? "http://localhost:3000").split(",").map(value => value.trim());
    if (!origin || origin === "null" || !allowed.includes(origin)) throw new HttpException({ code: "ORIGIN_FORBIDDEN" }, 403);
    const body = decodeNativeCaptureBody(raw);
    try { return await this.application.transferAsContractor(sessionOf(cookie), body); }
    catch (error) {
      if (error instanceof HttpException) throw error;
      if (error instanceof ZodError) throw new HttpException({ code: "INVALID" }, 400);
      // A revoked member whose session row still exists is refused by the request binding: say so, never "repeat" (pre-review P2-2).
      if (error instanceof AuthError || error instanceof RequestBindingRefusedError || (error as { code?: string } | null)?.code === "UNAUTHENTICATED") throw new HttpException({ code: "UNAUTHENTICATED" }, 401);
      if (error instanceof ResumableEvidenceError && error.code === "DISABLED") throw new HttpException({ code: "MODE_FORBIDDEN" }, 403);
      if (error instanceof ResumableEvidenceError && error.code === "NOT_FOUND") throw new HttpException({ code: "NOT_FOUND" }, 404);
      if ((error as { code?: string } | null)?.code === "JOB_NOT_FOUND") throw new HttpException({ code: "NOT_FOUND" }, 404);
      throw new HttpException({ code: "UNAVAILABLE" }, 503);
    }
  }
}
