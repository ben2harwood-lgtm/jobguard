import { randomUUID } from "node:crypto";
import { createWorkspaceApplication } from "../../../apps/api/dist/workspace/index.js";
import { M1_QUOTE_POLICY } from "../../../packages/core/dist/index.js";
import { authenticatePracticeSession } from "../../../packages/db/dist/index.js";

export const sqeRooms = [["Strip out the bathroom", "Bathroom", "£500.00"], ["Tile the bathroom walls", "Bathroom", "£800.00"],
  ["Fit the kitchen worktop", "Kitchen", "£450.00"], ["Replace the kitchen shelves", "Kitchen", "£90.00"],
  ["Paint the hallway", "Hallway", "£300.00"], ["Fit the hallway skirting", "Hallway", "£120.00"]];
export const sqeLayout = (bathroom = "room_total") => ids => [
  { name: "Bathroom", mode: bathroom, scopeItemIds: [ids[0], ids[1]] },
  { name: "Kitchen", mode: "itemised", scopeItemIds: [ids[2]] },
  { name: "Hallway", mode: "itemised", scopeItemIds: [ids[4], ids[5]] }];
// The caller (a test file) passes the fixture tenant it imported: M0-6L lets only the authoritative import bind DEMO_* names.
export async function roomsQuote(runtime, sessionId, email, rooms = sqeRooms, requestedTenantId) {
  if (!requestedTenantId) throw new Error("roomsQuote needs the requested tenant id");
  const app = createWorkspaceApplication({ pool: runtime, sessionId });
  const saved = await app.capture.create({
    contractVersion: "job_capture_v1", requested_tenant_id: requestedTenantId, captureId: randomUUID(), fixtureId: "v2-sq-e-rooms",
    source: { kind: "text", text: ["JOB: Three fictional rooms",
      ...rooms.map(([description, , rate]) => `ITEM: ${description} | QTY: 1 | UNIT: job | RATE: ${rate}`)].join("\n") },
  });
  const review = await app.capture.save(saved.jobId, {
    contractVersion: "proposal_review_command_v1", expectedRevision: 0,
    review: { version: "proposal_review_v1", jobId: saved.jobId, proposalId: saved.proposalId, reviewId: saved.reviewId, revision: 0,
      questions: saved.proposal.questions.map(({ question }) => ({ id: randomUUID(), question: question.value, blocking: true,
        disposition: "answered", answer: "The fictional builder will clear each room." })),
      lines: saved.proposal.lines.map(line => ({ id: line.id, scopeItemId: line.scopeItemId, origin: "proposal",
        description: line.description.value, room: rooms.find(([d]) => d === line.description.value)[1], category: "Other",
        quantity: line.quantity.value, unit: line.unit.value, unitPricePence: line.unitPricePence.value, disposition: "accepted",
        dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: line.sourceExcerpt })) },
  });
  await app.capture.confirm(saved.jobId, { contractVersion: "proposal_review_confirm_v1", commandId: randomUUID(), expectedRevision: review.review.revision });
  const partyView = await app.parties.view({ sessionId }, saved.jobId);
  await app.parties.command({ sessionId }, saved.jobId, {
    version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(), expectedJobRevision: partyView.jobRevision,
    expectedBindingId: null, customerRef: null,
    customer: { version: "customer.v1", type: "person", name: "Fictional Rooms Customer", email, phone: "+447700900043" },
    site: { version: "site.v1", addressLines: ["7 Pretend Row"], town: "Sampleford", postcode: "ZY1 0AB" },
    savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
    payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
  });
  const { scope } = await app.quote.get(saved.jobId);
  // The kitchen shelves are excluded on the quote: they stay in Exclusions and never sit in a room.
  const lines = rooms.map(([description]) => ({ ...scope.find(line => line.description === description), id: randomUUID(),
    origin: "captured", included: description !== "Replace the kitchen shelves",
    exclusionReason: description === "Replace the kitchen shelves" ? "Customer is keeping the shelves" : null,
    discountPercent: "0", taxTreatment: M1_QUOTE_POLICY.taxTreatment, rateProvenance: "entered", category: "Other", region: null }));
  const ids = lines.map(line => line.scopeItemId), draftId = randomUUID();
  const save = (expectedRevision, sections) => app.quote.save(saved.jobId, { contractVersion: "quote_draft_command_v1", draftId, expectedRevision,
    currency: M1_QUOTE_POLICY.currency, taxPolicyVersion: M1_QUOTE_POLICY.taxPolicyVersion, lines, ...(sections && { sections }) });
  const preview = () => app.quote.preview(saved.jobId, { version: "quote-preview-command.v1", recipient: email });
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  return { app, context, jobId: saved.jobId, ids, lines, save, preview };
}
