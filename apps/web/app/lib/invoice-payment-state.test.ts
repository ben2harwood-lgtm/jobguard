import { describe, expect, it } from "vitest";
import { deriveJobPaymentState, jobPaymentFacts, type InvoicePaymentFact } from "./invoice-payment-state";
const fact=(total=132000,paid=0,credited=0,id="invoice-a"):InvoicePaymentFact=>({id,totalPence:total,paidPence:paid,creditedPence:credited,balancePence:Math.max(0,total-credited-paid),customerCreditPence:Math.max(0,paid-(total-credited))});
describe("server-fact payment status",()=>{
 it("does not call an unissued job paid",()=>expect(deriveJobPaymentState([]).state).toBe("not_invoiced"));
 it("projects partial/full/reversed/overpaid states from receipts",()=>{
  expect(deriveJobPaymentState([fact(132000,50000)]).state).toBe("part_paid");
  expect(deriveJobPaymentState([fact(132000,132000)]).label).toBe("Customer paid");
  expect(deriveJobPaymentState([fact(132000,50000)]).label).toBe("Work under way");
  expect(deriveJobPaymentState([fact(132000,140000)]).state).toBe("paid");
 });
 it("requires all invoice balances, not just the latest visible invoice",()=>expect(deriveJobPaymentState([fact(),fact(132000,132000,0,"invoice-b")]).state).toBe("part_paid"));
 it("does not confuse credit-only settlement with customer cash",()=>expect(deriveJobPaymentState([fact(132000,0,132000)]).state).toBe("credited"));
 it("keeps missing payment provenance distinct from payment proof",()=>{
  const value=fact(132000,132000);delete value.paidPence;delete value.creditedPence;
  expect(deriveJobPaymentState([value]).state).toBe("settled");
 });
 it("does not describe unknown payment history as unpaid",()=>{
  const value=fact();delete value.paidPence;delete value.creditedPence;
  expect(deriveJobPaymentState([value]).state).toBe("outstanding");
 });
 it("does not invent credits or payments for a zero-value invoice",()=>expect(deriveJobPaymentState([fact(0)]).state).toBe("zero_balance"));
 it("rejects duplicates, invalid amounts and contradictory balance facts",()=>{
  expect(()=>deriveJobPaymentState([fact(),fact()])).toThrow("INVALID");
  for(const amount of [-1,0.1,Infinity,NaN,1_000_000_000_001])expect(()=>deriveJobPaymentState([{...fact(),totalPence:amount}])).toThrow("INVALID");
  expect(()=>deriveJobPaymentState([{...fact(),balancePence:0}])).toThrow("INCONSISTENT");
  expect(()=>deriveJobPaymentState([{...fact(),creditedPence:132001}])).toThrow("INVALID");
 });
 it("Q149B: a final invoice owes only what its stage invoices left, and paying that settles it",()=>{
  const final=(paid:number,deducted=24000):InvoicePaymentFact=>({id:"final",totalPence:74400,paidPence:paid,creditedPence:0,deductedPence:deducted,
   balancePence:Math.max(0,74400-deducted-paid),customerCreditPence:Math.max(0,paid-(74400-deducted))});
  expect(deriveJobPaymentState([final(0)]).state).toBe("unpaid");
  expect(deriveJobPaymentState([final(1000)]).state).toBe("part_paid");
  expect(deriveJobPaymentState([final(50400)]).state).toBe("paid");
  expect(deriveJobPaymentState([final(50900)]).state).toBe("paid");
  // A balance that still counts the deducted stages is a contradiction, never shown as owed.
  expect(()=>deriveJobPaymentState([{...final(50400),balancePence:24000}])).toThrow("INCONSISTENT");
  expect(()=>deriveJobPaymentState([final(0,74401)])).toThrow("INVALID");
 });
 it("classifies 1000 generated exact-pence cases consistently",()=>{
  for(let n=1;n<=1000;n++){
   const total=n*101,credited=n%3===0?n:0,paid=n%2===0?total:Math.floor(total/2);
   expect(deriveJobPaymentState([fact(total,paid,credited)]).state).toBe(paid>=total-credited?"paid":"part_paid");
  }
 });
});

describe("Q149B job-level payment (Codex P1 at 27dc9f9e)", () => {
  it("a final invoice paid in full never settles a job whose stage invoice is still unpaid", () => {
    const final = { id: "final", totalPence: 74400, deductedPence: 45600, paidPence: 28800, creditedPence: 0, balancePence: 0, customerCreditPence: 0 };
    const deposit = { id: "deposit", totalPence: 13680, paidPence: 6840, creditedPence: 0, balancePence: 6840, customerCreditPence: 0 };
    expect(deriveJobPaymentState([final]).state).toBe("paid");
    expect(deriveJobPaymentState(jobPaymentFacts({ invoices: [final], stageInvoices: [deposit] })).state).toBe("part_paid");
    const paidLater = { ...deposit, paidPence: 13680, balancePence: 0 };
    expect(deriveJobPaymentState(jobPaymentFacts({ invoices: [final], stageInvoices: [paidLater] })).state).toBe("paid");
    expect(deriveJobPaymentState(jobPaymentFacts({ invoices: [], stageInvoices: [{ ...deposit, paidPence: 0, balancePence: 13680 }] })).state).toBe("not_invoiced");
    expect(jobPaymentFacts({ invoices: [final] })).toEqual([final]);
    // Stages paid or not, with no final invoice yet the job is not invoiced, never "paid", so the final is still issued.
    expect(deriveJobPaymentState(jobPaymentFacts({ invoices: [], stageInvoices: [paidLater] })).state).toBe("not_invoiced");
  });
});
