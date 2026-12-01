// V2-SQ-P: how long a recorded clip will play, measured from the audio frames a decoder plays, before any model call.
// Timestamps and duration fields (WebM timecodes, Ogg granule positions, MP4 mdhd/mvhd) can be edited by a client
// without changing what plays, so they are never trusted. Instead:
//  * Opus (WebM from Chrome/Firefox, Ogg from Firefox): every packet's TOC byte gives its exact frame count and frame
//    length (RFC 6716 §3.1); the clip lasts the sum.
//  * AAC-LC (MP4 from Safari/iPhone): every sample is one 1024-sample frame; the sample rate comes from the decoder's
//    own AudioSpecificConfig, not the container's timescale.
// Anything unusual (laced blocks, several streams, another codec, a malformed packet) gives `seconds: null`, and the
// route treats the clip as unverified. `video` is true when a video track is present, which the route refuses.

export type AudioFacts = { seconds: number | null; video: boolean };
const UNVERIFIED = (video = false): AudioFacts => ({ seconds: null, video });

// ---------- Opus packets ----------
/** Milliseconds one Opus packet plays, from its TOC byte, or null when the packet is malformed. */
export function opusPacketMs(packet: Uint8Array): number | null {
  if (packet.length === 0) return 0; // DTX / lost packet: plays nothing
  const toc = packet[0]!, config = toc >> 3, code = toc & 3;
  const frameMs = config < 12 ? [10, 20, 40, 60][config % 4]! : config < 16 ? [10, 20][config % 2]! : [2.5, 5, 10, 20][config % 4]!;
  let frames: number;
  if (code === 0) frames = 1;
  else if (code === 1 || code === 2) frames = 2;
  else { if (packet.length < 2) return null; frames = packet[1]! & 0x3f; if (frames === 0) return null; }
  const ms = frames * frameMs;
  return ms > 120 ? null : ms; // the specification caps a packet at 120 ms
}

// ---------- WebM (Matroska EBML) ----------
const ID = { EBML: 0x1a45dfa3, SEGMENT: 0x18538067, TRACKS: 0x1654ae6b, TRACK_ENTRY: 0xae, TRACK_TYPE: 0x83, CODEC_ID: 0x86, CLUSTER: 0x1f43b675, SIMPLEBLOCK: 0xa3, BLOCKGROUP: 0xa0, BLOCK: 0xa1 };
// Level-1 elements that end an unknown-size cluster.
const TOP_LEVEL = new Set([0x1f43b675, 0x1c53bb6b, 0x1254c367, 0x1941a469, 0x1043a770, 0x114d9b74, 0x1549a966, 0x1654ae6b]);

function readId(bytes: Uint8Array, at: number): { id: number; length: number } | null {
  const first = bytes[at];
  if (first === undefined || first === 0) return null;
  const length = Math.clz32(first) - 23;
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
  return { size: allOnes ? null : size, length };
}
type Element = { id: number; data: number; end: number; unknownSize: boolean };
function element(bytes: Uint8Array, at: number, limit: number): Element | null {
  const id = readId(bytes, at);
  if (!id) return null;
  const size = readSize(bytes, at + id.length);
  if (!size) return null;
  const data = at + id.length + size.length;
  if (size.size === null) return { id: id.id, data, end: limit, unknownSize: true };
  if (data + size.size > limit) return null;
  return { id: id.id, data, end: data + size.size, unknownSize: false };
}
const ascii = (bytes: Uint8Array, from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));

