"use client";

// CW-26: the short step above the check screen's one button, shown only when the quote can't be previewed without
// it: the customer and site when none are saved, or only the customer's email when that is all that is missing.
import type { DetailsForm, DetailsNeeded } from "../../../../ui/straight-quote";

const field = { minHeight: 48, fontSize: 16 } as const;

export function DetailsStep({ jobId, needed, form, onChange, problem }: { jobId: string; needed: Exclude<DetailsNeeded, "none">; form: DetailsForm; onChange: (form: DetailsForm) => void; problem: string }) {
  const input = (name: keyof DetailsForm, label: string, extra: { type?: string; autoComplete?: string; inputMode?: "email" | "text" } = {}) =>
    <label style={{ display: "grid", gap: 4 }}>{label}<input aria-label={label} style={field} value={form[name]} {...extra} onChange={event => onChange({ ...form, [name]: event.target.value })}/></label>;
  return <section className="card card-body form" id={`straight-details-${jobId}`} data-straight-details="" data-testid="straight-details" aria-label="Who the quote is for" style={{ marginBottom: 12 }}>
    <h3 style={{ marginTop: 0 }}>{needed === "all" ? "Who is the quote for?" : "Where should the quote go?"}</h3>
    <p className="helper">{needed === "all" ? "The quote needs the customer and the site address. Check anything filled in from your words." : "The quote needs the customer's email."}</p>
    {needed === "all" && input("name", "Customer name", { autoComplete: "name" })}
    {input("email", "Customer email", { type: "email", inputMode: "email", autoComplete: "email" })}
    {needed === "all" && <>
      {input("address", "Site address, first line", { autoComplete: "address-line1" })}
      {input("town", "Town", { autoComplete: "address-level2" })}
      {input("postcode", "Postcode", { autoComplete: "postal-code" })}
    </>}
    {problem && <p role="alert" data-testid="straight-details-problem">{problem}</p>}
  </section>;
}
