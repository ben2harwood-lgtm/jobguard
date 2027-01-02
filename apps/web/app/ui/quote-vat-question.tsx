"use client";
import * as React from "react";
import { NOT_VAT_REGISTERED, normaliseVatNumber } from "@jobguard/core";

const REGISTRATION = "/api/v2-backend/firm/vat-registration";

/**
 * CW-11c outside review (pilot): a quote can't go to a customer until the firm has said whether it is VAT-registered,
 * because the answer decides whether the price carries VAT. Asked once, here, when the preview is refused for it.
 */
export function QuoteVatQuestion({ onAnswered }: { onAnswered: (treatment: "standard_rate_20" | typeof NOT_VAT_REGISTERED) => void }) {
  const [addNumber, setAddNumber] = React.useState(false), [vatText, setVatText] = React.useState(""), [busy, setBusy] = React.useState(false), [message, setMessage] = React.useState("");
  const record = async (vatNumber: string | null) => {
    setBusy(true); setMessage("");
    try {
      const response = await fetch(REGISTRATION, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: "v2-vat-registration.v1", commandId: crypto.randomUUID(), expectedRevision: 0, registered: vatNumber !== null, vatNumber }) });
      if (!response.ok) { setMessage(response.status === 409 ? "Your VAT details were saved in another window. Reload this page to see them." : "Your VAT details weren't saved. Try again."); return; }
      onAnswered(vatNumber === null ? NOT_VAT_REGISTERED : "standard_rate_20");
    } catch { setMessage("Your VAT details weren't saved. Try again."); }
    finally { setBusy(false); }
  };
  const register = () => {
    const number = normaliseVatNumber(vatText);
    if (!number) { setMessage("Enter a UK VAT number: GB and 9 or 12 digits."); return; }
    void record(number);
  };
  return <div className="form" role="group" data-testid="quote-vat-question" aria-label="Are you VAT-registered?">
    {addNumber ? <>
      <p>Quotes and invoices will show 20% VAT and this number.</p>
      <label>Your VAT number<input value={vatText} onChange={event => setVatText(event.target.value)} placeholder="GB123456789"/></label>
      <button className="btn" type="button" disabled={busy} onClick={register}>Save VAT number</button>
      <button className="btn" type="button" disabled={busy} onClick={() => setAddNumber(false)}>Back</button>
    </> : <>
      <p>Before this quote goes to your customer: are you VAT-registered? Complete Works asks once. Quotes and invoices show 20% VAT only if you are.</p>
      <button className="btn" type="button" disabled={busy} onClick={() => setAddNumber(true)}>Yes, add my VAT number</button>
      <button className="btn" type="button" disabled={busy} onClick={() => void record(null)}>No, I&apos;m not VAT-registered</button>
    </>}
    {message && <p role="alert">{message}</p>}
  </div>;
}
