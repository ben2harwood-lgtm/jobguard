import { describe, expect, it } from "vitest";
import { assertReviewConfirmable, overlappingCountedRows, reconciliationSummary, ReviewIncompleteError, type ProposalReview } from "./review.js";
const id=(n:number)=>`${String(n).padStart(8,"0")}-0000-4000-8000-000000000000`;
const base:ProposalReview={version:"proposal_review_v1",reviewId:id(1),proposalId:id(2),jobId:id(3),revision:0,lines:[{id:id(4),scopeItemId:id(5),origin:"proposal",description:"Fit units",room:"Kitchen",category:"Joinery",quantity:"1",unit:"item",unitPricePence:null,disposition:"accepted",dismissalReason:null,parentScopeItemIds:[],sourceExcerpt:"Fit base cabinets"},{id:id(6),scopeItemId:id(7),origin:"proposal",description:"Old line",room:"Kitchen",category:"Other",quantity:null,unit:null,unitPricePence:null,disposition:"dismissed",dismissalReason:"Duplicate",parentScopeItemIds:[],sourceExcerpt:"old line"},{id:id(8),scopeItemId:id(9),origin:"human",description:"Protect floor",room:"Kitchen",category:"Preparation",quantity:"1",unit:"item",unitPricePence:null,disposition:"accepted",dismissalReason:null,parentScopeItemIds:[],sourceExcerpt:null}],questions:[{id:id(10),question:"Confirm disposal",blocking:false,disposition:"carry_to_quote",answer:null}]};
describe("proposal review",()=>{it("reports distinct reconciliation categories without a completeness claim",()=>expect(reconciliationSummary(base)).toEqual({proposed:2,accepted:2,dismissed:1,splitOrMerged:0,humanAdded:1}));it("requires an explicit disposition for every question",()=>expect(()=>assertReviewConfirmable({...base,questions:[{...base.questions[0]!,disposition:"unresolved"}]})).toThrow(ReviewIncompleteError));it("allows unknown rates for M1-4 but requires scope quantity and unit",()=>{expect(()=>assertReviewConfirmable(base)).not.toThrow();expect(()=>assertReviewConfirmable({...base,lines:[{...base.lines[0]!,quantity:null}]})).toThrow(/quantity/u);});});
// #1132 desktop review P1: a row a merge, split or one room price replaced can't be confirmed beside its replacement.
describe("replaced rows are never counted twice",()=>{
  const tile={...base.lines[0]!,id:id(20),scopeItemId:id(21),description:"Tile the floor",room:"Bathroom",unitPricePence:50000,disposition:"merged" as const};
  const taps={...base.lines[0]!,id:id(22),scopeItemId:id(23),description:"Replace the taps",room:"Bathroom",unitPricePence:20000,disposition:"merged" as const};
  const room={...base.lines[0]!,id:id(24),scopeItemId:id(25),origin:"human" as const,description:"Bathroom: Tile the floor; Replace the taps",room:"Bathroom",unitPricePence:90000,disposition:"accepted" as const,parentScopeItemIds:[id(21),id(23)],sourceExcerpt:null};
  const review=(lines:ProposalReview["lines"])=>({...base,lines:[...base.lines,...lines]});
  it("confirms the room price row while its absorbed rows stay retired",()=>expect(()=>assertReviewConfirmable(review([tile,taps,room]))).not.toThrow());
  it("refuses an absorbed row accepted again beside the room price row",()=>expect(()=>assertReviewConfirmable(review([{...tile,disposition:"accepted"},taps,room]))).toThrow(/replaced row/u));
  it("refuses a split parent accepted beside its part, and follows the chain up",()=>{
    const part={...tile,id:id(26),scopeItemId:id(27),description:"Tile the floor — part A",disposition:"accepted" as const,parentScopeItemIds:[id(25)]};
    expect(()=>assertReviewConfirmable(review([tile,taps,{...room,disposition:"split"},part]))).not.toThrow();
    expect(()=>assertReviewConfirmable(review([{...tile,disposition:"accepted"},taps,{...room,disposition:"split"},part]))).toThrow(/replaced row/u);
  });
  // Seventh desktop review P1: two accepted rows that overlap through a retired ancestor they share.
  it("refuses a merge that took row A beside an accepted split part of A, and allows valid splits",()=>{
    const a={...tile,disposition:"split" as const};
    const partA1={...tile,id:id(30),scopeItemId:id(31),description:"Tile the floor — part 1",disposition:"accepted" as const,parentScopeItemIds:[id(21)]};
    const partA2={...tile,id:id(32),scopeItemId:id(33),description:"Tile the floor — part 2",disposition:"accepted" as const,parentScopeItemIds:[id(21)]};
    // A merge of A and the taps, beside a split part of A: A's work counts twice.
    expect(()=>assertReviewConfirmable(review([a,taps,room,partA1]))).toThrow(/replaced row/u);
    // Sibling parts of one split are valid.
    expect(()=>assertReviewConfirmable(review([a,{...taps,disposition:"accepted"},partA1,partA2]))).not.toThrow();
    // A split, then a merge of one part with the taps, beside the other part: valid.
    const mergedPart={...room,id:id(34),scopeItemId:id(35),parentScopeItemIds:[id(31),id(23)]};
    expect(()=>assertReviewConfirmable(review([a,taps,{...partA1,disposition:"merged"},partA2,mergedPart]))).not.toThrow();
    // The same, with the merge also reaching back to A itself through a second edge: A's work counts twice.
    expect(()=>assertReviewConfirmable(review([a,taps,{...partA1,disposition:"merged"},partA2,{...mergedPart,parentScopeItemIds:[id(31),id(23),id(21)]}]))).toThrow(/replaced row/u);
  });
  it("allows a dismissed parent",()=>expect(()=>assertReviewConfirmable(review([{...tile,disposition:"dismissed",dismissalReason:"Not required"},taps,room]))).not.toThrow());
});
describe("#1132 review: a confirmed row past the quote limit",()=>{
  it("is refused with the row named, never left for the database to overflow",()=>{expect(()=>assertReviewConfirmable({...base,lines:[{...base.lines[0]!,quantity:"2",unitPricePence:1_000_000_000_000},...base.lines.slice(1)]})).toThrow(/Fit units: the price times the quantity is beyond the quote limit/u);expect(()=>assertReviewConfirmable({...base,lines:[{...base.lines[0]!,quantity:"2",unitPricePence:500_000_000_000},...base.lines.slice(1)]})).not.toThrow();});
});

