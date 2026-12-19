import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const photo = vi.hoisted(() => vi.fn());
const errors = vi.hoisted(() => ({ HandoverReleaseError: class extends Error { constructor(readonly code: string) { super(code); } } }));
vi.mock("server-only", () => ({}));
vi.mock("../../../../lib/synthetic-server", () => ({ syntheticPool: () => ({}) }));
vi.mock("@jobguard/api/workspace", () => ({ ...errors, HandoverLinkApplication: class { photo = photo; } }));
import { GET } from "./route";

const params = { token: "a".repeat(43), position: "2" };
const get = () => GET(new Request("https://phone.jobguard.invalid/handover/link/photos/2?jobId=ignored",
  { headers: { cookie: "jg_session=ignored" } }), { params: Promise.resolve(params) });

describe("HO-01 customer handover photo", () => {
  beforeEach(() => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

  it("uses only the link and position and returns private image bytes", async () => {
    const bytes = Buffer.from([1, 2, 3]);
    photo.mockResolvedValueOnce({ contentType: "image/png", bytes });
    const response = await get();
    expect(photo).toHaveBeenCalledWith(params);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  });

  it.each([["JOBGUARD_LOCAL_V2", "0"], ["JOBGUARD_ENV", "pilot_no_charge"]])("refuses outside local practice with %s", async (key, value) => {
    vi.stubEnv(key, value);
    expect((await get()).status).toBe(404);
    expect(photo).not.toHaveBeenCalled();
  });

  it("keeps refusals generic and errors private", async () => {
    photo.mockRejectedValueOnce(new errors.HandoverReleaseError("HANDOVER_LINK_REFUSED"));
    const refused = await get();
    expect([refused.status, await refused.json()]).toEqual([404, { code: "HANDOVER_LINK_REFUSED" }]);
    photo.mockRejectedValueOnce(new Error("private"));
    const failed = await get();
    expect([failed.status, await failed.json()]).toEqual([503, { code: "HANDOVER_LINK_UNAVAILABLE" }]);
  });
});
