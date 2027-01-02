"use client";

// CW-26 straight-through quote: the check screen's one button ("Looks right, show me the quote") confirms the scope
// as Confirm scope does, then the Work page's quote editor runs its own Save draft revision and Preview this quote,
// in that order, and stops with plain words at the first step that can't go on. Nothing here sends anything.
// This file carries the hand-off between the two pages (this tab only) and the short customer step's saves.
import { jobPartiesFormV1, partiesFieldErrors } from "@jobguard/core";
import { jobPageFetch as fetch } from "./job-page-fetch";
import { pilotModeNow } from "./pilot-mode";
import { PILOT_EMAIL_RULE } from "./pilot-words";

export const STRAIGHT_LABEL = "Looks right, show me the quote";
/** The check screen's buttons that save the review (the focused review's save guard runs before each). */
export const SAVING_LABELS: ReadonlySet<string> = new Set(["Save review", "Confirm scope", STRAIGHT_LABEL]);

const key = (jobId: string) => `cw26.straight.v1:${jobId}`;
/** How long the hand-off waits for the Work page to open: a press long ago never runs the chain on a later visit. */
export const STRAIGHT_TTL_MS = 2 * 60_000;
export type StraightHandOff = { recipient: string | null };

/** Called once the scope is confirmed by the one button, just before the Work page opens. */
export function markStraight(jobId: string, recipient: string | null, now = Date.now()) {
  try { sessionStorage.setItem(key(jobId), JSON.stringify({ at: now, recipient })); } catch { /* The builder presses Save draft revision and Preview themselves. */ }
}

/** Read once by the Work page's quote editor, and removed as it is read, so a reload never runs the chain again. */
export function takeStraight(jobId: string, now = Date.now()): StraightHandOff | null {
  try {
    const raw = sessionStorage.getItem(key(jobId));
    if (raw === null) return null;
    sessionStorage.removeItem(key(jobId));
    const value = JSON.parse(raw) as { at?: unknown; recipient?: unknown };
    if (typeof value.at !== "number" || now - value.at < 0 || now - value.at > STRAIGHT_TTL_MS) return null;
    return { recipient: typeof value.recipient === "string" && value.recipient ? value.recipient : null };
  } catch { return null; }
}

/** What the quote still needs before it can be previewed: nothing, only the customer's email, or the customer and site. */
export type DetailsNeeded = "none" | "email" | "all";
export type DetailsForm = { name: string; email: string; address: string; town: string; postcode: string };
export const EMPTY_DETAILS: DetailsForm = { name: "", email: "", address: "", town: "", postcode: "" };

type PartiesView = { jobRevision?: unknown; current?: { customer?: { email?: unknown } | null } | null };

