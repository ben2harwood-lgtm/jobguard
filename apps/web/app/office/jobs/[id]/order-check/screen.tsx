"use client";
import Link from "next/link";
import React, { useEffect, useState } from "react";
import { bundleCheckResultV1, type BundleCheckResult } from "@jobguard/api/evidence-bundle-contracts";
import frame from "../../../office.module.css";
import styles from "../job-check.module.css";

const sections: Record<string, [name: string, there: string, missing: string]> = {
  origin: ["Where it came from", "The record that started this extra is in the pack.", "The record that started this extra isn't in the pack."],
  approval: ["Approval", "The approval is in the pack.", "No approval yet."],
  proof: ["Proof of the work", "Proof is in the pack.", "No proof yet. The site team adds this."],
  variation: ["The extra", "The extra's record is in the pack.", "The extra's record isn't in the pack."],
  export: ["Sent out", "A record of it being sent out is in the pack.", "Not sent out yet."],
  invoice: ["Billed", "An invoice record is in the pack.", "No invoice yet. Finance adds this."],
  payment: ["Paid", "A payment record is in the pack.", "No payment yet. Finance adds this."],
};
const reasons: Record<NonNullable<BundleCheckResult["reason"]>, string> = {
  APPROVAL_OR_SCOPE_INVALID: "The approval is out of date, incomplete or for different work.",
  MISSING_ORIGINAL: "An original file is missing or couldn't be read.",
  WRONG_VERSION: "An original file is the wrong version.",
  ALTERED_FILE: "An original file has changed since it was recorded.",
  SOURCE_LINK_INVALID: "The records don't match each other.",
};

/** The app never has an outside stamp on a pack, so "complete" here means the parts are there and the files are unchanged. */
export function headline(result: BundleCheckResult) {
  if (result.reason) return "Look at this: the pack couldn't be checked.";
  if (result.report?.content === "damaged") return "Look at this: a file in the pack has changed or is missing.";
  const missing = result.sections.filter(section => section.state === "absent").length;
  if (missing) return missing === 1 ? "One thing missing from the pack." : `${missing} things missing from the pack.`;
  return result.sections.every(section => section.state === "present") ? `All ${result.sections.length} parts are in the pack.` : "Look at this: not everything was checked.";
}

export function ResultList({ result }: { result: BundleCheckResult }) {
  return <>
    {result.reason && <p role="alert" className={styles.problem}>{reasons[result.reason]}</p>}
    <ul className={frame.card}>{[...result.sections].sort((x, y) => Number(x.state !== "absent") - Number(y.state !== "absent")).map(section => {
      const [name, there, missing] = sections[section.name] ?? [section.name, "In the pack.", "Not in the pack."];
      const mark = section.state === "present" ? [styles.ok, "✓"] : section.state === "absent" ? [styles.look, "–"] : ["", "?"];
      return <li key={section.name} className={styles.check}><span aria-hidden="true" className={`${styles.mark} ${mark[0]}`}>{mark[1]}</span>
        <span><strong>{name}</strong><span className={frame.line}>{section.state === "present" ? there : section.state === "absent" ? missing : "Not checked yet."}</span></span></li>;
    })}
      {/* Nothing outside the app proves when these were recorded, so the page always says so. It is not counted as missing. */}
      <li className={styles.check}><span aria-hidden="true" className={styles.mark}>…</span>
        <span><strong>Outside time stamp</strong><span className={frame.line}>Coming. The times are our own record.</span></span></li></ul>
    {result.report && <details className={styles.recorded}><summary>Everything recorded</summary>
      <p>Content: {result.report.content}. Missing files: {result.report.absent.length}. Changed files: {result.report.altered.length}.</p>
      <p>Checkpoint: {result.report.checkpoint}. Nothing outside the app has confirmed these records.</p>
      {result.manifestDigest && <p>Fingerprint: <code>{result.manifestDigest}</code></p>}
      <ul>{result.report.findings.map(finding => <li key={finding}>{finding.replaceAll("_", " ").toLowerCase()}</li>)}</ul>
    </details>}
  </>;
}

export type Extra = { extraId: string; description: string; orderReference: string };

/** This job's open extras, when this person may read the work list. */
export async function loadExtras(jobId: string, read: typeof fetch = fetch): Promise<Extra[] | null> {
  try {
    const response = await read("/api/contractor/extra-work-list", { cache: "no-store" });
    if (!response.ok) return null;
    const { items } = await response.json() as { items?: (Extra & { jobId: string })[] };
    return Array.isArray(items) ? items.filter(item => item.jobId === jobId) : null;
  } catch { return null; }
}

