// V2-SQ-P: read how long a recorded clip really is, from the container itself, before any model call.
// Covers what MediaRecorder produces: WebM/Opus (Chrome, Firefox), Ogg/Opus (Firefox) and MP4/AAC (Safari, iPhone).
// Returns null when the length cannot be read; the caller then treats the clip as unverified.
// `video` is true when the container carries a video track, which the speech route refuses.

export type AudioFacts = { seconds: number | null; video: boolean };

// ---------- WebM (Matroska EBML) ----------
const EBML_CLUSTER = 0x1f43b675, EBML_TIMECODE = 0xe7, EBML_SIMPLEBLOCK = 0xa3, EBML_BLOCKGROUP = 0xa0, EBML_BLOCK = 0xa1, EBML_TIMECODESCALE = 0x2ad7b1;

function readId(bytes: Uint8Array, at: number): { id: number; length: number } | null {
  const first = bytes[at];
  if (first === undefined || first === 0) return null;
  const length = Math.clz32(first) - 23; // 1..4
  if (length < 1 || length > 4 || at + length > bytes.length) return null;
  let id = 0;
  for (let i = 0; i < length; i++) id = id * 256 + bytes[at + i]!;
  return { id, length };
}
function readSize(bytes: Uint8Array, at: number): { size: number | null; length: number } | null {
  const first = bytes[at];
  if (first === undefined || first === 0) return null;
  const length = Math.clz32(first) - 23;
  if (length < 1 || length > 8 || at + length > bytes.length) return null;
  let size = first & (0xff >> length), allOnes = size === (0xff >> length);
  for (let i = 1; i < length; i++) { const b = bytes[at + i]!; size = size * 256 + b; if (b !== 0xff) allOnes = false; }
  return { size: allOnes ? null : size, length }; // null = unknown size (live MediaRecorder clusters)
}
function readUint(bytes: Uint8Array, at: number, size: number): number {
  let value = 0;
  for (let i = 0; i < size; i++) value = value * 256 + bytes[at + i]!;
  return value;
}
function indexOfSequence(bytes: Uint8Array, sequence: number[], from = 0, to = bytes.length): number[] {
  const found: number[] = [];
  outer: for (let i = from; i + sequence.length <= to; i++) {
    for (let j = 0; j < sequence.length; j++) if (bytes[i + j] !== sequence[j]) continue outer;
    found.push(i);
  }
  return found;
}
const textBytes = (text: string) => [...text].map(c => c.charCodeAt(0));

export function webmFacts(bytes: Uint8Array): AudioFacts {
  const clusters = indexOfSequence(bytes, [0x1f, 0x43, 0xb6, 0x75]);
  const headerEnd = clusters[0] ?? bytes.length;
  const video = ["V_VP8", "V_VP9", "V_AV1", "V_MPEG4", "V_MPEG"].some(codec => indexOfSequence(bytes, textBytes(codec), 0, headerEnd).length > 0);
  const audio = indexOfSequence(bytes, textBytes("A_"), 0, headerEnd).length > 0;
  if (!audio || clusters.length === 0) return { seconds: null, video };
  let scale = 1_000_000; // nanoseconds per timecode tick
  const scaleAt = indexOfSequence(bytes, [0x2a, 0xd7, 0xb1], 0, headerEnd)[0];
  if (scaleAt !== undefined) { const s = readSize(bytes, scaleAt + 3); if (s?.size && s.size <= 8) scale = readUint(bytes, scaleAt + 3 + s.length, s.size) || scale; }
  // Walk the last cluster that parses: its timecode plus the latest block offset in it.
  for (let c = clusters.length - 1; c >= 0; c--) {
    const start = clusters[c]!, id = readId(bytes, start);
    if (!id || id.id !== EBML_CLUSTER) continue;
    const size = readSize(bytes, start + id.length);
    if (!size) continue;
    let at = start + id.length + size.length;
    const end = size.size === null ? bytes.length : Math.min(bytes.length, at + size.size);
    let clusterTime: number | null = null, latest = 0;
    while (at < end) {
      const child = readId(bytes, at), childSize = child ? readSize(bytes, at + child.length) : null;
      if (!child || !childSize || childSize.size === null) break;
      const data = at + child.length + childSize.length;
      if (child.id === EBML_TIMECODE && childSize.size <= 8) clusterTime = readUint(bytes, data, childSize.size);
      const block = child.id === EBML_SIMPLEBLOCK ? data : child.id === EBML_BLOCKGROUP && bytes[data] === EBML_BLOCK ? (() => { const s = readSize(bytes, data + 1); return s ? data + 1 + s.length : -1; })() : -1;
      if (block >= 0) {
        const track = readSize(bytes, block);
        if (track && block + track.length + 2 <= bytes.length) {
          const raw = (bytes[block + track.length]! << 8) | bytes[block + track.length + 1]!;
          latest = Math.max(latest, raw >= 0x8000 ? raw - 0x10000 : raw);
        }
      }
      at = data + childSize.size;
    }
    if (clusterTime !== null) return { seconds: (clusterTime + Math.max(0, latest)) * scale / 1e9, video };
  }
  return { seconds: null, video };
}

