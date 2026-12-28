import { inflateSync } from "node:zlib";
import { hasCompleteImage } from "./evidence.js";

/**
 * K6B: the checks a forwarded merchant file must pass before it is kept. The declared type must match the
 * file's own bytes; images go through the evidence path's hasCompleteImage; a PDF must be whole, unencrypted
 * and free of active content. A refused file is not kept: its message waits with the reason.
 */
export const forwardedFileTypes = ["application/pdf", "image/jpeg", "image/png", "image/webp"] as const;
export type ForwardedFileType = (typeof forwardedFileTypes)[number];
export const forwardedFileMaxBytes = 10 * 1024 * 1024;

export type ForwardedFileCheck =
  | { ok: true; mediaType: ForwardedFileType; pages: number }
  | { ok: false; reason: string };

const refuse = (reason: string): ForwardedFileCheck => ({ ok: false, reason });

function sniff(bytes: Buffer): ForwardedFileType | null {
  if (/^%PDF-1\.[0-7]/u.test(bytes.toString("latin1", 0, 8))) return "application/pdf";
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

// PDF names that run code, open other things or carry other files. Matched after #xx escapes are decoded,
// so /J#61vaScript is caught as /JavaScript.
const activeNames = new Set(["JavaScript", "JS", "Launch", "EmbeddedFile", "EmbeddedFiles", "OpenAction", "AA", "RichMedia",
  "XFA", "SubmitForm", "ImportData", "GoToR", "GoToE"]);
const nameToken = /\/([^\s/<>[\](){}%]+)/gu;
const decodeName = (raw: string) => raw.replace(/#([0-9a-f]{2})/giu, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
// Outside review (V7, P1): only name tokens are decoded, never whole streams, and only short ones: a PDF name is at most
// 127 bytes, and every name compared here is far shorter. Across the whole file at most maxNameTokens names are read;
// a file with more is refused as more than can be checked, so dense escapes can't stall the server or fill its memory.
const maxNameLength = 127 * 3;
const maxNameTokens = 2_000_000;
type NameBudget = { left: number };
type NameScan = { encrypt: boolean; active: string | null; pages: number } | "too_many";
const nameOf = (raw: string) => raw.length > maxNameLength ? null : raw.includes("#") ? decodeName(raw) : raw;

/** One pass over a part's name tokens: /Encrypt, the first active name, and /Type /Page entries (pages). */
function scanNames(part: string, budget: NameBudget): NameScan {
  let encrypt = false, pages = 0, previous: { name: string | null; end: number } | null = null;
  for (const match of part.matchAll(nameToken)) {
    if (--budget.left < 0) return "too_many";
    const name = nameOf(match[1]!);
    if (name !== null && activeNames.has(name)) return { encrypt, active: name, pages };
    if (name === "Encrypt") encrypt = true;
    if (name === "Page" && previous?.name === "Type" && /^\s*$/u.test(part.slice(previous.end, match.index))) pages += 1;
    previous = { name, end: match.index + match[0].length };
  }
  return { encrypt, active: null, pages };
}

// A stream's dictionary is read back to its own "N G obj" header, within a bounded window, so nested
// dictionaries such as /DecodeParms don't hide /Type /ObjStm and the look-back never grows with the file.
const dictionaryWindow = 4096;
const maxStreams = 20000;
// Each Flate stream costs one inflate, even a broken one; a real invoice has far fewer than this.
const maxFlateStreams = 5000;
const filterEntry = /\/Filter\s*(\[[^\]]*\]|\/[^\s/<>[\](){}%]+)/u;

function streamDictionary(text: string, streamAt: number): string {
  // Search only inside the window: lastIndexOf on the whole text would walk back to the start when there is no header.
  const window = text.slice(Math.max(0, streamAt - dictionaryWindow), streamAt);
  const header = window.lastIndexOf("obj");
  // Names are compared decoded, so /F#69lter is /Filter and /Obj#53tm is /ObjStm. Only its name tokens are decoded.
  return (header >= 0 ? window.slice(header) : window).replace(nameToken, (token, raw: string) => `/${nameOf(raw) ?? raw}`);
}

const filterNames = (dictionary: string): string[] | null => {
  const filter = dictionary.match(filterEntry);
  return filter ? [...filter[1]!.matchAll(nameToken)].map(match => match[1]!) : null;
};
// Deflate expands at most about 1032 to 1; a stream that fails is charged that much (or what is left), since the
// work it did before failing can't be measured.
const maxFlateRatio = 1032;
const maxInflatedTotal = 64 * 1024 * 1024;

// A /Filter or /Type given by reference ("/Filter 9 0 R") can't be read from the dictionary itself.
const indirectEntry = /\/(?:Filter|Type)\s+\d+\s+\d+\s+R\b/u;

/** An object stream is read only when it is plain or plain Flate; anything else can't be checked. */
function readableObjectStream(dictionary: string): boolean {
  const names = filterNames(dictionary);
  return names === null || (names.length === 1 && names[0] === "FlateDecode");
}

/** Every stream body that inflates, so dictionaries packed in object streams are checked too (total output capped). */
function inflatedStreams(text: string, bytes: Buffer): { texts: string[]; unreadableObjectStream: boolean; tooLarge: boolean } {
  const texts: string[] = [];
  let unreadableObjectStream = false, total = 0, count = 0, flate = 0;
  const pattern = /stream\r?\n/gu;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const start = match.index + match[0].length;
    const end = text.indexOf("endstream", start);
    if (end < 0) break;
    if (++count > maxStreams) return { texts, unreadableObjectStream, tooLarge: true };
    const dictionary = streamDictionary(text, match.index);
    const objectStream = /\/Type\s*\/ObjStm\b/u.test(dictionary);
    if (indirectEntry.test(dictionary) || (objectStream && !readableObjectStream(dictionary))) {
      // Any stream whose type or filter is only a reference could be a packed object stream we can't see into.
      unreadableObjectStream = true;
    } else if (filterNames(dictionary)?.includes("FlateDecode")) {
      // Only a Flate stream can be read; trying every other stream would cost a failed inflate each.
      if (++flate > maxFlateStreams) return { texts, unreadableObjectStream, tooLarge: true };
      // Each inflate may produce only what is left of the whole allowance, so no stream, kept or failed, works past it.
      const left = maxInflatedTotal - total;
      try {
        const out = inflateSync(bytes.subarray(start, end), { maxOutputLength: Math.max(1, left) });
        total += out.length;
        texts.push(pdfText(out, true));
      } catch (error) {
        if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") return { texts, unreadableObjectStream, tooLarge: true };
        total += Math.min(left, (end - start) * maxFlateRatio);
        if (objectStream) unreadableObjectStream = true;
      }
      if (total >= maxInflatedTotal) return { texts, unreadableObjectStream, tooLarge: true };
    }
    // Step past "endstream" itself, so its own "stream\n" is never read as the start of another stream.
    pattern.lastIndex = end + "endstream".length;
  }
  return { texts, unreadableObjectStream, tooLarge: false };
}

