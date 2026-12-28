"use client";
import React, { useCallback, useEffect, useRef, useState } from "react";
import type { SpokenQuestionOffer } from "@jobguard/api/workspace";

export const openFactsChanged = "v2:open-facts-changed";

type Draft = { question: string; owner: "customer" | "builder"; neededBy: string; mayChangePrice: boolean };

const keyOf = (offer: SpokenQuestionOffer) => `${offer.proposalId}:${offer.questionIndex}`;
const fresh = (offer: SpokenQuestionOffer): Draft => ({ question: offer.question, owner: "customer", neededBy: "", mayChangePrice: false });

/** The open-fact log a confirmed draft sends, or null while the builder has not set a needed-by date or a question. */
export function confirmCommand(offer: SpokenQuestionOffer, draft: Draft, commandId: string) {
  const question = draft.question.trim();
  if (!question || !/^\d{4}-\d{2}-\d{2}$/u.test(draft.neededBy)) return null;
  return {
    version: "v2-open-fact-command.v1", action: "log", commandId, scopeItemId: null, planTask: null,
    owner: { kind: draft.owner }, neededBy: draft.neededBy,
    detail: { kind: "customer_choice", question: question.slice(0, 500), mayChangePrice: draft.mayChangePrice },
    source: { kind: "spoken_quote", proposalId: offer.proposalId, questionIndex: offer.questionIndex },
  };
}

// V2-DF-7: each question from the reviewed spoken quote is a draft until the builder adds it to the open
// questions or says it is not needed. Nothing is created or sent without that press.
export function V2SpokenQuestions({ jobId }: { jobId: string }) {
  const [offers, setOffers] = useState<SpokenQuestionOffer[] | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef<{ key: string; commandId: string } | null>(null);
  const path = `/api/jobs/${jobId}/spoken-questions`;

  const load = useCallback(async () => {
    try {
      const response = await fetch(path, { cache: "no-store" });
      if (!response.ok) throw new Error("load");
      setOffers((await response.json() as { offers: SpokenQuestionOffer[] }).offers);
    } catch { setError("Questions from the spoken quote are unavailable. Reload to try again."); }
  }, [path]);
  useEffect(() => { void load(); }, [load]);

  async function send(key: string, build: (commandId: string) => Record<string, unknown>, failure: string) {
    // The same press retried keeps its command id, so it has one effect.
    if (pending.current?.key !== key) pending.current = { key, commandId: crypto.randomUUID() };
    setBusy(true); setError("");
    try {
      const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(build(pending.current.commandId)) });
      const result = await response.json() as { code?: string };
      if (!response.ok) {
        setError(result.code === "OPEN_FACT_OFFER_CLOSED" ? "That question was already added or set aside." : failure);
      } else {
        pending.current = null;
        window.dispatchEvent(new Event(openFactsChanged));
      }
      await load();
    } catch { setError(failure); }
    finally { setBusy(false); }
  }

  if (offers !== null && offers.length === 0 && !error) return null;
  return <section aria-labelledby="spoken-questions-heading" className="card" data-testid="v2-spoken-questions">
    <h2 id="spoken-questions-heading">Questions from your spoken quote</h2>
    <p>Add the ones you still need answered to your open questions, or set them aside. Nothing is added or sent until you press.</p>
    {error && <p role="alert">{error}</p>}
    {offers === null ? <p>Loading questions…</p> : offers.map(offer => {
      const key = keyOf(offer);
      const draft = drafts[key] ?? fresh(offer);
      const set = (change: Partial<Draft>) => setDrafts(current => ({ ...current, [key]: { ...draft, ...change } }));
      const ready = confirmCommand(offer, draft, "check") !== null;
      return <article key={key} data-testid="v2-spoken-question">
        {offer.said && <p>You said: “{offer.said.text}”</p>}
        {offer.reviewAnswer && <p>Your note when reviewing: {offer.reviewAnswer}</p>}
        <label>Question <input value={draft.question} maxLength={500} onChange={event => set({ question: event.target.value })}/></label>
        <label>Who answers <select value={draft.owner} onChange={event => set({ owner: event.target.value as Draft["owner"] })}>
          <option value="customer">The customer</option><option value="builder">You</option>
        </select></label>
        <label>Needed by <input type="date" required value={draft.neededBy} onChange={event => set({ neededBy: event.target.value })}/></label>
        <label><input type="checkbox" checked={draft.mayChangePrice} onChange={event => set({ mayChangePrice: event.target.checked })}/> The answer may change the price</label>
        <button type="button" disabled={busy || !ready} onClick={() => void send(`add:${key}:${JSON.stringify(draft)}`,
          commandId => confirmCommand(offer, draft, commandId)!, "Could not add the question. Check it and try again.")}>
          Add to open questions</button>
        <button type="button" disabled={busy} onClick={() => void send(`dismiss:${key}`, commandId => ({
          version: "v2-spoken-question-command.v1", action: "dismiss", commandId,
          proposalId: offer.proposalId, questionIndex: offer.questionIndex }), "Could not set the question aside. Try again.")}>
          Not needed</button>
      </article>;
    })}
  </section>;
}
