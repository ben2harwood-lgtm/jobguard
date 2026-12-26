import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const errors = vi.hoisted(() => ({ HandoverReleaseError: class extends Error { constructor(readonly code: string) { super(code); } } }));
const page = vi.hoisted(() => ({ acknowledge: vi.fn(), open: vi.fn(), photo: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("../../../../lib/synthetic-server", () => ({ syntheticPool: () => ({}) }));
vi.mock("@jobguard/api/workspace", () => ({ ...errors, HandoverLinkApplication: class { acknowledge = page.acknowledge; open = page.open; photo = page.photo; } }));
import { POST } from "./route";
const origin = "https://phone.jobguard.invalid";
const press = (headers: Record<string, string> = { origin }) => new Request("http://127.0.0.1:9999/api/v2/handover/photo", {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ version: "v2-handover-photo.v1", token: "t", photoId: "00000000-0000-4000-8000-000000000005" }) });
beforeEach(() => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); vi.stubEnv("AUTH_ALLOWED_ORIGIN", origin);
  page.photo.mockResolvedValue({ contentType: "image/jpeg", bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
});
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
describe("HO-PHOTOS handover photo route", () => {
  it("returns the stored bytes with the token from the body, no-store, noindex, no referrer and a locked-down image", async () => {
    const response = await POST(press());
    expect(response.status).toBe(200);
    expect(page.photo).toHaveBeenCalledWith({ version: "v2-handover-photo.v1", token: "t", photoId: "00000000-0000-4000-8000-000000000005" });
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([0xff, 0xd8, 0xff, 0xd9]);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  });
  it.each([{}, { origin: "https://foreign.invalid" }])("refuses origin %j", async headers => {
    expect((await POST(press(headers))).status).toBe(403); expect(page.photo).not.toHaveBeenCalled();
  });
  it("is unavailable outside local V2 rehearsal and the V2 pilot", async () => {
    for (const [env, local] of [["production", "1"], ["pilot_no_charge", "0"], ["", "1"]]) {
      vi.stubEnv("JOBGUARD_ENV", env); vi.stubEnv("JOBGUARD_LOCAL_V2", local);
      expect((await POST(press())).status).toBe(404);
    }
    expect(page.photo).not.toHaveBeenCalled();
  });
  it("HO-SEND: opens in the V2 pilot, where the customer was emailed the link", async () => {
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    expect((await POST(press())).status).toBe(200); expect(page.photo).toHaveBeenCalledTimes(1);
  });
  it("gives every link refusal one body, and sanitises the rest", async () => {
    page.photo.mockRejectedValueOnce(new errors.HandoverReleaseError("HANDOVER_LINK_REFUSED"));
    const refused = await POST(press());
    expect([refused.status, await refused.json()]).toEqual([404, { code: "HANDOVER_LINK_REFUSED" }]);
    page.photo.mockRejectedValueOnce(new errors.HandoverReleaseError("HANDOVER_RELEASE_INVALID_COMMAND"));
    expect((await POST(press())).status).toBe(400);
    page.photo.mockRejectedValueOnce(new Error("private"));
    const failed = await POST(press());
    expect([failed.status, await failed.json()]).toEqual([503, { code: "HANDOVER_LINK_UNAVAILABLE" }]);
  });
});
