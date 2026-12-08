// A row whose description cites no words (the price starts its own clause: "£1,265 total for the porch.", "So 20 square
// metres at £85 per square metre.", "Three. £100 each.") cannot be shown or checked, and its empty citation made the
// capture gateway refuse the whole draft ("Citation is outside source bounds", a 500 on capture). Such a row is taken
// out and its price becomes a question, so the money is asked about, never saved against no work.
import type { JobRecordProposal } from "@jobguard/core";

type Span = { sourceId: string; sourceVersion: number; start: number; end: number };
const spanOf = (cell: { provenance: { kind: string; span?: unknown } }) => cell.provenance.kind === "extracted" ? cell.provenance.span as Span : null;
const empty = (span: Span | null) => !!span && span.end <= span.start;
const question = (value: string) => ({ question: { value, provenance: { kind: "inferred" as const, note: "A human must resolve the source ambiguity" } } });

export function withoutUncitedRows(text: string, proposal: JobRecordProposal): JobRecordProposal {
  const blank = (line: JobRecordProposal["lines"][number]) => empty(spanOf(line.description)) || !line.description.value.trim()
    || [line.quantity, line.unit, line.unitPricePence].some(cell => empty(spanOf(cell)));
  if (!proposal.lines.some(blank)) return proposal;
  const questions = [...proposal.questions];
  const kept = proposal.lines.filter(line => {
    if (!blank(line)) return true;
    const price = spanOf(line.unitPricePence);
    if (line.unitPricePence.value !== null && price && price.end > price.start) {
      const said = text.slice(price.start, price.end);
      questions.push(question(`You said “${said.slice(0, 380)}” (source characters ${price.start + 1}-${price.end}). Which work is this price for? Confirm it before quoting.`));
    }
    return false;
  });
  // Every draft keeps at least one row: the whole note, open, as for notes with no recognised work.
  if (!kept.length) {
    const start = text.length - text.trimStart().length, end = text.trimEnd().length, first = proposal.lines[0]!;
    const span = { ...(spanOf(first.description) ?? { sourceId: "", sourceVersion: 1 }), start, end };
    kept.push({ ...first, description: { value: text.slice(start, Math.min(end, start + 500)), provenance: { kind: "extracted", span: { ...span, end: Math.min(end, start + 500) } } },
      unitPricePence: { value: null, provenance: { kind: "defaulted", note: "Confirm the price before quoting" } } } as typeof first);
  }
  return { ...proposal, lines: kept, questions };
}
