// V2-G2 (Q56): the handover pack composer. Pure: descriptions and version references in, the exact
// customer text out. The input type carries no money field, and every line passes the no-amounts rule.
import { z } from "zod";

export const HANDOVER_SECTIONS = [
  { key: "done", title: "What was done" },
  { key: "changes", title: "Changes" },
  { key: "photos", title: "Photos" },
  { key: "certificates", title: "Manuals and certificates" },
  { key: "snags", title: "Outstanding snags" },
  { key: "contacts", title: "Contacts" },
] as const;
export type HandoverSectionKey = (typeof HANDOVER_SECTIONS)[number]["key"];

/** K3's customer-text rule, extended: no currency signs or codes (spaced or not), no 0.00-style figures, no pence, pounds or quid,
 * and no figure followed by a money word, written against it or not ("40pence", "40pounds", "80 cash", "2 grand"). */
export function noAmounts(line: string) {
  // Codes and "p" also count when written against the figure ("GBP40", "40GBP", "40p each").
  return !/[£$€]|(?:GBP|USD|EUR)\s*\d|\d\s*(?:GBP|USD|EUR)|\b(?:GBP|USD|EUR)\b|\d+[.,]\d{2}\b|\d\s*(?:p|pence|pounds?|quid|cash|grand|bucks)\b|\b(?:pence|pounds?|quid)\b/iu.test(line)
    && ![AFTER_PRICE_WORD, RATE, CASH, THOUSANDS, VAT].some(pattern => pattern.test(line));
}

// A bare figure where a price sits, copied from the quote's statesPrice (quote-document.ts, #1132 desktop reviews):
// "Service paid 120", "Fit sockets at 60 each", "cash 80". Its BIG_FIGURE and TRAILING_FIGURE rules are left out,
// because handover lines carry phone numbers and dates.
const NUMBER = String.raw`(?:\d[\d,]*(?:\.\d+)?|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)`;
const AFTER_PRICE_WORD = new RegExp(String.raw`(?:\b(?:for|at|costs?|costing|charged?|fees?|price[ds]?|pay|paid|budget|quoted?|totals?|totalling|plus)(?:\s*[:=\-–—]\s*|\s+)|@\s*)(?:(?:of|was|is|were|will\s+be)\s+|an?\s+(?:cost|price|charge|fee)\s+of\s+|about\s+|around\s+|roughly\s+|approx\.?\s+|just\s+|only\s+|another\s+|an?\s+extra\s+)?${NUMBER}(?:\s+${NUMBER})*(?=\s*$|\s*(?![:.]\d)[^\s\w²]|\s+(?:and|or|plus|then|but|so|the|a|an|per|each|every|apiece|all|in|inc|incl|including|ex|exc|excl|excluding|vat|total|labour|materials?|supply|supplied|fitted|cash|to|for|with|on)\b)`, "iu");
const RATE_FIGURE = String.raw`(?:\d[\d,]*\d(?:\.\d+)?|\d\.\d+|[1-9]?0|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)`;
const RATE = new RegExp(String.raw`(?<![\w.,])(?:${NUMBER}\s*\/\s*[a-z]|${RATE_FIGURE}\s*(?:each\b(?!\s+(?:side|end|way|room|wall|floor))|apiece\b|per\s+\w|an?\s+(?:metre|meter|m|m²|m2|square|sq|door|unit|item|hour|day|week|room|length|coat|socket|window|panel|tile|sheet|board|roll|job|visit)\b))`, "iu");
// "2k", "1.5k": a figure in thousands (the quote's PRICE_WORDING rule).
const THOUSANDS = /\d\s*k\b/iu;
// "120 plus VAT", "120+VAT", "120 inc VAT": VAT is only ever added to a price (a VAT number has no figure before "VAT").
const VAT = /\d\s*(?:\+|plus|inc\.?|incl\.?|including|ex\.?|exc\.?|excl\.?|excluding)?\s*vat\b/iu;
const CASH = new RegExp(String.raw`(?<![\w.,])${NUMBER}\s+(?:in\s+)?cash\b|\bcash(?:\s*:\s*|\s+)(?:price\s+|only\s+)?(?:of\s+)?${NUMBER}(?!\w|[.,]\d)`, "iu");

/** Everything the builder can choose from. Descriptions and references only: there is no money field. */
export type HandoverSources = {
  quoteRevisionId: string | null;
  lines: { id: string; description: string }[];
  variations: { variationId: string; revisionId: string; description: string }[];
  photos: { id: string; sha256: string; receivedAt: string }[];
  snags: { id: string; title: string; owner: string | null; dueOn: string | null; state: "open" | "fixed"; lastSequence: number;
    agreedNote: string | null }[];
  contact: { tradingName: string; email: string | null; phone: string | null } | null;
};

