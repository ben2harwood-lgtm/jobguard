import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { checkForwardedFile, forwardedFileMaxBytes } from "./v2-inbound-file-check.js";
import { generatePracticePng } from "./practice-proof-image.js";

const pdf = (body: string) => Buffer.from(`%PDF-1.4\n${body}\n%%EOF\n`, "latin1");
const page = "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj 2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj 3 0 obj << /Type /Page >> endobj";
const objectStream = (inner: string) => {
  const packed = deflateSync(Buffer.from(inner, "latin1"));
  return Buffer.concat([Buffer.from(`%PDF-1.5\n4 0 obj << /Type /ObjStm /Filter /FlateDecode /Length ${packed.length} >> stream\n`, "latin1"),
    packed, Buffer.from(`\nendstream endobj\n${page}\n%%EOF`, "latin1")]);
};

describe("K6B forwarded file checks", () => {
  it("keeps a whole, plain PDF and counts its pages", () => {
    expect(checkForwardedFile("application/pdf", pdf(page))).toEqual({ ok: true, mediaType: "application/pdf", pages: 1 });
  });
  it("keeps a complete image of the declared type", () => {
    expect(checkForwardedFile("image/png", generatePracticePng())).toEqual({ ok: true, mediaType: "image/png", pages: 1 });
  });
  it("refuses a type outside the list, an empty file and one over 10 MB", () => {
    expect(checkForwardedFile("text/html", pdf(page))).toMatchObject({ ok: false, reason: /Only PDF/u });
    expect(checkForwardedFile("application/pdf", Buffer.alloc(0))).toMatchObject({ ok: false, reason: /empty/u });
    const big = Buffer.concat([pdf(page), Buffer.alloc(forwardedFileMaxBytes)]);
    expect(checkForwardedFile("application/pdf", big)).toMatchObject({ ok: false, reason: /over 10 MB/u });
  });
  it("refuses bytes that don't match the declared type", () => {
    expect(checkForwardedFile("image/png", pdf(page))).toMatchObject({ ok: false, reason: /don't match/u });
    expect(checkForwardedFile("application/pdf", generatePracticePng())).toMatchObject({ ok: false, reason: /don't match/u });
    expect(checkForwardedFile("application/pdf", Buffer.from("<html><script>alert(1)</script></html>"))).toMatchObject({ ok: false });
  });
  it("refuses a damaged image and an incomplete PDF", () => {
    expect(checkForwardedFile("image/png", generatePracticePng().subarray(0, 60))).toMatchObject({ ok: false, reason: /incomplete or damaged/u });
    expect(checkForwardedFile("application/pdf", Buffer.from(`%PDF-1.4\n${page}`))).toMatchObject({ ok: false, reason: /incomplete/u });
  });
  it("refuses an encrypted PDF", () => {
    expect(checkForwardedFile("application/pdf", pdf(`${page} trailer << /Encrypt 9 0 R >>`))).toMatchObject({ ok: false, reason: /password/u });
  });
  it.each(["JavaScript", "JS", "Launch", "EmbeddedFile", "EmbeddedFiles", "OpenAction", "AA", "RichMedia"])("refuses /%s", name => {
    expect(checkForwardedFile("application/pdf", pdf(`${page} 5 0 obj << /${name} 6 0 R >> endobj`)))
      .toMatchObject({ ok: false, reason: new RegExp(`active content \\(/${name}\\)`, "u") });
  });
  it("decodes #xx escapes in names and looks inside compressed object streams", () => {
    expect(checkForwardedFile("application/pdf", pdf(`${page} << /J#61vaScript (x) >>`))).toMatchObject({ ok: false, reason: /JavaScript/u });
    expect(checkForwardedFile("application/pdf", objectStream("<< /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>")))
      .toMatchObject({ ok: false, reason: /active content/u });
    expect(checkForwardedFile("application/pdf", objectStream("<< /Producer (fictional) >>"))).toMatchObject({ ok: true, pages: 1 });
  });
  it("refuses an object stream it cannot read", () => {
    const broken = Buffer.from(`%PDF-1.5\n4 0 obj << /Type /ObjStm /Filter /LZWDecode >> stream\nnot deflate data\nendstream endobj\n${page}\n%%EOF`, "latin1");
    expect(checkForwardedFile("application/pdf", broken)).toMatchObject({ ok: false, reason: /could not be checked/u });
  });
  it("checks a file of many tiny streams quickly, and refuses one with more than it can check", () => {
    const streams = (n: number) => pdf(`${page}\n${"9 0 obj << >> stream\n\nendstream endobj\n".repeat(n)}`);
    let started = performance.now();
    expect(checkForwardedFile("application/pdf", streams(15000))).toMatchObject({ ok: true });
    expect(performance.now() - started).toBeLessThan(3000);
    started = performance.now();
    expect(checkForwardedFile("application/pdf", streams(250000))).toMatchObject({ ok: false, reason: /more than we can check/u });
    expect(performance.now() - started).toBeLessThan(3000);
  });
  it("checks 19,000 header-less streams spread over almost 10 MB within about a second", () => {
    const gap = " ".repeat(480);
    const file = pdf(`${page}\n${`${gap}stream\n\nendstream\n`.repeat(19000)}`);
    expect(file.length).toBeGreaterThan(9 * 1024 * 1024);
    const started = performance.now();
    expect(checkForwardedFile("application/pdf", file)).toMatchObject({ ok: true });
    expect(performance.now() - started).toBeLessThan(1000);
  });
  it("refuses 19,000 broken Flate streams spread over almost 10 MB within about a second", () => {
    const gap = " ".repeat(470);
    const file = pdf(`${page}\n${`9 0 obj << /Filter /FlateDecode >>${gap}stream\nxx\nendstream\n`.repeat(19000)}`);
    expect(file.length).toBeGreaterThan(9 * 1024 * 1024);
    const started = performance.now();
    expect(checkForwardedFile("application/pdf", file)).toMatchObject({ ok: false, reason: /more than we can check/u });
    expect(performance.now() - started).toBeLessThan(1000);
  });
  it("keeps a real-shaped object stream followed by a cross-reference stream", () => {
    const xref = deflateSync(Buffer.from([1, 0, 16, 0, 1, 0, 99, 0, 2, 0, 4, 0]));
    const packed = deflateSync(Buffer.from("<< /Producer (fictional) >>", "latin1"));
    const file = Buffer.concat([Buffer.from(`%PDF-1.5\n4 0 obj << /Type /ObjStm /N 1 /First 0 /Filter /FlateDecode /Length ${packed.length} >> stream\n`, "latin1"),
      packed, Buffer.from(`\nendstream\nendobj\n${page}`, "latin1"),
      Buffer.from(`\n5 0 obj << /Type /XRef /Filter /FlateDecode /DecodeParms << /Columns 4 /Predictor 12 >> /Length ${xref.length} >> stream\n`, "latin1"),
      xref, Buffer.from("\nendstream\nendobj\nstartxref\n0\n%%EOF\n", "latin1")]);
    expect(checkForwardedFile("application/pdf", file)).toMatchObject({ ok: true, pages: 1 });
  });
  it("sees an object stream behind nested /DecodeParms and refuses one that isn't plain Flate", () => {
    const hex = Buffer.from("<< /OpenAction 6 0 R >>", "latin1").toString("hex");
    const hexed = pdf(`4 0 obj << /Type /ObjStm /DecodeParms << /Predictor 1 >> /Filter /ASCIIHexDecode /N 1 /First 0 >> stream\n${hex}>\nendstream endobj\n${page}`);
    expect(checkForwardedFile("application/pdf", hexed)).toMatchObject({ ok: false, reason: /could not be checked/u });
    const chained = pdf(`4 0 obj << /Type /ObjStm /Filter [/ASCII85Decode /FlateDecode] >> stream\nzz\nendstream endobj\n${page}`);
    expect(checkForwardedFile("application/pdf", chained)).toMatchObject({ ok: false, reason: /could not be checked/u });
    const packed = deflateSync(Buffer.from("<< /JS (x) >>", "latin1"));
    const nested = Buffer.concat([Buffer.from(`%PDF-1.5\n4 0 obj << /Type /ObjStm /DecodeParms << /Columns 1 >> /Filter [/FlateDecode] >> stream\n`, "latin1"),
      packed, Buffer.from(`\nendstream endobj\n${page}\n%%EOF`, "latin1")]);
    expect(checkForwardedFile("application/pdf", nested)).toMatchObject({ ok: false, reason: /active content \(\/JS\)/u });
  });
  it("does not mistake longer names for active ones", () => {
    expect(checkForwardedFile("application/pdf", pdf(`${page} << /JSONData 1 /AAPL 2 /Launcher 3 >>`))).toMatchObject({ ok: true });
  });
});
