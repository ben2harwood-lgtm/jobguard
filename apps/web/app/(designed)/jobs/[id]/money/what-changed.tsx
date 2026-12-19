"use client";

import React, { useEffect, useRef, useState } from "react";
import { jobChangesV1, type JobChanges } from "@jobguard/core";
import { changesSummaryV1, summariseChanges, changesViewHeader, type ChangesSummary } from "../../../../lib/job-changes-summary";
import { Card, money, onJobRefresh, Tag } from "../../../designed-ui";

type Account = Extract<JobChanges, { differences: unknown }>;
type Change = Account["differences"][number];
type Summary = Extract<ChangesSummary, { differences: unknown }>;
type Row = Summary["differences"][number];
const kinds = { extra: "Extra", omission: "Omission", quantity_change: "Quantity change", price_change: "Price change", credit: "Credit" };
const requesters = { builder_capture: "Recorded by the builder", customer: "Customer", crew_report: "Reported by the crew" };
const statuses = { approved: "Approved", pending: "Pending", declined: "Declined" };
const signed = (pence: number) => pence < 0 ? `−${money(-pence)}` : `${pence > 0 ? "+" : ""}${money(pence)}`;
// A billed revision and a newer proposal can share a variation ID.
const rowKey = (row: Pick<Row, "variationId" | "inBill">) => `${row.variationId}/${row.inBill}`;

export function ChangeDetail({ account, row }: { account: Account; row: Change }) {
  const { approval, evidence } = row;
  const invoice = account.latestBill?.invoice;
  return <div className="detail-block">
    <p><b>Requester</b> · {requesters[row.requestedBy]}</p>
    {typeof approval === "string" ? <p>Approval · {statuses[approval]}</p> : <>
      <p><b>Approved version</b> · {row.description} {row.amount && signed(row.amount.pence)}</p>
      <p>Version ID · {approval.revisionId}</p>
      <p>Approval record · {approval.approvalId}</p>
    </>}
    <p><b>Evidence</b></p>
    {evidence.photoIds.map(id => <p key={id}>Verified photo · {id}</p>)}
    {evidence.captureIds.map(id => <p key={id}>Saved capture · {id}</p>)}
    {!evidence.photoIds.length && !evidence.captureIds.length && <p>No evidence linked</p>}
    <a className="btn" style={{ minHeight: 44, marginTop: 8 }} href={`/jobs/${account.jobId}/work#variation-${row.variationId}`}>
      View change history in Work
    </a>
    {!row.inBill ? <p>Outside this bill. No invoice, credits or payments apply here.</p>
      : !invoice ? <p>Draft bill. No invoice, credits or payments yet.</p> : <>
        <p><b>Invoice {invoice.number}</b> · Figures below cover the whole invoice.</p>
        {account.credits.length === 0 && <p>No credits recorded</p>}
        {account.credits.map(credit => <p key={credit.id}>Credit {credit.number} · {signed(credit.total.pence)} total</p>)}
        {account.payments.length === 0 && <p>No payments recorded</p>}
        {account.payments.map(payment => <p key={payment.id}>
          {payment.reversalId ? "Reversed payment" : "Recorded payment"} · {money(payment.amount.pence)} · {payment.paidOn}
        </p>)}
      </>}
  </div>;
}

export function Totals({ summary }: { summary: Summary }) {
  const { acceptedQuote, latestBill, netChange } = summary;
  return <div style={{ display: "grid", gap: 8, gridTemplateColumns: "repeat(auto-fit,minmax(min(100%, 130px),1fr))" }}>
    <div className="detail-block">Accepted quote<strong>{money(acceptedQuote.net.pence)}</strong></div>
    <div className="detail-block">Latest bill{latestBill && (latestBill.kind === "issued_invoice" ? " · issued" : " · draft")}
      <strong>{latestBill ? money(latestBill.net.pence) : "No bill yet"}</strong>
    </div>
    <div className="detail-block">Difference<strong>{netChange ? signed(netChange.pence) : "Awaiting bill"}</strong></div>
  </div>;
}

export function WhatChanged({ jobId }: { jobId: string }) {
  const [summary, setSummary] = useState<ChangesSummary | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ account: Account; row: Change } | null>(null);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);

  async function load(key: string | null) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setOpen(key);
    setDetail(null);
    setFailed(false);
    try {
      const response = await fetch(`/api/v2-backend/jobs/${encodeURIComponent(jobId)}/changes`, {
        cache: "no-store", signal: controller.signal, headers: key ? {} : { [changesViewHeader]: "summary" },
      });
      if (!response.ok) throw new Error();
      const data: unknown = await response.json();
      if (controller.signal.aborted) return;
      if (key === null) {
        const result = changesSummaryV1.parse(data);
        if (result.jobId !== jobId.toLowerCase()) throw new Error();
        setSummary(result);
      } else {
        // Refresh the totals and the selected row together if the bill changed between taps.
        const result = jobChangesV1.parse(data);
        if (result.jobId !== jobId.toLowerCase()) throw new Error();
        setSummary(summariseChanges(result));
        if ("differences" in result) {
          const row = result.differences.find(item => rowKey(item) === key);
          if (row) { setDetail({ account: result, row }); return; }
        }
        setOpen(null);
      }
    } catch {
      if (!controller.signal.aborted) { setSummary(null); setOpen(null); setFailed(true); }
    }
  }

  useEffect(() => {
    const refresh = () => void load(null);
    refresh();
    const unsubscribe = onJobRefresh([jobId], refresh);
    return () => { unsubscribe(); request.current?.abort(); };
  }, [jobId]);

  return <Card title="What changed?" sub="Quote, bill and changes exclude VAT." id="what-changed">
    <div className="card-body" style={{ display: "grid", gap: 12, overflowWrap: "anywhere" }}>
      {failed ? <div role="alert">Changes could not load. <button className="btn" style={{ minHeight: 44 }} type="button" onClick={() => void load(null)}>Try again</button></div>
        : !summary ? <p role="status">Loading changes…</p>
        : !("differences" in summary) ? <p>{summary.state === "held" ? "The records do not match. Figures are unavailable." : "Waiting for an accepted quote."}</p>
        : <>
          <Totals summary={summary}/>
          {!summary.differences.length && <p>No changes recorded.</p>}
          {summary.differences.map(row => {
            const key = rowKey(row), expanded = open === key;
            return <div key={key}>
              <button type="button" className="btn wide" aria-expanded={expanded}
                style={{ minHeight: 44, textAlign: "left", justifyContent: "space-between" }}
                onClick={() => {
                  if (!expanded) void load(key);
                  else { request.current?.abort(); setOpen(null); setDetail(null); }
                }}>
                <span>{row.description}<br/>{kinds[row.kind]} · {row.amount ? signed(row.amount.pence) : "Unpriced"}<br/>
                  <Tag tone={row.inBill ? "green" : "amber"}>{statuses[row.status]}</Tag> {row.inBill ? "In this bill" : "Outside this bill"}
                </span>
                <span aria-hidden="true">{expanded ? "−" : "+"}</span>
              </button>
              {expanded && (detail ? <ChangeDetail {...detail}/> : <p role="status">Loading details…</p>)}
            </div>;
          })}
        </>}
    </div>
  </Card>;
}
