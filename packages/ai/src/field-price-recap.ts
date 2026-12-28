import type { NamedPriceBinding } from "@jobguard/core";

type Amount = { text: string; index: number; pence: number | null };
type Span = { value: string; start: number };
type Work = Span & { recap?: NamedPriceBinding; fieldRecap: true };
type Instruction = Span & { object: string; action: string };
type ScopeHold = { binding: NamedPriceBinding; question: string };
type ScopeCue = { label: string; reason: "withdrawal" | "approval"; action?: string };
const siteLead = /^(?:at\s+(?:the|a|an)\s+[^,.:!?]{1,90},|in\s+[\p{L} -]{1,45},|(?:[\p{L}-]+\s+){1,3}callout:|(?:on the|i['’]m at the)\s+[^,.:!?]{1,90},)\s*/iu;
const verb = /^(?:adjust|book|bring|change|check|clean|clear|fit|inspect|install|label|mend|order|re-?(?:point|seat|seal|secure)|remove|repair|replace|reset|secure|service|test|tighten)\s+/iu;
const condition = /\b(?:if|only\s+if|unless|subject\s+to|except|depending|provisional|alternative|optional|may|might|possibly|about|approximately|estimated?|without|instead|(?:not|isn['’]t|aren['’]t)\s+(?:doing|required|included|part)|no\s+(?:work|longer)|cancel|scratch|withdraw|discount|already paid|deposit|arrears|less|VAT|incl(?:uding)?|excl(?:uding)?)\b/iu;
const terminal = /(?<!\d)\.|\.(?!\d)|[!?\r\n]/u;
const recapStop = /(?<!\d)\.|\.(?!\d)|[;!?\r\n]|,(?!\d)|$/gu;
const reported = /^(?:[\p{L}’'-]+[ \t]+){1,5}(?:says?|said)\s+/iu;
const workLabel = String.raw`([\p{L}’'-]+(?:\s+[\p{L}’'-]+){0,7}?)`;
const passiveWithdrawal = new RegExp(String.raw`^${workLabel}\s+(?:is|was|got|has been|had been)\s+(?:excluded|cancelled|canceled|withdrawn)(?:\s+from\s+(?:this|the)\s+(?:job|quote|scope))?$`, "iu");
const actionWithdrawal = /^(?:do\s+not|don['’]t)\s+/iu;
const approvalStatus = new RegExp(String.raw`^${workLabel}\s+is\s+subject\s+to\s+(?:(?:prior|written)\s+)*approval$`, "iu");
const approvalCondition = /^(.+?)\s+only\s+if\s+(?:[\p{L}’'-]+\s+){1,5}(?:approves?|signs?\s+off|gives?\s+(?:written\s+)?approval)$/iu;
const doing = /^(?:(?:we|they)(?:['’]re|\s+are)|i(?:['’]m|\s+am))\s+doing\s+/iu;
const intends = /^(?:we|i|they)(?:['’]ll|\s+will)\s+/iu;
const labelIs = /\s+(?:is|are|costs?|comes?\s+to)\s*$/iu;
const openLabel = /\s+(?:(?:is|are)\s+)?unpriced$|\s+has\s+no\s+(?:(?:line|confirmed)\s+)?price$/iu;
const noteStart = /^(?:[\p{L}’'-]+(?:\s+[\p{L}’'-]+){0,6}\s+(?:says?|said|sounds?|shows?|calls?|keeps?\s+(?:hearing|saying|calling)|(?:is|are)\s+(?:reading|saying)|book(?:s|ed))\b|i\s+(?:heard|hear|am (?:also )?(?:hearing|dictating)|also (?:hear|heard))\b|i\s+(?:need to|have to)\s+(?:answer|call|guide|ring|sign|stop|talk to)\b|there is (?:noise|applause)\b|(?:call|ring)\s+\p{L}+\b|send the invoice to\b|keep (?:the|both)\b|(?:repeat|record|write|dictate|read back|say|use)\s+\p{L})/iu;
const quantityWord = String.raw`(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|half)`;
const qualifiedCount = new RegExp(String.raw`^(?:(?:another|these|those|first|second|third|next|last|final|other|remaining|new|old)\s+)*(?:${quantityWord}|both|pair|couple|dozen|brace|set|pack|bundle|batch|group|handful|several|multiple|few)\b`, "iu");
const noteMoney = new RegExp(String.raw`£|\b(?:total|pounds?|quid|pence|rates?|budget|prices?|charge[ds]?|costs?|quoted)\b|\b(?:is|are|was|were|for|at|comes? to|replacement|installation|repair|fitting|inspection|labou?r)\s+(?:\d|${quantityWord}\b)`, "iu");
const scopeStatus = /\b(?:cancel(?:l?ed|ling)?|exclud(?:e|ed|es|ing)|omit(?:ted)?|withdrawn|scrapped|deferred|declined|dropped|postponed|pending|out of scope|on hold|hold off|put off|only|needs|must|shall|required)\b/iu;
const extraAction = String.raw`(?:add|attach|build|cut|decorate|drill|fill|hang|mount|move|oil|paint|patch|plane|plaster|prime|re-?(?:fit|hang)|sand|screw|strip|supply|swap|tile|trim|wire)\s+`;
const scopeAction = new RegExp(String.raw`(?:^|[,;:]\s*|\b(?:and|but|then|also|to|says?|said|hears?|heard|(?:i|we|they|you)(?:['’]ll|\s+will)|do not|don['’]t|never|won['’]t)\s+)[“"']?(?:${verb.source.slice(1)}|${extraAction})`, "iu");
const nominalActions: Record<string, string[]> = {
  adjust: ["adjustment"], check: ["check"], clean: ["cleaning"], clear: ["clearing"],
  inspect: ["inspection"], label: ["label"], mend: ["repair"], repair: ["repair"], reseat: ["reseat"],
  reset: ["reset"], seal: ["sealing"], service: ["service"], test: ["test"], tighten: ["tightening"],
};

const normalize = (value: string) => value.toLowerCase().replace(/^(?:the|an?|one)\s+/u, "").replace(/\s+/gu, " ").trim();
function citesWork(label: string, object: string, action: string): boolean {
  const names = [label];
  for (const nominal of nominalActions[action] ?? []) {
    if (label.startsWith(nominal + " ")) names.push(label.slice(nominal.length + 1));
    if (label.endsWith(" " + nominal)) names.push(label.slice(0, -nominal.length - 1));
  }
  return names.some(name => name === object || object.endsWith(" " + name));
}

function fieldRecapPrefix(text: string, readAmounts: (value: string) => Amount[]) {
  if (text.length > 3000 || !/£|\b(?:pounds?|quid)\b/iu.test(text)) return null;
  const lead = siteLead.exec(text);
  const end = terminal.exec(text);
  if (!lead || !end || end.index <= lead[0].length) return null;
  const scope = text.slice(lead[0].length, end.index);
  if (condition.test(scope) || scope.length > 500) return null;
  const work: Instruction[] = [];
  let cursor = lead[0].length;
  for (const joined of scope.split(/\s*,?\s+and\s+|\s+then\s+/iu)) {
    const value = joined.trim(), action = verb.exec(value);
    if (!action) return null;
    const object = normalize(value.slice(action[0].length));
    // An amount for several counted items might be a rate. The ordinary price reader owns that distinction.
    if (!/^[\p{L}][\p{L}'’ -]{1,100}$/u.test(object)
      || qualifiedCount.test(object)
      || /\b(?:for|each|per|and|or|labou?r|allowance|price)\b/iu.test(object)) return null;
    const start = text.indexOf(value, cursor);
    cursor = start + value.length;
    work.push({ value, start, object, action: action[0].trim().toLowerCase() });
  }
  if (work.length < 2 || work.length > 8) return null;

  const found = new Map<number, Work>();
  const notes: string[] = [];
  let recapStart = end.index + 1, cursorAfterRecap = text.length;
  for (const stop of text.slice(recapStart).matchAll(recapStop)) {
    const endAt = end.index + 1 + stop.index;
    const raw = text.slice(recapStart, endAt), value = raw.trim();
    const start = recapStart + raw.indexOf(value);
    recapStart = endAt + stop[0].length;
    if (!value || value.length > 150 || condition.test(value)) return null;
    const said = readAmounts(value);
    const price = said[0];
    const unpriced = openLabel.exec(value);
    if (!unpriced && (said.length !== 1 || price?.pence === null || !Number.isSafeInteger(price?.pence) || price!.pence! < 0 || price!.pence! > 1_000_000_000_000
      || price!.index + price!.text.length !== value.length)) return null;
    const name = normalize(value.slice(0, unpriced?.index ?? price!.index).trimEnd().replace(labelIs, ""));
    if (!/^[\p{L}][\p{L}'’ -]{1,70}$/u.test(name)) return null;
    const basis = /\s+(labou?r|disposal)$/iu.exec(name);
    const label = basis ? name.slice(0, basis.index) : name;
    const matches = work.filter(row => citesWork(label, row.object, row.action));
    const item = matches[0];
    if (!item || matches.length !== 1 || found.has(item.start)) return null;
    const { object: _object, action: _action, ...row } = item;
    const recap: NamedPriceBinding | undefined = unpriced || basis ? undefined : {
      workStart: row.start, workEnd: row.start + row.value.length, clauseStart: start, clauseEnd: endAt,
      priceStart: start + price!.index, priceEnd: endAt, pence: price!.pence!,
    };
    if (basis) notes.push(`Confirm inclusions: you said “${value}” for “${row.value}”.`);
    found.set(row.start, { ...row, fieldRecap: true, ...(recap ? { recap } : {}) });
    if (found.size === work.length) { cursorAfterRecap = recapStart; break; }
  }
  if (found.size !== work.length) return null;
  return { work, found, notes, tail: text.slice(cursorAfterRecap).trim() };
}

/** A site instruction can be followed by a named recap and separate site notes.
 * Require each price or explicit blank to name exactly one work item. Preserve
 * the notes for review. The original source still owns the work and price spans. */
export function fieldPriceRecap(text: string, readAmounts: (value: string) => Amount[]) {
  const prefix = fieldRecapPrefix(text, readAmounts);
  if (!prefix) return null;
  const { work, found, notes, tail } = prefix;
  // Do not let purported site chatter hide another amount, allowance, exclusion or alteration.
  if (tail && (noteMoney.test(tail) || condition.test(tail) || scopeStatus.test(tail))) return null;
  for (const aside of tail.split(terminal).map(value => value.trim()).filter(Boolean)) {
    if (!noteStart.test(aside) || scopeAction.test(aside)) return null;
    // A negated name in a site note may withdraw the work rather than correct a transcription.
    for (const negative of aside.matchAll(/\b(?:no|not|leave|omit|drop|skip)\s+(?:the\s+)?([\p{L}’'-]+(?:\s+[\p{L}’'-]+){0,5})/giu)) {
      const words = normalize(negative[1]!).split(" ");
      if (words.some((_, index) => work.some(item => citesWork(words.slice(0, index + 1).join(" "), item.object, item.action)))) return null;
    }
    notes.push(`Check site note: “${aside}”`);
  }
  return { chunks: [...found.values()].sort((a, b) => a.start - b.start), notes };
}


function actionAndLabel(value: string, reason: ScopeCue["reason"]): ScopeCue | null {
  const action = verb.exec(value);
  if (!action) return null;
  const label = normalize(value.slice(action[0].length));
  return /^[\p{L}’'-]+(?:\s+[\p{L}’'-]+){0,7}$/u.test(label)
    ? { label, action: action[0].trim().toLowerCase(), reason } : null;
}

function scopeCue(spoken: string): ScopeCue | null {
  const clause = spoken.replace(reported, "");
  const negative = actionWithdrawal.exec(clause);
  if (negative) return actionAndLabel(clause.slice(negative[0].length), "withdrawal");

  const subject = clause.replace(/^(?:the|this|that)\s+/iu, "");
  const withdrawn = passiveWithdrawal.exec(subject);
  if (withdrawn) return { label: normalize(withdrawn[1]!), reason: "withdrawal" };
  const approval = approvalStatus.exec(subject);
  if (approval) return { label: normalize(approval[1]!), reason: "approval" };

  const conditional = approvalCondition.exec(clause);
  if (!conditional) return null;
  const instruction = conditional[1]!, prefix = doing.exec(instruction);
  if (!prefix) return actionAndLabel(instruction.replace(intends, ""), "approval");
  const label = normalize(instruction.slice(prefix[0].length));
  return /^[\p{L}’'-]+(?:\s+[\p{L}’'-]+){0,7}$/u.test(label) ? { label, reason: "approval" } : null;
}

/** A later named scope change holds the original recap amount.
 * Keep the hold even when the ordinary reader treats the recap's label as a separate row. */
export function fieldRecapHolds(text: string, readAmounts: (value: string) => Amount[]): ScopeHold[] {
  if (text.length > 3000 || !/\b(?:excluded|cancelled|canceled|withdrawn|do\s+not|don['’]t|approval|approves?|signs?\s+off)\b/iu.test(text)) return [];
  const prefix = fieldRecapPrefix(text, readAmounts);
  if (!prefix) return [];
  const holds = new Map<number, ScopeHold>();
  for (const aside of prefix.tail.split(terminal)) {
    const spoken = aside.trim();
    const cue = scopeCue(spoken);
    if (!cue) continue;
    const matching = prefix.work.filter(item => (!cue.action || cue.action === item.action) && citesWork(cue.label, item.object, item.action));
    if (matching.length !== 1) continue;
    const work = matching[0]!, binding = prefix.found.get(work.start)?.recap;
    if (!binding || holds.has(binding.priceStart)) continue;
    const recap = text.slice(binding.clauseStart, binding.clauseEnd).trim();
    holds.set(binding.priceStart, { binding,
      question: `Confirm ${cue.reason} for “${work.value}”: you said “${spoken}” after “${recap}”. Is this work still in scope?` });
  }
  return [...holds.values()];
}

export function isHeldFieldPrice(
  holds: readonly ScopeHold[],
  value: number | null,
  provenance: { kind: string; span?: { start: number; end: number } },
): boolean {
  const span = provenance.kind === "extracted" ? provenance.span : undefined;
  return !!span && holds.some(({ binding }) =>
    value === binding.pence && span.start < binding.priceEnd && span.end > binding.priceStart);
}
