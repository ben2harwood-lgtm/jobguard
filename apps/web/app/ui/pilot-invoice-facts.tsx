import * as React from "react";

/** PILOT-INVOICE: one invoice's number, date and who it is to. Complete Works sends nothing; the builder sends the PDF. */
export function PilotInvoiceFacts({number,issuedOn,kind,billTo}:{number:string;issuedOn?:string|undefined;kind?:"deposit"|"stage"|undefined;billTo?:{name:string;email:string}|undefined}) {
 return <><p><strong>{kind==="deposit"?"Deposit invoice":kind==="stage"?"Stage invoice":"Final invoice"} {number}</strong>{issuedOn?` · issued ${issuedOn.split("-").reverse().join("/")}`:""}</p>
  {billTo?<p data-testid="pilot-invoice-bill-to">To {billTo.name} ({billTo.email})</p>:null}
  <p>Not sent by Complete Works. Download the PDF and send it to your customer.</p></>;
}
