import { describe,expect,it } from "vitest";
import { captureRequestV1,jobRecordProposalV1 } from "./capture.js";
describe("proposal boundary",()=>{it("rejects extracted values without a versioned span",()=>{expect(jobRecordProposalV1.safeParse({title:{value:"x",provenance:{kind:"extracted"}},lines:[],materials:[],questions:[]}).success).toBe(false);});});
describe("browser-local capture boundary", () => {
  const acquisition = { contractVersion: "browser_local_dictation_v1", language: "en-GB", processLocally: true,
    audioUploaded: false, audioStored: false, humanEdited: false };
  const input = { contractVersion: "job_capture_v1", requested_tenant_id: "10000000-0000-4000-8000-000000000001",
    captureId: "20000000-0000-4000-8000-000000000001", fixtureId: "fixture",
    source: { kind: "browser_local_transcript", text: "Kitchen fit two new sockets at 85 pounds each", acquisition } };
  it("requires explicit local-only acquisition facts without a raw transcript", () => {
    expect(captureRequestV1.parse(input).source).toEqual(input.source);
    expect(captureRequestV1.safeParse({ ...input, source: { ...input.source,
      acquisition: { ...acquisition, processLocally: false } } }).success).toBe(false);
  });
  it.each([false, true])("strips legacy raw text and unknown acquisition keys (edited=%s)", humanEdited => {
    const parsed = captureRequestV1.parse({ ...input, source: { ...input.source,
      acquisition: { ...acquisition, humanEdited,
        rawFinalText: "Kitchen for Mr Zephyrquill fit two new sockets at 85 pounds each", unknown: "private" } } });
    expect(parsed.source).toEqual({ ...input.source, acquisition: { ...acquisition, humanEdited } });
    expect(parsed.source).not.toHaveProperty("acquisition.rawFinalText");
    expect(JSON.stringify(parsed)).not.toContain("Zephyrquill");
  });
});

describe("party clause text suggestions", () => {
  it("returns exact Unicode source offsets and stops before work details", async () => {
    const { suggestCapturePartyClause } = await import("./capture.js");
    for (const detail of [", two coats, woodwork in gloss", ". Rip out the suite", " and paint walls", ", about £900", " two coats", " four days", " in gloss"]) {
      const text = `🧱 Paint for Mr Éxample at 9 Notreal Road${detail}`;
      const suggestion = suggestCapturePartyClause(text)!;
      expect(suggestion.customer.text).toBe("Mr Éxample");
      expect(suggestion.site.text).toBe("9 Notreal Road");
      for (const field of [suggestion.customer, suggestion.site]) expect(text.slice(field.start, field.end)).toBe(field.text);
      expect(text.slice(suggestion.start, suggestion.end)).toBe("for Mr Éxample at 9 Notreal Road");
    }
  });
  it("refuses ambiguous, multiple and misleading clauses", async () => {
    const { suggestCapturePartyClause } = await import("./capture.js");
    for (const text of ["Paint for £900 at four days", "Fit for purpose at a good price", "Paint for Mr Example or Mrs Sample at 9 Notreal Road", "Paint for Mr Example at 9 Notreal Road and 4 Madeup Lane", "for Mr Example at 9 Notreal Road; for Mrs Sample at 4 Madeup Lane", "for <script>alert(1)</script> at 9 Notreal Road", "for name@example.invalid at 9 Notreal Road"]) {
      expect(suggestCapturePartyClause(text), text).toBeNull();
    }
  });
});

describe("Q134 unsure figure spans on a checked-text capture", () => {
  const base = { contractVersion: "job_capture_v1", requested_tenant_id: "10000000-0000-4000-8000-000000000001",
    captureId: "20000000-0000-4000-8000-000000000001", fixtureId: "fixture" };
  const text = "Fit fifty sockets at forty pounds each";
  it("accepts hosted words with validated spans, never on-device claims or audio", () => {
    const source = { kind: "hosted_transcript", text, unsureSpans: [{ start: 0, end: 1 }] };
    expect(captureRequestV1.parse({ ...base, source: { ...source, acquisition: { processLocally: true }, audio: "extra" } }).source).toEqual(source);
    expect(captureRequestV1.safeParse({ ...base, source: { ...source, unsureSpans: [{ start: 0, end: text.length + 1 }] } }).success).toBe(false);
  });
  const parse = (unsureSpans: unknown) => captureRequestV1.safeParse({ ...base, source: { kind: "text", text, unsureSpans } });
  it("takes ordered, non-overlapping spans inside the words, and leaves requests without them as they were", () => {
    expect(parse([{ start: 4, end: 9 }, { start: 21, end: 26 }]).success).toBe(true);
    const plain = captureRequestV1.parse({ ...base, source: { kind: "text", text } });
    expect(plain.source).toEqual({ kind: "text", text });
    expect(plain.source).not.toHaveProperty("unsureSpans");
  });
  it.each([
    ["empty list", []], ["past the end", [{ start: 30, end: 39 }]], ["backwards", [{ start: 9, end: 4 }]], ["out of order", [{ start: 21, end: 26 }, { start: 4, end: 9 }]],
    ["overlapping", [{ start: 4, end: 9 }, { start: 8, end: 12 }]], ["not whole", [{ start: 4.5, end: 9 }]], ["extra keys", [{ start: 4, end: 9, word: "fifty" }]],
    ["not a list", "4-9"],
  ])("refuses %s", (_name, spans) => { expect(parse(spans).success).toBe(false); });
  it("takes at most 200 spans", () => {
    const long = "fifty ".repeat(201).trim(), spans = (n: number) => Array.from({ length: n }, (_, i) => ({ start: i * 6, end: i * 6 + 5 }));
    expect(captureRequestV1.safeParse({ ...base, source: { kind: "text", text: long, unsureSpans: spans(200) } }).success).toBe(true);
    expect(captureRequestV1.safeParse({ ...base, source: { kind: "text", text: long, unsureSpans: spans(201) } }).success).toBe(false);
  });
  it("refuses spans sent with on-device words (never drops them quietly)", () => {
    const acquisition = { contractVersion: "browser_local_dictation_v1", language: "en-GB", processLocally: true, audioUploaded: false, audioStored: false, humanEdited: false };
    expect(captureRequestV1.safeParse({ ...base, source: { kind: "browser_local_transcript", text, acquisition, unsureSpans: [{ start: 4, end: 9 }] } }).success).toBe(false);
    expect(captureRequestV1.parse({ ...base, source: { kind: "browser_local_transcript", text, acquisition } }).source).not.toHaveProperty("unsureSpans");
  });
});
