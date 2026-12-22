/**
 * PILOT-PROOF: a pilot builder's own proof file, on the phone. A photo is shrunk to at most 2048 px on its longest
 * side (JPEG 0.8) before it is sent, so it stays well under the 5 MB the server takes. A PDF can't be added yet (it
 * comes in its own change), so it is refused here with plain words, before anything is sent.
 */
export const PROOF_PHOTO_SHRINK = { longestSide: 2048, quality: 0.8 } as const;
export const PILOT_PROOF_MAX_BYTES = 5 * 1024 * 1024;
export const PILOT_PROOF_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type PilotProofType = typeof PILOT_PROOF_TYPES[number];

export const PILOT_PROOF_WORDS = {
  pdf: "This takes a photo of the certificate for now. A PDF can't be added yet, so take a photo of it instead.",
  notPhoto: "This file isn't a photo. Take a photo, or choose one from your phone.",
  tooLarge: "This photo is too big. Take it again, or choose a smaller one (up to 5 MB).",
} as const;

/** Why a chosen file can't be sent, in the builder's words, or null when it can. */
export function pilotProofFileRefusal(file: { type: string; name: string; size: number }, sentSize = file.size): string | null {
  const type = file.type.toLowerCase();
  if (type === "application/pdf" || /\.pdf$/iu.test(file.name)) return PILOT_PROOF_WORDS.pdf;
  if (!(PILOT_PROOF_TYPES as readonly string[]).includes(type)) return PILOT_PROOF_WORDS.notPhoto;
  if (sentSize > PILOT_PROOF_MAX_BYTES) return PILOT_PROOF_WORDS.tooLarge;
  return null;
}

/** The size a photo is drawn at: the longest side at most 2048 px, never enlarged. */
export function shrunkProofSize(width: number, height: number) {
  const scale = Math.min(1, PROOF_PHOTO_SHRINK.longestSide / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), scale };
}

/** The photo as it will be sent: shrunk to a JPEG when that makes it smaller, else the file as it is. */
export async function shrinkProofPhoto(file: File): Promise<Blob> {
  if (typeof createImageBitmap !== "function") return file;
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const { width, height, scale } = shrunkProofSize(bitmap.width, bitmap.height);
    if (scale === 1 && file.size <= 1024 * 1024) { bitmap.close(); return file; }
    const canvas = document.createElement("canvas");
    canvas.width = width; canvas.height = height;
    // No drawing surface means a blank picture, which would be sent as the proof: send the file as it is instead.
    const context = canvas.getContext("2d");
    if (!context) { bitmap.close(); return file; }
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const blob = await new Promise<Blob | null>(done => canvas.toBlob(done, "image/jpeg", PROOF_PHOTO_SHRINK.quality));
    return blob && (scale < 1 || blob.size < file.size) ? blob : file;
  } catch { return file; }
}

/** Base64 of the bytes, without a data: prefix. */
export async function proofBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = "";
  for (let start = 0; start < bytes.length; start += 0x8000) text += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(text);
}
