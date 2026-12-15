import type { UnsureSpan } from "./unsure-figures.js";
import { createHash } from "node:crypto";
import { CAPTURE_PROMPT_VERSION, CAPTURE_SCHEMA_VERSION, jobRecordProposalV1, type JobRecordProposal } from "@jobguard/core";
import { FixtureAiProvider } from "./fixture-provider.js";
import { AiGateway } from "./gateway.js";
import { parseCaptureFixture } from "./capture-fixture-parser.js";
import { withoutUncitedRows } from "./uncited-rows.js";
import { withRelativePriceRows } from "./relative-price-rows.js";
export { CAPTURE_FIXTURE_PARSER_VERSION, CaptureFixtureError } from "./capture-fixture-parser.js";

export const PINNED_CAPTURE_MODEL = "fixture-capture-v1" as const;

/** Zero-spend structured fixture route. Labels/evaluation expectations are never
 * passed to the parser or provider. This is not a live-model evaluation. */
export async function extractCaptureFixture(sourceId: string, text: string, fixtureId: string, options?: { unsure?: readonly UnsureSpan[] }): Promise<JobRecordProposal> {
  const initial = parseCaptureFixture(sourceId, text, options);
  const proposal = withRelativePriceRows(text, withoutUncitedRows(text, initial));
  // Rows can move when uncited work is removed or a relative price is inserted. These passes retain
  // each original description object, including when they clear its price.
  if (proposal.lines !== initial.lines) {
    const positions = new Map(proposal.lines.map((line, i) => [line.description, i]));
    proposal.questions = proposal.questions.map(q => q.lineIndex === undefined ? q :
      { ...q, lineIndex: positions.get(initial.lines[q.lineIndex]!.description) });
  }
  const gateway = new AiGateway(new FixtureAiProvider({ [fixtureId]: { output: proposal, citations: collectSpans(proposal) } }), () => ({ tenantId: "tenant-a" }));
  return (await gateway.generate({ contractVersion: "ai_gateway_request_v1", fixtureId, operation: "capture_job_record_proposal", promptVersion: CAPTURE_PROMPT_VERSION, schemaVersion: CAPTURE_SCHEMA_VERSION, sources: [{ tenantId: "tenant-a", visibility: "public", id: sourceId, content: text, sha256: createHash("sha256").update(text).digest("hex") }], timeoutMs: 1_000, maxOutputTokens: 4_096 }, jobRecordProposalV1)).output;
}
function collectSpans(value: unknown): { sourceId: string; start: number; end: number }[] {
  if (!value || typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  const own = record.kind === "extracted" ? [record.span as { sourceId: string; start: number; end: number }] : [];
  return own.concat(...Object.values(record).map(child => Array.isArray(child) ? child.flatMap(collectSpans) : collectSpans(child)));
}
