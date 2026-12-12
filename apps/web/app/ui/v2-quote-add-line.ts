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
// this tab's session storage, keyed by its own command id: after a reload the add box replays each saved attempt once,
// on its own, and the attempt is cleared once it settles. A typed add is always a new attempt with a fresh command id,
// even with the same words, so two identical lines added on purpose are two lines. An unsettled typed add is retried
// only through the box's explicit Retry button, which resends that attempt's own command id. A prompt button names one
// prompt, so pressing it again while its earlier attempt is unsettled resends that attempt.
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
/** The command to send. A prompt reuses this page's unsettled attempt at the same prompt; a typed line is always new. */
export function pendingAddLineCommand(jobId: string, description: string, promptId?: string): AddLineCommand {
  if (promptId !== undefined) {
    for (const attempt of unsettled.values()) {
      if (attempt.jobId === jobId && attempt.command.promptId === promptId && attempt.command.description === description.trim()) return attempt.command;
    }
  }
  const command = addLineCommand(description, promptId);
  unsettled.set(command.commandId, { jobId, command });
  keepStored(command.commandId, { jobId, command });
  return command;
}
/** The attempt has an answer (added, replayed or refused by name): forget it here and in the tab. */
export function settleAddLineCommand(commandId: string) {
  unsettled.delete(commandId);
  keepStored(commandId, null);
}
/** Attempts an earlier load of this page left unsettled for this job, for the add box to replay once. Each is taken
 * onto this page, so a retry of the same line before it settles still sends the same command id. */
export function takeStoredAddLineCommands(jobId: string): AddLineCommand[] {
  const store = sessionStore();
  if (!store) return [];
  const taken: AddLineCommand[] = [];
  for (const [id, saved] of Object.entries(storedAttempts(store))) {
    const attempt = validAttempt(id, saved);
    if (!attempt) { keepStored(id, null); continue; }
    if (attempt.jobId !== jobId || unsettled.has(id)) continue;
    unsettled.set(id, attempt);
    taken.push(attempt.command);
  }
  return taken;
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
