// The room words both the capture parser and Reader A (context-reader.ts) read, in one place so neither imports the other.
const ROOM = "en[\\s-]?suite|ensuite|living room|dining room|utility room|utility|kitchen|bathroom|wc|cloakroom|hallway|hall|landing|stairs|staircase|lounge|bedroom|loft|garage|garden|roof|extension|conservatory|porch|office|study";
const QUALIFIER = "upstairs|downstairs|front|back|master|main|spare|small|big|kids|other|top|first|second|third|fourth";
/** "bedroom two", "bedroom 3": an ordinal only after "bedroom", and never the start of an amount or a count of coats. */
const ORDINAL = "(?:one|two|three|four|five|[1-5])(?![\\d.,]|\\s*(?:k|grand|pounds|quid|hundred|thousand|coats?|of)\\b)";
export const roomPart = `(?:(?:${QUALIFIER})\\s+)?(?:bedroom\\s+${ORDINAL}|${ROOM})(?:\\s+(?:upstairs|downstairs)(?![\\p{L}]))?`;
/** "In the kitchen rip out …", "Upstairs bathroom strip out", "then the hallway paint …": the room words before the work. */
/** "Now the hall", "back in the kitchen", "moving on to the landing": words that walk the builder into a room. */
const MOVE = "(?:now|next|(?:(?:we|i)['’]?(?:re|m)\\s+)?(?:moving|going|heading|popping|walking|stepping)(?:\\s+(?:on|back|over|through|up|down))?|move\\s+on)";
// At most three cue words (#1260 pre-review P1: an unbounded run made repeated cue words quadratic). A bare "back" is a
// move only before in/into/to ("back in the kitchen"); "the back porch" and "back bedroom" stay rooms.
const moveLead = `(?:(?:(?:${MOVE}[\\s,]+){1,3}(?:back\\s+)?|back\\s+(?=(?:in(?:to)?|to|on\\s+to|onto)\\s))(?:(?:in(?:to)?|to|on\\s+to|onto)\\s+)?(?:the\\s+)?)`;
export const roomLead = `(?:(?:right|ok|okay|so|um|er|well)[\\s,]+)*(?:(?:and\\s+)?(?:then\\s+)?${moveLead}?(?:(?:in|on|up on|at)\\s+)?(?:the\\s+)?|out the\\s+)`;
/** A clause that only names a room ("In the kitchen", "Upstairs bathroom", "Out the back"): it opens the room for what follows. */
export const roomOnly = new RegExp(`^${roomLead}(${roomPart}(?:\\s+and\\s+(?:the\\s+)?${roomPart})?|back|front)(?:[\\s,]+(?:now|then|next))?[\\s,:-]*$`, "iu");
/**
 * "Bedroom two £500", "bedroom 2 500 pounds": the ordinal names the room, so the amount reader and its guards must not
 * see it as a number beside the amount. Hidden only when a stated amount (£ or digits) follows; "bedroom two five
 * hundred pounds" is left as said and stays open. Same length, so every index into the text stays the same.
 */
const numberedRoom = /(?<![\p{L}])bedroom\s+(?:one|two|three|four|five|[1-5])(?=\s*£|\s+\d)/giu;
export function hideRoomNumbers(text: string): string {
  return text.replace(numberedRoom, room => room.replace(/(?:one|two|three|four|five|[1-5])$/iu, ordinal => " ".repeat(ordinal.length)));
}

/** Words after a room name that show it is the thing being worked on ("the hall ceiling"), not a room change. */
const NOT_WORK = "walls?|ceilings?|floors?|doors?|windows?|radiators?|lights?|sockets?|skirting|units?|carpets?|tiles?|taps?|sinks?|baths?|showers?|toilets?|worktops?|cupboards?|fences?|gates?|sheds?|paths?|and|or|is|are|was|were|has|have|had|needs?|will|would|should|can|could|comes?|total|itself|too|as|same|of|for|at|with|which|that|where";
const roomMove = new RegExp(`(^|\\s)((?:(?:and\\s+)?(?:then\\s+)?${moveLead}(?:(?:in|on)\\s+(?:the\\s+)?)?|^(?:(?:right|ok|okay|so|um|er|well)\\s+)*(?:(?:in|on)\\s+)?(?:the\\s+)?|(?<=(?:\\d|pounds|quid)\\s))${roomPart})(?=\\s+(?!(?:${NOT_WORK})(?![\\p{L}]))\\p{L})`, "giu");
/**
 * The on-device recogniser often hears a British "hall" as "whole". Only straight after a room-change cue, and only when
 * work words follow ("now the whole skim the ceiling", never "now the whole job"), is it read as the hall. Same length.
 */
const heardWhole = new RegExp(`(?<![\\p{L}])(?:and\\s+)?(?:then\\s+)?${moveLead}(?:(?:in|on)\\s+(?:the\\s+)?)?(whole)(?=\\s+(?!(?:${NOT_WORK}|${roomPart}|upstairs|downstairs|job|jobs|house|home|thing|things|lot|place|property|way|day|week|room|rooms|floor|price|quote|amount|cost|bill|area|side|front|back|of)(?![\\p{L}]))\\p{L})`, "giu");
export function misheardHalls(text: string): string[] {
  return Array.from(text.matchAll(heardWhole), found => found[0].trim());
}
/** Source positions of each recogniser "whole" that markRoomMoves reads as the hall (five characters each). */
export function misheardHallSpans(text: string): { start: number; end: number }[] {
  return Array.from(text.matchAll(heardWhole), found => ({ start: found.index + found[0].length - 5, end: found.index + found[0].length }));
}
export const misheardHallQuestion = (said: string) => `You said “${said.slice(0, 100)}”. It was read as the hall; check the room for the work after it.`;
/**
 * Run-on speech (the on-device recogniser adds no punctuation): a spoken room change ("now the hall", "back in the
 * kitchen") or the room said first starts a new clause, and the work after it starts another, as if the builder had
 * paused. Each break turns one whitespace character into a line break, so the text keeps its length and every index
 * into it. Punctuated text is returned unchanged.
 */
export function markRoomMoves(text: string, unpunctuated: boolean): string {
  if (!unpunctuated) return text;
  let out = text.replace(heardWhole, said => `${said.slice(0, -5)}hall `);
  const read = out;
  const moves = Array.from(read.matchAll(roomMove));
  // Only a walk between rooms ("now the hall", "back in the kitchen") is marked; other run-on speech reads as before.
  if (!moves.some(move => new RegExp(`^(?:and\\s+)?(?:then\\s+)?${moveLead}`, "iu").test(move[2]!))) return text;
  for (const move of moves) {
    const start = move.index + move[1]!.length, end = start + move[2]!.length;
    if (move[1]) out = `${out.slice(0, start - 1)}\n${out.slice(start)}`;
    out = `${out.slice(0, end)}\n${out.slice(end + 1)}`;
  }
  return out;
}
