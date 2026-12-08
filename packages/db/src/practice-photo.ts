import { createHash, randomInt } from "node:crypto";
import { deflateSync } from "node:zlib";

/** A complete 1x1 PNG whose pixel bytes depend on the seed, so each practice photo has its own SHA-256. */
export function practicePng(): { bytes: Uint8Array; sha256: string } {
  const seed = randomInt(0, 65536);
  const crc = (bytes: Buffer) => { let value = 0xffffffff; for (const byte of bytes) { value ^= byte; for (let i = 0; i < 8; i++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0); } return (value ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => { const name = Buffer.from(type), out = Buffer.alloc(data.length + 12); out.writeUInt32BE(data.length); name.copy(out, 4); data.copy(out, 8); out.writeUInt32BE(crc(Buffer.concat([name, data])), 8 + data.length); return out; };
  const header = Buffer.alloc(13); header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 2;
  const bytes = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.from([0, seed & 255, (seed >> 8) & 255, 40]))), chunk("IEND", Buffer.alloc(0))]);
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}
