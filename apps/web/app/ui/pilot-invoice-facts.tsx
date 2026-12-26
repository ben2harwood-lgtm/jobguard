import * as React from "react";

/** PILOT-INVOICE: one invoice's number, date and who it is to. Complete Works sends nothing; the builder sends the PDF. */
export function PilotInvoiceFacts({number,issuedOn,kind,billTo,copy=true}:{number:string;issuedOn?:string|undefined;kind?:"deposit"|"stage"|undefined;billTo?:{name:string;email:string}|undefined;copy?:boolean|undefined}) {
 return <><p><strong>{kind==="deposit"?"Deposit invoice":kind==="stage"?"Stage invoice":copy?"Final invoice":"Invoice"} {number}</strong>{issuedOn?` · issued ${issuedOn.split("-").reverse().join("/")}`:""}</p>
  {billTo?<p data-testid="pilot-invoice-bill-to">To {billTo.name} ({billTo.email})</p>:null}
  {copy?<p>Not sent by Complete Works. Download the PDF and send it to your customer.</p>
   :<p data-testid="pilot-invoice-no-copy">This invoice was issued before Complete Works kept a copy of each invoice, so there&apos;s no PDF of it here.</p>}</>;
}

/** The invoice's PDF download, or nothing for an invoice issued before its copy was kept (outside review). */
export function PilotInvoiceDownload({href,number,copy=true,designed}:{href:string;number:string;copy?:boolean|undefined;designed?:boolean|undefined}) {
 return copy?<a className={designed ? "btn" : undefined} href={href} download={`Invoice ${number}.pdf`}>Download invoice PDF</a>:null;
}
