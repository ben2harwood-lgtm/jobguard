import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { CaptureConflictError, DEMO_TENANT_ID } from "@jobguard/db";
import { CaptureApplication } from "./capture.application.js";

// RT-FIX-19 round 5 (desktop review of 014cafe0, P2): an overlapping retry commits the same request between the
// lookup and this caller's save. The caller replays that capture; a changed request still conflicts.
function app(stored: { job_id: string } | null) {
  const capture = new CaptureApplication({} as never);
  const findExactRetry = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(stored);
  Object.assign(capture as object, {
    access: { session: async () => ({ digest: "digest", context: { tenantId: DEMO_TENANT_ID } }) },
    captureRepo: { findExactRetry, persist: vi.fn(async () => { throw new CaptureConflictError("CAPTURE_ID_REUSED"); }) },
  });
  const view = vi.spyOn(capture, "view").mockImplementation(async jobId => ({ jobId }) as never);
  return { capture, view, findExactRetry };
}
const body = () => ({ contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: randomUUID(), source: { kind: "text", text: "Paint the porch £120." }, fixtureId: "rt-fix-19" });
describe("RT-FIX-19 round 5 overlapping retry", () => {
  it.each(["1,,2,,3 pounds", "£150..50"])("refuses a new capture with %s but still replays a previously saved one", async amount => {
    const { capture, findExactRetry } = app(null);
    const input = body();
    input.source.text = "Fit the door " + amount;
    await expect(capture.capture(input)).rejects.toMatchObject({ code: "INVALID_CAPTURE" });
    // v2/main SQ-AIREAD P2-5: the replay lookup checks the rules-reader record, then the AI-reading record, before refusing.
    expect(findExactRetry).toHaveBeenCalledTimes(2);
    findExactRetry.mockReset().mockResolvedValueOnce({ job_id: "job-committed" });
    await expect(capture.capture(input)).resolves.toEqual({ jobId: "job-committed" });
  });
  it("replays the capture another retry committed between the lookup and the save", async () => {
    const { capture, view, findExactRetry } = app({ job_id: "job-committed" });
    await expect(capture.capture(body())).resolves.toEqual({ jobId: "job-committed" });
    expect(findExactRetry).toHaveBeenCalledTimes(2);
    expect(view).toHaveBeenCalledWith("job-committed");
  });
  it("keeps CAPTURE_ID_REUSED for a changed request", async () => {
    const { capture } = app(null);
    await expect(capture.capture(body())).rejects.toMatchObject({ code: "CAPTURE_ID_REUSED" });
  });
});
