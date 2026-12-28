import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { hasCompleteImage } from "./evidence.js";

// H1 EV-01 (#1220 re-check LATER): the PNG decompression cap follows the size the PNG's own header declares, so a very
// large genuine PNG (past 64 MiB once decoded) is accepted, while data past the declared size is still refused.
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type: string, data: Buffer) => { const out = Buffer.alloc(data.length + 12); out.writeUInt32BE(data.length); out.write(type, 4); data.copy(out, 8);
 out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4); return out; };
function png(width: number, height: number, inflated: number, { depth = 8, colour = 6, interlace = 0 } = {}) {
 const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = depth; ihdr[9] = colour; ihdr[12] = interlace;
 return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.alloc(inflated))), chunk("IEND", Buffer.alloc(0))]);
}
const MiB = 1024 * 1024;
// Adam7 passes: [x start, y start, x step, y step].
const passes = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] as const;
const interlacedBytes = (w: number, h: number, bytesPerPixel: number) => passes.reduce((sum, [x0, y0, dx, dy]) => {
 const pw = Math.ceil((w - x0) / dx), ph = Math.ceil((h - y0) / dy); return pw && ph ? sum + ph * (1 + pw * bytesPerPixel) : sum; }, 0);

describe("H1 EV-01: PNG decompression cap follows the declared image size", () => {
 it("accepts a 4096 x 4096 RGBA PNG, which decodes past 64 MiB", async () => {
  const decoded = 4096 * (1 + 4096 * 4);
  expect(decoded).toBeGreaterThan(64 * MiB);
  expect(await hasCompleteImage(png(4096, 4096, decoded), "image/png")).toBe(true);
 });
 it("accepts a 16-bit RGBA phone-size PNG (4032 x 3024, about 98 MB decoded)", async () => {
  expect(await hasCompleteImage(png(4032, 3024, 3024 * (1 + 4032 * 8), { depth: 16 }), "image/png")).toBe(true);
 });
 it("accepts an interlaced 4096 x 4096 RGBA PNG at its Adam7 size", async () => {
  const decoded = interlacedBytes(4096, 4096, 4);
  expect(await hasCompleteImage(png(4096, 4096, decoded, { interlace: 1 }), "image/png")).toBe(true);
  expect(await hasCompleteImage(png(4096, 4096, decoded + 1, { interlace: 1 }), "image/png")).toBe(false);
 });
 it("refuses data past the declared size once over 64 MiB, and still refuses the 1 x 1 bomb", async () => {
  const decoded = 4096 * (1 + 4096 * 4);
  expect(await hasCompleteImage(png(4096, 4096, decoded + 1), "image/png")).toBe(false);
  expect(await hasCompleteImage(png(1, 1, 65 * MiB), "image/png")).toBe(false);
 });
 it("refuses a header that declares more than the largest decoded size we take, without decoding it", async () => {
  expect(await hasCompleteImage(png(20_000, 20_000, 1024), "image/png")).toBe(false);
 });
 it("keeps accepting small PNGs whose data is under 64 MiB", async () => {
  expect(await hasCompleteImage(png(1, 1, 1024), "image/png")).toBe(true);
 });
});