export function webmFacts(bytes: Uint8Array): AudioFacts {
  const header = element(bytes, 0, bytes.length);
  if (!header || header.id !== ID.EBML || header.unknownSize) return UNVERIFIED();
  const segment = element(bytes, header.end, bytes.length);
  if (!segment || segment.id !== ID.SEGMENT) return UNVERIFIED();
  let tracks = 0, audioOpus = false, video = false, totalMs = 0, blocks = 0, at = segment.data;
  const segmentEnd = segment.end;
  while (at < segmentEnd) {
    const child = element(bytes, at, segmentEnd);
    if (!child) return UNVERIFIED(video);
    if (child.id === ID.TRACKS) {
      let entryAt = child.data;
      while (entryAt < child.end) {
        const entry = element(bytes, entryAt, child.end);
        if (!entry || entry.unknownSize) return UNVERIFIED(video);
        if (entry.id === ID.TRACK_ENTRY) {
          tracks++;
          let fieldAt = entry.data, type = 0, codec = "";
          while (fieldAt < entry.end) {
            const field = element(bytes, fieldAt, entry.end);
            if (!field || field.unknownSize) return UNVERIFIED(video);
            if (field.id === ID.TRACK_TYPE) type = bytes[field.end - 1] ?? 0;
            if (field.id === ID.CODEC_ID) codec = ascii(bytes, field.data, field.end).replace(/\0+$/u, "");
            fieldAt = field.end;
          }
          if (type === 1 || codec.startsWith("V_")) video = true;
          if (type === 2 && codec === "A_OPUS") audioOpus = true;
        }
        entryAt = entry.end;
      }
      at = child.end;
      continue;
    }
    if (child.id === ID.CLUSTER) {
      let blockAt = child.data, end = child.end;
      while (blockAt < end) {
        if (child.unknownSize) { const peek = readId(bytes, blockAt); if (peek && TOP_LEVEL.has(peek.id)) { end = blockAt; break; } }
        const item = element(bytes, blockAt, child.end);
        if (!item || item.unknownSize) return UNVERIFIED(video);
        let block = -1, blockEnd = item.end;
        if (item.id === ID.SIMPLEBLOCK) block = item.data;
        if (item.id === ID.BLOCKGROUP) {
          let inner = item.data;
          while (inner < item.end) { const part = element(bytes, inner, item.end); if (!part || part.unknownSize) return UNVERIFIED(video); if (part.id === ID.BLOCK) { block = part.data; blockEnd = part.end; } inner = part.end; }
        }
        if (block >= 0) {
          const track = readSize(bytes, block);
          if (!track || track.size === null) return UNVERIFIED(video);
          const flags = bytes[block + track.length + 2];
          if (flags === undefined || (flags & 0x06) !== 0) return UNVERIFIED(video); // laced blocks: not what MediaRecorder writes
          const ms = opusPacketMs(bytes.subarray(block + track.length + 3, blockEnd));
          if (ms === null) return UNVERIFIED(video);
          totalMs += ms; blocks++;
        }
        blockAt = item.end;
      }
      at = end;
      continue;
    }
    if (child.unknownSize) return UNVERIFIED(video);
    at = child.end;
  }
  if (tracks !== 1 || !audioOpus || blocks === 0) return UNVERIFIED(video);
  return { seconds: totalMs / 1000, video };
}

// ---------- Ogg (Opus) ----------
export function oggFacts(bytes: Uint8Array): AudioFacts {
  let at = 0, serial: number | null = null, packet: number[] = [], packets = 0, totalMs = 0;
  while (at < bytes.length) {
    if (at + 27 > bytes.length || ascii(bytes, at, at + 4) !== "OggS" || bytes[at + 4] !== 0) return UNVERIFIED();
    const pageSerial = bytes[at + 14]! | (bytes[at + 15]! << 8) | (bytes[at + 16]! << 16) | (bytes[at + 17]! << 24);
    if (serial === null) serial = pageSerial; else if (serial !== pageSerial) return UNVERIFIED(); // one stream only
    const segments = bytes[at + 26]!, table = at + 27;
    let body = table + segments;
    if (body > bytes.length) return UNVERIFIED();
    for (let s = 0; s < segments; s++) {
      const lacing = bytes[table + s]!;
      if (body + lacing > bytes.length) return UNVERIFIED();
      for (let i = 0; i < lacing; i++) packet.push(bytes[body + i]!);
      body += lacing;
      if (lacing < 255) {
        const data = Uint8Array.from(packet); packet = [];
        if (packets === 0) { if (ascii(data, 0, 8) !== "OpusHead") return UNVERIFIED(ascii(data, 1, 7) === "theora"); }
        else if (packets === 1) { if (ascii(data, 0, 8) !== "OpusTags") return UNVERIFIED(); }
        else { const ms = opusPacketMs(data); if (ms === null) return UNVERIFIED(); totalMs += ms; }
        packets++;
      }
    }
    at = body;
  }
  if (packets < 3) return UNVERIFIED();
  return { seconds: totalMs / 1000, video: false };
}

