"use client";
import Link from "next/link";
import React, { useState } from "react";
import { bundleCheckResultV1, type BundleCheckResult } from "@jobguard/api/evidence-bundle-contracts";
import frame from "../../../office.module.css";
import styles from "../job-check.module.css";

const sections: Record<string, [name: string, there: string, missing: string]> = {
  origin: ["Where it came from", "The record that started this extra is in the pack.", "The record that started this extra isn't in the pack."],
  approval: ["The yes", "The approval is in the pack.", "There's no approval in the pack."],
  proof: ["Proof of the work", "Proof is in the pack.", "There's no proof in the pack."],
  variation: ["The extra", "The extra's record is in the pack.", "The extra's record isn't in the pack."],
  export: ["Sent out", "A record of it being sent out is in the pack.", "No record of it being sent out."],
  invoice: ["Billed", "An invoice record is in the pack.", "No invoice record."],
  payment: ["Paid", "A payment record is in the pack.", "No payment record."],
};
const reasons: Record<NonNullable<BundleCheckResult["reason"]>, string> = {
  APPROVAL_OR_SCOPE_INVALID: "The approval is out of date, incomplete or for different work.",
  MISSING_ORIGINAL: "An original file is missing or couldn't be read.",
  WRONG_VERSION: "An original file is the wrong version.",
  ALTERED_FILE: "An original file has changed since it was recorded.",
  SOURCE_LINK_INVALID: "The records don't match each other.",
};

export function headline(result: BundleCheckResult) {
  if (result.reason) return "Look at this: the pack couldn't be checked.";
  return result.report?.exportIntegrityComplete ? "The files match what was recorded." : "Look at this: the pack isn't complete.";
}

export function ResultList({ result }: { result: BundleCheckResult }) {
  return <>
    {result.reason && <p role="alert" className={styles.problem}>{reasons[result.reason]}</p>}
    <ul className={frame.card}>{result.sections.map(section => {
      const [name, there, missing] = sections[section.name] ?? [section.name, "In the pack.", "Not in the pack."];
      const mark = section.state === "present" ? [styles.ok, "✓"] : section.state === "absent" ? [styles.look, "–"] : ["", "?"];
      return <li key={section.name} className={styles.check}><span aria-hidden="true" className={`${styles.mark} ${mark[0]}`}>{mark[1]}</span>
        <span><strong>{name}</strong><span className={frame.line}>{section.state === "present" ? there : section.state === "absent" ? missing : "Not checked yet."}</span></span></li>;
    })}</ul>
    {result.report && <details className={styles.recorded}><summary>Everything recorded</summary>
      <p>Content: {result.report.content}. Missing files: {result.report.absent.length}. Changed files: {result.report.altered.length}.</p>
      <p>Checkpoint: {result.report.checkpoint}. Nothing outside the app has confirmed these records.</p>
      {result.manifestDigest && <p>Fingerprint: <code>{result.manifestDigest}</code></p>}
      <ul>{result.report.findings.map(finding => <li key={finding}>{finding.replaceAll("_", " ").toLowerCase()}</li>)}</ul>
    </details>}
  </>;
}

export function OrderCheck({ jobId, extraId, requestId }: { jobId: string; extraId: string; requestId: string }) {
  const [result, setResult] = useState<BundleCheckResult | null>(null), [failed, setFailed] = useState(false), [busy, setBusy] = useState(false);
  const ready = !!extraId && !!requestId;
  async function check() {
    setResult(null); setFailed(false); setBusy(true);
    try {
      const response = await fetch(`/api/contractor/jobs/${encodeURIComponent(jobId)}/bundle-check?${new URLSearchParams({ extraId, requestId })}`, { cache: "no-store" });
      if (!response.ok) throw new Error("unavailable");
      setResult(bundleCheckResultV1.parse(await response.json()));
    } catch { setFailed(true); } finally { setBusy(false); }
  }
  return <div className={styles.page}>
    <p className={styles.backRow}><Link className={styles.back} href="/office/setup/checks" prefetch={false}>‹ This job</Link></p>
    <h1 className={frame.heading} aria-live="polite">{result ? headline(result) : "Are the records for this extra all there?"}</h1>
    <p className={frame.under}>This isn&apos;t proof of workmanship or that the client agreed.</p>
    {!ready && <p>This check is for one approved extra. Open it from that extra.</p>}
    {failed && <p role="alert" className={styles.problem}>The check didn&apos;t run. You may not have access to this job.</p>}
    {result && <ResultList result={result}/>}
    {ready && <p><button type="button" className={`${result ? frame.quiet : frame.button} ${result ? styles.other : styles.main}`} disabled={busy} onClick={() => void check()}>{busy ? "Checking…" : result ? "Check again" : "Check now"}</button></p>}
  </div>;
}
