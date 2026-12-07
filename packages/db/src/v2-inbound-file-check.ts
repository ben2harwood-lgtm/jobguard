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

function activeName(text: string): string | null {
  for (const match of text.matchAll(nameToken)) {
    const name = decodeName(match[1]!);
    if (activeNames.has(name)) return name;
  }
  return null;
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
  return header >= 0 ? window.slice(header) : window;
}

const filterNames = (dictionary: string): string[] | null => {
  const filter = dictionary.match(filterEntry);
  return filter ? [...filter[1]!.matchAll(nameToken)].map(match => decodeName(match[1]!)) : null;
};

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
    if (objectStream && !readableObjectStream(dictionary)) {
      unreadableObjectStream = true;
    } else if (filterNames(dictionary)?.includes("FlateDecode")) {
      // Only a Flate stream can be read; trying every other stream would cost a failed inflate each.
      if (++flate > maxFlateStreams) return { texts, unreadableObjectStream, tooLarge: true };
      try {
        const out = inflateSync(bytes.subarray(start, end), { maxOutputLength: 32 * 1024 * 1024 });
        total += out.length;
        if (total > 64 * 1024 * 1024) return { texts, unreadableObjectStream, tooLarge: true };
        texts.push(out.toString("latin1"));
      } catch {
        if (objectStream) unreadableObjectStream = true;
      }
    }
    // Step past "endstream" itself, so its own "stream\n" is never read as the start of another stream.
    pattern.lastIndex = end + "endstream".length;
  }
  return { texts, unreadableObjectStream, tooLarge: false };
}

function checkPdf(bytes: Buffer): ForwardedFileCheck {
  const text = bytes.toString("latin1");
  if (!/%%EOF\s*$/u.test(text.slice(-1024))) return refuse("This PDF is incomplete");
  if (/\/Encrypt\b/u.test(text)) return refuse("This PDF is password protected");
  const streams = inflatedStreams(text, bytes);
  if (streams.tooLarge) return refuse("This PDF expands to more than we can check");
  if (streams.unreadableObjectStream) return refuse("Part of this PDF could not be checked");
  for (const part of [text, ...streams.texts]) {
    if (/\/Encrypt\b/u.test(part)) return refuse("This PDF is password protected");
    const name = activeName(part);
    if (name) return refuse(`This PDF has active content (/${name}), so it was not kept`);
  }
  const pages = [text, ...streams.texts].reduce((sum, part) => sum + (part.match(/\/Type\s*\/Page(?![a-zA-Z])/gu)?.length ?? 0), 0);
  return { ok: true, mediaType: "application/pdf", pages: Math.max(1, pages) };
}

export function checkForwardedFile(declaredType: string, bytes: Buffer): ForwardedFileCheck {
  if (!(forwardedFileTypes as readonly string[]).includes(declaredType)) return refuse("Only PDF, JPEG, PNG and WebP files can be kept");
  if (bytes.length === 0) return refuse("The file is empty");
  if (bytes.length > forwardedFileMaxBytes) return refuse("The file is over 10 MB");
  const actual = sniff(bytes);
  if (actual !== declaredType) return refuse("The file's contents don't match its type");
  if (actual === "application/pdf") return checkPdf(bytes);
  if (!hasCompleteImage(bytes, actual)) return refuse("The image is incomplete or damaged");
  return { ok: true, mediaType: actual, pages: 1 };
}