// PDF counts NUL as whitespace and JavaScript's \s doesn't, so names are scanned in a copy where NUL is a space.
// A byte loop, since a regex replace over megabytes of NUL is far slower. The input buffer is copied, never changed.
function pdfText(raw: Buffer, owned = false): string {
  const copy = owned ? raw : Buffer.from(raw);
  for (let at = 0; at < copy.length; at += 1) if (copy[at] === 0) copy[at] = 0x20;
  return copy.toString("latin1");
}

function checkPdf(bytes: Buffer): ForwardedFileCheck {
  const text = pdfText(bytes);
  if (!/%%EOF\s*$/u.test(text.slice(-1024))) return refuse("This PDF is incomplete");
  const budget: NameBudget = { left: maxNameTokens };
  const outer = scanNames(text, budget);
  if (outer === "too_many") return refuse("This PDF expands to more than we can check");
  if (outer.encrypt) return refuse("This PDF is password protected");
  const streams = inflatedStreams(text, bytes);
  if (streams.tooLarge) return refuse("This PDF expands to more than we can check");
  if (streams.unreadableObjectStream) return refuse("Part of this PDF could not be checked");
  let pages = 0;
  for (const [index, part] of [text, ...streams.texts].entries()) {
    const scan = index === 0 ? outer : scanNames(part, budget);
    if (scan === "too_many") return refuse("This PDF expands to more than we can check");
    if (scan.encrypt) return refuse("This PDF is password protected");
    if (scan.active) return refuse(`This PDF has active content (/${scan.active}), so it was not kept`);
    pages += scan.pages;
  }
  return { ok: true, mediaType: "application/pdf", pages: Math.max(1, pages) };
}

/** A JPEG must reach a frame header with a real size, then scan data, through well-formed segments. */
function readableJpeg(bytes: Buffer): boolean {
  let offset = 2, frame = false;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return false;
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) { offset += 1; continue; }
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) return false;
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > bytes.length) return false;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      frame = length >= 8 && bytes.readUInt16BE(offset + 5) > 0 && bytes.readUInt16BE(offset + 7) > 0;
    }
    if (marker === 0xda) return frame && offset + 2 + length < bytes.length - 2;
    offset += 2 + length;
  }
  return false;
}

/** A WebP's RIFF size must be the file's, its chunks must tile it exactly, and it must hold a real VP8, VP8L or
 * animation frame chunk: an extended-format header (VP8X) on its own has no picture in it. */
function readableWebp(bytes: Buffer): boolean {
  if (bytes.length < 20 || bytes.readUInt32LE(4) + 8 !== bytes.length) return false;
  let offset = 12, frame = false, first = true;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) return false;
    const chunk = bytes.toString("latin1", offset, offset + 4), size = bytes.readUInt32LE(offset + 4), data = offset + 8;
    if (data + size > bytes.length) return false;
    if (chunk === "VP8X" && !first) return false;
    if (chunk === "VP8 ") frame ||= size >= 10 && bytes[data + 3] === 0x9d && bytes[data + 4] === 0x01 && bytes[data + 5] === 0x2a;
    if (chunk === "VP8L") frame ||= size >= 5 && bytes[data] === 0x2f;
    if (chunk === "ANMF") frame ||= size > 16;
    first = false;
    offset = data + size + (size % 2);
  }
  return frame && offset === bytes.length;
}

export async function checkForwardedFile(declaredType: string, bytes: Buffer): Promise<ForwardedFileCheck> {
  if (!(forwardedFileTypes as readonly string[]).includes(declaredType)) return refuse("Only PDF, JPEG, PNG and WebP files can be kept");
  if (bytes.length === 0) return refuse("The file is empty");
  if (bytes.length > forwardedFileMaxBytes) return refuse("The file is over 10 MB");
  const actual = sniff(bytes);
  if (actual !== declaredType) return refuse("The file's contents don't match its type");
  if (actual === "application/pdf") return checkPdf(bytes);
  // The evidence path's PNG check streams the image data, so it answers asynchronously; it must be awaited.
  if (!(await hasCompleteImage(bytes, actual)) || (actual === "image/jpeg" && !readableJpeg(bytes)) || (actual === "image/webp" && !readableWebp(bytes))) {
    return refuse("The image is incomplete or damaged");
  }
  return { ok: true, mediaType: actual, pages: 1 };
}
