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
  it("keeps a whole, plain PDF and counts its pages", async () => {
    expect(await checkForwardedFile("application/pdf", pdf(page))).toEqual({ ok: true, mediaType: "application/pdf", pages: 1 });
  });
  it("keeps a complete image of the declared type", async () => {
    expect(await checkForwardedFile("image/png", generatePracticePng())).toEqual({ ok: true, mediaType: "image/png", pages: 1 });
  });
  it("refuses a type outside the list, an empty file and one over 10 MB", async () => {
    expect(await checkForwardedFile("text/html", pdf(page))).toMatchObject({ ok: false, reason: /Only PDF/u });
    expect(await checkForwardedFile("application/pdf", Buffer.alloc(0))).toMatchObject({ ok: false, reason: /empty/u });
    const big = Buffer.concat([pdf(page), Buffer.alloc(forwardedFileMaxBytes)]);
    expect(await checkForwardedFile("application/pdf", big)).toMatchObject({ ok: false, reason: /over 10 MB/u });
  });
  it("refuses bytes that don't match the declared type", async () => {
    expect(await checkForwardedFile("image/png", pdf(page))).toMatchObject({ ok: false, reason: /don't match/u });
    expect(await checkForwardedFile("application/pdf", generatePracticePng())).toMatchObject({ ok: false, reason: /don't match/u });
    expect(await checkForwardedFile("application/pdf", Buffer.from("<html><script>alert(1)</script></html>"))).toMatchObject({ ok: false });
  });
  it("refuses a damaged image and an incomplete PDF", async () => {
    expect(await checkForwardedFile("image/png", generatePracticePng().subarray(0, 60))).toMatchObject({ ok: false, reason: /incomplete or damaged/u });
    expect(await checkForwardedFile("application/pdf", Buffer.from(`%PDF-1.4\n${page}`))).toMatchObject({ ok: false, reason: /incomplete/u });
  });
  it("refuses an encrypted PDF", async () => {
    expect(await checkForwardedFile("application/pdf", pdf(`${page} trailer << /Encrypt 9 0 R >>`))).toMatchObject({ ok: false, reason: /password/u });
  });
  it.each(["JavaScript", "JS", "Launch", "EmbeddedFile", "EmbeddedFiles", "OpenAction", "AA", "RichMedia"])("refuses /%s", async name => {
    expect(await checkForwardedFile("application/pdf", pdf(`${page} 5 0 obj << /${name} 6 0 R >> endobj`)))
      .toMatchObject({ ok: false, reason: new RegExp(`active content \\(/${name}\\)`, "u") });
  });
  it("decodes #xx escapes in names and looks inside compressed object streams", async () => {
    expect(await checkForwardedFile("application/pdf", pdf(`${page} << /J#61vaScript (x) >>`))).toMatchObject({ ok: false, reason: /JavaScript/u });
    expect(await checkForwardedFile("application/pdf", objectStream("<< /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>")))
      .toMatchObject({ ok: false, reason: /active content/u });
    expect(await checkForwardedFile("application/pdf", objectStream("<< /Producer (fictional) >>"))).toMatchObject({ ok: true, pages: 1 });
  });
  it("refuses an object stream it cannot read", async () => {
    const broken = Buffer.from(`%PDF-1.5\n4 0 obj << /Type /ObjStm /Filter /LZWDecode >> stream\nnot deflate data\nendstream endobj\n${page}\n%%EOF`, "latin1");
    expect(await checkForwardedFile("application/pdf", broken)).toMatchObject({ ok: false, reason: /could not be checked/u });
  });
  it("checks a file of many tiny streams quickly, and refuses one with more than it can check", async () => {
    const streams = (n: number) => pdf(`${page}\n${"9 0 obj << >> stream\n\nendstream endobj\n".repeat(n)}`);
    let started = performance.now();
    expect(await checkForwardedFile("application/pdf", streams(15000))).toMatchObject({ ok: true });
    expect(performance.now() - started).toBeLessThan(3000);
    started = performance.now();
    expect(await checkForwardedFile("application/pdf", streams(250000))).toMatchObject({ ok: false, reason: /more than we can check/u });
    expect(performance.now() - started).toBeLessThan(3000);
  });
  it("checks 19,000 header-less streams spread over almost 10 MB within about a second", async () => {
    const gap = " ".repeat(480);
    const file = pdf(`${page}\n${`${gap}stream\n\nendstream\n`.repeat(19000)}`);
    expect(file.length).toBeGreaterThan(9 * 1024 * 1024);
    const started = performance.now();
    expect(await checkForwardedFile("application/pdf", file)).toMatchObject({ ok: true });
    expect(performance.now() - started).toBeLessThan(1000);
  });
  it("refuses 19,000 broken Flate streams spread over almost 10 MB within about a second", async () => {
    const gap = " ".repeat(470);
    const file = pdf(`${page}\n${`9 0 obj << /Filter /FlateDecode >>${gap}stream\nxx\nendstream\n`.repeat(19000)}`);
    expect(file.length).toBeGreaterThan(9 * 1024 * 1024);
    const started = performance.now();
    expect(await checkForwardedFile("application/pdf", file)).toMatchObject({ ok: false, reason: /more than we can check/u });
    expect(performance.now() - started).toBeLessThan(1000);
  });
  it("keeps a real-shaped object stream followed by a cross-reference stream", async () => {
    const xref = deflateSync(Buffer.from([1, 0, 16, 0, 1, 0, 99, 0, 2, 0, 4, 0]));
    const packed = deflateSync(Buffer.from("<< /Producer (fictional) >>", "latin1"));
    const file = Buffer.concat([Buffer.from(`%PDF-1.5\n4 0 obj << /Type /ObjStm /N 1 /First 0 /Filter /FlateDecode /Length ${packed.length} >> stream\n`, "latin1"),
      packed, Buffer.from(`\nendstream\nendobj\n${page}`, "latin1"),
      Buffer.from(`\n5 0 obj << /Type /XRef /Filter /FlateDecode /DecodeParms << /Columns 4 /Predictor 12 >> /Length ${xref.length} >> stream\n`, "latin1"),
      xref, Buffer.from("\nendstream\nendobj\nstartxref\n0\n%%EOF\n", "latin1")]);
    expect(await checkForwardedFile("application/pdf", file)).toMatchObject({ ok: true, pages: 1 });
  });
  it("sees an object stream behind nested /DecodeParms and refuses one that isn't plain Flate", async () => {
    const hex = Buffer.from("<< /OpenAction 6 0 R >>", "latin1").toString("hex");
    const hexed = pdf(`4 0 obj << /Type /ObjStm /DecodeParms << /Predictor 1 >> /Filter /ASCIIHexDecode /N 1 /First 0 >> stream\n${hex}>\nendstream endobj\n${page}`);
    expect(await checkForwardedFile("application/pdf", hexed)).toMatchObject({ ok: false, reason: /could not be checked/u });
    const chained = pdf(`4 0 obj << /Type /ObjStm /Filter [/ASCII85Decode /FlateDecode] >> stream\nzz\nendstream endobj\n${page}`);
    expect(await checkForwardedFile("application/pdf", chained)).toMatchObject({ ok: false, reason: /could not be checked/u });
    const packed = deflateSync(Buffer.from("<< /JS (x) >>", "latin1"));
    const nested = Buffer.concat([Buffer.from(`%PDF-1.5\n4 0 obj << /Type /ObjStm /DecodeParms << /Columns 1 >> /Filter [/FlateDecode] >> stream\n`, "latin1"),
      packed, Buffer.from(`\nendstream endobj\n${page}\n%%EOF`, "latin1")]);
    expect(await checkForwardedFile("application/pdf", nested)).toMatchObject({ ok: false, reason: /active content \(\/JS\)/u });
  });
  it("does not mistake longer names for active ones", async () => {
    expect(await checkForwardedFile("application/pdf", pdf(`${page} << /JSONData 1 /AAPL 2 /Launcher 3 >>`))).toMatchObject({ ok: true });
  });
  // Desktop Codex P1-1: escaped keys and names are read decoded, so /F#69lter and /Obj#53tm hide nothing.
  it("reads escaped /Filter, /Type /ObjStm and /Encrypt as their decoded names", async () => {
    const packed = deflateSync(Buffer.from("5 0 obj << /S /JavaScript /JS (app.alert(1)) >> endobj", "latin1"));
    const escaped = (dictionary: string) => Buffer.concat([Buffer.from(`%PDF-1.5\n4 0 obj << ${dictionary} /Length ${packed.length} >> stream\n`, "latin1"),
      packed, Buffer.from(`\nendstream endobj\n${page}\n%%EOF`, "latin1")]);
    expect(await checkForwardedFile("application/pdf", escaped("/Type /ObjStm /F#69lter /FlateDecode"))).toMatchObject({ ok: false, reason: /active content/u });
    expect(await checkForwardedFile("application/pdf", escaped("/Type /ObjStm /Filter /Fl#61teDecode"))).toMatchObject({ ok: false, reason: /active content/u });
    expect(await checkForwardedFile("application/pdf", escaped("/Type /Obj#53tm /F#69lter [/ASCIIHexDecode /FlateDecode]"))).toMatchObject({ ok: false, reason: /could not be checked/u });
    expect(await checkForwardedFile("application/pdf", pdf(`${page} trailer << /Encr#79pt 9 0 R >>`))).toMatchObject({ ok: false, reason: /password/u });
  });
  // Desktop Codex P1-2: a stream that fails still spends the allowance, and one that would overrun it stops at once.
  it("refuses streams that inflate past the allowance, broken or not, within about a second", async () => {
    const bomb = deflateSync(Buffer.alloc(8 * 1024 * 1024)); // about 8 KB that inflates to 8 MB
    const broken = Buffer.concat([bomb.subarray(0, bomb.length - 8), Buffer.from("garbage!")]);
    const many = (body: Buffer, count: number) => Buffer.concat([Buffer.from("%PDF-1.5\n", "latin1"),
      ...Array.from({ length: count }, (_, at) => Buffer.concat([Buffer.from(`${at + 10} 0 obj << /Filter /FlateDecode /Length ${body.length} >> stream\n`, "latin1"),
        body, Buffer.from("\nendstream endobj\n", "latin1")])), Buffer.from(`${page}\n%%EOF`, "latin1")]);
    for (const file of [many(broken, 400), many(bomb, 400)]) {
      expect(file.length).toBeLessThan(forwardedFileMaxBytes);
      const started = performance.now();
      expect(await checkForwardedFile("application/pdf", file)).toMatchObject({ ok: false, reason: /more than we can check/u });
      expect(performance.now() - started).toBeLessThan(1500);
    }
    // One stream bigger than the whole allowance stops as soon as it passes it.
    const huge = deflateSync(Buffer.alloc(80 * 1024 * 1024));
    expect(await checkForwardedFile("application/pdf", many(huge, 1))).toMatchObject({ ok: false, reason: /more than we can check/u });
    // A few ordinary streams are still kept.
    expect(await checkForwardedFile("application/pdf", many(deflateSync(Buffer.from("BT /F1 12 Tf (Invoice) Tj ET")), 50))).toMatchObject({ ok: true });
  });
  // Outside review (V7, P1): a small file whose stream inflates to dense #xx escapes or a flood of names took ~19 s and
  // several GB to check, since whole streams were decoded. Only short name tokens are decoded now, under a budget.
  it("checks a stream of dense #xx escapes or of millions of names quickly, refusing a flood of names", async () => {
    const one = (inner: string) => {
      const packed = deflateSync(Buffer.from(inner, "latin1"));
      return Buffer.concat([Buffer.from(`%PDF-1.5\n9 0 obj << /Filter /FlateDecode /Length ${packed.length} >> stream\n`, "latin1"),
        packed, Buffer.from(`\nendstream endobj\n${page}\n%%EOF`, "latin1")]);
    };
    const size = 60 * 1024 * 1024;
    for (const [unit, expected] of [["#41", { ok: true, pages: 1 }], ["/#41", { ok: false, reason: /more than we can check/u }],
      ["/A ", { ok: false, reason: /more than we can check/u }]] as const) {
      const file = one(unit.repeat(Math.floor(size / unit.length)));
      expect(file.length).toBeLessThan(100 * 1024);
      const started = performance.now();
      expect(await checkForwardedFile("application/pdf", file)).toMatchObject(expected);
      expect(performance.now() - started).toBeLessThan(5000);
    }
    // An escaped active name inside a long stream of other names is still found.
    expect(await checkForwardedFile("application/pdf", one(`${"/A ".repeat(100000)}/J#61vaScript (x)`))).toMatchObject({ ok: false, reason: /active content \(\/JavaScript\)/u });
  }, 60000);
  // Desktop Codex P2: an image must have real structure, not only its first and last bytes.
  it("keeps a structurally whole JPEG and WebP and refuses ones with no image in them", async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0x12, 0x34, 0xff, 0xd9]);
    expect(await checkForwardedFile("image/jpeg", jpeg)).toEqual({ ok: true, mediaType: "image/jpeg", pages: 1 });
    expect(await checkForwardedFile("image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0x00, 0xff, 0xd9]))).toMatchObject({ ok: false, reason: /incomplete or damaged/u });
    const noFrame = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0x12, 0xff, 0xd9]);
    expect(await checkForwardedFile("image/jpeg", noFrame)).toMatchObject({ ok: false, reason: /incomplete or damaged/u });
    const chunk = (name: string, data: Buffer) => {
      const head = Buffer.alloc(8); head.write(name, 0, "latin1"); head.writeUInt32LE(data.length, 4);
      return Buffer.concat([head, data, Buffer.alloc(data.length % 2)]);
    };
    const webp = (...chunks: Buffer[]) => {
      const body = Buffer.concat([Buffer.from("WEBP", "latin1"), ...chunks]), head = Buffer.alloc(8);
      head.write("RIFF", 0, "latin1"); head.writeUInt32LE(body.length, 4);
      return Buffer.concat([head, body]);
    };
    const lossless = chunk("VP8L", Buffer.from([0x2f, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    const lossy = chunk("VP8 ", Buffer.from([0, 0, 0, 0x9d, 0x01, 0x2a, 1, 0, 1, 0]));
    const extended = chunk("VP8X", Buffer.alloc(10));
    for (const file of [webp(lossless), webp(lossy), webp(extended, lossless)]) {
      expect(await checkForwardedFile("image/webp", file)).toEqual({ ok: true, mediaType: "image/webp", pages: 1 });
    }
    // Desktop Codex round 3: a header with no picture, a frame that doesn't start like one, or chunks that don't fit.
    for (const file of [webp(extended), webp(chunk("VP8L", Buffer.alloc(10))), webp(chunk("EXIF", Buffer.alloc(10))),
      webp(lossless, extended), webp(lossless).subarray(0, 24), Buffer.concat([webp(lossless), Buffer.alloc(4)])]) {
      expect(await checkForwardedFile("image/webp", file)).toMatchObject({ ok: false });
    }
  });
  // Desktop Codex round 3: NUL is PDF whitespace, and a filter given by reference can hide a packed object stream.
  it("reads names that end in NUL and refuses a stream whose filter or type is a reference", async () => {
    for (const name of ["OpenAction", "JavaScript", "JS"]) {
      expect(await checkForwardedFile("application/pdf", pdf(`${page} 5 0 obj << /${name}\0 6 0 R >> endobj`)))
        .toMatchObject({ ok: false, reason: new RegExp(`active content \\(/${name}\\)`, "u") });
    }
    expect(await checkForwardedFile("application/pdf", pdf(`${page} trailer << /Encrypt\0 9 0 R >>`))).toMatchObject({ ok: false, reason: /password/u });
    const packed = deflateSync(Buffer.from("5 0 obj << /OpenAction << /S /JavaScript /JS (x) >> >> endobj", "latin1"));
    const referenced = (dictionary: string) => Buffer.concat([Buffer.from(`%PDF-1.5\n4 0 obj << ${dictionary} /Length ${packed.length} >> stream\n`, "latin1"),
      packed, Buffer.from(`\nendstream endobj\n9 0 obj /FlateDecode endobj\n${page}\n%%EOF`, "latin1")]);
    expect(await checkForwardedFile("application/pdf", referenced("/Type /ObjStm /Filter 9 0 R"))).toMatchObject({ ok: false, reason: /could not be checked/u });
    expect(await checkForwardedFile("application/pdf", referenced("/Type 9 0 R /Filter /FlateDecode"))).toMatchObject({ ok: false });
    expect(await checkForwardedFile("application/pdf", referenced("/Type\0/ObjStm\0/Filter\0/FlateDecode"))).toMatchObject({ ok: false, reason: /active content/u });
  });
});
