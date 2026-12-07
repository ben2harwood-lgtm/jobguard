"use client";
import React, { useEffect, useState } from "react";
import { candidateM1TaxPolicy, customerDayworkViewV1, customerVariationViewV1, money, type CustomerDayworkView, type CustomerVariationView } from "@jobguard/core";
const gbp = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const pounds = (pence: number) => `${pence < 0 ? "−" : ""}${gbp.format(Math.abs(pence) / 100)}`;

export function extraPriceWords(pence: number, revision: number) {
  const vat = candidateM1TaxPolicy.calculateGroup(money(pence), "standard_rate_20");
  const total = pounds(pence + vat.pence);
  return {
    price: `Revision ${revision} · ${pounds(pence)} plus VAT ${pounds(vat.pence)} · total ${total}`,
    approval: `Approve revision ${revision} for ${total} including VAT`,
  };
}

type DayworkSheet = CustomerDayworkView["sheets"][number];
const dayworkPrice = (pence: number) => `£${Math.trunc(pence / 100).toLocaleString("en-GB")}.${String(pence % 100).padStart(2, "0")}`;
// A daywork extra's description names its sheet version (core dayworkDescription).
const dayworkExtra = /^Daywork \d{4}-\d{2}-\d{2}, sheet version \d+:/u;

/** V2-F7: the sheet behind an extra, and whether approval may be offered. A daywork extra is approved only while
 * every line of the exact revision it binds is on screen. */
export function dayworkForExtra(item: { id: string; revision: number; hash: string; description: string }, sheets: DayworkSheet[]) {
  const sheet = sheets.find(entry => entry.variationId === item.id);
  if (!sheet) return { sheet: undefined, approvable: !dayworkExtra.test(item.description) };
  return { sheet, approvable: sheet.revision === item.revision && sheet.hash === item.hash };
}

export function DayworkLines({ sheet }: { sheet: DayworkSheet }) {
  return <div aria-label={`Daywork sheet ${sheet.workDate}, version ${sheet.sheetVersion}`}>
    <h3>Daywork {sheet.workDate} · sheet version {sheet.sheetVersion}</h3>
    {sheet.labour.length > 0 && <><h4>Hours</h4><ul>
      {sheet.labour.map((line, at) => <li key={`l${at}`}>{line.who}: {line.hours} h at {dayworkPrice(line.ratePence)} an hour = {dayworkPrice(line.pence)}</li>)}
    </ul></>}
    {sheet.materials.length > 0 && <><h4>Materials</h4><ul>
      {sheet.materials.map((line, at) => <li key={`m${at}`}>{line.description}: {line.quantity} {line.unit} at {dayworkPrice(line.unitPricePence)} = {dayworkPrice(line.pence)}</li>)}
    </ul></>}
    {sheet.note && <p>Note: {sheet.note}</p>}
    <p>Labour {dayworkPrice(sheet.labourPence)} · Materials {dayworkPrice(sheet.materialsPence)} · Sheet total {dayworkPrice(sheet.totalPence)} before VAT</p>
  </div>;
}

export default function CustomerExtras() {
  const [view, setView] = useState<CustomerVariationView>(), [notice, setNotice] = useState("Loading extras…"), [busy, setBusy] = useState(false);
  const [sheets, setSheets] = useState<DayworkSheet[]>([]);
  async function load() {
    setView(undefined);
    try {
      const jobId = new URLSearchParams(window.location.search).get("jobId");
      const response = await fetch("/api/customer-portal/variations/read", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({version:"customer-variations-read.v1",jobId}), cache:"no-store" });
      if (!response.ok) throw new Error();
      const parsed = customerVariationViewV1.parse(await response.json());
      // Daywork sheets exist only in the local V2 practice; elsewhere this read is refused and no extra is a sheet.
      const daywork = await fetch("/api/customer-portal/daywork/read", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({version:"customer-variations-read.v1",jobId}), cache:"no-store" })
        .then(async reply => reply.ok ? customerDayworkViewV1.parse(await reply.json()).sheets : []).catch(() => []);
      setSheets(daywork); setView(parsed); setNotice("");
    } catch { setNotice("Extras are unavailable. Sign in using your builder’s latest email link."); }
  }
  useEffect(() => { void load(); }, []);
  async function approve(item: CustomerVariationView["variations"][number]) {
    if (!view || busy) return;
    setBusy(true);
    try {
      const response = await fetch("/api/customer-portal/variation-approvals", { method:"POST", headers:{"Content-Type":"application/json"}, cache:"no-store",
        body:JSON.stringify({version:"customer-portal-approval.v1",commandId:crypto.randomUUID(),jobId:view.jobId,expectedJobRevision:view.jobRevision,
          target:{kind:"variation",id:item.id,revision:item.revision,hash:item.hash,amount:item.amount}}) });
      await load();
      setNotice(response.ok ? "Your approval has been recorded for that exact revision." : "Approval was not confirmed. Review the current revision before trying again.");
    } catch { setView(undefined); setNotice("Approval could not be confirmed. Reload extras to check before trying again."); }
    finally { setBusy(false); }
  }
  return <main style={{ overflowWrap: "anywhere" }}><h1>Review extras</h1><p>Synthetic practice · each approval applies only to the revision and signed amount shown.</p><p role="status">{notice}</p>
    <button disabled={busy} onClick={() => void load()}>Reload extras</button>
    {view?.variations.length === 0 && <p>No priced extras to review.</p>}
    {view?.variations.map(item => {
      const { price, approval } = extraPriceWords(item.amount.pence, item.revision);
      const { sheet, approvable } = dayworkForExtra(item, sheets);
      return <section key={item.id}><h2>{item.description}</h2>{sheet && <DayworkLines sheet={sheet}/>}<p>{price}</p><p>Content hash: <code>{item.hash}</code></p>
        {item.approved ? <p>Approved · {item.method === "customer_authenticated" ? "authenticated customer" : item.method === "builder_attestation" ? "builder attestation" : "customer evidence"}</p>
          : approvable ? <button disabled={busy} onClick={() => void approve(item)}>{approval}</button>
          : <p>The lines of this daywork sheet couldn’t be shown. Reload extras to see them before approving.</p>}
      </section>;
    })}
  </main>;
}
