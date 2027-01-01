import { afterEach, describe, expect, it, vi } from "vitest";
import { PILOT_PROOF_WORDS, pilotProofFileRefusal, proofBase64, shrinkProofPhoto, shrunkProofSize } from "./pilot-proof-file";
import { commandKey, proofUploadControls } from "./proof-stage";

afterEach(() => { vi.unstubAllGlobals(); });

describe("PILOT-PROOF: a builder's own proof file", () => {
  it("sends the file as it is, never a blank picture, when the browser gives no drawing surface", async () => {
    const file = new File([new Uint8Array(2 * 1024 * 1024)], "big.jpg", { type: "image/jpeg" });
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 4000, height: 3000, close: vi.fn() })));
    const blank = new Blob([new Uint8Array(10)], { type: "image/jpeg" });
    vi.stubGlobal("document", { createElement: () => ({ width: 0, height: 0, getContext: () => null,
      toBlob: (done: (blob: Blob | null) => void) => done(blank) }) });
    expect(await shrinkProofPhoto(file)).toBe(file);
  });
  it("refuses a PDF in plain words until the PDF change lands", () => {
    expect(pilotProofFileRefusal({ type: "application/pdf", name: "EICR.pdf", size: 1000 })).toBe(PILOT_PROOF_WORDS.pdf);
    expect(pilotProofFileRefusal({ type: "", name: "certificate.PDF", size: 1000 })).toBe(PILOT_PROOF_WORDS.pdf);
  });
  it("takes jpeg, png and webp photos only, up to 5 MB", () => {
    for (const type of ["image/jpeg", "image/png", "image/webp"]) expect(pilotProofFileRefusal({ type, name: "a", size: 1000 })).toBeNull();
    expect(pilotProofFileRefusal({ type: "image/heic", name: "a.heic", size: 1000 })).toBe(PILOT_PROOF_WORDS.notPhoto);
    expect(pilotProofFileRefusal({ type: "text/plain", name: "a.txt", size: 10 })).toBe(PILOT_PROOF_WORDS.notPhoto);
    expect(pilotProofFileRefusal({ type: "image/jpeg", name: "a", size: 5 * 1024 * 1024 })).toBeNull();
    expect(pilotProofFileRefusal({ type: "image/jpeg", name: "a", size: 5 * 1024 * 1024 + 1 })).toBe(PILOT_PROOF_WORDS.tooLarge);
  });
  it("shrinks the longest side to 2048 px and never enlarges", () => {
    expect(shrunkProofSize(4000, 3000)).toEqual({ width: 2048, height: 1536, scale: 0.512 });
    expect(shrunkProofSize(1500, 3000)).toMatchObject({ width: 1024, height: 2048 });
    expect(shrunkProofSize(800, 600)).toEqual({ width: 800, height: 600, scale: 1 });
  });
  it("sends the bytes as base64 without a prefix", async () => {
    expect(await proofBase64(new Blob([new Uint8Array([0, 1, 2, 250, 255])]))).toBe(Buffer.from([0, 1, 2, 250, 255]).toString("base64"));
  });
  it("says 'added' in pilot, never checked or verified, and never who added it (outside review A7.7)", () => {
    const verified = { id: "u", state: "verified", objectVersionId: "v", evidenceId: "e" };
    expect(proofUploadControls(verified, true).state).toBe("Added");
    expect(proofUploadControls({ ...verified, state: "quarantined" }, true).state).toBe("Saving");
    expect(proofUploadControls({ ...verified, state: "pending", replaceable: true }, true).state).toBe("This upload ran out of time. Add it again.");
    expect(proofUploadControls({ ...verified, state: "pending", replaceable: true }, true).canAttach).toBe(true);
    expect(proofUploadControls(verified).state).toBe("File integrity checked · synthetic example");
  });
  it("a second press of the same file replays one command; a different file is a new one", () => {
    const body = { action: "upload_original", scopeItemId: "s", declaredType: "electrical_certificate", bytesBase64: "QUJD".repeat(40) };
    expect(commandKey(body, null)).toBe(commandKey({ ...body }, null));
    expect(commandKey(body, null)).not.toBe(commandKey({ ...body, bytesBase64: "QkNE".repeat(40) }, null));
    expect(commandKey(body, null)).not.toBe(commandKey({ ...body, declaredType: "completion_photo" }, null));
    expect(commandKey(body, "old-upload")).not.toBe(commandKey(body, null));
  });
  it("two different photos with the same length and the same last 64 characters are different presses (outside review A7.6)", () => {
    const ending = "Z".repeat(64);
    const body = { action: "upload_original", scopeItemId: "s", declaredType: "completion_photo", contentType: "image/jpeg", bytesBase64: `AAAA${ending}` };
    expect(commandKey(body, null)).not.toBe(commandKey({ ...body, bytesBase64: `AAAB${ending}` }, null));
    expect(commandKey(body, null)).not.toBe(commandKey({ ...body, contentType: "image/png" }, null));
    expect(commandKey(body, null)).toBe(commandKey({ ...body, bytesBase64: `AAAA${ending}` }, null));
  });
});