// ---------- MP4 (ISO BMFF, AAC-LC) ----------
type Box = { type: string; data: number; end: number };
function readUint(bytes: Uint8Array, at: number, size: number): number {
  let value = 0;
  for (let i = 0; i < size; i++) value = value * 256 + (bytes[at + i] ?? 0);
  return value;
}
function boxes(bytes: Uint8Array, from: number, to: number): Box[] | null {
  const list: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    let size = readUint(bytes, at, 4), header = 8;
    const type = ascii(bytes, at + 4, at + 8);
    if (size === 1) { if (at + 16 > to) return null; size = readUint(bytes, at + 8, 8); header = 16; }
    else if (size === 0) size = to - at;
    if (size < header || at + size > to) return null;
    list.push({ type, data: at + header, end: at + size });
    at += size;
  }
  return list;
}
const kids = (bytes: Uint8Array, box: Box | undefined) => box ? boxes(bytes, box.data, box.end) ?? [] : [];
const kid = (bytes: Uint8Array, box: Box | undefined, type: string) => kids(bytes, box).find(b => b.type === type);
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

// Rates MediaRecorder actually produces for AAC; anything else (e.g. a 96 kHz claim) is not trusted.
const ACCEPTED_AAC_RATES = new Set([8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000]);

/** One MPEG-4 descriptor (tag, then a 1-4 byte length): its tag and the bounds of its body, or null if malformed. */
function descriptor(bytes: Uint8Array, at: number, end: number): { tag: number; body: number; end: number } | null {
  if (at >= end) return null;
  const tag = bytes[at]!;
  let length = 0, cursor = at + 1;
  for (let i = 0; ; i++) {
    if (i === 4 || cursor >= end) return null;
    const byte = bytes[cursor++]!;
    length = length * 128 + (byte & 0x7f);
    if (!(byte & 0x80)) break;
  }
  return cursor + length <= end ? { tag, body: cursor, end: cursor + length } : null;
}

/**
 * The AAC-LC sample rate from the decoder config inside esds, or null for anything else. The nesting is walked by its
 * declared structure (ES_Descriptor 0x03 > DecoderConfigDescriptor 0x04 > DecoderSpecificInfo 0x05), never by searching
 * for a byte, and the rate must agree with the sample entry's own rate.
 */
function aacRate(bytes: Uint8Array, mp4a: Box): number | null {
  // mp4a: 6 reserved + 2 index + 2 version + 6 reserved + 2 channels + 2 size + 4 reserved + 4 rate (16.16) = 28 bytes,
  // then 16 more bytes in a QuickTime version 1 entry or 36 in version 2 (Apple writers may use either), then boxes.
  if (mp4a.data + 28 > mp4a.end) return null;
  const version = readUint(bytes, mp4a.data + 8, 2);
  if (version > 2) return null;
  const childrenAt = mp4a.data + [28, 44, 64][version]!;
  // Version 2 keeps the real rate as a 64-bit float after the fixed part; versions 0 and 1 as 16.16 at byte 24.
  const entryRate = version === 2
    ? (childrenAt <= mp4a.end ? new DataView(bytes.buffer, bytes.byteOffset + mp4a.data + 32, 8).getFloat64(0) : 0)
    : readUint(bytes, mp4a.data + 24, 2);
  const children = boxes(bytes, childrenAt, mp4a.end) ?? [];
  // QuickTime may wrap esds in a 'wave' box.
  const wave = children.find(b => b.type === "wave");
  const esdsList = [...children, ...(wave ? boxes(bytes, wave.data, wave.end) ?? [] : [])].filter(b => b.type === "esds");
  if (esdsList.length !== 1) return null;
  const esdsBox = esdsList[0]!;
  if (esdsBox.data + 4 > esdsBox.end || bytes[esdsBox.data] !== 0) return null; // version 0
  const es = descriptor(bytes, esdsBox.data + 4, esdsBox.end);
  if (!es || es.tag !== 0x03 || es.body + 3 > es.end) return null;
  const flags = bytes[es.body + 2]!;
  let at = es.body + 3;
  if (flags & 0x80) at += 2; // dependsOn_ES_ID
  if (flags & 0x40) { if (at >= es.end) return null; at += 1 + bytes[at]!; } // URL
  if (flags & 0x20) at += 2; // OCR_ES_Id
  const config = descriptor(bytes, at, es.end);
  if (!config || config.tag !== 0x04 || config.body + 13 > config.end) return null;
  if (bytes[config.body] !== 0x40 || (bytes[config.body + 1]! >> 2) !== 0x05) return null; // MPEG-4 audio stream
  const info = descriptor(bytes, config.body + 13, config.end);
  if (!info || info.tag !== 0x05 || info.end - info.body < 2) return null;
  const first = bytes[info.body]!, second = bytes[info.body + 1]!;
  const objectType = first >> 3, index = ((first & 0x07) << 1) | (second >> 7);
  if (objectType !== 2 || index >= AAC_RATES.length) return null; // AAC-LC only (no SBR doubling, no explicit rate)
  const rate = AAC_RATES[index]!;
  return ACCEPTED_AAC_RATES.has(rate) && rate === entryRate ? rate : null;
}