const uuid = z.guid({ error: "Invalid uuid" });
const ids = z.array(uuid).max(200).refine(rows => new Set(rows).size === rows.length);
export const handoverChoiceV1 = z.strictObject({
  sections: z.array(z.enum(HANDOVER_SECTIONS.map(section => section.key) as [HandoverSectionKey, ...HandoverSectionKey[]]))
    .max(6).refine(rows => new Set(rows).size === rows.length),
  lineIds: ids, variationIds: ids, photoIds: ids, snagIds: ids,
  certificates: z.array(z.strictObject({ text: z.string().trim().min(1).max(200), status: z.enum(["included", "still_needed"]) })).max(30),
});
export type HandoverChoice = z.infer<typeof handoverChoiceV1>;

export type HandoverSection = { key: HandoverSectionKey; title: string; lines: string[]; photos?: { id: string; sha256: string }[] };
export type HandoverContent = { schema: "handover-content.v1"; sections: HandoverSection[] };
export type HandoverRefusal = { section: HandoverSectionKey; line: string; reason: "amount" | "empty" };
export type HandoverSourceRefs = {
  quoteRevisionId: string | null; lines: string[]; variations: { variationId: string; revisionId: string }[];
  photos: { id: string; sha256: string }[]; snags: { id: string; lastSequence: number }[];
  contact: { tradingName: string; email: string | null } | null;
};

const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const shortDate = (iso: string) => day.format(new Date(iso.length === 10 ? `${iso}T00:00:00Z` : iso));

/** The customer's text for each ticked section, in M3's order. `unknown` lists chosen ids that are not offered. */
export function composeHandoverPack(sources: HandoverSources, choice: HandoverChoice) {
  const picked = <T>(rows: readonly T[], chosen: readonly string[], key: (row: T) => string) =>
    rows.filter(row => chosen.includes(key(row)));
  const unknown = [
    ...choice.lineIds.filter(id => !sources.lines.some(row => row.id === id)),
    ...choice.variationIds.filter(id => !sources.variations.some(row => row.variationId === id)),
    ...choice.photoIds.filter(id => !sources.photos.some(row => row.id === id)),
    ...choice.snagIds.filter(id => !sources.snags.some(row => row.id === id)),
  ];
  const lines = picked(sources.lines, choice.lineIds, row => row.id);
  const variations = picked(sources.variations, choice.variationIds, row => row.variationId);
  const photos = picked(sources.photos, choice.photoIds, row => row.id);
  const snags = picked(sources.snags, choice.snagIds, row => row.id);
  const text: Record<HandoverSectionKey, string[]> = {
    done: lines.map(row => row.description),
    changes: variations.map(row => `Agreed change · ${row.description}`),
    photos: photos.map((row, index) => `Site photo ${index + 1} · ${shortDate(row.receivedAt)}`),
    certificates: choice.certificates.map(row => row.status === "included" ? row.text
      : `Still needed: ${row.text}. Your builder will supply it separately.`),
    snags: snags.map(row => [row.title, row.owner, row.dueOn ? `due ${shortDate(row.dueOn)}` : null].filter(Boolean).join(" · ")
      + "." + (row.agreedNote ? ` ${row.agreedNote}` : "")),
    contacts: sources.contact ? [[sources.contact.tradingName, sources.contact.email, sources.contact.phone].filter(Boolean).join(" · "),
      "Aftercare: contact the builder about this job."] : ["Aftercare: contact the builder about this job."],
  };
  const refused: HandoverRefusal[] = [];
  const sections: HandoverSection[] = [];
  // No selection is valid; a selection whose IDs have disappeared still gets the stale-source diagnostic.
  const none: Record<HandoverSectionKey, string | false> = {
    done: !choice.lineIds.length && "No work included",
    changes: !choice.variationIds.length && "No changes included",
    photos: !choice.photoIds.length && "No photos included",
    certificates: "No manuals or certificates included",
    snags: !choice.snagIds.length && (sources.snags.length ? "None included" : "None outstanding"),
    contacts: false,
  };
  for (const { key, title } of HANDOVER_SECTIONS) {
    if (!choice.sections.includes(key)) continue;
    const fallback = none[key];
    const sectionLines = !text[key].length && fallback ? [fallback] : text[key];
    if (!sectionLines.length) refused.push({ section: key, line: title, reason: "empty" });
    for (const line of sectionLines) if (!noAmounts(line)) refused.push({ section: key, line, reason: "amount" });
    sections.push({ key, title, lines: sectionLines, ...(key === "photos" && { photos: photos.map(row => ({ id: row.id, sha256: row.sha256 })) }) });
  }
  const content: HandoverContent = { schema: "handover-content.v1", sections };
  const refs: HandoverSourceRefs = {
    quoteRevisionId: choice.sections.includes("done") ? sources.quoteRevisionId : null,
    lines: choice.sections.includes("done") ? lines.map(row => row.id) : [],
    variations: choice.sections.includes("changes") ? variations.map(row => ({ variationId: row.variationId, revisionId: row.revisionId })) : [],
    photos: choice.sections.includes("photos") ? photos.map(row => ({ id: row.id, sha256: row.sha256 })) : [],
    snags: choice.sections.includes("snags") ? snags.map(row => ({ id: row.id, lastSequence: row.lastSequence })) : [],
    contact: choice.sections.includes("contacts") && sources.contact ? { tradingName: sources.contact.tradingName, email: sources.contact.email } : null,
  };
  return { content, refused, unknown, sources: refs };
}
