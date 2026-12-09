// V2-DF-7: questions in a reviewed spoken quote, offered to the builder as draft open facts.
// Pure helpers only: nothing here reads or writes the database.
import { z } from "zod";

/** Where a logged open fact came from, when it is a question from the reviewed spoken quote. */
export const spokenQuestionSourceV1 = z.strictObject({
  kind: z.literal("spoken_quote"),
  proposalId: z.uuid().transform(value => value.toLowerCase()),
  questionIndex: z.number().int().min(0).max(199),
});

export type SpokenSpan = { start: number; end: number };

type StoredQuestion = {
  question?: { value?: unknown; provenance?: { kind?: unknown; span?: { sourceId?: unknown; start?: unknown; end?: unknown } } };
};

const quoted = /“([^”]{1,500})”/u;

/**
 * Where the question's words are in what the builder said, or null. A span the reader already cited is
 * used as it is. Otherwise the first “quoted” words in the question are used when they appear exactly once
 * in the saved words; anything else (no quote, a quote seen twice, or words not in the source) has no span.
 */
export function spokenSpan(stored: StoredQuestion, sourceId: string, sourceText: string): SpokenSpan | null {
  const provenance = stored.question?.provenance;
  const cited = provenance?.kind === "extracted" ? provenance.span : undefined;
  if (cited && cited.sourceId === sourceId && Number.isInteger(cited.start) && Number.isInteger(cited.end)) {
    const start = cited.start as number, end = cited.end as number;
    if (start >= 0 && end > start && end <= sourceText.length) return { start, end };
    return null;
  }
  const value = typeof stored.question?.value === "string" ? stored.question.value : "";
  const words = quoted.exec(value)?.[1]?.trim();
  if (!words) return null;
  const start = sourceText.indexOf(words);
  if (start < 0 || sourceText.indexOf(words, start + 1) >= 0) return null;
  return { start, end: start + words.length };
}

/** The question text at one place in proposal.questions, or null when there is none. */
export function spokenQuestionAt(questions: unknown, index: number): StoredQuestion | null {
  if (!Array.isArray(questions) || !Number.isInteger(index) || index < 0 || index >= questions.length) return null;
  const stored = questions[index] as StoredQuestion;
  return typeof stored?.question?.value === "string" && stored.question.value.length > 0 ? stored : null;
}

/**
 * Each proposal question's review answer, matched by text in order. The review stores its questions with new
 * ids and the same words (review-repository checks the two lists match), so the nth copy of a text in the
 * proposal takes the nth review answer with that text.
 */
export function reviewAnswers(questions: string[], reviewed: Array<{ question: string; answer: string | null }>) {
  const pools = new Map<string, Array<string | null>>();
  for (const row of reviewed) pools.set(row.question, [...(pools.get(row.question) ?? []), row.answer]);
  return questions.map(text => {
    const pool = pools.get(text);
    return pool && pool.length ? pool.shift()! : null;
  });
}
