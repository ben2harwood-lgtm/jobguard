// Bind every stated price in a complete list to its explicitly named item.
// All offsets point into the original transcript, including when the prices are given in reverse order.
import type { NamedPriceBinding } from "@jobguard/core";

type Amount = { text: string; index: number; pence: number | null };
const action = /^(?:fit|replace|repair|change|install|hang|paint|tile|lay|plaster|skim|remove|fix|clean|reseal|sand|prime|decorate|build)\s+/iu;
const reserved = /\b(?:and|or|if|not|no|without|except|including|excluding|inc|ex|plus|less|minus|VAT|per|each|both|pair|pairs|dozen|double|triple|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|half|quarter|couple|few|several|hundred|thousand|grand|pounds?|quid|paid|quoted|previous|last|deposit|balance|total|altogether|allowance|discount|extra|optional|alternative|price|prices|rate|rates|roughly|about|from|up|down|only|the|a|an|for|is|are|was|were)\b/iu;
// Such words qualify the commitment, payer, or basis of a price. Repeating them beside an amount
// does not make the earlier scope unconditional, even when the words match exactly.
const qualified = /\b(?:as|when|where|whether|unless|until|subject|pending|awaiting|to\s+be|tbc|tbd|approval|approved|confirm(?:ed|ation)?|unconfirmed|costs?|contingent|conditional|depending|assuming|provided|providing|needed|necessary|required|possible|possibly|maybe|might|may|could|would|provisional(?:ly)?|ballpark|around|probably|circa|reckon|near|allow|estimated?|estimating|approx(?:imate(?:ly)?)?|budget(?:ed)?|indicative|tentative|suggested|suggests?|offers?|offered|says?|said|reported|charged|invoice|invoiced|their|his|her|supplier|customer|builder|plumber|electrician|hourly|daily|weekly|apiece|each|per)\b/iu;
const cleanName = (words: string) => words.toLowerCase().replace(/\s+/gu, " ");
const divider = /^(?:\s*[.,;]\s*(?:and\s+)?|\s+(?:and(?:\s+then)?\s+|then\s+)?)/iu;

