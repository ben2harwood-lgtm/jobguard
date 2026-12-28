import { roomLead, roomOnly, roomPart } from "./room-words.js";

type Span = { value: string; start: number };
type WalkChunk = Span & { areaHeading?: Span };

const action = /^(?:(?:supply\s+and\s+(?:fit|install)|make\s+good|touch\s+up|price\s+up)|(?:adjust|align|attach|bed|board|brush|build|change|clean|clear|clip|connect|cut|decorate|dig|ease|fill|fit|fix|glue|hang|install|label|lay|lift|mount|move|oil|paint|patch|plane|plaster|prepare|prime|protect|put|realign|re-?(?:attach|fit|fix|grout|hang|new|paint|pair|place|seal|wire)|render|remove|rip|sand|scrape|screw|seal|secure|set|skim|sort|strip|supply|swap|take|tape|test|tighten|tile|trim|wire|doing|changing|fitting|replacing|painting|plastering|tiling|sanding|decorating))\s+(?!of\b|is\b|are\b|was\b|were\b|needs?\b)(?=\p{L}|\d)/iu;
const instructionLead = /^(?:(?:right|ok(?:ay)?|so|well|first|next|then|also|now|just|and|please)\b[,\s]+|(?:can|could|would)\s+you\s+(?:please\s+)?|(?:we|i)\s+(?:need|want|have)\s+to\s+|(?:we|i)(?:['’](?:re|m|ll)|\s+(?:are|am|will))\s+)+/iu;
const siteRoom = String.raw`(?:(?:upstairs|downstairs)\s+)?loo|(?:airing|landing|meter|hall) cupboard|side passage|outside (?:the )?kitchen door|front path|spare room|cellar|pantry|nursery`;
const roomHeading = new RegExp(`^(${roomLead}|out\\s+)(${siteRoom}|${roomPart}|rear|back|front)(?![\\p{L}])(?:[\\s,:–-]*[,:–-][\\s,:–-]*|\\s+)`, "iu");
const needLead = /^(?:the\s+[^,;!?]{1,100}?\bneeds?|(?:we|i)\s+(?:need|want))\s+/iu;
const passiveAction = /^(?:(?:the|its|a|an)\s+)[^,;!?.]{1,110}\s+(?:adjust(?:ed|ing)|align(?:ed|ing)|brush(?:ed|ing)|chang(?:ed|ing)|clean(?:ed|ing)|clip(?:ped|ping)|eas(?:ed|ing)|fill(?:ed|ing)|fitt(?:ed|ing)|fix(?:ed|ing)|glu(?:ed|ing)|mount(?:ed|ing)|paint(?:ed|ing)|patch(?:ed|ing)|re-?(?:fitted|fixed|hung|newed|placed|sealed)|replac(?:ed|ing)|screw(?:ed|ing)|secur(?:ed|ing)|tighten(?:ed|ing))\b/iu;
// These are explicit observations or exclusions. Sentences with ambiguous status still use the normal review path.
const background = /^(?:(?:there['’]s|there is|the|that|this|it|tiles)\s+[^;!?]{0,180}\b(?:stays?\b|isn['’]t (?:part of|broken)\b|can stay\b|should stay\b|staying\b|already (?:here|fitted|installed|on site)\b|was repaired (?:last|earlier)\b|(?:is|are) (?:still )?(?:fine|sound|solid)\b|part marking\b|paint code\b|(?:panel|drawing|serial|part|model|reference) number\b|drawing reference\b|(?:wall length|board stamp|height)\b|serial ends\b|just an? (?:id|identifier|code)\b|nothing to do with the quote\b)|[^;!?]{1,70}\bis\s+\d+(?:\.\d+)?\s+met(?:re|er)s?\s+long\b|(?:no\s+(?:work|need|rewiring|pressure washer|glazing)\b|leave\s+(?:the|it|them)\b|(?:don['’]t|do not)\s+[\p{L}-]+\b|we aren['’]t\s+[\p{L}-]+ing\b))/iu;
const greeting = /^(?:morning|good morning|hello|hi|right|alright|ok(?:ay)?)[,!\s]*$/iu;
const locationAside = /^(?:(?:that|it)['’]s (?:just where|on the)\b|there(?:['’]s| is) a \d+(?:\.\d+)? gap\b)/iu;
const accessNote = /^(?:the\s+[^,;!?]{1,80}\s+needs shifting to (?:get at|reach)\s+it\b|the\s+[^,;!?]{1,80}\s+is\s+\p{L}+\s+but leave\s+it\s+for\s+the\b)/iu;
const logistics = /^(?:(?:i['’]m|we['’]re)\s+(?:at|on)\s+[^,;!?]+|the\s+(?:customer|client)\s+says\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b[^!?;]*|(?:i|we)\s+need\s+to\s+(?:answer|open)\s+the\s+(?:gate buzzer|site gate)\b[^!?;]*)$/iu;
const partialRoom = /^(?:(?:we\s+need\s+to\s+)?do\s+|(?:starting|start)\s+(?:with|in)\s+)(?=\p{L})/iu;
const transition = /^(?:through\s+the\s+[^:;!?]{1,80}\s+first|upstairs|downstairs)\s*[:,]\s*/iu;
const conditionWork = /^(?:the\s+[^,;.!?]{1,100}\s+has (?:a [^,;.!?]{1,80} to (?:tape|fill|repair|seal)\b|dropped, so (?:realign|adjust|refix)\s+it\b))/iu;
const observedFault = /^the\s+[^,;!?]{1,80}\s+has come away$/iu;
const excludedAction = /^(?:(?:don['’]t|do not)\s+|we aren['’]t\s+)([\p{L}-]+)\s+/iu;
const excludedObject = /^(?:no\s+work\s+(?:on|to)\s+|leave\s+)([^,;!?]+)|^(.+?)\s+stays?\s+untouched\b/iu;
const exclusionFiller = new Set("the a an it this that these those them there their our your its alone untouched sealed put today itself other just please in on of out off to behind under with back down up whole old new existing".split(" "));
const scopeWords = (value: string) => (value.toLowerCase().match(/[\p{L}]+/gu) ?? [])
  .filter(word => !exclusionFiller.has(word)).map(word => word.replace(/(?:es|s)$/u, ""));
const pricedCue = /[£€$]|\b(?:pounds?|quid|pence|grand|hundred|thousand|up to|altogether|all in|in total|deposit|VAT|same again|same as|ditto)\b/iu;
const unresolved = /\b(?:actually|instead|sorry|cancel|scratch that|ignore that|leave (?:it|that) out|would be|might|maybe|if|unless|quoted|charged)\b/iu;
const detachedCode = /^\d+[a-z]\d+$/iu;

function move(span: Span, count: number): Span {
  return { value: span.value.slice(count), start: span.start + count };
}

function clean(span: Span): Span {
  const front = /^[\s,]+/u.exec(span.value)?.[0].length ?? 0;
  return { value: span.value.slice(front).replace(/(?<![\s,])[\s,]+$/u, ""), start: span.start + front };
}

function workStart(span: Span): Span {
  const lead = instructionLead.exec(span.value)?.[0].length ?? 0;
  return move(span, lead);
}

function splitRoom(span: Span): { room?: WalkChunk; rest: Span } {
  const partial = partialRoom.exec(span.value);
  const heading = partial ? move(span, partial[0].length) : span;
  if (roomOnly.test(heading.value)) return { room: heading, rest: move(heading, heading.value.length) };
  const room = roomHeading.exec(span.value);
  if (!room) return { rest: span };
  const rest = workStart(move(span, room[0].length));
  if (!action.test(rest.value)) return { rest: span };
  const areaHeading = { value: room[2]!, start: span.start + room[1]!.length };
  return { room: { value: room[1]! + room[2]!, start: span.start, areaHeading }, rest };
}

function namedNeed(value: string): boolean {
  const lead = needLead.exec(value);
  return !!lead && passiveAction.test(value.slice(lead[0].length));
}

function repeatsObject(value: string, rows: Span[]): boolean {
  return /^(?:[\p{L}-]+\s+){0,4}[\p{L}-]+$/u.test(value) && rows.some(row =>
    row.value.toLowerCase().endsWith(` ${value.toLowerCase()}`));
}

/**
 * Read an unpriced walk-through only when its clauses can be accounted for as
 * named work, area headings or explicit site notes. Anything ambiguous goes
 * through the ordinary draft reader, which owns prices and corrections.
 */
export function conversationalOpenWork(text: string, saysPriceNumber: (value: string) => boolean) {
  if (/^\s*(?:JOB|ITEM):/mu.test(text) || pricedCue.test(text) || unresolved.test(text)) return null;
  const chunks: WalkChunk[] = [], rows: Span[] = [], notes: string[] = [];
  const exclusions: { verb: string | undefined; target: string }[] = [];
  let sentenceStart = 0;
  for (const end of text.matchAll(/[;!?\r\n]|\.(?!\d)|$/gu)) {
    const sentence = clean({ value: text.slice(sentenceStart, end.index), start: sentenceStart });
    sentenceStart = end.index + end[0].length;
    if (!sentence.value || greeting.test(sentence.value)) continue;
    if (logistics.test(sentence.value) || locationAside.test(sentence.value) || accessNote.test(sentence.value) || observedFault.test(sentence.value)) continue;

    let remaining = workStart(sentence);
    const navigation = transition.exec(remaining.value);
    if (navigation) remaining = workStart(move(remaining, navigation[0].length));
    let continuation = false;
    while (remaining.value) {
      const { room, rest } = splitRoom(remaining);
      if (room) chunks.push(room);
      remaining = rest;
      if (!remaining.value) break;
      if (detachedCode.test(remaining.value)) {
        notes.push(`What does “${remaining.value}” refer to?`);
        break;
      }
      const needs = namedNeed(remaining.value);
      if (!needs && background.test(remaining.value)) {
        // A background remark followed by more in the same sentence ("The boiler stays put, but the tap
        // needs replacing") is read by the ordinary draft reader, so the later work is never dropped.
        // Work after a join, active or passive ("but the tap needs replacing"), falls back to the ordinary reader.
        const bg = remaining;
        // Work words anywhere in a "background" sentence ("The tap needs replacing but the boiler stays put") mean it is not only background.
        if (/\b(?:needs?|wants?|requires?|replac\w*|repair\w*|fix\w*|renew\w*|swap\w*)\b/iu.test(bg.value)) return null;
        if ([...bg.value.matchAll(/,\s*(?:(?:and|then|also|but)\s+)?|\s+(?:and\s+then|and|then|also|but)\s+/giu)].some(join => {
          const tail = workStart(move(bg, join.index + join[0].length)).value;
          return action.test(tail) || !!namedNeed(tail) || passiveAction.test(tail) || conditionWork.test(tail)
            || /\b(?:needs?|wants?|requires?)\b/iu.test(tail);
        })) return null;
        const instruction = excludedAction.exec(remaining.value);
        const named = excludedObject.exec(remaining.value);
        const target = instruction ? remaining.value.slice(instruction[0].length).split(",", 1)[0]! : named?.[1] ?? named?.[2];
        if (target) exclusions.push({ verb: instruction?.[1]?.toLowerCase(), target });
        break;
      }
      const passive: boolean = continuation && passiveAction.test(remaining.value);
      if (!action.test(remaining.value) && !needs && !passive && !conditionWork.test(remaining.value)) {
        if (repeatsObject(remaining.value, rows)) break;
        return null;
      }

      const joins = remaining.value.matchAll(/,\s*(?:(?:and|then|also|but)\s+)?|(?<!\s)\s+(?:and\s+then|and|then|also|but)\s+/giu);
      let next: Span | null = null;
      let stop = remaining.value.length;
      for (const join of joins) {
        const tail = workStart(move(remaining, join.index + join[0].length));
        const head = remaining.value.slice(0, join.index);
        // A single object shared by two verbs, or a follow-up on “it” after lifting it,
        // stays within the same item.
        const sharedObject = /^[\p{L}-]+$/u.test(head) && action.test(head + " x");
        const finishingStep = /^(?:bed|set|put)\s+(?:it|them)\s+back\b/iu.test(tail.value);
        if (sharedObject || finishingStep) continue;
        if (action.test(tail.value) || namedNeed(tail.value) || (needs || passive) && passiveAction.test(tail.value)
          || splitRoom(tail).room || background.test(tail.value) || logistics.test(tail.value)) {
          next = tail;
          stop = join.index;
          break;
        }
      }
      const row = clean({ value: remaining.value.slice(0, stop), start: remaining.start });
      if (!row.value || row.value.length > 500 || saysPriceNumber(row.value) || /\b(?:price|quote|estimate|budget|rates?)\b/iu.test(row.value) && !/^price up\b/iu.test(row.value)) return null;
      rows.push(row);
      chunks.push(row);
      if (rows.length > 100) return null;
      if (!next || logistics.test(next.value)) break;
      remaining = next;
      continuation = needs || passive;
    }
  }
  if (rows.length < 2 || notes.length > 50) return null;
  // A later or earlier exclusion for the same physical object may change the scope.
  // Keep both statements in the ordinary review path whenever the names overlap.
  const names = new Set(rows.flatMap(row => scopeWords(row.value.slice(action.exec(row.value)?.[0].length ?? 0))));
  if (exclusions.some(({ verb, target }) => {
    const words = scopeWords(target);
    return !words.length || words.some(word => names.has(word))
      || !!verb && rows.some(row => row.value.toLowerCase().startsWith(verb + " "));
  })) return null;
  return { chunks, notes };
}
