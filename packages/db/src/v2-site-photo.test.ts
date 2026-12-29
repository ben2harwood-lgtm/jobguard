import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Outside review (Neon, fa34a1dc): the image check is async, so without its await every upload passed it.
const state = vi.hoisted(() => ({ tenant: vi.fn() }));
vi.mock("./practice-session.js", async original => ({ ...await original<typeof import("./practice-session.js")>(),
  authorizePracticeJob: async () => ({ context: { tenantId: "firm" } }) }));
vi.mock("./tenant-context.js", async original => ({ ...await original<typeof import("./tenant-context.js")>(), withTenant: state.tenant }));
import { saveV2SitePhoto } from "./v2-site-photo.js";
import { generatePracticePng } from "./practice-proof-image.js";

beforeEach(() => { vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); state.tenant.mockReset(); });
afterEach(() => vi.unstubAllEnvs());
const photo = (bytes: Uint8Array, contentType = "image/png") => ({ version: "site-photo.v1", commandId: randomUUID(), jobId: randomUUID(),
  expectedVersion: 0, capturedAt: new Date().toISOString(), contentType, bytes });

it.each([
  ["words labelled as a PNG", new TextEncoder().encode("not a photo at all"), "image/png"],
  ["a PNG cut short", generatePracticePng("completion-photo").subarray(0, -12), "image/png"],
  ["a JPEG header with nothing after it", new Uint8Array([0xff, 0xd8, 1, 2, 3]), "image/jpeg"],
])("refuses %s before anything is written", async (_name, bytes, type) => {
  await expect(saveV2SitePhoto({} as Pool, "session", photo(bytes, type))).rejects.toMatchObject({ code: "OBJECT_INVALID" });
  expect(state.tenant).not.toHaveBeenCalled();
});

it("passes a whole photo on to be saved", async () => {
  state.tenant.mockResolvedValue({ saved: true });
  await expect(saveV2SitePhoto({} as Pool, "session", photo(generatePracticePng("completion-photo")))).resolves.toEqual({ saved: true });
});
