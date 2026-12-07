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
  it("does not mistake longer names for active ones", () => {
    expect(checkForwardedFile("application/pdf", pdf(`${page} << /JSONData 1 /AAPL 2 /Launcher 3 >>`))).toMatchObject({ ok: true });
  });
});
