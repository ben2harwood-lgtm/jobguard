"use client";

import { useEffect, useState } from "react";
import { certificatesForPlan, certificateStorageKey, isCertificateTickValid, parseCertificateTicks,
  serialiseCertificateTicks, type Certificate, type CertificateList, type CertificateTick,
  type CertificateTicks } from "./v2-certificates";
import styles from "./practice-receipts.module.css";

export function V2CertificatesPanel({ jobId }: { jobId: string }) {
  // A different job must never inherit or save the previous job's in-memory ticks.
  return <CertificatesCard key={jobId} jobId={jobId}/>;
}

// Q119: the checklist follows the job's work-plan template. No plan, or a template with no list, shows no checklist.
function CertificatesCard({ jobId }: { jobId: string }) {
  const [list, setList] = useState<CertificateList | null>(null), [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    (async () => {
      const response = await fetch(`/api/v2-backend/jobs/${encodeURIComponent(jobId)}/work-plan`, { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      const next = certificatesForPlan(await response.json());
      if (current) setList(next);
    })().catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [jobId]);

  return <section className={styles.panel} aria-labelledby="v2-certificates-title" aria-busy={!list && !failed}>
    <h2 id="v2-certificates-title">Certificates and product records</h2>
    {failed ? <p role="alert">The checklist could not load. Reload the page to try again.</p>
      : !list ? <p>Loading this job's checklist…</p>
      : list.kind === "no_plan" ? <p>Make the work plan first. The checklist follows the work in the plan. <a href={`/jobs/${encodeURIComponent(jobId)}/work`}>Go to the work plan</a></p>
      : list.kind === "no_list" ? <p>There is no certificate checklist for this kind of work yet. Keep any certificates you get with the job's records.</p>
      : <CertificatesDraft key={list.templateKey} jobId={jobId} templateKey={list.templateKey} certificates={list.certificates}/>}
  </section>;
}

function CertificatesDraft({ jobId, templateKey, certificates }:
  { jobId: string; templateKey: string; certificates: readonly Certificate[] }) {
  const [ticks, setTicks] = useState<CertificateTicks>({});
  const [loaded, setLoaded] = useState(false), [storageError, setStorageError] = useState("");
  useEffect(() => {
    try { setTicks(parseCertificateTicks(localStorage.getItem(certificateStorageKey(jobId, templateKey)), templateKey)); }
    catch { setStorageError("The saved list could not be read on this device. Check each item again."); }
    setLoaded(true);
  }, [jobId, templateKey]);

  const change = (key: string, tick: CertificateTick) => {
    const next = { ...ticks, [key]: tick };
    setTicks(next);
    try {
      localStorage.setItem(certificateStorageKey(jobId, templateKey), serialiseCertificateTicks(next, templateKey));
      setStorageError("");
    } catch { setStorageError("Changes could not be saved on this device. Keep this page open and try again."); }
  };

  return <div aria-busy={!loaded}>
    <p className={styles.warning}>Saved on this device only. The handover pack (coming later) keeps the final list</p>
    <p>You record what you have. Complete Works does not issue or verify certificates.</p>
    {storageError && <p role="alert">{storageError}</p>}
    {!loaded && <p>Loading this device's list…</p>}
    {certificates.map(certificate => {
      const tick = ticks[certificate.key] ?? { status: "still_needed", reason: "" };
      const invalid = !isCertificateTickValid(tick);
      const fieldId = `certificate-${certificate.key}`;
      return <fieldset key={certificate.key} className={styles.movement} disabled={!loaded} style={{ minWidth: 0 }}>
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
  </div>;
}