// ---------- Ogg (Opus) ----------
export function oggFacts(bytes: Uint8Array): AudioFacts {
  const video = indexOfSequence(bytes, [0x80, ...textBytes("theora")]).length > 0;
  const opus = indexOfSequence(bytes, textBytes("OpusHead"), 0, Math.min(bytes.length, 4096))[0];
  if (opus === undefined) return { seconds: null, video };
  const preSkip = bytes[opus + 10]! | (bytes[opus + 11]! << 8);
  const pages = indexOfSequence(bytes, textBytes("OggS"));
  for (let p = pages.length - 1; p >= 0; p--) {
    const at = pages[p]!;
    if (at + 14 > bytes.length || bytes[at + 4] !== 0) continue;
    let granule = 0;
    for (let i = 7; i >= 0; i--) granule = granule * 256 + bytes[at + 6 + i]!;
    if (granule === 0 || granule >= 2 ** 53 - 1) continue;
    return { seconds: Math.max(0, granule - preSkip) / 48_000, video };
  }
  return { seconds: null, video };
}

// ---------- MP4 (ISO BMFF) ----------
type Box = { type: string; start: number; data: number; end: number };
function boxes(bytes: Uint8Array, from: number, to: number): Box[] {
  const list: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    let size = readUint(bytes, at, 4), header = 8;
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    if (size === 1) { if (at + 16 > to) break; size = readUint(bytes, at + 8, 8); header = 16; }
    else if (size === 0) size = to - at;
    if (size < header) break;
    const end = Math.min(to, at + size);
    list.push({ type, start: at, data: at + header, end });
    at = at + size;
  }
  return list;
}
const child = (bytes: Uint8Array, box: Box | undefined, type: string) => box ? boxes(bytes, box.data, box.end).find(b => b.type === type) : undefined;
const children = (bytes: Uint8Array, box: Box | undefined, type: string) => box ? boxes(bytes, box.data, box.end).filter(b => b.type === type) : [];

export function mp4Facts(bytes: Uint8Array): AudioFacts {
  const top = boxes(bytes, 0, bytes.length);
  const moov = top.find(b => b.type === "moov");
  if (!moov) return { seconds: null, video: false };
  const tracks = children(bytes, moov, "trak").map(trak => {
    const mdia = child(bytes, trak, "mdia"), hdlr = child(bytes, mdia, "hdlr"), mdhd = child(bytes, mdia, "mdhd"), tkhd = child(bytes, trak, "tkhd");
    const handler = hdlr ? String.fromCharCode(...bytes.subarray(hdlr.data + 8, hdlr.data + 12)) : "";
    const v1 = mdhd ? bytes[mdhd.data] === 1 : false;
    const timescale = mdhd ? readUint(bytes, mdhd.data + (v1 ? 20 : 12), 4) : 0;
    const duration = mdhd ? readUint(bytes, mdhd.data + (v1 ? 24 : 16), v1 ? 8 : 4) : 0;
    const id = tkhd ? readUint(bytes, tkhd.data + (bytes[tkhd.data] === 1 ? 20 : 12), 4) : 0;
    return { handler, timescale, duration, id };
  });
  const video = tracks.some(t => t.handler === "vide");
  const sound = tracks.find(t => t.handler === "soun");
  if (!sound || !sound.timescale) return { seconds: null, video };
  if (sound.duration > 0 && sound.duration < 0xffffffff) return { seconds: sound.duration / sound.timescale, video };
  // Fragmented (Safari's MediaRecorder): add up the sample durations in each fragment of the sound track.
  const trex = children(bytes, child(bytes, moov, "mvex"), "trex").find(t => readUint(bytes, t.data + 4, 4) === sound.id);
  const trexDefault = trex ? readUint(bytes, trex.data + 12, 4) : 0;
  let total = 0, fragments = 0;
  for (const moof of top.filter(b => b.type === "moof")) {
    for (const traf of children(bytes, moof, "traf")) {
      const tfhd = child(bytes, traf, "tfhd");
      if (!tfhd || readUint(bytes, tfhd.data + 4, 4) !== sound.id) continue;
      const flags = readUint(bytes, tfhd.data + 1, 3);
      let at = tfhd.data + 8;
      if (flags & 0x01) at += 8; if (flags & 0x02) at += 4;
      const fragmentDefault = flags & 0x08 ? readUint(bytes, at, 4) : trexDefault;
      for (const trun of children(bytes, traf, "trun")) {
        const runFlags = readUint(bytes, trun.data + 1, 3), count = readUint(bytes, trun.data + 4, 4);
        let entry = trun.data + 8;
        if (runFlags & 0x01) entry += 4; if (runFlags & 0x04) entry += 4;
        const fieldBytes = [0x100, 0x200, 0x400, 0x800].filter(f => runFlags & f).length * 4;
        if (count > 100_000) return { seconds: null, video };
        for (let i = 0; i < count; i++) {
          total += runFlags & 0x100 ? readUint(bytes, entry, 4) : fragmentDefault;
          entry += fieldBytes;
        }
        fragments++;
      }
    }
  }
  return { seconds: fragments ? total / sound.timescale : null, video };
}

export function audioFacts(type: string, bytes: Uint8Array): AudioFacts {
  try {
    if (type === "audio/webm") return webmFacts(bytes);
    if (type === "audio/ogg") return oggFacts(bytes);
    if (type === "audio/mp4") return mp4Facts(bytes);
  } catch { /* unreadable: unverified */ }
  return { seconds: null, video: false };
}
