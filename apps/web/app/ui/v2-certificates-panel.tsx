"use client";

import { z } from "zod";
import { useEffect, useRef, useState } from "react";
import { certificatesForTemplate, certificateStorageKey, isCertificateTickValid, parseCertificateTicks, saveCertificateEdit,
  writeCertificateTicks, type CertificateSave, type CertificateTick, type CertificateTicks } from "./v2-certificates";
import styles from "./practice-receipts.module.css";

const proofView = z.object({
  version: z.literal("practice-proof-view.v1"),
  jobId: z.string(),
  statement: z.object({ includesElectricalWork: z.boolean() }).nullable(),
  requiredEvidenceType: z.enum(["electrical_certificate", "completion_photo"]),
  upload: z.object({ state: z.string(), matchesRequirement: z.boolean() }).nullable(),
  completion: z.object({ reviewRequired: z.boolean() }).nullable(),
});

async function readProof(jobId: string) {
  const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/proof`, { cache: "no-store" });
  if (!response.ok) throw new Error("Proof unavailable");
  const view = proofView.parse(await response.json());
  if (view.jobId !== jobId) throw new Error("Wrong job");
  const answer = view.statement?.includesElectricalWork;
  const attached = view.requiredEvidenceType === "electrical_certificate" &&
    view.upload?.matchesRequirement && view.upload.state === "verified" && !view.completion?.reviewRequired;
  return { answer, attached: Boolean(attached) };
}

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
  const [proof, setProof] = useState<Awaited<ReturnType<typeof readProof>> | "loading" | "error">("loading");
  const [seen, setSeen] = useState<CertificateTick | undefined>(undefined);
  const notice = useRef<HTMLParagraphElement>(null);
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
    void readProof(jobId).then(result => { if (current) setProof(result); })
      .catch(() => { if (current) setProof("error"); });
    return () => { current = false; };
  }, [jobId]);

  const template = plan.status === "ready" ? plan.templateKey : null;
  const old = ticks.electrical;
  const saved = typeof proof === "object" ? proof : null;
  // A Yes alone does not mean a certificate was attached.
  const differs = old?.status === "got_it" ? !saved?.attached :
    old?.status === "not_needed" ? saved?.answer !== false : !saved?.attached && saved?.answer !== false;
  const reminder = seen ?? (saved && differs ? old : undefined);

  useEffect(() => {
    if (!template || !old || !saved || readFailed) return;
    const clearOldTick = () => {
      try {
        // Don't overwrite a newer draft from another tab or recreate a signed-out list.
        const stored = parseCertificateTicks(localStorage.getItem(certificateStorageKey(jobId, template)), template);
        if (stored.electrical?.status !== old.status || stored.electrical.reason !== old.reason) return;
        delete stored.electrical;
        if (!writeCertificateTicks(localStorage, jobId, stored, template).saved) throw new Error();
        if (differs) setSeen(old);
        setTicks(current => {
          const next = { ...current };
          delete next.electrical;
          return next;
        });
      } catch { setStorageError("This device could not clear the old tick. It may show again."); }
    };
    if (!differs) { clearOldTick(); return; }
    // Records can open far above this note. Keep the draft until the note comes into view.
    if (!notice.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.intersectionRatio >= 0.5)) return;
      observer.disconnect();
      clearOldTick();
    }, { threshold: 0.5 });
    observer.observe(notice.current);
    return () => observer.disconnect();
  }, [jobId, template, old, saved, differs, readFailed]);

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

  const certificates = template ? certificatesForTemplate(template).filter(item => item.key !== "electrical") : [];

  return <section className={styles.panel} aria-labelledby="v2-certificates-title" aria-busy={plan.status === "loading" || proof === "loading"}>
    <h2 id="v2-certificates-title">Certificates and product records</h2>
    <h3>Electrical certificate</h3>
    {proof === "loading" && <p>Loading the job’s proof…</p>}
    {proof === "error" && <p role="alert">We could not load the job’s proof. Reload to try again.</p>}
    {saved && <p>Electrical work: {saved.answer === undefined ? "Not answered yet" : saved.answer ? "Yes" : "No"}.
      {saved.attached && " Certificate file attached."}</p>}
    {reminder && <p ref={notice} className={styles.warning}>Your old tick on this device: {
      reminder.status === "not_needed" ? `Not needed. ${reminder.reason}` :
        reminder.status === "got_it" ? "Got it." : "Still needed."
    } Please add your proof on the job.</p>}
    <a className="btn" style={{ minHeight: 48, display: "inline-flex", alignItems: "center" }}
      href={`/jobs/${encodeURIComponent(jobId)}/work#work-proof`}>Go to proof</a>
    {certificates.length > 0 && <p>Other records below are kept on this device only.</p>}
    <p>You record what you have. Complete Works does not issue or verify certificates.</p>
    {storageError && <p role="alert">{storageError}</p>}
    {readFailed && storageError && <button type="button" style={{ minHeight: 48 }} onClick={replace}>Replace the saved list</button>}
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
