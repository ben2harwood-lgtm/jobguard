// V2-C6 wording and shapes for adding a line to a quote before it is sent. Pure: tested without a browser.
import type { QuoteLine } from "@jobguard/core";

export const addLineHeading = "Add a line";
export const addLineInputLabel = "Describe the line to add";
export const addLineButton = "Add this line";
export const addLineHelp = "It is added without a price. Price it, or exclude it with a reason, then save a draft revision.";

export type AddLineCommand = ReturnType<typeof addLineCommand>;
export type AddLineReceipt = { scopeItemId: string; scopeRevisionId: string; description: string };

export function addLineCommand(description: string, promptId?: string) {
  return { version: "v2-quote-add-line.v1" as const, commandId: crypto.randomUUID(), description: description.trim(),
    ...(promptId ? { promptId } : {}) };
}

// QE-01: an add whose outcome is not known yet (no answer, or an unreadable one) is an unsettled attempt. It is kept in
// memory and in this tab's session storage, keyed by its own command id, until it settles. Nothing is ever resent on
// its own: once the quote has loaded, the add box lists each unsettled attempt with a Retry button that resends it
// under its own id, so the server replays it if it was saved. A typed add is always a new attempt with a fresh id, so
// two identical lines added on purpose are two lines. A prompt names one prompt, so pressing it again resends that
// prompt's unsettled attempt, including one saved by an earlier load of the page.
type AddLineAttempt = { jobId: string; command: AddLineCommand };
export const ADD_LINE_UNSETTLED_STORE = "jobguard.v2.quote-add-line.unsettled.v2";
const unsettled = new Map<string, AddLineAttempt>();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
function sessionStore(): Storage | null {
  try { return typeof window !== "undefined" && window.sessionStorage ? window.sessionStorage : null; } catch { return null; }
}
function storedAttempts(store: Storage): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(store.getItem(ADD_LINE_UNSETTLED_STORE) ?? "{}");
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}
/** A saved attempt is used only if it is exactly a command this box could have sent, under its own id. */
function validAttempt(id: string, saved: unknown): AddLineAttempt | undefined {
  if (saved === null || typeof saved !== "object") return undefined;
  const { jobId, command } = saved as { jobId?: unknown; command?: Partial<AddLineCommand> & { promptId?: unknown } };
  if (typeof jobId !== "string" || !command || command.version !== "v2-quote-add-line.v1" || command.commandId !== id || !uuid.test(id)
    || typeof command.description !== "string" || !command.description.trim() || command.description.length > 500
    || (command.promptId !== undefined && typeof command.promptId !== "string")) return undefined;
  return { jobId, command: { version: command.version, commandId: id, description: command.description,
    ...(typeof command.promptId === "string" ? { promptId: command.promptId } : {}) } };
}
function keepStored(commandId: string, attempt: AddLineAttempt | null) {
  const store = sessionStore();
  if (!store) return;
  try {
    const all = storedAttempts(store);
    if (attempt) all[commandId] = attempt; else delete all[commandId];
    if (Object.keys(all).length) store.setItem(ADD_LINE_UNSETTLED_STORE, JSON.stringify(all));
    else store.removeItem(ADD_LINE_UNSETTLED_STORE);
  } catch { /* full or blocked storage: the in-memory attempt still covers retries without a reload */ }
}
/** The command to send. A prompt reuses its unsettled attempt (this page's or a saved one); a typed line is always new. */
export function pendingAddLineCommand(jobId: string, description: string, promptId?: string): AddLineCommand {
  if (promptId !== undefined) {
    const earlier = unsettledAddLineCommands(jobId).find(command => command.promptId === promptId && command.description === description.trim());
    if (earlier) return earlier;
  }
  const command = addLineCommand(description, promptId);
  unsettled.set(command.commandId, { jobId, command });
  keepStored(command.commandId, { jobId, command });
  return command;
}
/** Fired on the window when an attempt settles or is found unsettled, so every control listing them can update. */
export const ADD_LINE_SETTLED_EVENT = "jobguard:v2-quote-add-line-settled";
export function announceAddLineChange() {
  try { if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") window.dispatchEvent(new Event(ADD_LINE_SETTLED_EVENT)); } catch { /* no window events */ }
}
/** The attempt has an answer (added, replayed or refused by name): forget it here and in the tab. */
export function settleAddLineCommand(commandId: string) {
  unsettled.delete(commandId);
  keepStored(commandId, null);
  announceAddLineChange();
}
/** Every unsettled attempt for this job: this page's, and any an earlier load of the page saved in the tab (adopted
 * onto this page). Read again on each mount, so a remounted box still lists them. */
export function unsettledAddLineCommands(jobId: string): AddLineCommand[] {
  const store = sessionStore();
  if (store) {
    for (const [id, saved] of Object.entries(storedAttempts(store))) {
      const attempt = validAttempt(id, saved);
      if (!attempt) { keepStored(id, null); continue; }
      if (attempt.jobId === jobId && !unsettled.has(id)) unsettled.set(id, attempt);
    }
  }
  return [...unsettled.values()].filter(attempt => attempt.jobId === jobId).map(attempt => attempt.command);
}

/** The new quote line: added by the builder, included, and not priced yet. */
export function addedLine(receipt: AddLineReceipt): QuoteLine {
  return { id: crypto.randomUUID(), scopeItemId: receipt.scopeItemId, scopeRevisionId: receipt.scopeRevisionId,
    description: receipt.description, origin: "human", included: true, exclusionReason: null, quantity: "1", unit: "item",
    unitRatePence: null, discountPercent: "0", taxTreatment: "standard_rate_20", rateProvenance: null, category: null, region: null };
}

/** Lines for confirmed scope added since the saved revision, so a reload still shows them to price. */
export function withAddedScope(lines: readonly QuoteLine[], scope: readonly AddLineReceipt[]): QuoteLine[] {
  const missing = scope.filter(item => !lines.some(line => line.scopeItemId === item.scopeItemId));
  return [...lines, ...missing.map(addedLine)];
}

/** After a draft save: the saved lines, then confirmed scope they miss, then any line the form gained meanwhile
 * (an add that returned while the save was in flight), so no added line drops out of the form. */
export function afterSaveLines(saved: readonly QuoteLine[], scope: readonly AddLineReceipt[], form: readonly QuoteLine[]): QuoteLine[] {
  const merged = withAddedScope(saved, scope);
  return [...merged, ...form.filter(line => !merged.some(kept => kept.scopeItemId === line.scopeItemId))];
}

export function addLineAddedText(description: string) {
  return `${description} added without a price. Price it or exclude it with a reason, then save a draft revision.`;
}

export function addLineProblemText(code: string | undefined) {
  if (code === "QUOTE_NOT_EDITABLE") return "Not added: this quote has been sent or accepted. Add it as a change to the job instead.";
  if (code === "QUOTE_ADD_LINE_INVALID") return "Not added: describe the line in 1 to 500 characters.";
  if (code === "QUOTE_COMMAND_CONFLICT") return "Not added: that request was already used for a different line. Try again.";
  if (code === undefined) return "We could not confirm the line was added. Retry it: the same line will not be added twice.";
  return "Not added. Nothing was changed. Try again.";
}

/** V2-C6: after an add succeeds, the box empties only if it still holds the text that was added. */
export function descriptionAfterAdd(current: string, submitted: string): string {
  return current === submitted ? "" : current;
}

/** QE-01: shown above the Retry buttons while an add's outcome is not known. */
export const addLineUnsettledText = "An added line may not have saved. Check the list below.";
