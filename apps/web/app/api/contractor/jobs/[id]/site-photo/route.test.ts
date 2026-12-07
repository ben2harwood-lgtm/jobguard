import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SiteExtraError, siteExtraHttpStatus } from "@jobguard/core";
const { attachPracticePhoto, workspace } = vi.hoisted(() => { const attachPracticePhoto = vi.fn(); return { attachPracticePhoto, workspace: vi.fn(async () => ({ siteExtras: { attachPracticePhoto } })) }; });
vi.mock("server-only", () => ({}));
vi.mock("../../../../../lib/workspace-server", () => ({ workspaceApplication: workspace }));
import { POST } from "./route";
const jobId = "00000000-0000-4000-8000-000000000001";
const raw = { version: "site-photo-request.v1", jobId, description: "Fictional extra", note: "Fictional note" };
const reply = { version: "site-photo.v1", environment: "synthetic_demo", realExternalActions: 0, photoEvidenceId: crypto.randomUUID(), photoSha256: "a".repeat(64), shownContentSha256: "b".repeat(64) };
const post = (body: string, origin: string | null = "https://app.fictional.invalid") => POST(new Request(`https://app.fictional.invalid/api/contractor/jobs/${jobId}/site-photo`,
 { method: "POST", headers: { "content-type": "application/json", ...(origin ? { origin } : {}) }, body }), { params: Promise.resolve({ id: jobId }) });
beforeEach(() => { vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); vi.stubEnv("VERCEL", "1"); vi.stubEnv("JOBGUARD_ALLOWED_ORIGINS", "https://app.fictional.invalid"); attachPracticePhoto.mockReset(); workspace.mockClear(); attachPracticePhoto.mockResolvedValue(reply); });
afterEach(() => vi.unstubAllEnvs());

it("C4c: passes the path job and the raw body to the application and returns its reply, no-store", async () => {
 const response = await post(JSON.stringify(raw));
 expect(response.status).toBe(201); expect(await response.json()).toEqual(reply); expect(response.headers.get("cache-control")).toBe("no-store");
 expect(attachPracticePhoto).toHaveBeenCalledExactlyOnceWith(jobId, raw);
});
it.each(["https://foreign.invalid", "null", null])("C4c: refuses Origin %s before composition", async origin => {
 const response = await post(JSON.stringify(raw), origin);
 expect(response.status).toBe(403); expect(await response.json()).toEqual({ version: "site-extra-error.v1", code: "ORIGIN_FORBIDDEN" }); expect(workspace).not.toHaveBeenCalled();
});
it.each(["pilot_no_charge", "production_billing", ""])("C4c: refuses mode %s before composition", async mode => {
 vi.stubEnv("JOBGUARD_ENV", mode);
 const response = await post(JSON.stringify(raw));
 expect(response.status).toBe(403); expect(await response.json()).toEqual({ version: "site-extra-error.v1", code: "MODE_FORBIDDEN" }); expect(workspace).not.toHaveBeenCalled();
});
it("C4c: malformed JSON is INVALID_COMMAND without the application", async () => {
 const response = await post("{invalid");
 expect(response.status).toBe(400); expect(await response.json()).toEqual({ version: "site-extra-error.v1", code: "INVALID_COMMAND" }); expect(attachPracticePhoto).not.toHaveBeenCalled();
});
it.each(["UNAUTHENTICATED", "EXTRA_FORBIDDEN", "INVALID_COMMAND", "NOT_FOUND", "SITE_EXTRA_UNAVAILABLE"] as const)("C4c: %s is a code-only body", async code => {
 attachPracticePhoto.mockRejectedValue(new SiteExtraError(code));
 const response = await post(JSON.stringify(raw));
 expect(response.status).toBe(siteExtraHttpStatus(code)); expect(await response.json()).toEqual({ version: "site-extra-error.v1", code });
});
it("C4c: unexpected database detail never leaves the route", async () => {
 attachPracticePhoto.mockRejectedValue(new Error("PostgreSQL detail and Fictional note"));
 const response = await post(JSON.stringify(raw));
 expect(response.status).toBe(503); expect(await response.json()).toEqual({ version: "site-extra-error.v1", code: "SITE_EXTRA_UNAVAILABLE" });
});
