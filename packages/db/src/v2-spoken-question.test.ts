import { describe, expect, it } from "vitest";
import { reviewAnswers, spokenQuestionAt, spokenSpan, spokenQuestionSourceV1 } from "./v2-spoken-question.js";

const source = "11111111-1111-4111-8111-111111111111";
const said = "Tile the bathroom walls. Tiles not chosen yet, she is still deciding. Paint the hall.";
const inferred = (value: string) => ({ question: { value, provenance: { kind: "inferred", note: "A human must resolve the source ambiguity" } } });

describe("spokenSpan", () => {
  it("uses the reader's cited span when it points into this source", () => {
    const stored = { question: { value: "Tiles?", provenance: { kind: "extracted", span: { sourceId: source, start: 25, end: 46 } } } };
    expect(spokenSpan(stored, source, said)).toEqual({ start: 25, end: 46 });
    expect(spokenSpan({ question: { ...stored.question, provenance: { ...stored.question.provenance, span: { sourceId: "other", start: 25, end: 46 } } } }, source, said))
      .toBeNull();
    expect(spokenSpan({ question: { ...stored.question, provenance: { kind: "extracted", span: { sourceId: source, start: 25, end: 999 } } } }, source, said))
      .toBeNull();
  });

  it("finds quoted words only when they appear exactly once in what was said", () => {
    const span = spokenSpan(inferred("Confirm inclusions: “Tiles not chosen yet”."), source, said);
    expect(span).toEqual({ start: said.indexOf("Tiles not chosen yet"), end: said.indexOf("Tiles not chosen yet") + 20 });
    expect(said.slice(span!.start, span!.end)).toBe("Tiles not chosen yet");
    expect(spokenSpan(inferred("Confirm the room: “the”."), source, "the hall and the bathroom")).toBeNull();
    expect(spokenSpan(inferred("Confirm “a skylight”."), source, said)).toBeNull();
    expect(spokenSpan(inferred("Confirm disposal and waste allowance"), source, said)).toBeNull();
  });
});

describe("spokenQuestionAt", () => {
  it("names a question by its place and refuses anything else", () => {
    const questions = [inferred("One"), inferred("Two")];
    expect(spokenQuestionAt(questions, 1)?.question?.value).toBe("Two");
    for (const index of [-1, 2, 0.5]) expect(spokenQuestionAt(questions, index)).toBeNull();
    expect(spokenQuestionAt([{ question: { value: "" } }], 0)).toBeNull();
    expect(spokenQuestionAt(null, 0)).toBeNull();
  });
});

describe("reviewAnswers", () => {
  it("matches each proposal question to one review answer with the same words", () => {
    expect(reviewAnswers(["A", "B", "A"], [{ question: "A", answer: "first" }, { question: "B", answer: null }, { question: "A", answer: "second" }]))
      .toEqual(["first", null, "second"]);
    expect(reviewAnswers(["C"], [])).toEqual([null]);
  });
});

it("a source names a proposal and a question place only", () => {
  expect(spokenQuestionSourceV1.parse({ kind: "spoken_quote", proposalId: source.toUpperCase(), questionIndex: 3 }))
    .toEqual({ kind: "spoken_quote", proposalId: source, questionIndex: 3 });
  for (const bad of [{ kind: "spoken_quote", proposalId: source, questionIndex: 200 }, { kind: "typed", proposalId: source, questionIndex: 0 },
    { kind: "spoken_quote", proposalId: source, questionIndex: 0, text: "x" }]) expect(spokenQuestionSourceV1.safeParse(bad).success).toBe(false);
});
