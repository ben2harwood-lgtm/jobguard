"use client";

import { useEffect, useState } from "react";
import { certificatesForTemplate, certificateStorageKey, isCertificateTickValid, parseCertificateTicks, saveCertificateEdit,
  writeCertificateTicks, type CertificateSave, type CertificateTick, type CertificateTicks } from "./v2-certificates";
import styles from "./practice-receipts.module.css";

type PlanState =
  | { status: "loading" }
  | { status: "no_plan" }
  | { status: "ready"; templateKey: string }
  | { status: "error" };

export function V2CertificatesPanel({ jobId }: { jobId: string }) {
  // A different job must never inherit or save the previous job's in-memory ticks.
  return <CertificatesDraft key={jobId} jobId={jobId}/>;
}

function CertificatesDraft({ jobId }: { jobId: string }) {
  const [plan, setPlan] = useState<PlanState>({ status: "loading" });
  const [ticks, setTicks] = useState<CertificateTicks>({});
  const [storageError, setStorageError] = useState("");
  // H1 CE-02: while the saved list can't be read, an edit never overwrites it (see saveCertificateEdit).
  const [readFailed, setReadFailed] = useState(false);
  useEffect(() => {
    let current = true;
    void fetch(`/api/v2-backend/jobs/${encodeURIComponent(jobId)}/work-plan`, { cache: "no-store" })
      .then(async response => {
        const body: unknown = await response.json().catch(() => null);
        if (!current) return;
        const record = typeof body === "object" && body !== null ? body as Record<string, unknown> : null;
        if (!response.ok) {
          setPlan(response.status === 404 && record?.code === "QUOTE_REVISION_NOT_FOUND"
            ? { status: "no_plan" } : { status: "error" });
          return;
        }
        if (record?.planMade === false) { setPlan({ status: "no_plan" }); return; }
        const templateKey = record?.planMade === true && typeof record.templateKey === "string"
          ? record.templateKey.trim() : "";
        if (!templateKey) { setPlan({ status: "error" }); return; }
        if (certificatesForTemplate(templateKey).length > 0) {
          try { setTicks(parseCertificateTicks(localStorage.getItem(certificateStorageKey(jobId, templateKey)), templateKey)); }
          catch {
            setReadFailed(true);
            setStorageError("The saved list could not be read on this device. Check each item again.");
          }
        }
        setPlan({ status: "ready", templateKey });
      })
      .catch(() => { if (current) setPlan({ status: "error" }); });
    return () => { current = false; };
  }, [jobId]);

  const settle = (result: CertificateSave) => {
    setTicks(result.ticks);
    if (result.saved) { setReadFailed(false); setStorageError(""); return; }
    setStorageError(result.reason === "unreadable"
      ? "The saved list on this device still can't be read, so this change isn't saved. Reload to try again, or replace the saved list with what you see here."
      : "Changes could not be saved on this device. Keep this page open and try again.");
  };
  const change = (key: string, tick: CertificateTick) => {
    if (plan.status !== "ready") return;
    settle(saveCertificateEdit(localStorage, jobId, ticks, key, tick, readFailed, plan.templateKey));
  };
  const replace = () => { if (plan.status === "ready") settle(writeCertificateTicks(localStorage, jobId, ticks, plan.templateKey)); };

  const certificates = plan.status === "ready" ? certificatesForTemplate(plan.templateKey) : [];

  return <section className={styles.panel} aria-labelledby="v2-certificates-title" aria-busy={plan.status === "loading"}>
    <h2 id="v2-certificates-title">Certificates and product records</h2>
    <p className={styles.warning}>Saved on this device only. The handover pack (coming later) keeps the final list</p>
    <p>You record what you have. Complete Works does not issue or verify certificates.</p>
    {storageError && <p role="alert">{storageError}</p>}
    {readFailed && storageError && <button type="button" style={{ minHeight: 44 }} onClick={replace}>Replace the saved list</button>}
    {plan.status === "loading" && <p>Loading this device's list…</p>}
    {plan.status === "error" && <p role="alert">The job's work plan could not be loaded, so the certificates list cannot be shown. Reload the page to try again.</p>}
    {plan.status === "no_plan" && <p>Make this job's work plan first to see the certificates checklist for its template.</p>}
    {plan.status === "ready" && certificates.length === 0 && <p>No standard certificates checklist is set up for this job's plan template.</p>}
    {certificates.map(certificate => {
      const tick = ticks[certificate.key] ?? { status: "still_needed", reason: "" };
      const invalid = !isCertificateTickValid(tick);
      const fieldId = `certificate-${certificate.key}`;
      return <fieldset key={certificate.key} className={styles.movement} style={{ minWidth: 0 }}>
        <legend>{certificate.label}</legend>
        <p>{certificate.when} {certificate.whoIssues}</p>
        <div className={styles.field}>
          <label htmlFor={fieldId}>Your record</label>
          <select id={fieldId} value={tick.status} onChange={event => change(certificate.key,
            { status: event.target.value as CertificateTick["status"], reason: "" })}>
            <option value="still_needed">Still needed</option>
            <option value="got_it">Got it</option>
            <option value="not_needed">Not needed</option>
          </select>
        </div>
        {tick.status === "not_needed" && <div className={styles.field}>
          <label htmlFor={`${fieldId}-reason`}>Why is it not needed? (up to 200 characters)</label>
          <textarea id={`${fieldId}-reason`} maxLength={200} value={tick.reason} required aria-invalid={invalid}
            aria-describedby={invalid ? `${fieldId}-error` : undefined}
            onChange={event => change(certificate.key, { status: "not_needed", reason: event.target.value })}/>
          {invalid && <p id={`${fieldId}-error`} role="alert">Add a reason. “Not needed” is not saved until you explain why.</p>}
        </div>}
      </fieldset>;
    })}
  </section>;
}
