// V2-C6 wording and shapes for adding a line to a quote before it is sent. Pure: tested without a browser.
import type { QuoteLine } from "@jobguard/core";

export const addLineHeading = "Add a line";
export const addLineInputLabel = "Describe the line to add";
export const addLineButton = "Add this line";
export const addLineHelp = "It is added without a price. Price it, or exclude it with a reason, then save a draft revision.";

export type AddLineReceipt = { scopeItemId: string; scopeRevisionId: string; description: string };

export function addLineCommand(description: string, promptId?: string) {
  return { version: "v2-quote-add-line.v1" as const, commandId: crypto.randomUUID(), description: description.trim(),
    ...(promptId ? { promptId } : {}) };
}

// A command whose outcome is not known yet (no answer, or an unreadable one) is kept, so a retry of the same line
// sends the same command id and the server replays it instead of adding a second item.
// QE-01: it is also kept in this tab's session storage, so a retry after a reload still sends the same command id.
type AddLineCommand = ReturnType<typeof addLineCommand>;
export const ADD_LINE_UNSETTLED_STORE = "jobguard.v2.quote-add-line.unsettled.v1";
const unsettled = new Map<string, AddLineCommand>();
const unsettledKey = (jobId: string, description: string, promptId?: string) => JSON.stringify([jobId, description.trim(), promptId ?? null]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
function sessionStore(): Storage | null {
  try { return typeof window !== "undefined" && window.sessionStorage ? window.sessionStorage : null; } catch { return null; }
}
function storedCommands(store: Storage): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(store.getItem(ADD_LINE_UNSETTLED_STORE) ?? "{}");
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}
/** A saved command is reused only if it is exactly the command this line and prompt would send. */
function storedCommand(store: Storage, key: string, description: string, promptId?: string): AddLineCommand | undefined {
  const saved = storedCommands(store)[key] as Partial<AddLineCommand> & { promptId?: unknown } | undefined;
  if (!saved || saved.version !== "v2-quote-add-line.v1" || typeof saved.commandId !== "string" || !uuid.test(saved.commandId)
    || saved.description !== description.trim() || (saved.promptId ?? null) !== (promptId ?? null)) return undefined;
  return { version: saved.version, commandId: saved.commandId, description: saved.description, ...(promptId ? { promptId } : {}) };
}
function keepStored(key: string, command: AddLineCommand | null) {
  const store = sessionStore();
  if (!store) return;
  try {
    const all = storedCommands(store);
    if (command) all[key] = command; else delete all[key];
    if (Object.keys(all).length) store.setItem(ADD_LINE_UNSETTLED_STORE, JSON.stringify(all));
    else store.removeItem(ADD_LINE_UNSETTLED_STORE);
  } catch { /* full or blocked storage: the in-memory command still covers retries without a reload */ }
}
export function pendingAddLineCommand(jobId: string, description: string, promptId?: string): AddLineCommand {
  const key = unsettledKey(jobId, description, promptId);
  const store = sessionStore();
  const command = unsettled.get(key) ?? (store ? storedCommand(store, key, description, promptId) : undefined) ?? addLineCommand(description, promptId);
  unsettled.set(key, command);
  keepStored(key, command);
  return command;
}
export function settleAddLineCommand(jobId: string, description: string, promptId?: string) {
  const key = unsettledKey(jobId, description, promptId);
  unsettled.delete(key);
  keepStored(key, null);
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
  if (code === undefined) return "We could not confirm the line was added. Try again: the same line will not be added twice.";
  return "Not added. Nothing was changed. Try again.";
}

/** V2-C6: after an add succeeds, the box empties only if it still holds the text that was added. */
export function descriptionAfterAdd(current: string, submitted: string): string {
  return current === submitted ? "" : current;
}
