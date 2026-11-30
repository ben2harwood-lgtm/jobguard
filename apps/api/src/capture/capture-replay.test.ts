import { describe, expect, it, vi } from "vitest";
import { PINNED_CAPTURE_MODEL } from "@jobguard/ai";
import { CAPTURE_CONTRACT_VERSION, CAPTURE_PROMPT_VERSION, CAPTURE_SCHEMA_VERSION } from "@jobguard/core";
import type { CaptureRepository, VerifiedTenantContext } from "@jobguard/db";
import { CaptureService } from "./capture.service.js";

const tenantId = "10000000-0000-4000-8000-000000000001", captureId = "10000000-0000-4000-8000-000000000002";
const context = { tenantId } as VerifiedTenantContext;
const raw = { contractVersion: CAPTURE_CONTRACT_VERSION, requested_tenant_id: tenantId, captureId, fixtureId: "f", source: { kind: "text", text: "Fit six doors" } };

describe("#1132 capture retry across a parser upgrade", () => {
  it("replays the stored capture before deriving a proposal", async () => {
    const stored = { id: "stored", job_id: "job" };
    const repository = { findExactRetry: vi.fn().mockResolvedValue(stored), persist: vi.fn() };
    await expect(new CaptureService(repository as unknown as CaptureRepository).capture(context, raw)).resolves.toBe(stored);
    expect(repository.findExactRetry).toHaveBeenCalledWith(context, { captureId, text: "Fit six doors", sourceKind: "text", acquisition: null,
      promptVersion: CAPTURE_PROMPT_VERSION, schemaVersion: CAPTURE_SCHEMA_VERSION, model: PINNED_CAPTURE_MODEL });
    expect(repository.persist).not.toHaveBeenCalled();
  });
  it("derives and persists only when no exact retry is stored", async () => {
    const repository = { findExactRetry: vi.fn().mockResolvedValue(null), persist: vi.fn().mockResolvedValue({ id: "new" }) };
    await expect(new CaptureService(repository as unknown as CaptureRepository).capture(context, raw)).resolves.toEqual({ id: "new" });
    expect(repository.persist).toHaveBeenCalledWith(context, expect.objectContaining({ captureId, text: "Fit six doors", proposal: expect.any(Object) }));
  });
});
