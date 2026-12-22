import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AnswerCard, answerFor, Materials } from "./screen";

vi.stubGlobal("React", React);

describe("materials on one job", () => {
  it("asks the question, with the form closed", () => {
    const html = renderToStaticMarkup(<Materials jobId="j"/>);
    expect(html).toContain("Did stores send more than the order?");
    expect(html).toContain("Add a stores record");
    expect(html).not.toContain("<form");
  });
  it("answers from what the server said and never from its own sum", () => {
    expect(answerFor("materials", true, {})).toEqual({ kind: "saved" });
    expect(answerFor("evaluate", true, { promptIds: ["a"] })).toEqual({ kind: "found", count: 1 });
    expect(answerFor("evaluate", true, { promptIds: [] })).toEqual({ kind: "nothing" });
    expect(answerFor("evaluate", true, { promptIds: ["old"], quarantinedComparisons: 1 })).toEqual({ kind: "hold" });
  });
  it("keeps refusals plain, with no codes", () => {
    for (const code of ["NOT_FOUND", "PROMPT_CONFLICT", "JOB_NOT_LIVE", "SOMETHING_NEW", undefined]) {
      const html = renderToStaticMarkup(<AnswerCard answer={answerFor("materials", false, { code })} jobId="j"/>);
      expect(html).toContain("role=\"alert\"");
      expect(html).not.toMatch(/[A-Z]{3,}_/);
    }
  });
});
