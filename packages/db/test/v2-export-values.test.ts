import { expect, it } from "vitest";
import { withoutSecrets } from "../src/v2-export-values.js";

it("drops secret names recursively and redacts credentials inside innocent fields and arrays", () => {
  const ordinary = { title: "Fit two doors", cost: 0, ready: false, missing: null, sha256: "a".repeat(64) };
  const links = ["Bearer fictional", "https://example.invalid/reply/" + "b".repeat(43), "api_key=example",
    "eyJfake.header.signature", "sk-" + "x".repeat(30), "https://user:pass@example.invalid/"];
  expect(withoutSecrets({ ...ordinary, details: [{ sessionId: "hidden", apiKey: "hidden", links }] }))
    .toEqual({ ...ordinary, details: [{ links: links.map(() => "[redacted]") }] });
});

it("filters the frozen copy of a capture as well as its readable words", () => {
  const text = "Bearer fictional";
  const copy = { content_bytes: "\\x" + Buffer.from(text).toString("hex"), content_text: text };
  expect(withoutSecrets({ frozen_input: copy })).toEqual({ frozen_input: { content_text: "[redacted]" } });
  expect(withoutSecrets({ ...copy, kind: "deepgram_transcript", content_text: "old words",
    acquisition_metadata: { originalText: "note", rawTranscript: "words" } }))
    .toEqual({ kind: "deepgram_transcript", acquisition_metadata: {} });
});
