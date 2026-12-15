import { describe, expect, it, vi } from "vitest";
import { extractCaptureFixture } from "@jobguard/ai";
import { CAPTURE_CONTRACT_VERSION } from "@jobguard/core";
import type { CaptureRepository, VerifiedTenantContext } from "@jobguard/db";
import { unsureOption } from "./capture.application.js";
import { CaptureService } from "./capture.service.js";

const tenantId = "10000000-0000-4000-8000-000000000001", captureId = "10000000-0000-4000-8000-000000000002";
const context = { tenantId } as VerifiedTenantContext;
const text = "Fit fifty sockets at £40 each.";
const request = (source: Record<string, unknown>) => ({ contractVersion: CAPTURE_CONTRACT_VERSION, requested_tenant_id: tenantId, captureId, fixtureId: "f", source });
async function saved(source: Record<string, unknown>) {
  const repository = { findExactRetry: vi.fn().mockResolvedValue(null), persist: vi.fn().mockImplementation(async (_c, input) => input) };
  return (await new CaptureService(repository as unknown as CaptureRepository).capture(context, request(source))) as { proposal: Awaited<ReturnType<typeof extractCaptureFixture>> };
}

describe("Q134 unsure figure spans reach the capture reader", () => {
  it("only spans on checked text are passed on; none means exactly today's call", () => {
    expect(unsureOption({ kind: "text" })).toBeUndefined();
    expect(unsureOption({ kind: "text", unsureSpans: [] })).toBeUndefined();
    expect(unsureOption({ kind: "browser_local_transcript" })).toBeUndefined();
    expect(unsureOption({ kind: "text", unsureSpans: [{ start: 13, end: 18 }] })).toEqual({ unsure: [{ start: 13, end: 18 }] });
  });
  it("a capture with no spans saves the same proposal as before Q134", async () => {
    expect((await saved({ kind: "text", text })).proposal).toEqual(await extractCaptureFixture(captureId, text, "f"));
  });
  it("an unsure count opens the row's price with a question; the figure is never kept", async () => {
    const at = text.indexOf("fifty");
    const plain = (await saved({ kind: "text", text })).proposal, unsure = (await saved({ kind: "text", text, unsureSpans: [{ start: at, end: at + 5 }] })).proposal;
    expect(plain.lines.some(line => line.unitPricePence.value !== null)).toBe(true);
    const row = unsure.lines.find(line => /sockets/u.test(line.description.value))!;
    expect(row.unitPricePence.value).toBeNull();
    expect(unsure.questions.map(question => question.question.value).join(" ")).toMatch(/fifty/u);
  });
  it("keeps hosted provenance without accepting an unsure price", async () => {
    const unsureSpans = [{ start: 4, end: 9 }];
    const result = await saved({ kind: "hosted_transcript", text, unsureSpans });
    expect(result).toMatchObject({ sourceKind: "hosted_transcript", unsureSpans, acquisition: null });
    expect(result.proposal.lines.find(line => /sockets/u.test(line.description.value))!.unitPricePence.value).toBeNull();
  });
  it("bad spans refuse the request before anything is read or saved", async () => {
    const repository = { findExactRetry: vi.fn(), persist: vi.fn() };
    await expect(new CaptureService(repository as unknown as CaptureRepository).capture(context, request({ kind: "text", text, unsureSpans: [{ start: 40, end: 99 }] }))).rejects.toThrow();
    expect(repository.findExactRetry).not.toHaveBeenCalled();
  });
});

describe("Q134 re-check: spans sent with on-device words", () => {
  it("refuse the request before anything is read or saved", async () => {
    const repository = { findExactRetry: vi.fn(), persist: vi.fn() };
    const acquisition = { contractVersion: "browser_local_dictation_v1", language: "en-GB", processLocally: true, audioUploaded: false, audioStored: false, humanEdited: false };
    await expect(new CaptureService(repository as unknown as CaptureRepository).capture(context, request({ kind: "browser_local_transcript", text, acquisition, unsureSpans: [{ start: 4, end: 9 }] }))).rejects.toThrow();
    expect(repository.findExactRetry).not.toHaveBeenCalled();
  });
});