// Pre-review 7309821189 P1-1/P1-2: one pass over the lineage, with the shapes the earlier rule let through.
describe("overlapping counted rows",()=>{
  type D=ProposalReview["lines"][number]["disposition"];
  const shape=(rows:[string,D,string[]][])=>{const n=new Map(rows.map(([name],k)=>[name,id(100+k)]));return rows.map(([name,disposition,parents])=>({scopeItemId:n.get(name)!,parentScopeItemIds:parents.map(p=>n.get(p)!),disposition}))};
  const overlaps=(rows:[string,D,string[]][])=>overlappingCountedRows(shape(rows),line=>line.disposition==="accepted").length>0;
  it("refuses [P,Q] to R, R split, R1 accepted, R2 merged into T=[R2,Z,P]",()=>expect(overlaps([["P","merged",[]],["Q","merged",[]],["R","split",["P","Q"]],["R1","accepted",["R"]],["R2","merged",["R"]],["Z","merged",[]],["T","accepted",["R2","Z","P"]]])).toBe(true));
  it("refuses [A,B] to M, M split, N=[A,M2] beside M1",()=>expect(overlaps([["A","merged",[]],["B","merged",[]],["M","split",["A","B"]],["M1","accepted",["M"]],["M2","merged",["M"]],["N","accepted",["A","M2"]]])).toBe(true));
  it("refuses a merged A+B row accepted beside A's accepted split parts (#1148 review 7313784585)",()=>expect(overlaps([["A","split",[]],["B","merged",[]],["A1","accepted",["A"]],["A2","accepted",["A"]],["M","accepted",["A","B"]]])).toBe(true));
  // Pre-review of 279571ed1 P1-1: one combined row whose own parents already share work counts it twice by itself.
  it("refuses one combined row whose parents share work: M=[R1,T] and M=[M1,N]",()=>{
    expect(overlaps([["P","merged",[]],["Q","merged",[]],["R","split",["P","Q"]],["R1","merged",["R"]],["R2","merged",["R"]],["Z","merged",[]],["T","merged",["R2","Z","P"]],["M","accepted",["R1","T"]]])).toBe(true);
    expect(overlaps([["A","merged",[]],["B","merged",[]],["M","split",["A","B"]],["M1","merged",["M"]],["M2","merged",["M"]],["N","merged",["A","M2"]],["X","accepted",["M1","N"]]])).toBe(true);
    const pairs=overlappingCountedRows(shape([["P","merged",[]],["Q","merged",[]],["R","split",["P","Q"]],["R1","merged",["R"]],["R2","merged",["R"]],["Z","merged",[]],["T","merged",["R2","Z","P"]],["M","accepted",["R1","T"]]]),line=>line.disposition==="accepted");
    expect(pairs).toHaveLength(1);expect(pairs[0]!.line).toBe(pairs[0]!.owner);
  });
  it("refuses T=[R2,Z,P] accepted alone, its split parts, and a row merged on from it",()=>{
    const base:[string,D,string[]][]=[["P","merged",[]],["Q","merged",[]],["R","split",["P","Q"]],["R1","dismissed",["R"]],["R2","merged",["R"]],["Z","merged",[]]];
    expect(overlaps([...base,["T","accepted",["R2","Z","P"]]])).toBe(true);
    expect(overlaps([...base,["T","split",["R2","Z","P"]],["T1","accepted",["T"]],["T2","dismissed",["T"]]])).toBe(true);
    expect(overlaps([...base,["T","merged",["R2","Z","P"]],["W","merged",[]],["U","accepted",["T","W"]]])).toBe(true);
  });
  it("allows a merge of two parts of one split, and a merge of a part with other work",()=>{
    expect(overlaps([["A","split",[]],["A1","merged",["A"]],["A2","merged",["A"]],["M","accepted",["A1","A2"]]])).toBe(false);
    expect(overlaps([["A","merged",[]],["B","merged",[]],["R","split",["A","B"]],["R1","merged",["R"]],["R2","accepted",["R"]],["C","merged",[]],["M","accepted",["R1","C"]]])).toBe(false);
  });
  it("refuses parts of two different splits of the same work",()=>expect(overlaps([["R","merged",[]],["Q","merged",[]],["S","merged",[]],["C","split",["R","Q"]],["D","split",["R","S"]],["C1","accepted",["C"]],["D1","accepted",["D"]]])).toBe(true));
  it("allows sibling parts, a merge of one part beside the other, and parts of two splits of different work",()=>{
    expect(overlaps([["A","split",[]],["A1","accepted",["A"]],["A2","accepted",["A"]]])).toBe(false);
    expect(overlaps([["A","split",[]],["B","merged",[]],["A1","merged",["A"]],["A2","accepted",["A"]],["M","accepted",["A1","B"]]])).toBe(false);
    expect(overlaps([["A","split",[]],["B","split",[]],["A1","accepted",["A"]],["B1","accepted",["B"]],["A2","merged",["A"]],["B2","merged",["B"]],["M","accepted",["A2","B2"]]])).toBe(false);
  });
  it("refuses a row that comes from itself, directly or through a cycle",()=>{
    expect(()=>overlappingCountedRows([{scopeItemId:id(1),parentScopeItemIds:[id(1)],disposition:"accepted"}],()=>true)).toThrow(/from itself/u);
    expect(()=>overlappingCountedRows([{scopeItemId:id(1),parentScopeItemIds:[id(2)],disposition:"accepted"},{scopeItemId:id(2),parentScopeItemIds:[id(1)],disposition:"merged"}],()=>true)).toThrow(/from itself/u);
  });
  it("leaves a repeated scopeItemId to the repository's identity check",()=>expect(overlappingCountedRows([{scopeItemId:id(1),parentScopeItemIds:[],disposition:"accepted"},{scopeItemId:id(1),parentScopeItemIds:[],disposition:"accepted"}],()=>true)).toEqual([]));
  it("ignores a parent the review doesn't hold and repeated parent ids",()=>expect(overlaps([["A","merged",[]],["M","accepted",["A","A"]]])).toBe(false));
  it("confirmation refuses the pre-review shape",()=>{
    const named=shape([["P","merged",[]],["Q","merged",[]],["R","split",["P","Q"]],["R1","accepted",["R"]],["R2","merged",["R"]],["Z","merged",[]],["T","accepted",["R2","Z","P"]]]);
    const lines=named.map((row,k)=>({...base.lines[0]!,id:id(200+k),...row}));
    expect(()=>assertReviewConfirmable({...base,lines:[...base.lines,...lines]})).toThrow(/replaced row/u);
  });
  it("confirmation refuses one combined row whose parents share work (pre-review of 279571ed1 P1-1: M=[R1,T])",()=>{
    const named=shape([["P","merged",[]],["Q","merged",[]],["R","split",["P","Q"]],["R1","merged",["R"]],["R2","merged",["R"]],["Z","merged",[]],["T","merged",["R2","Z","P"]],["M","accepted",["R1","T"]]]);
    const lines=named.map((row,k)=>({...base.lines[0]!,id:id(300+k),...row}));
    expect(()=>assertReviewConfirmable({...base,lines:[...base.lines,...lines]})).toThrow(/replaced row/u);
  });
});
