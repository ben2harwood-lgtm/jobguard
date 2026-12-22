"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { siteMyExtrasV1, siteOrderCheckV1, siteSupervisorQueryV1, siteSupervisorQueriesV1, sorSiteExtraSubmittedV2, siteExtraLoggedV4, siteExtraContentSha256V1, type CloseoutAnswer, type SiteOrderCheck } from "@jobguard/core";
import { LocalDictation, localDictationNotice } from "../../ui/local-dictation";
import { ExtraProceed } from "./extra-proceed";
import { SiteVisit } from "./site-visit";
import { ScheduleSearch } from "./schedule-search";
import { NorthsidePractice } from "../../northside/northside-practice";
import { pounds } from "../../lib/pounds";
import styles from "../../northside/northside.module.css";
import phone from "./phone.module.css";

type Job = { jobId: string; reference: string; openVisitId: string | null; lastCompletedVisit?: { visitId: string; closeoutAnswer: CloseoutAnswer } | null };
type Photo = { photoEvidenceId: string; photoSha256: string; shownContentSha256: string };
type Extra = { extraId: string; jobId: string; orderReference: string; description: string; state: string; hasPhoto: boolean; residentConfirmed: boolean; quotedPence: number | null; outcome: string | null };
const workLabels = { not_started: "Not started", under_way: "Under way", finished: "Finished" } as const;
const labels: Record<string, string> = { logged: "Logged - waiting for a price and approval", awaiting_approval: "Waiting for approval", approved: "Approved", rejected: "Not approved" };

/** C4c: the Northside demo keeps its own photo route; any other company's session uses the contractor site-photo route. */
/** C4c: the Northside photo route needs a Northside run, so only an extras read with run settings uses it. */
export function sitePhotoUsesNorthside(extras: { settings?: unknown }): boolean {
  return extras.settings !== null && extras.settings !== undefined;
}
export function sitePhotoRequest(northside: boolean, words: { jobId: string; description: string; note: string }): { url: string; body: string } {
  return northside ? { url: "/api/northside/photo", body: JSON.stringify({ version: "northside-command.v1", ...words }) }
    : { url: `/api/contractor/jobs/${encodeURIComponent(words.jobId)}/site-photo`, body: JSON.stringify({ version: "site-photo-request.v1", ...words }) };
}
/** C4d: the signed-in member's own extras from `/api/contractor/site/extras`; unlisted (not an error) when that read is refused. */
export async function myExtras(): Promise<{ listed: boolean; extras: Extra[]; canRecordProceed: boolean }> {
  const response = await fetch("/api/contractor/site/extras", { cache: "no-store" });
  if (!response.ok) return { listed: false, extras: [], canRecordProceed: false };
  const body = siteMyExtrasV1.parse(await response.json());
  return { listed: true, extras: body.extras, canRecordProceed: body.canRecordProceed };
}
const noSignal = "No signal. Keep this page open and try again.";
const words = (cause: unknown) => cause instanceof TypeError ? noSignal : (cause as Error).message;

