import { z } from "zod";
import { addMoney, money, MoneyError, subtractMoney, type Money } from "./money.js";
import { calculateNetLine, parseQuantity } from "./quantity.js";
import { candidateM1TaxPolicy, CANDIDATE_M1_TAX_POLICY_VERSION, NOT_VAT_REGISTERED, UnsupportedTaxTreatmentError } from "./tax.js";

export const M1_QUOTE_POLICY = Object.freeze({ currency: "GBP" as const, taxTreatment: "standard_rate_20" as const, taxPolicyVersion: CANDIDATE_M1_TAX_POLICY_VERSION });
const decimal = /^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/;
export const quoteLineV1 = z.object({
  id:z.guid({ error: "Invalid uuid" }), scopeItemId:z.guid({ error: "Invalid uuid" }), scopeRevisionId:z.guid({ error: "Invalid uuid" }), description:z.string().min(1).max(500),
  origin:z.enum(["captured","human"]), included:z.boolean(), exclusionReason:z.string().min(1).max(200).nullable(),
  quantity:z.string().regex(decimal).nullable(), unit:z.string().min(1).max(40).nullable(), unitRatePence:z.number().int().min(0).nullable(),
  discountPercent:z.string().regex(/^(?:0|[1-9]\d?)(?:\.\d{1,4})?$|^100(?:\.0{1,4})?$/), taxTreatment:z.string(),
  rateProvenance:z.enum(["entered","suggestion_accepted","price_book"]).nullable(), category:z.string().max(100).nullable(), region:z.string().max(100).nullable(),
});
export type QuoteLine = z.infer<typeof quoteLineV1>;
export type QuoteBlocker={code:"missing_quantity"|"missing_rate"|"missing_unit"|"unsupported_tax"|"unresolved_question"|"missing_exclusion_reason"|"missing_scope";scopeItemId?:string;message:string};
export type CoverageDiff={unpricedCaptured:Array<{scopeItemId:string;description:string}>;excluded:Array<{scopeItemId:string;description:string;reason:string}>;unresolvedBlockingQuestions:string[];humanAddedExtras:Array<{scopeItemId:string;description:string}>};
export type QuoteTotals={subtotal:Money;discount:Money;net:Money;taxGroups:ReadonlyArray<{treatment:"standard_rate_20"|typeof NOT_VAT_REGISTERED;net:Money;tax:Money}>;tax:Money;total:Money};

function decimalRatio(value:string){if(!/^\d+(?:\.\d+)?$/.test(value))throw new RangeError("discount is not a percentage");const [whole,fraction=""]=value.split(".");const scale=10n**BigInt(fraction.length);return{numerator:BigInt(whole!)*scale+BigInt(fraction||"0"),denominator:100n*scale};}
/** The quote's treatment when every included line is priced without VAT (CW-11c); otherwise standard-rated. */
export function quoteNoVat(lines:readonly QuoteLine[]):boolean{const included=lines.filter(line=>line.included);return included.length>0&&included.every(line=>line.taxTreatment===NOT_VAT_REGISTERED);}
/**
 * allowNotVatRegistered (CW-11c, V2 only): the caller has checked that the firm isn't VAT-registered, so lines priced
 * NOT_VAT_REGISTERED are allowed and the quote's tax is 0. One quote never mixes the two. Without it (main) such a line
 * is unsupported, as before.
 */
