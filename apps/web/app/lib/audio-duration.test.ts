import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { audioFacts } from "./audio-duration";

const fixture = (name: string) => new Uint8Array(readFileSync(join(__dirname, "../../test/fixtures/audio", name)));

it.each([
  ["chrome-mediarecorder-6s.webm", "audio/webm", 6.2],
  ["opus-2_5s.ogg", "audio/ogg", 2.5],
  ["aac-2_5s.m4a", "audio/mp4", 2.5],
  ["aac-fragmented-2_5s.mp4", "audio/mp4", 2.5],
  ["opus-140s-low-bitrate.webm", "audio/webm", 140],
] as const)("reads the length of %s from the audio itself", (name, type, seconds) => {
  const facts = audioFacts(type, fixture(name));
  expect(facts.video).toBe(false);
  expect(facts.seconds).not.toBeNull();
  expect(Math.abs(facts.seconds! - seconds)).toBeLessThan(0.3);
});

it.each([["video-1s.webm", "audio/webm"], ["video-1s.mp4", "audio/mp4"]] as const)("notices the video track in %s", (name, type) => {
  expect(audioFacts(type, fixture(name)).video).toBe(true);
});

it("returns no length for bytes it cannot read, without throwing", () => {
  for (const type of ["audio/webm", "audio/ogg", "audio/mp4"]) {
    expect(audioFacts(type, new Uint8Array(64).fill(255)).seconds).toBeNull();
    expect(audioFacts(type, new Uint8Array(0)).seconds).toBeNull();
  }
  // A truncated real clip still reads up to its last whole cluster, or not at all.
  const cut = fixture("chrome-mediarecorder-6s.webm").subarray(0, 4000);
  const facts = audioFacts("audio/webm", cut);
  expect(facts.seconds === null || facts.seconds < 6.2).toBe(true);
});

// Forged metadata: a client can edit timestamps and duration fields freely, so the reading must come from the frames.
const indexOf = (bytes: Uint8Array, pattern: number[], from = 0) => {
  for (let i = from; i <= bytes.length - pattern.length; i++) if (pattern.every((b, j) => bytes[i + j] === b)) return i;
  return -1;
};
const ascii = (text: string) => [...text].map(c => c.charCodeAt(0));

it("still reads 140 s from the long clip after its TimecodeScale is edited from 1,000,000 to 1,000", () => {
  const forged = fixture("opus-140s-low-bitrate.webm");
  const at = indexOf(forged, [0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40]);
  expect(at).toBeGreaterThan(0);
  forged.set([0x83, 0x00, 0x03, 0xe8], at + 3); // TimecodeScale = 1,000 ns: every timestamp now claims 1/1000 of its length
  const facts = audioFacts("audio/webm", forged);
  expect(facts.seconds).not.toBeNull();
  expect(Math.abs(facts.seconds! - 140)).toBeLessThan(0.3);
});

it("ignores an edited Ogg granule position", () => {
  const forged = fixture("opus-2_5s.ogg");
  for (let at = indexOf(forged, ascii("OggS")); at >= 0; at = indexOf(forged, ascii("OggS"), at + 4)) forged.fill(0, at + 6, at + 14);
  expect(Math.abs(audioFacts("audio/ogg", forged).seconds! - 2.5)).toBeLessThan(0.3);
});

it.each(["aac-2_5s.m4a", "aac-fragmented-2_5s.mp4"])("ignores edited mdhd and mvhd durations and timescales in %s", name => {
  const forged = fixture(name);
  for (const box of ["mdhd", "mvhd"]) {
    for (let at = indexOf(forged, ascii(box)); at >= 0; at = indexOf(forged, ascii(box), at + 4)) {
      const v1 = forged[at + 4] === 1;
      const scale = at + 4 + 4 + (v1 ? 16 : 8);
      forged.set([0xff, 0xff, 0xff, 0xf0], scale); // a huge timescale makes the stated duration almost nothing
      forged.fill(0, scale + 4, scale + 4 + (v1 ? 8 : 4)); // and the stated duration zero
    }
  }
  expect(Math.abs(audioFacts("audio/mp4", forged).seconds! - 2.5)).toBeLessThan(0.3);
});

it.each(["aac-2_5s.m4a", "aac-fragmented-2_5s.mp4"])("reads the AAC rate from the real decoder config in %s, not an earlier 0x05 byte", name => {
  const forged = fixture(name);
  const esds = indexOf(forged, ascii("esds"));
  let body = indexOf(forged, [0x04], esds + 8) + 1; // DecoderConfigDescriptor tag, then its 1-4 byte length
  while (forged[body]! & 0x80) body++;
  body++;
  expect(forged[body]).toBe(0x40);
  // bufferSizeDB and the first maxBitrate byte now hold "0x05, length 2, AAC-LC at 96 kHz": a byte search finds this first.
  forged.set([0x05, 0x02, 0x10, 0x00], body + 2);
  expect(Math.abs(audioFacts("audio/mp4", forged).seconds! - 2.5)).toBeLessThan(0.3);
});

it("refuses an AAC config whose rate disagrees with the sample entry or is outside recorder rates", () => {
  const forged = fixture("aac-2_5s.m4a");
  const mp4a = indexOf(forged, ascii("mp4a"));
  forged.set([0x5d, 0xc0], mp4a + 4 + 24); // sample entry says 24,000 Hz; the decoder config says 48,000 Hz
  expect(audioFacts("audio/mp4", forged).seconds).toBeNull();
});

// Apple writers may use a QuickTime version 1 sound entry (16 more bytes before the child boxes), as Safari can.
function asVersion1SoundEntry(original: Uint8Array): Uint8Array {
  const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
  const path: number[] = [];
  let from = 0, to = original.length;
  for (const [type, skip] of [["moov", 0], ["trak", 0], ["mdia", 0], ["minf", 0], ["stbl", 0], ["stsd", 8], ["mp4a", 0]] as const) {
    let at = from, found = -1;
    while (at + 8 <= to) {
      const size = view(original).getUint32(at);
      if (ascii(type).every((c, i) => original[at + 4 + i] === c)) { found = at; break; }
      at += size;
    }
    if (found < 0) throw new Error(`no ${type}`);
    path.push(found);
    from = found + 8 + skip; to = found + view(original).getUint32(found);
  }
  const mp4a = path.at(-1)!, insertAt = mp4a + 8 + 28;
  const out = new Uint8Array(original.length + 16);
  out.set(original.subarray(0, insertAt));
  out.set(original.subarray(insertAt), insertAt + 16);
  for (const start of path) view(out).setUint32(start, view(out).getUint32(start) + 16);
  view(out).setUint16(mp4a + 8 + 8, 1); // sound entry version 1
  return out;
}

it("reads a fragmented MP4 whose sound entry is QuickTime version 1, as Apple writers can produce", () => {
  const facts = audioFacts("audio/mp4", asVersion1SoundEntry(fixture("aac-fragmented-2_5s.mp4")));
  expect(Math.abs(facts.seconds! - 2.5)).toBeLessThan(0.3);
});
