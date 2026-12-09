import React from "react";
import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { V2SpokenQuestions, confirmCommand } from "./v2-spoken-questions";

const offer = { proposalId: "22222222-2222-4222-8222-222222222222", captureId: "33333333-3333-4333-8333-333333333333", questionIndex: 2,
  question: "Tiles not chosen yet", reviewAnswer: null, said: null };

it("shows a loading state and says nothing is added or sent until pressed", () => {
  const html = renderToStaticMarkup(<V2SpokenQuestions jobId="11111111-1111-4111-8111-111111111111"/>);
  expect(html).toContain("Questions from your spoken quote");
  expect(html).toContain("Nothing is added or sent until you press");
  expect(html).toContain("Loading questions");
});

it("sends a customer choice that cites the spoken question, only once a needed-by date is set", () => {
  const draft = { question: "  Tiles not chosen yet  ", owner: "customer" as const, neededBy: "", mayChangePrice: true };
  expect(confirmCommand(offer, draft, "c")).toBeNull();
  expect(confirmCommand(offer, { ...draft, neededBy: "2026-12-20", question: "   " }, "c")).toBeNull();
  expect(confirmCommand(offer, { ...draft, neededBy: "2026-12-20" }, "c")).toEqual({
    version: "v2-open-fact-command.v1", action: "log", commandId: "c", scopeItemId: null, planTask: null,
    owner: { kind: "customer" }, neededBy: "2026-12-20",
    detail: { kind: "customer_choice", question: "Tiles not chosen yet", mayChangePrice: true },
    source: { kind: "spoken_quote", proposalId: offer.proposalId, questionIndex: 2 },
  });
});