export function evaluateDraftQuote(input:{currency:string;taxPolicyVersion:string;lines:readonly QuoteLine[];blockingQuestions?:readonly string[];allowNotVatRegistered?:boolean}):{issuable:boolean;blockers:QuoteBlocker[];totals:QuoteTotals;coverage:CoverageDiff;amountProblem?:true}{
  const blockers:QuoteBlocker[]=[];let amountProblem=false;const amountError=(error:unknown)=>{if(error instanceof RangeError||error instanceof MoneyError){amountProblem=true;return true;}return false;};let subtotal=money(0),discount=money(0),net=money(0);
  const coverage:CoverageDiff={unpricedCaptured:[],excluded:[],unresolvedBlockingQuestions:[...(input.blockingQuestions??[])],humanAddedExtras:[]};
  const noVat=input.allowNotVatRegistered===true&&quoteNoVat(input.lines);
  if(input.currency!=="GBP"||input.taxPolicyVersion!==M1_QUOTE_POLICY.taxPolicyVersion) blockers.push({code:"unsupported_tax",message:"Real quote issue supports GBP with standard-rated 20% VAT only; the selected treatment is not supported."});
  for(const question of coverage.unresolvedBlockingQuestions)blockers.push({code:"unresolved_question",message:`Resolve blocking question: ${question}`});
  for(const line of input.lines){
    if(line.origin==="human")coverage.humanAddedExtras.push({scopeItemId:line.scopeItemId,description:line.description});
    if(!line.included){if(!line.exclusionReason)blockers.push({code:"missing_exclusion_reason",scopeItemId:line.scopeItemId,message:`Record why ${line.description} is excluded.`});else coverage.excluded.push({scopeItemId:line.scopeItemId,description:line.description,reason:line.exclusionReason});continue;}
    if(noVat?line.taxTreatment!==NOT_VAT_REGISTERED:line.taxTreatment!==M1_QUOTE_POLICY.taxTreatment)blockers.push({code:"unsupported_tax",scopeItemId:line.scopeItemId,message:input.allowNotVatRegistered&&line.taxTreatment===NOT_VAT_REGISTERED?`${line.description}: one quote can't mix lines with and without VAT.`:`${line.description}: only standard-rated 20% VAT in GBP is supported for real issue.`});
    if(!line.quantity)blockers.push({code:"missing_quantity",scopeItemId:line.scopeItemId,message:`${line.description} needs a quantity before issue.`});
    if(!line.unit)blockers.push({code:"missing_unit",scopeItemId:line.scopeItemId,message:`${line.description} needs a unit before issue.`});
    if(line.unitRatePence===null){blockers.push({code:"missing_rate",scopeItemId:line.scopeItemId,message:`${line.description} needs a confirmed unit rate before issue.`});if(line.origin==="captured")coverage.unpricedCaptured.push({scopeItemId:line.scopeItemId,description:line.description});}
    if(!line.quantity||line.unitRatePence===null)continue;
    // A half-typed or out-of-range amount is a blocker the editor can show, never a crash (#1133 F001/F002/F004).
    let quantity,rate,ratio;try{quantity=parseQuantity(line.quantity);rate=money(line.unitRatePence);ratio=decimalRatio(line.discountPercent);}catch(error){if(!amountError(error))throw error;blockers.push({code:"missing_quantity",scopeItemId:line.scopeItemId,message:quantity!==undefined&&rate!==undefined?`${line.description}: the discount is not a usable percentage. Enter a number such as 10, without the % sign.`:`${line.description}: the quantity or rate is not a usable amount. Check it before issue.`});continue;}
    if(/^0(?:\.0+)?$/.test(line.quantity)){blockers.push({code:"missing_quantity",scopeItemId:line.scopeItemId,message:`${line.description} has a quantity of 0. Enter the real quantity, or exclude the line.`});continue;}
    // Round the exact discounted line once; the displayed discount reconciles subtotal to net.
    try{const gross=calculateNetLine(quantity,rate),lineNet=calculateNetLine(quantity,rate,ratio);
    subtotal=addMoney(subtotal,gross);discount=addMoney(discount,subtractMoney(gross,lineNet));net=addMoney(net,lineNet);}catch(error){if(!amountError(error))throw error;blockers.push({code:"missing_rate",scopeItemId:line.scopeItemId,message:`${line.description}: this amount is beyond the quote limit. Check the quantity and rate.`});}
  }
  let tax=money(0),total=net,totalTooBig=false;try{tax=noVat?money(0):candidateM1TaxPolicy.calculateGroup(net,M1_QUOTE_POLICY.taxTreatment);}catch(error){if(!(error instanceof UnsupportedTaxTreatmentError)&&!amountError(error))throw error;if(error instanceof MoneyError)totalTooBig=true;}
  try{total=addMoney(net,tax);}catch(error){if(!amountError(error))throw error;tax=money(0);total=net;totalTooBig=true;}
  if(totalTooBig)blockers.push({code:"missing_rate",message:"The quote total with VAT is beyond the quote limit. Check the rates."});
  const totals={subtotal,discount,net,taxGroups:[{treatment:noVat?NOT_VAT_REGISTERED:M1_QUOTE_POLICY.taxTreatment,net,tax}],tax,total};
  return{issuable:blockers.length===0,blockers,totals,coverage,...(amountProblem?{amountProblem:true as const}:{})};
}

export type DraftQuoteRevision={id:string;revision:number;previousRevisionId:string|null;lines:readonly QuoteLine[]};
export function createDraftQuoteRevision(current:DraftQuoteRevision|null,id:string,lines:readonly QuoteLine[]):DraftQuoteRevision{return Object.freeze({id,revision:(current?.revision??0)+1,previousRevisionId:current?.id??null,lines:Object.freeze([...lines])});}
export function rateObservationKey(line:QuoteLine):string|null{return line.included&&line.quantity&&line.unit&&line.unitRatePence!==null&&line.rateProvenance?`${line.scopeRevisionId}:${line.unit}:${line.unitRatePence}:${line.taxTreatment}`:null;}