/** Reads the job's saved customer and site. A read that fails asks for nothing: the Work page asks as it does today. */
export async function readDetailsNeeded(jobId: string): Promise<DetailsNeeded> {
  try {
    const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/parties`, { cache: "no-store" });
    if (!response.ok) return "none";
    const view = await response.json() as PartiesView;
    if (!view.current) return "all";
    return typeof view.current.customer?.email === "string" && view.current.customer.email ? "none" : "email";
  } catch { return "none"; }
}

const EMAIL_RULE = "Use a made-up email ending .invalid. Nothing is sent from practice.";
/** The same email rule as the Customer and site form (job-parties.tsx): practice emails end in .invalid. PILOT-WORDS: in
 * the pilot it is the customer's real address (the send refuses a .invalid one), used only when the builder taps Send. */
export function emailProblem(email: string, pilot: boolean = pilotModeNow()): string | null {
  const value = email.trim();
  if (!value) return "Add the customer's email.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value)) return "Check the customer's email.";
  if (pilot) return value.toLowerCase().endsWith(".invalid") ? PILOT_EMAIL_RULE : null;
  return value.endsWith(".invalid") ? null : EMAIL_RULE;
}

export type SaveDetails = { ok: true; recipient: string | null; saved: boolean } | { ok: false; problem: string };

/** Saves what the short step asked for. "all": the customer and site, through the job's own parties route (as
 * Save customer and site does). "email": nothing is saved; the email becomes the quote's recipient on the Work page.
 * Anything refused says what to fix and keeps what was typed. */
export async function saveNeededDetails(jobId: string, needed: DetailsNeeded | null, form: DetailsForm): Promise<SaveDetails> {
  if (!needed || needed === "none") return { ok: true, recipient: null, saved: false };
  const email = form.email.trim();
  const bad = emailProblem(email);
  if (needed === "email") return bad ? { ok: false, problem: bad } : { ok: true, recipient: email, saved: false };
  const missing = [["name", "the customer's name"], ["address", "the first line of the site address"], ["town", "the town"], ["postcode", "the postcode"]]
    .filter(([field]) => !form[field as keyof DetailsForm].trim()).map(([, words]) => words);
  if (missing.length) return { ok: false, problem: `Add ${missing.join(", ")}.` };
  if (bad) return { ok: false, problem: bad };
  try {
    const read = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/parties`, { cache: "no-store" });
    if (!read.ok) return { ok: false, problem: "The customer details could not be checked. Nothing was saved. Try again." };
    const view = await read.json() as PartiesView;
    // Saved meanwhile (another tab, or the Work page): use those, as the Work page would.
    if (view.current) return { ok: true, recipient: null, saved: true };
    if (typeof view.jobRevision !== "number") return { ok: false, problem: "The customer details could not be checked. Nothing was saved. Try again." };
    const command = { version: "job-parties-command.v1" as const, commandId: crypto.randomUUID(), action: "save_form" as const,
      expectedJobRevision: view.jobRevision, expectedBindingId: null,
      customer: { version: "customer.v1" as const, name: form.name.trim(), type: "person" as const, email },
      customerRef: null, site: { version: "site.v1" as const, addressLines: [form.address.trim()], town: form.town.trim(), postcode: form.postcode.trim().toUpperCase() },
      savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
      payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false };
    const parsed = jobPartiesFormV1.safeParse(command);
    if (!parsed.success) return { ok: false, problem: partiesFieldErrors(parsed.error.issues).map(field => field.message).join(" ") };
    const saved = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/parties`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command) });
    if (!saved.ok) return { ok: false, problem: "The customer details were not saved. Check them and press the button again. Nothing else changed." };
    window.dispatchEvent(new CustomEvent("job-parties-saved", { detail: jobId }));
    return { ok: true, recipient: null, saved: true };
  } catch { return { ok: false, problem: "The customer details could not be saved. Check your connection and press the button again. Nothing else changed." }; }
}

/** CW-26b: the rows the one button also accepts, and what stops it first. */
type StraightRow = { id: string; description: string; quantity: string | null; unit: string | null; unitPricePence: number | null; disposition: string; priceBasis?: unknown; scopeItemId?: string; parentScopeItemIds?: readonly string[] };
/** A row as the reader first proposed it: the words an allowance question quotes. */
type ProposedName = { scopeItemId: string; description: string };
type StraightQuestion = { question: string; blocking?: boolean; disposition: string; answer: string | null };
export type StraightAccept = { accept: string[]; open: string[]; held: string[] };
/** The words that mark a price the builder has to own row by row: never accepted by the one button. */
const OWN_CHOICE = /\b(?:provisional|allowance|prime cost|pc sum|estimate)\b/iu;
/** What a row looked like when the screen was drawn: an edit since then takes it out of the one button's accept. */
export const straightRowKey = (line: StraightRow) => JSON.stringify([line.id, line.description, line.quantity, line.unit, line.unitPricePence, line.priceBasis ?? null]);

/**
 * CW-26b (planner 20 Dec, after Ben's answer): "Looks right, show me the quote" also accepts the rows still marked
 * proposed, as each row's own Accept does, but only when every one of them can be: no open question anywhere (the
 * builder answers those first), and no proposed row without a price, with a provisional sum or allowance in its words,
 * or named by an allowance, estimate or range question. Anything else lists what to do first and accepts nothing.
 */
export function straightAccepts(lines: readonly StraightRow[], questions: readonly StraightQuestion[], proposedNames: readonly ProposedName[] = []): StraightAccept {
  const open = questions.filter(q => (q.blocking !== false && q.disposition !== "answered") || (q.blocking === false && q.disposition === "unresolved") || (q.disposition === "answered" && !q.answer?.trim()))
    .map(q => q.question);
  const proposed = lines.filter(line => line.disposition === "proposed");
  // #1700 review note: the question quotes the row's words as first proposed, so a row the builder has renamed (or a
  // part split from it) is still found through its own or its parent's proposed words, not only its words now.
  // Every ancestor counts, through the review's own rows: a part split again from a part is still that allowance's.
  const parentsOf = new Map(lines.filter(l => l.scopeItemId).map(l => [l.scopeItemId!, l.parentScopeItemIds ?? []]));
  const lineage = (line: StraightRow) => {
    const seen = new Set<string>(), todo = [...(line.scopeItemId ? [line.scopeItemId] : []), ...(line.parentScopeItemIds ?? [])];
    while (todo.length) { const id = todo.pop()!; if (seen.has(id)) continue; seen.add(id); todo.push(...(parentsOf.get(id) ?? [])); }
    return seen;
  };
  const names = (line: StraightRow) => { const ids = lineage(line); return [line.description, ...proposedNames.filter(p => ids.has(p.scopeItemId)).map(p => p.description)]
    .map(name => name.trim()).filter(Boolean); };
  const named = (line: StraightRow) => questions.some(q => q.question.includes("That is an allowance, estimate or range") && names(line).some(name => q.question.includes(`“${name.slice(0, 160)}`)));
  const held = proposed.filter(line => line.unitPricePence === null || OWN_CHOICE.test(line.description) || named(line))
    .map(line => line.unitPricePence === null ? `Add a price to ‘${line.description.trim() || "Untitled line"}’, or dismiss it.` : `Accept or dismiss ‘${line.description.trim() || "Untitled line"}’ yourself: its price is an allowance or estimate.`);
  return { accept: open.length || held.length ? [] : proposed.map(line => line.id), open, held };
}