/** The operative's extra form: description, practice photo, the resident's confirmation, then log. Mobile first, plain, labelled. */
export function SiteExtra() {
  const [jobs, setJobs] = useState<Job[] | null>(null), [extras, setExtras] = useState<Extra[]>([]), [error, setError] = useState(""), [done, setDone] = useState(""), [busy, setBusy] = useState(false);
  const [jobId, setJobId] = useState(""), [description, setDescription] = useState(""), [note, setNote] = useState(""), [photo, setPhoto] = useState<Photo | null>(null), [confirmed, setConfirmed] = useState(false);
  const commandId = useRef(crypto.randomUUID());
  const attempt = useRef<string | null>(null), pending = useRef(false);
  const [sorCode, setSorCode] = useState(""), [quantity, setQuantity] = useState("1"), [visitId, setVisitId] = useState<string | null>(null);
  const [check, setCheck] = useState<SiteOrderCheck["orderCheck"] | null>(null);
  const [operative, setOperative] = useState(false), [northside, setNorthside] = useState(true), [listed, setListed] = useState(true);
  const [supervisor, setSupervisor] = useState(false), [queries, setQueries] = useState<Array<ReturnType<typeof siteSupervisorQueryV1.parse>>>([]), [queryReadError, setQueryReadError] = useState("");
  const [workStatus, setWorkStatus] = useState<"" | keyof typeof workLabels>("");
  const [waitForYes, setWaitForYes] = useState(false), [sent, setSent] = useState(false);
  const [workStatements, setWorkStatements] = useState<NonNullable<ReturnType<typeof siteSupervisorQueriesV1.parse>["workStatuses"]>>([]);
  useEffect(() => {
    setCheck(null);
    if (!jobId || !sorCode || !quantity) return;
    const controller = new AbortController();
    void fetch(`/api/contractor/jobs/${jobId}/order-check?sorCode=${encodeURIComponent(sorCode)}&quantity=${encodeURIComponent(quantity)}`, { cache: "no-store", signal: controller.signal }).then(async r => {
      if (!r.ok) throw new Error("Order check refused");
      const result = siteOrderCheckV1.parse(await r.json());
      if (result.jobId !== jobId) throw new Error("Job mismatch");
      if (!controller.signal.aborted) setCheck(result.orderCheck);
    }).catch(() => { if (!controller.signal.aborted) setError("Order check unavailable. Do not submit until checked."); });
    return () => controller.abort();
  }, [jobId, sorCode, quantity]);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "failed">("loading");
  const load = useCallback(async () => {
    setLoadState("loading"); setError("");
    try {
      const [j, e] = await Promise.all([fetch("/api/contractor/site/jobs", { cache: "no-store" }), fetch("/api/northside/extras", { cache: "no-store" })]);
      if (j.status === 401) throw new Error("Sign in to the practice first (open the practice hub).");
      // C4c: a member of a company other than the Northside demo has site jobs; the extras read answers 401 (no
      // practice demo actor) or 200 with settings null (no Northside run). Only a Northside run uses its photo route.
      const listed = e.status !== 401;
      if (!j.ok || (listed && !e.ok)) throw new Error(`Jobs and extras could not load (jobs: ${j.status}; extras: ${e.status}).`);
      const jobsBody = await j.json(), extrasBody = listed ? await e.json() : { role: null, extras: [], settings: null };
      setNorthside(sitePhotoUsesNorthside(extrasBody));
      if (!Array.isArray(jobsBody.jobs) || !Array.isArray(extrasBody.extras)) throw new Error("Jobs and extras returned an unreadable response.");
      // C4d: a member the Northside extras read does not know (401: a company with real sign-in, a code-signed operative)
      // gets their own extras from the contractor site list instead of "not listed here yet".
      // Its role comes from that list too, so an operative keeps proceed history and "record proceeding" (#1501 Codex P2).
      const mine = listed ? { listed, extras: extrasBody.extras as Extra[], canRecordProceed: false } : await myExtras();
      setListed(mine.listed); extrasBody.extras = mine.extras;
      setSupervisor(extrasBody.role === "supervisor"); setOperative(listed ? extrasBody.role === "operative" : mine.canRecordProceed);
      setJobs(jobsBody.jobs.map((x: Job) => ({ jobId: x.jobId, reference: x.reference, openVisitId: x.openVisitId, lastCompletedVisit: x.lastCompletedVisit ?? null }))); setExtras(extrasBody.extras); setLoadState("ready");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Jobs and extras could not load."); setLoadState("failed");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // The words box grows with what they say. Browsers with `field-sizing` do this themselves.
  useEffect(() => {
    const box = typeof document === "undefined" ? null : document.getElementById("description");
    if (!box || CSS.supports("field-sizing", "content")) return;
    box.style.height = "auto"; box.style.height = `${box.scrollHeight + 2}px`;
  }, [description]);
  useEffect(() => { if (jobs && jobs.length && !jobId) { setJobId(jobs[0]!.jobId); setVisitId(jobs[0]!.openVisitId); } }, [jobs, jobId]);
  useEffect(() => {
    setQueries([]); setWorkStatements([]); setQueryReadError("");
    if (!supervisor || !jobId) return;
    const controller = new AbortController();
    void fetch(`/api/contractor/jobs/${jobId}/supervisor-queries`, { cache: "no-store", signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error("Supervisor questions are unavailable.");
      const body = siteSupervisorQueriesV1.parse(await response.json());
      if (body.jobId !== jobId) throw new Error("Job response mismatch.");
      if (!controller.signal.aborted) { setQueries(body.queries); setWorkStatements(body.workStatuses ?? []); }
    }).catch(() => { if (!controller.signal.aborted) setQueryReadError("Supervisor questions are unavailable."); });
    return () => controller.abort();
  }, [supervisor, jobId]);
  // A rate item is picked lower down the page; take the person back up to the quantity it asks for.
  useEffect(() => { if (sorCode) document.getElementById("quantity")?.focus(); }, [sorCode]);
  const queryAttempt = useRef<string | null>(null);
  const locked = photo !== null || busy || queryAttempt.current !== null;
  function chooseJob(id: string) { setWorkStatus(""); setJobId(id); setSorCode(""); setCheck(null); setVisitId(jobs?.find(j => j.jobId === id)?.openVisitId ?? null); }
  async function attach() {
    setBusy(true); setError("");
    try {
      const words = { jobId, description: sorCode ? description : "Generated practice photo", note: sorCode ? note : "Attach a generated practice photo" };
      const request = sitePhotoRequest(northside, words);
      const r = await fetch(request.url, { method: "POST", headers: { "content-type": "application/json" }, body: request.body });
      const body = await r.json(); if (!r.ok) throw new Error(`The practice photo could not be attached (${body.code}).`);
      // Free-text words stay on this device until Log extra. Bind the reviewed
      // field values to the returned photo hash; the log verifies it server-side.
      setPhoto(sorCode ? body : { ...body, shownContentSha256: siteExtraContentSha256V1({ jobId, description, note, photoSha256: body.photoSha256 }) });
    } catch (e) { setError(words(e)); } finally { setBusy(false); }
  }
  async function log() {
    if (!photo || !confirmed || !workStatus || pending.current || (sorCode && (!workStatus || !check || check.outcome === "already_on_order"))) return; pending.current = true; setBusy(true); setError(""); setDone(""); setWaitForYes(false); setSent(false);
    try {
      attempt.current ??= JSON.stringify(sorCode ? { version: "log-sor-site-extra.v2", workStatus, commandId: commandId.current, sorCode, quantity, description, note, photoEvidenceId: photo.photoEvidenceId, residentConfirmation: { shownContentSha256: photo.shownContentSha256 }, ...(visitId ? { siteVisitId: visitId } : {}) } : { version: "log-site-extra.v4", workStatus, commandId: commandId.current, description, note, photoEvidenceId: photo.photoEvidenceId, residentConfirmation: { shownContentSha256: photo.shownContentSha256 } });
      const r = await fetch(`/api/contractor/jobs/${jobId}/site-extras${sorCode ? "/sor" : ""}`, { method: "POST", headers: { "content-type": "application/json" }, body: attempt.current });
      const body = await r.json(); if (!r.ok) throw new Error(`The extra was not logged (${body.code}).`);
      const result = sorCode ? sorSiteExtraSubmittedV2.parse(body) : siteExtraLoggedV4.parse(body);
      if (result.jobId !== jobId) throw new Error("Job response mismatch.");
      setWaitForYes(workStatus === "not_started"); setSent(true);
      attempt.current = null; setWorkStatus(""); setSorCode(""); setCheck(null); setQuantity("1");
      setDone(sorCode ? "Extra logged and priced by the server, and submitted for approval." : "Extra logged. It is waiting for a price and approval."); setPhoto(null); setConfirmed(false); setDescription(""); setNote(""); commandId.current = crypto.randomUUID(); await load();
    } catch (e) { setError(words(e)); } finally { pending.current = false; setBusy(false); }
  }
  async function askSupervisor() {
    if (!check || check.outcome !== "already_on_order" || !check.orderRevisionId || !check.orderLineScopeItemId || pending.current) return;
    pending.current = true; setBusy(true); setError(""); setDone("");
    try {
      queryAttempt.current ??= JSON.stringify({ version: "record-site-supervisor-query.v1", commandId: commandId.current, orderLineScopeItemId: check.orderLineScopeItemId, sorCode, quantity, expectedOrderRevisionId: check.orderRevisionId });
      const r = await fetch(`/api/contractor/jobs/${jobId}/supervisor-queries`, { method: "POST", headers: { "content-type": "application/json" }, body: queryAttempt.current });
      const body = await r.json(); if (!r.ok) throw new Error(`Supervisor question could not be confirmed (${body.code}). Retry the same question.`);
      const answer = siteSupervisorQueryV1.parse(body);
      if (answer.jobId !== jobId) throw new Error("Job response mismatch.");
      queryAttempt.current = null; commandId.current = crypto.randomUUID(); setSorCode(""); setCheck(null); setQuantity("1");
      setDone("Question recorded for your supervisor. No extra was created.");
    } catch (cause) { setError((cause as Error).message); } finally { pending.current = false; setBusy(false); }
  }
  // Said under the button (and on the photo row) while it is off, so nobody has to guess what's left to do.
  const beforePhoto = !jobId ? "Choose the job." : !description.trim() ? "Say what they asked for." : !workStatus ? "Say if you've started it." : !note.trim() ? "Add a note for the office."
    : sorCode && (!check || check.outcome === "already_on_order") ? "Check the schedule item first." : "";
  const missing = beforePhoto || (!photo ? "Add a photo to log it." : !confirmed ? "Ask the resident, then tick their yes." : "");
  const reference = jobs?.find(job => job.jobId === jobId)?.reference;
  const form = loadState === "ready" && !!jobs?.length;
  const orderAnswer = !sorCode ? "Only if you know the item" : !check ? "Checking order…" : check.outcome === "already_on_order" ? "Already on the order" : check.outcome === "new" ? "New extra" : `${check.extraQuantity} ${check.unit} more than ordered`;
  return <main className={`${styles.page} ${phone.capture}`} data-site-extra-state={loadState}>
    <Link className={phone.back} href="/office/phone" prefetch={false}>‹ {reference ?? "Your jobs"}</Link>
    {sent && <div className={`${phone.sent}${waitForYes ? ` ${phone.hold}` : ""}`}>
      {waitForYes ? <h1 className={phone.wait}><span>Don’t start yet.</span> <span>Wait for a yes.</span></h1> : <><span aria-hidden="true">✓</span><h1>Sent.</h1></>}
      <p role="status" data-testid="extra-logged">{done}</p>
      <button type="button" className={phone.primary} onClick={() => { setSent(false); setDone(""); }}>Log another</button>
      <Link href="/office/phone" prefetch={false}>Done</Link></div>}
    <div hidden={sent}>
    <h1>What extra did they ask for?</h1>
    <p className={phone.quiet}>Practice. The photo is a made-up picture and nothing is sent.</p>
    {error && !form && <p role="alert" className={phone.problem}>{error}</p>}
    {done && !sent && <p role="status" className={styles.ok} data-testid="extra-logged">{done}</p>}
    {loadState === "loading" ? <p role="status">Loading…</p> : loadState === "failed" ? <button onClick={() => void load()}>Reload jobs and extras</button> : jobs?.length === 0 ? <p>No jobs are assigned to you.</p> : <>
      {(jobs?.length ?? 0) > 1 && <section><label htmlFor="job">Which job?</label><select id="job" aria-label="Job" value={jobId} disabled={locked} onChange={e => chooseJob(e.target.value)}>{jobs?.map(j => <option key={j.jobId} value={j.jobId}>{j.reference}</option>)}</select></section>}
      {jobs?.length === 1 && <div className={phone.hidden}><select id="job" aria-label="Job" value={jobId} disabled={locked} onChange={e => chooseJob(e.target.value)}>{jobs.map(j => <option key={j.jobId} value={j.jobId}>{j.reference}</option>)}</select></div>}
      <section className={phone.words}><label className={phone.hidden} htmlFor="description">What extra did they ask for?</label><textarea id="description" rows={2} value={description} disabled={locked} maxLength={500} onChange={e => setDescription(e.target.value)} />
        {!sorCode && !locked && <div className={phone.say}><LocalDictation compact onUse={text => setDescription(text.slice(0, 500))} /></div>}</section>
      <section><fieldset disabled={locked}><legend>Have you started it?</legend><div className={phone.three}>{(Object.keys(workLabels) as Array<keyof typeof workLabels>).map(value => <button key={value} type="button" aria-pressed={workStatus === value} onClick={() => setWorkStatus(value)}>{workLabels[value]}</button>)}</div></fieldset>
        {(workStatus === "under_way" || workStatus === "finished") && <p className={phone.warn}>It still needs a yes. A later yes doesn’t change that it was started early.</p>}</section>
      <section><label htmlFor="note">Note for the office</label><textarea id="note" rows={2} value={note} disabled={locked} maxLength={5000} onChange={e => setNote(e.target.value)} /></section>
      <section><h2>Find it in the schedule</h2><p className={phone.quiet}>{orderAnswer}</p>
        {form && <ScheduleSearch key={jobId} jobId={jobId} locked={locked} onSelect={item => { if (item.code !== sorCode || quantity !== "1") setCheck(null); setSorCode(item.code); setDescription(item.description); setNote(item.description); setQuantity("1"); }} />}
        {sorCode && <><p>Schedule item: {sorCode}</p><label htmlFor="quantity">Total quantity</label><input className={styles.quantity} id="quantity" inputMode="decimal" value={quantity} disabled={locked} onChange={e => { setQuantity(e.target.value); setCheck(null); }} />
          <p role="status">{!check ? "Checking order…" : check.outcome === "already_on_order" ? "Already on the order. Record a question for your supervisor; this is not an extra." : check.outcome === "new" ? "New extra" : `${check.extraQuantity} ${check.unit} more than ordered`}</p>{check?.outcome === "already_on_order" && <div className={styles.actions}><button disabled={busy || !check.orderRevisionId} onClick={() => void askSupervisor()}>Ask supervisor</button></div>}</>}
      </section>
      <section>{!photo ? <div className={phone.photo}><button disabled={busy || !!beforePhoto} data-photo-route={northside ? "northside" : "contractor"} onClick={() => void attach()}>Add a photo</button>{beforePhoto && <p className={phone.quiet}>{beforePhoto}</p>}</div>
        : <p className={phone.done} data-testid="photo-attached">✓ 1 photo added</p>}</section>
      <section><label className={phone.yes}><input type="checkbox" checked={confirmed} disabled={!photo || busy || attempt.current !== null} onChange={e => setConfirmed(e.target.checked)} /><span>The resident has seen this and said yes<small>Show them the words and the photo, then tap. We don’t check who they are.</small></span></label></section>
    </>}
    {form && <SiteVisit key={jobId} jobId={jobId} openVisitId={jobs?.find(job => job.jobId === jobId)?.openVisitId ?? null} lastCompletedVisit={jobs?.find(job => job.jobId === jobId)?.lastCompletedVisit ?? null} locked={locked} onVisitChange={setVisitId} />}
    <section className={styles.card} aria-label="My extras"><details><summary><h2>My extras</h2></summary>
      {loadState !== "ready" ? <p>{loadState === "loading" ? "Loading extras…" : "Extras are unavailable."}</p> : !listed ? <p data-testid="my-extras-elsewhere">Your logged extras are not listed on this screen yet.</p> : extras.length === 0 ? <p>None yet.</p> : <ul>{extras.map(x => <li key={x.extraId} data-testid="my-extra"><strong>{x.orderReference}</strong>: {x.description} <span className={styles.pill} data-testid="my-extra-state">{x.outcome ? labels[x.outcome] ?? x.outcome : labels[x.state] ?? x.state}</span>{!operative && x.quotedPence !== null && <> · price {pounds(x.quotedPence)}</>}{x.hasPhoto && " · photo"}{x.residentConfirmed && " · resident confirmed"}{supervisor && workStatements.filter(statement => statement.extraId === x.extraId).map(statement => <p key={statement.extraId}>Operative statement: {workLabels[statement.workStatus]} · operative {statement.operativeMembershipId} · recorded {statement.recordedAt}. Work timing and any preapproval breach remain separate; later approval does not erase a breach.</p>)}{(operative || supervisor) && <ExtraProceed jobId={x.jobId} extraId={x.extraId} canRecord={operative} />}</li>)}</ul>}
    </details></section>
    {supervisor && <section className={styles.card} aria-label="Supervisor questions"><h2>Questions on this job</h2>
      <p>These are within the order. No extra or price was created. Resolving questions is not available yet.</p>
      {queryReadError ? <p role="alert">{queryReadError}</p> : queries.length === 0 ? <p>No questions to show.</p> : <ul>{queries.map(query => <li key={query.queryId} data-testid="supervisor-query"><strong>{query.sorCode}</strong>: claimed quantity {query.quantity} · order line {query.orderLineScopeItemId} · operative {query.operativeMembershipId} · recorded {query.recordedAt}</li>)}</ul>}
    </section>}
    {form && <section><details className={phone.records}><summary><h2>What this records</h2></summary>
      <p>{localDictationNotice}</p>
      <p>Work timing and any preapproval breach are not determined by this statement. Later approval does not erase a breach.</p>
      <p data-testid="proceed-comparison">Proceed limit comparison: {sorCode ? check?.proceedComparison === "within" ? "within the limit" : check?.proceedComparison === "above" ? "above the limit" : "unavailable" : "above the limit (unpriced)"}. This is a comparison and does not grant permission to proceed.</p>
      {photo && <p>Content hash: <code>{photo.shownContentSha256}</code></p>}
    </details></section>}
    <NorthsidePractice />
    </div>
    {form && !sent && <div className={phone.foot}>
      {error && <p role="alert" className={phone.problem}>{error}</p>}
      <button className={phone.primary} disabled={busy || !photo || !confirmed || !workStatus} onClick={() => void log()}>Log this extra</button>
      <p className={phone.quiet}>{missing || (operative ? "No prices to work out. The office does that part." : "")}</p>
    </div>}
  </main>;
}
