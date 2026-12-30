import { z } from "zod";
import { cancellationKitV1, cancellationKitRows } from "./cancellation-kit.js";
import { jobPartiesSnapshotV1 } from "./job-parties.js";
import { SPOKEN_NOTES_LINE } from "./v2-data-keeping.js";

const partyV1=z.object({name:z.string().min(1).max(160),address:z.array(z.string().min(1).max(160)).min(1).max(8),email:z.email({ error: "Invalid email" }).max(320)}).strict();
/** V2-SQ-E: one room of the customer's quote. A display choice only: the room figure is always the sum of its lines. */
export const quoteSectionV1=z.object({name:z.string().min(1).max(100).refine(x=>x===x.trim(),"QUOTE_SECTION_NAME_UNTRIMMED"),mode:z.enum(["itemised","room_total"]),scopeItemIds:z.array(z.guid({ error: "Invalid uuid" })).min(1)}).strict();
export type QuoteSection=z.infer<typeof quoteSectionV1>;
/** Every included line sits in exactly one room, rooms are named once, and no room names a line the quote does not include. */
export function quoteSectionsProblem(sections:readonly QuoteSection[],includedScopeItemIds:readonly string[]):string|null{
 const included=new Set(includedScopeItemIds),placed=new Set<string>(),names=new Set<string>();
 if(included.size!==includedScopeItemIds.length)return "QUOTE_SECTION_LINE_TWICE";
 for(const section of sections){
  if(names.has(section.name))return "QUOTE_SECTION_NAME_DUPLICATE";
  names.add(section.name);
  for(const id of section.scopeItemIds){if(!included.has(id))return "QUOTE_SECTION_LINE_NOT_INCLUDED";if(placed.has(id))return "QUOTE_SECTION_LINE_TWICE";placed.add(id);}
 }
 return placed.size===included.size?null:"QUOTE_SECTION_LINE_UNPLACED";
}
/** Second desktop review P2-8: a V2 exclusion is the line's words (up to 500) and its reason (up to 200), joined by ": ". Both survive in full. */
export const QUOTE_EXCLUSION_MAX=500+2+200;
/** Fourth desktop review P1-5: the PDF layout a new document is frozen with. Unmarked (older) snapshots keep the layout they were approved in. */
export const QUOTE_PDF_LAYOUT=3 as const;
export const quoteDocumentV1=z.object({cancellationKit:cancellationKitV1.optional(),/* V2-DF-12: set only on a V2 quote made from spoken notes; an older snapshot has no mark and renders as approved. */spokenNotes:z.literal(true).optional(),/* CW-11c: set only on a V2 quote from a builder who isn't VAT-registered (tax 0); older snapshots have no mark and render as approved. */noVat:z.literal(true).optional(),jobParties:jobPartiesSnapshotV1.optional(),schemaVersion:z.literal("quote-document.v1"),pdfLayout:z.union([z.literal(2),z.literal(3)]).optional(),documentVersion:z.number().int().positive(),reference:z.string().min(1).max(80),quoteRevisionId:z.guid({ error: "Invalid uuid" }),currency:z.literal("GBP"),issuer:partyV1,customer:partyV1,lines:z.array(z.object({scopeItemId:z.guid({ error: "Invalid uuid" }),description:z.string().min(1).max(500),quantity:z.string().min(1).max(40),unit:z.string().min(1).max(40),netPence:z.number().int().nonnegative()}).strict()).min(1),exclusions:z.array(z.string().min(1).max(QUOTE_EXCLUSION_MAX)),qualifications:z.array(z.string().min(1).max(500)),sections:z.array(quoteSectionV1).min(1).optional(),subtotalPence:z.number().int().nonnegative(),discountPence:z.number().int().nonnegative(),netPence:z.number().int().nonnegative(),taxPence:z.number().int().nonnegative(),totalPence:z.number().int().nonnegative()}).strict().superRefine((document, context) => {
 const kit = document.cancellationKit;
 if (kit && (kit.quoteRevisionId !== document.quoteRevisionId || kit.documentVersion !== document.documentVersion || kit.reference !== document.reference))
  context.addIssue({ code: "custom", path: ["cancellationKit"], message: "CANCELLATION_KIT_QUOTE_MISMATCH" });
 if (kit && document.jobParties && document.jobParties.customer.type !== "person")
  context.addIssue({ code: "custom", path: ["cancellationKit"], message: "CANCELLATION_KIT_CUSTOMER_MISMATCH" });
 if (document.noVat && document.taxPence !== 0) context.addIssue({ code: "custom", path: ["noVat"], message: "NO_VAT_QUOTE_HAS_TAX" });
 // Codex BA17: and its total is its net, so the paper and the customer page can't show a total with VAT in it.
 if (document.noVat && document.totalPence !== document.netPence) context.addIssue({ code: "custom", path: ["totalPence"], message: "NO_VAT_QUOTE_TOTAL_NOT_NET" });
 const problem = document.sections && quoteSectionsProblem(document.sections, document.lines.map(line => line.scopeItemId));
 if (problem) context.addIssue({ code: "custom", path: ["sections"], message: problem });
});
export type QuoteDocument=z.infer<typeof quoteDocumentV1>;
export type QuoteApproval={documentVersion:number;contentHash:string;recipients:readonly string[]};