export function mp4Facts(bytes: Uint8Array): AudioFacts {
  const top = boxes(bytes, 0, bytes.length);
  if (!top) return UNVERIFIED();
  const moov = top.find(b => b.type === "moov");
  if (!moov) return UNVERIFIED();
  const tracks = kids(bytes, moov).filter(b => b.type === "trak").map(trak => {
    const mdia = kid(bytes, trak, "mdia"), hdlr = kid(bytes, mdia, "hdlr"), tkhd = kid(bytes, trak, "tkhd");
    const stbl = kid(bytes, kid(bytes, mdia, "minf"), "stbl"), stsd = kid(bytes, stbl, "stsd"), stsz = kid(bytes, stbl, "stsz");
    const entries = stsd ? boxes(bytes, stsd.data + 8, stsd.end) ?? [] : [];
    return {
      handler: hdlr ? ascii(bytes, hdlr.data + 8, hdlr.data + 12) : "",
      id: tkhd ? readUint(bytes, tkhd.data + (bytes[tkhd.data] === 1 ? 20 : 12), 4) : 0,
      mp4a: entries.length === 1 && entries[0]!.type === "mp4a" ? entries[0]! : null,
      samples: stsz ? readUint(bytes, stsz.data + 8, 4) : 0,
    };
  });
  const video = tracks.some(t => t.handler === "vide");
  const sound = tracks.filter(t => t.handler === "soun");
  if (video || sound.length !== 1 || !sound[0]!.mp4a) return UNVERIFIED(video);
  const track = sound[0]!, rate = aacRate(bytes, track.mp4a!);
  if (!rate) return UNVERIFIED();
  // Every AAC-LC sample decodes to 1024 PCM samples: count samples in the sample table and in every fragment.
  let samples = track.samples, fragments = 0;
  for (const moof of top.filter(b => b.type === "moof")) {
    for (const traf of kids(bytes, moof).filter(b => b.type === "traf")) {
      const tfhd = kid(bytes, traf, "tfhd");
      if (!tfhd) return UNVERIFIED();
      if (readUint(bytes, tfhd.data + 4, 4) !== track.id) continue;
      for (const trun of kids(bytes, traf).filter(b => b.type === "trun")) { samples += readUint(bytes, trun.data + 4, 4); fragments++; }
    }
  }
  if (samples === 0 || samples > 1_000_000) return UNVERIFIED();
  void fragments;
  return { seconds: samples * 1024 / rate, video: false };
}

export function audioFacts(type: string, bytes: Uint8Array): AudioFacts {
  try {
    if (type === "audio/webm") return webmFacts(bytes);
    if (type === "audio/ogg") return oggFacts(bytes);
    if (type === "audio/mp4") return mp4Facts(bytes);
  } catch { /* unreadable: unverified */ }
  return UNVERIFIED();
}