// Two noun-led jobs, then a summary repeating both labels and figures. The speaker
// names objects without saying the actions, and may omit currency. Keep both for review.
export function repeatedSummaryItems(text: string, readSpoken: (value: string) => number | null) {
  if (text.length > 1000 || !/\bsummary\s*:/iu.test(text)) return [];
  const sections = /^\s*there(?:['’]s|\s+is)\s+([^.;]+)\.\s*summary\s*:\s*([^.;]+);\s*([^.;]+)\.?\s*$/iu.exec(text);
  if (!sections || !/\b(?:pounds|quid)\b/iu.test(sections[1]!)) return [];
  const originals = sections[1]!.split(/,\s*and\s+/iu);
  if (originals.length !== 2) return [];
  const items = [];
  let cursor = 0;
  for (const original of originals) {
    const spec = /^(?:the|an?)\s+([a-z-]+(?:\s+[a-z-]+){0,5})\s*,\s*([a-z -]+)$/iu.exec(original.trim());
    if (!spec || reserved.test(spec[1]!)) return [];
    const price = readSpoken(spec[2]!);
    if (price === null) return [];
    const start = text.indexOf(original, cursor);
    cursor = start + original.length;
    items.push({ start, value: original, name: cleanName(spec[1]!), price });
  }
  const seen = new Set<number>();
  for (const entry of sections.slice(2)) {
    const words = cleanName(entry.trim().replace(/^(?:the|an?)\s+/iu, ""));
    const figure = reserved.exec(words);
    if (!figure || figure.index === 0) return [];
    const label = words.slice(0, figure.index).trimEnd();
    // A shortened label is allowed only when it uniquely identifies an original item.
    const matches = items.filter(item => item.name === label || item.name.endsWith(" " + label));
    const item = matches[0];
    if (!item || matches.length !== 1 || seen.has(item.start) || readSpoken(words.slice(figure.index)) !== item.price) return [];
    seen.add(item.start);
  }
  return items.map(({ start, value }) => ({ start, value, openPrice: true as const }));
}

function workList(text: string) {
  const prefix = text.trimEnd().replace(/\b(?:the\s+)?prices\s+are\s*:?$/iu, "").trimEnd().replace(/[.,;]$/u, "").trimEnd();
  const intro = /^\s*(?:the\s+(?:two\s+)?jobs\s+are\s+)/iu.exec(prefix);
  let at = intro ? intro[0].length : 0;
  const work = new Map<string, { start: number; end: number }>();
  for (const part of prefix.slice(at).split(/\s+and(?:\s+then)?\s+|\s+then\s+|[.,;]\s*(?:and\s+)?/iu)) {
    const words = part.trim();
    const start = prefix.indexOf(words, at);
    const verb = action.exec(words);
    if (!words || !verb && !intro) return null;
    const name = cleanName(words.slice(verb?.[0].length ?? 0).replace(/^(?:the|a|an)\s+/iu, ""));
    if (!/^[a-z]+(?:-[a-z]+)*(?: [a-z]+(?:-[a-z]+)*){0,4}$/u.test(name) || reserved.test(name) || qualified.test(name) || work.has(name)) return null;
    at = start + words.length;
    work.set(name, { start, end: at });
  }
  return work.size >= 2 && (!intro || !/\btwo\b/iu.test(intro[0]) || work.size === 2) ? work : null;
}

function matchRecap(text: string, start: number, amounts: readonly Amount[]): NamedPriceBinding[] | null {
  const work = workList(text.slice(0, start));
  if (!work || work.size !== amounts.length) return null;
  // The labels consist entirely of validated words and hyphens. Longest first keeps "door" distinct from "door lock".
  const names = [...work.keys()].sort((a, b) => b.length - a.length).map(name => name.replaceAll(" ", "\\s+")).join("|");
  const label = `(?:(?:the|a|an)\\s+)?(${names})(?![\\p{L}\\d-])`;
  const labelFirst = new RegExp(`${label}\\s+(?:is|are|comes?\\s+to)\\s+`, "iuy");
  const priceFirst = new RegExp(`\\s+for\\s+${label}`, "iuy");
  const bindings: NamedPriceBinding[] = [];
  let cursor = start;
  for (const amount of amounts) {
    const priceStart = amount.index, priceEnd = priceStart + amount.text.length;
    const clauseStart = cursor;
    let labelMatch: RegExpExecArray | null;
    if (cursor === priceStart) {
      priceFirst.lastIndex = priceEnd;
      labelMatch = priceFirst.exec(text);
      if (!labelMatch) return null;
      cursor = priceFirst.lastIndex;
    } else {
      labelFirst.lastIndex = cursor;
      labelMatch = labelFirst.exec(text);
      if (!labelMatch || labelFirst.lastIndex !== priceStart) return null;
      cursor = priceEnd;
    }
    const name = cleanName(labelMatch[1]!);
    const match = work.get(name);
    if (!match) return null;
    work.delete(name);
    bindings.push({ workStart: match.start, workEnd: match.end, clauseStart, clauseEnd: cursor, priceStart, priceEnd, pence: amount.pence! });
    if (amount !== amounts.at(-1)) {
      const separator = divider.exec(text.slice(cursor));
      if (!separator) return null;
      cursor += separator[0].length;
    }
  }
  if (work.size || !/^[.\s]*$/u.test(text.slice(cursor))) return null;
  return bindings.sort((a, b) => a.workStart - b.workStart);
}

// Without an earlier work description to match, accept only explicit lists of physical components.
// Validate every word, so “£90 for the tap allowance”, “old invoice”, room totals and conditions stay open.
const components = new Set("basin bath boiler bracket cabinet catch cupboard door drain fence filter frame gate gutter handle hinge latch lock mirror panel pipe pump radiator rail restrictor screen seal shelf shower sink socket switch tap tile toilet trap valve vent window".split(" "));
const modifiers = new Set("back bathroom bedroom brass chrome electric external front garage garden hall internal kitchen left lower metal new outdoor rear replacement right shed side steel towel upper utility wall wooden".split(" "));
function componentName(word: string): string | null {
  const singular = word === "shelves" ? "shelf" : word.replace(/(ch)es$/u, "$1").replace(/s$/u, "");
  return components.has(singular) ? singular : null;
}
const ordinals = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh", "twelfth"];

const numberedNounPrice = new RegExp(`^\\s*(?:${ordinals.join("|")})\\s+([a-z]+)(?:[ -][a-z -]{0,80})?,\\s*$`, "iu");
export function unverifiedNamedPrice(before: string, after: string): boolean {
  // A bare numbered noun and comma need the complete ordered list to establish a line price.
  // A qualified named price must stay open even when the normal item reader sees the recap by itself.
  const lead = numberedNounPrice.exec(before)?.[1]?.toLowerCase();
  return !!lead && (/^(?:the|an?)$/u.test(lead) || modifiers.has(lead) || !!componentName(lead) || qualified.test(lead))
    || qualified.test(before) && /\b(?:is|are|comes?\s+to)\s*$/iu.test(before)
    || /^\s+for\s+/iu.test(after) && qualified.test(after);
}

function directComponentList(text: string, prices: readonly Amount[]): NamedPriceBinding[] | null {
  const intro = /^\s*(?:(?:the\s+prices\s+are|there\s+is)\s+|for\s+the\s+estimate\s*[, :]\s*|(?=first\s+))/iu.exec(text);
  if (!intro) return null;
  const ordinalList = !intro[0].trim();
  let start = intro[0].length;
  const end = text.trimEnd().replace(/\.$/u, "").length;
  // Commas before ordinal prices, decimal points and “and” within a spoken amount all belong to the item.
  const boundaries: { start: number; end: number }[] = [];
  for (const sep of text.slice(start, end).matchAll(/(?:,\s*and\b|\band\b)\s+|[.;]\s*/giu)) {
    const at = intro[0].length + sep.index;
    if (prices.some(price => price.index <= at && at < price.index + price.text.length)) continue;
    boundaries.push({ start, end: at });
    start = at + sep[0].length;
  }
  boundaries.push({ start, end });
  if (boundaries.length !== prices.length) return null;

  const bindings: NamedPriceBinding[] = [];
  const heads = new Set<string>();
  for (const [i, clause] of boundaries.entries()) {
    const price = prices[i]!, priceStart = price.index, priceEnd = priceStart + price.text.length;
    if (priceStart < clause.start || priceEnd > clause.end) return null;
    const before = text.slice(clause.start, priceStart), after = text.slice(priceEnd, clause.end);
    let label: string | undefined;
    if (ordinalList) {
      const match = /^\s*(\w+)\s+(?:(?:the|an?)\s+)?(.+?)\s*,\s*$/iu.exec(before);
      if (!match || after.trim() || match[1]!.toLowerCase() !== ordinals[i]) return null;
      label = match[2];
    } else if (!before.trim()) {
      label = /^\s+for\s+(?:(?:the|an?)\s+)?(.+?)\s*$/iu.exec(after)?.[1];
    } else if (!after.trim()) {
      label = /^\s*(?:(?:the|an?)\s+)?(.+?)\s+(?:is|are)\s+$/iu.exec(before)?.[1];
    }
    if (!label) return null;
    const words = cleanName(label).split(" "), head = componentName(words.pop()!);
    if (!head || words.length > 4 || !words.every(word => modifiers.has(word) || componentName(word))) return null;
    // Across a noun-only list, repeated component types can describe the same work a second time.
    if (heads.has(head)) return null;
    heads.add(head);
    const workStart = text.indexOf(label, before.trim() ? clause.start : priceEnd);
    bindings.push({ workStart, workEnd: workStart + label.length, clauseStart: ordinalList ? workStart : clause.start, clauseEnd: clause.end,
      priceStart, priceEnd, pence: price.pence! });
  }
  return bindings;
}

export function namedPriceRecap(text: string, readAmounts: (text: string) => Amount[]): NamedPriceBinding[] {
  // The narrow recogniser is skipped for the ordinary single-item path and for long site notes.
  if (text.length > 4000 || !/\b(?:is|are|comes? to|for|first)\b/iu.test(text)) return [];
  const markers = /£|\b(?:pounds?|quid)\b/giu;
  if (!markers.test(text) || !markers.test(text)) return [];
  const said = readAmounts(text);
  if (said.length < 2 || said.length > 12) return [];
  const prices = said.map(amount => {
    // “The valve is £65. £180 for the pump.” starts a new price sentence. The general scanner
    // conservatively marks consecutive monetary tokens open. Re-read the whole token only
    // after this explicit boundary; the full grammar must still bind both prices independently.
    if (amount.pence !== null || !/\.\s+$/u.test(text.slice(0, amount.index))) return amount;
    const [single] = readAmounts(amount.text);
    return single && single.text === amount.text ? { ...amount, pence: single.pence } : amount;
  });
  if (prices.some(price => price.pence === null || !Number.isSafeInteger(price.pence)
    || price.pence < 0 || price.pence > 1_000_000_000_000)) return [];
  const direct = directComponentList(text, prices);
  if (direct) return direct;
  // A recap may start with the price or up to five name words preceded by an article, then “is/comes to”.
  const first = prices[0]!.index;
  const words = [...text.slice(0, first).matchAll(/[a-z]+(?:-[a-z]+)*/giu)].slice(-9);
  for (const start of [first, ...words.map(word => word.index)]) {
    if (start > 0 && !/[\s,.;:]/u.test(text[start - 1]!)) continue;
    const match = matchRecap(text, start, prices);
    if (match) return match;
  }
  return [];
}