const freeze=<T>(value:T):T=>{if(value&&typeof value==="object"){Object.freeze(value);for(const child of Object.values(value as object))freeze(child);}return value;};
/** Creates a detached, deeply immutable commercial snapshot. */
export function snapshotQuote(raw:unknown):Readonly<QuoteDocument>{return freeze(structuredClone(quoteDocumentV1.parse(raw)));}
export function exactQuoteApprovalMatches(approval:QuoteApproval,artifact:{documentVersion:number;contentHash:string},recipients:readonly string[]):boolean{return approval.documentVersion===artifact.documentVersion&&approval.contentHash===artifact.contentHash&&approval.recipients.length===recipients.length&&approval.recipients.every((value,index)=>value===recipients[index]);}
export const quoteHasZeroPlatformEffects=(_operation:"create"|"download"|"issue"|"send"|"retry",_payload:unknown):Readonly<{feeObligations:0;platformJournals:0;chargeAttempts:0}>=>Object.freeze({feeObligations:0,platformJournals:0,chargeAttempts:0});

const ascii=(value:string)=>value.normalize("NFKD").replace(/[^\x20-\x7e]/gu,"?").replace(/[\\()]/gu,c=>`\\${c}`);
const pounds=(pence:number)=>`GBP ${Math.floor(pence/100)}.${String(pence%100).padStart(2,"0")}`;
const wrap=(text:string,width=84)=>{const words=text.split(/\s+/u);const out:string[]=[];let line="";for(const word of words){if(!line){line=word;continue;}if(`${line} ${word}`.length<=width)line+=` ${word}`;else{out.push(line);line=word;}}if(line)out.push(line);return out;};
/* H1 QE-02: Helvetica (StandardEncoding) advance widths for ASCII 32-126, in 1/1000 em, as the renderer draws them. */
const HELVETICA=[278,278,355,556,556,889,667,222,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,722,667,611,722,667,944,667,667,611,278,278,278,469,556,222,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
/** H1 QE-02: a row's drawn width in points at the PDF's 10-point Helvetica. */
export const quotePdfRowWidth=(row:string)=>[...row.normalize("NFKD").replace(/[^\x20-\x7e]/gu,"?")].reduce((sum,c)=>sum+HELVETICA[c.charCodeAt(0)-32]!,0)/100;
/** Room for a row from x=48 to the right edge of the 595-point page, less a small margin. */
export const QUOTE_PDF_ROW_POINTS=540;
const fits=(row:string)=>row.length<=84&&quotePdfRowWidth(row)<=QUOTE_PDF_ROW_POINTS;
/* H1 QE-02: layout 3 wraps by drawn width, and cuts a word wider than the page into pieces that fit; layout 2 and
   unmarked snapshots keep wrap() above and their approved bytes. */
const wrapToPage=(text:string)=>{const out:string[]=[];let line="";const pieces=(word:string)=>{const parts:string[]=[];let part="";for(const c of word){if(part&&!fits(part+c)){parts.push(part);part="";}part+=c;}if(part)parts.push(part);return parts;};for(const piece of text.split(/\s+/u).flatMap(pieces)){if(!line){line=piece;continue;}if(fits(`${line} ${piece}`))line+=` ${piece}`;else{out.push(line);line=piece;}}if(line)out.push(line);return out;};
export type QuoteRoom={name:string;mode:QuoteSection["mode"];lines:QuoteDocument["lines"];totalPence:number};
/** V2-SQ-E: the rooms in display order, each with its lines and the sum of their nets. The PDF and the page both read this. */
export function roomTotals(document:Readonly<QuoteDocument>):QuoteRoom[]{const byId=new Map(document.lines.map(line=>[line.scopeItemId,line]));return (document.sections??[]).map(section=>{const lines=section.scopeItemIds.map(id=>byId.get(id)).filter((line):line is QuoteDocument["lines"][number]=>Boolean(line));return {name:section.name,mode:section.mode,lines,totalPence:lines.reduce((sum,line)=>sum+line.netPence,0)};});}
export function quotePdfText(document:Readonly<QuoteDocument>):string[]{const d=quoteDocumentV1.parse(document),fit=(text:string)=>d.pdfLayout===3?wrapToPage(text):wrap(text);const rows=["PRACTICE SANDBOX - SYNTHETIC DATA - NOTHING IS SENT OR CHARGED","JOBGUARD SYNTHETIC QUOTE",`Quote ${d.reference} | Document version ${d.documentVersion}`,`Issuer: ${d.issuer.name} | ${d.issuer.email}`,...d.issuer.address.map(x=>`Issuer address: ${x}`),`Customer: ${d.customer.name} | ${d.customer.email}`,...d.customer.address.map(x=>`Customer address: ${x}`),"INCLUDED WORK"];if(d.jobParties)rows.push(`Paying party: ${d.jobParties.payingParty.name}`,`Site: ${[d.jobParties.site.unit,...d.jobParties.site.addressLines,d.jobParties.site.town,d.jobParties.site.postcode].filter(Boolean).join(", ")}`,`Party binding: ${d.jobParties.bindingId}`);if(!d.sections)d.lines.forEach((line,index)=>rows.push(...fit(`${index+1}. ${line.description} | ${line.quantity} ${line.unit} | ${pounds(line.netPence)}`)));else{let n=0;for(const room of roomTotals(d)){rows.push(...fit(`ROOM: ${room.name}`));for(const line of room.lines)rows.push(...fit(room.mode==="itemised"?`${++n}. ${line.description} | ${line.quantity} ${line.unit} | ${pounds(line.netPence)}`:`${++n}. ${line.description} | ${line.quantity} ${line.unit}`));if(room.mode==="room_total")rows.push(`Room total ${pounds(room.totalPence)}`);}}rows.push("EXCLUSIONS",...(d.exclusions.length?d.exclusions.flatMap(x=>d.pdfLayout?fit(x):[x])/* Fourth desktop review P1-5: a document made from now on is marked pdfLayout 2 and wraps its exclusions to the page; an older snapshot has no mark and renders byte for byte as approved. */:["None"]),"QUALIFICATIONS",...(d.qualifications.length?d.qualifications:["None"]),...(d.spokenNotes?[SPOKEN_NOTES_LINE]:[]),`Subtotal ${pounds(d.subtotalPence)}`,`Discount ${pounds(d.discountPence)}`,`Net ${pounds(d.netPence)}`,d.noVat?"No VAT (not VAT-registered)":`VAT ${pounds(d.taxPence)}`,`TOTAL ${pounds(d.totalPence)}`);if(d.cancellationKit)rows.push(...cancellationKitRows(d.cancellationKit));return rows;}
/** Small deterministic PDF 1.4 writer. Text is paginated at 45 rows and generated only at runtime. */
export function renderQuotePdf(document:Readonly<QuoteDocument>):Uint8Array{const rows=quotePdfText(document).map(ascii),pages=Array.from({length:Math.ceil(rows.length/45)},(_,i)=>rows.slice(i*45,(i+1)*45));const objects:string[]=[];objects[1]="<< /Type /Catalog /Pages 2 0 R >>";const pageIds=pages.map((_,i)=>3+i*2);objects[2]=`<< /Type /Pages /Kids [${pageIds.map(x=>`${x} 0 R`).join(" ")}] /Count ${pages.length} >>`;pages.forEach((lines,i)=>{const pageId=pageIds[i]!,contentId=pageId+1,commands=["BT /F1 10 Tf 48 790 Td 13 TL",...lines.map((line,index)=>`${index?"T* ":""}(${line}) Tj`),"ET"].join("\n");objects[pageId]=`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${3+pages.length*2} 0 R >> >> /Contents ${contentId} 0 R >>`;objects[contentId]=`<< /Length ${commands.length} >>\nstream\n${commands}\nendstream`;});objects[3+pages.length*2]="<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";let pdf="%PDF-1.4\n",offsets=[0];for(let i=1;i<objects.length;i++){offsets[i]=pdf.length;pdf+=`${i} 0 obj\n${objects[i]}\nendobj\n`;}const xref=pdf.length;pdf+=`xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.slice(1).map(x=>String(x).padStart(10,"0")+" 00000 n ").join("\n")}\ntrailer << /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;return new TextEncoder().encode(pdf);}

/** #1132 review: wording that states a price. A room shown as one total must not carry one, or the customer reads the line price from the words.
 * Fails closed: any currency sign or money word counts, written in figures or in words, and so does a bare figure where a price would sit. */
const PRICE_WORDING=/[£$€]|\bgbp\b|\b(?:pounds?|quid|pence|grand)\b|\d\s*p\b|\d\s*k\b/iu;
/* Second desktop review (P1-5): a bare figure in a price position, as builders type it ("fit new ones for 2400", "at 60 a metre", "supply and fit 3200", "two coats, 650"). */
const NUMBER=String.raw`(?:\d[\d,]*(?:\.\d+)?|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)`;
const MEASURE=String.raw`(?:m²|m2|m\b|mm\b|cm\b|metres?\b|meters?\b|sq\b|square\b|linear\b|lm\b|kg\b|litres?\b|kw\b|watts?\b|x\b|by\b|of\b)`;
/** A number after a price word ("for", "at", "costs") that is not followed by what it counts. "for 2 days" and "for 2 doors" pass, "for 2400" and "for 2400 and tile" do not. */
const AFTER_PRICE_WORD=new RegExp(String.raw`(?:\b(?:for|at|costs?|costing|charged?|price[ds]?|pay|paid|budget|quoted?|totals?|totalling|plus)(?:\s*[:=\-–—]\s*|\s+)|@\s*)(?:about\s+|around\s+|roughly\s+|approx\.?\s+|just\s+|only\s+|another\s+|an?\s+extra\s+)?${NUMBER}(?:\s+${NUMBER})*(?=\s*$|\s*(?![:.]\d)[^\s\w²]|\s+(?:and|or|plus|then|but|so|the|a|an|per|each|every|apiece|all|in|inc|incl|including|ex|exc|excl|excluding|vat|total|labour|materials?|supply|supplied|fitted|cash|to|for|with|on)\b)`,"iu");
/** A rate: a number then "a metre", "each", "per door" or "/m²". A single unit or one to nine before "each" or "per" is a count ("one each side", "2 per room"). */
const RATE_FIGURE=String.raw`(?:\d[\d,]*\d(?:\.\d+)?|\d\.\d+|[1-9]?0|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)`;
const RATE=new RegExp(String.raw`(?<![\w.,])(?:${NUMBER}\s*\/\s*[a-z]|${RATE_FIGURE}\s*(?:each\b(?!\s+(?:side|end|way|room|wall|floor))|apiece\b|per\s+\w|an?\s+(?:metre|meter|m|m²|m2|square|sq|door|unit|item|hour|day|week|room|length|coat|socket|window|panel|tile|sheet|board|roll|job|visit)\b))`,"iu");
/** A three-figure number, or one with a thousands comma or pence, that measures nothing: "fit 3200", "two coats, 650". */
const BIG_FIGURE=new RegExp(String.raw`(?:\b\d{3,}|\b\d{1,3}(?:,\d{3})+|\b\d+\.\d{2})\b(?!\s*${MEASURE})`,"u");
/** A small figure standing on its own at the end of a clause: "two coats, 65." Not a range ("bedrooms 1-3") or a time ("8:30"). */
const TRAILING_FIGURE=/[,;]\s*\d+(?:\.\d+)?\s*(?:[.;,!?]|$)/u;
const MAGNITUDE=new RegExp(String.raw`\b(?:hundred|thousand)\b(?!\s*${MEASURE})`,"iu");
/** Fifth desktop review P1-7: a figure said as cash ("Fit tap 80 cash", "cash 80", "eighty in cash"). */
const CASH=new RegExp(String.raw`(?<![\w.,])${NUMBER}\s+(?:in\s+)?cash\b|\bcash(?:\s*:\s*|\s+)(?:price\s+|only\s+)?(?:of\s+)?${NUMBER}(?!\w|[.,]\d)`,"iu");
/** Fails closed: a builder can always reword a row; a customer can never unread a price. */
export function statesPrice(description:string):boolean{return [PRICE_WORDING,AFTER_PRICE_WORD,RATE,BIG_FIGURE,TRAILING_FIGURE,MAGNITUDE,CASH].some(pattern=>pattern.test(description));}
/** The lines of rooms shown as one total whose wording or unit states a price, in room order. A flagged unit is returned as `unit` (third desktop review P2-6). */
export function roomTotalPriceWording(lines:ReadonlyArray<{scopeItemId:string;description:string;unit?:string|null}>,sections:readonly QuoteSection[]|undefined):Array<{room:string;scopeItemId:string;description:string;unit?:string}>{
  if(!sections)return [];const byId=new Map(lines.map(line=>[line.scopeItemId,line]));
  return sections.filter(section=>section.mode==="room_total").flatMap(section=>section.scopeItemIds.map(id=>byId.get(id)).filter((line):line is {scopeItemId:string;description:string;unit?:string}=>!!line&&(statesPrice(line.description)||(typeof line.unit==="string"&&statesPrice(line.unit)))).map(line=>({room:section.name,scopeItemId:line.scopeItemId,description:line.description,...(typeof line.unit==="string"&&statesPrice(line.unit)?{unit:line.unit}:{})})));
}
export class QuoteRoomPriceWordingError extends Error{readonly code="QUOTE_ROOM_PRICE_IN_WORDING";constructor(){super("QUOTE_ROOM_PRICE_IN_WORDING");}}
/** Refuses a document whose one-total rooms state a line price in their wording. */
export function assertNoRoomTotalPriceWording(document:Readonly<QuoteDocument>):void{if(roomTotalPriceWording(document.lines,document.sections).length)throw new QuoteRoomPriceWordingError();}
/** What the customer is sent. A room shown as one total carries that total, and its lines carry no price of their own (#1132 review). */
export type CustomerQuoteLine=Omit<QuoteDocument["lines"][number],"netPence">&{netPence?:number};
export type CustomerQuoteSection=QuoteSection&{totalPence?:number};
export type CustomerQuoteDocument=Omit<QuoteDocument,"lines"|"sections">&{lines:CustomerQuoteLine[];sections?:CustomerQuoteSection[]};
export function customerQuoteDocument(document:Readonly<QuoteDocument>):CustomerQuoteDocument{
  if(!document.sections){const{sections:_none,...plain}=document;return{...plain,lines:[...document.lines]};}
  const rooms=roomTotals(document),hidden=new Set(document.sections.filter(section=>section.mode==="room_total").flatMap(section=>section.scopeItemIds));
  return{...document,
    lines:document.lines.map(line=>{if(!hidden.has(line.scopeItemId))return line;const{netPence:_,...rest}=line;return rest;}),
    sections:document.sections.map((section,index)=>section.mode==="room_total"?{...section,totalPence:rooms[index]!.totalPence}:section)};
}