/** The newest request sent for approval on one extra: null when there is none. */
export async function latestRequest(jobId: string, extraId: string, read: typeof fetch = fetch): Promise<string | null | "problem"> {
  try {
    const response = await read(`/api/contractor/jobs/${encodeURIComponent(jobId)}/site-extras/${encodeURIComponent(extraId)}/evidence`, { cache: "no-store" });
    if (!response.ok) return "problem";
    const { requests } = await response.json() as { requests?: { requestId: string; requestRevision: number }[] };
    if (!Array.isArray(requests)) return "problem";
    return [...requests].sort((a, b) => b.requestRevision - a.requestRevision)[0]?.requestId ?? null;
  } catch { return "problem"; }
}

export function WhichExtra({ extras, onChoose }: { extras: readonly Extra[]; onChoose: (extraId: string) => void }) {
  if (!extras.length) return <p>No open extras on this job.</p>;
  return <><h2 className={styles.which}>Which extra?</h2>
    <ul className={frame.card}>{extras.map(extra => <li key={extra.extraId}>
      <button type="button" className={`${frame.row} ${styles.choose}`} onClick={() => onChoose(extra.extraId)}>
        <span><strong>{extra.description}</strong><span className={frame.line}>Order {extra.orderReference}</span></span>
        <span aria-hidden="true" className={frame.chevron}>›</span></button>
    </li>)}</ul></>;
}

export function OrderCheck({ jobId, extraId, requestId }: { jobId: string; extraId: string; requestId: string }) {
  const [chosen, setChosen] = useState({ extraId, requestId }), [extras, setExtras] = useState<Extra[] | null | undefined>(), [note, setNote] = useState("");
  const [result, setResult] = useState<BundleCheckResult | null>(null), [failed, setFailed] = useState(0), [busy, setBusy] = useState(false);
  const ready = !!chosen.extraId && !!chosen.requestId;
  const extra = extras?.find(item => item.extraId === chosen.extraId);
  async function choose(id: string) {
    setNote(""); setResult(null); setFailed(0);
    const found = await latestRequest(jobId, id);
    if (found === "problem") setNote("That extra didn't load. Try again.");
    else if (found === null) setNote("This extra hasn't been sent for approval yet, so there's nothing to check.");
    setChosen({ extraId: id, requestId: found && found !== "problem" ? found : "" });
  }
  useEffect(() => {
    void loadExtras(jobId).then(list => {
      setExtras(list);
      if (!extraId && list?.length === 1) void choose(list[0]!.extraId);
    });
    // Read once for this address; the page is remounted when it changes.
  }, [jobId]);
  async function check() {
    setResult(null); setFailed(0); setBusy(true);
    let status = 503;
    try {
      const response = await fetch(`/api/contractor/jobs/${encodeURIComponent(jobId)}/bundle-check?${new URLSearchParams(chosen)}`, { cache: "no-store" });
      status = response.status;
      if (!response.ok) throw new Error("unavailable");
      setResult(bundleCheckResultV1.parse(await response.json()));
    } catch { setFailed(status === 200 ? 503 : status); } finally { setBusy(false); }
  }
  return <div className={styles.page}>
    <p className={styles.backRow}><Link className={styles.back} href="/office/setup/checks" prefetch={false}>‹ This job</Link></p>
    <h1 className={frame.heading} aria-live="polite">{result ? headline(result) : "Is the pack complete?"}</h1>
    {extra && <p className={styles.subject}>{extra.description}, order {extra.orderReference}</p>}
    <p className={frame.under}>This isn&apos;t proof of workmanship or that the client agreed.</p>
    {!ready && !chosen.extraId && (extras === undefined ? <p role="status">Getting the extras…</p>
      : extras ? <WhichExtra extras={extras} onChoose={id => void choose(id)}/> : <p>This check is for one approved extra. Open it from that extra.</p>)}
    {note && <p role="status">{note}</p>}
    {!ready && !!chosen.extraId && (extras?.length ?? 0) > 1 && <p><button type="button" className={`${frame.quiet} ${styles.other}`} onClick={() => { setNote(""); setChosen({ extraId: "", requestId: "" }); }}>Choose another extra</button></p>}
    {!!failed && <p role="alert" className={styles.problem}>{failed === 401 ? "You’re signed out. Sign in and try again." : failed === 403 || failed === 404 ? "You can’t run this check on this job. The office can." : "The check didn’t run. Try again."}</p>}
    {result && <ResultList result={result}/>}
    {ready && <p><button type="button" className={`${result ? frame.quiet : frame.button} ${result ? styles.other : styles.main}`} disabled={busy} onClick={() => void check()}>{busy ? "Checking…" : result ? "Check again" : "Check now"}</button></p>}
  </div>;
}
