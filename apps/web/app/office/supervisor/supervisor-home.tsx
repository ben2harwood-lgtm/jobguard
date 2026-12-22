"use client";
import React from "react";
import { RequestEvidence } from "../../approvals/extras/request-evidence";
import { pounds } from "../../lib/pounds";
import { AlsoWaiting, DetailTitle, ListAndDetail, MainLink, NothingWaiting, NotLoaded, PartLoaded, useLoaded, useOpenRow, WrongHome, type Loaded } from "../inbox";
import { loadSupervisorHome } from "./load";
import { supervisorHeading, supervisorHome, supervisorRoles, type HomeData, type Waiting } from "./model";
import frame from "../office.module.css";
import styles from "../inbox.module.css";

function Detail({ extra }: { extra: Waiting }) {
  return <>
    <DetailTitle title={extra.description} side={extra.pence !== null ? pounds(extra.pence) : null}/>
    <p className={styles.muted}>Order {extra.orderReference}</p>
    {(extra.hasPhoto || extra.residentConfirmed) && <p>{extra.hasPhoto && "Photo attached."} {extra.residentConfirmed && "Resident said yes."}</p>}
    {extra.requestId !== null && <RequestEvidence key={extra.requestId} jobId={extra.jobId} extraId={extra.extraId} requestId={extra.requestId}/>}
    {extra.note && <><h3 className={styles.label}>Noted on site</h3><p className={styles.value}>“{extra.note}”</p></>}
    {extra.orderLines?.length ? <><h3 className={styles.label}>Already on the order</h3>
      <ul className={styles.value}>{extra.orderLines.map((line, i) => <li key={i} className={styles.code}>{line.code} × {line.quantity}</li>)}</ul></> : null}
    {extra.claim?.sorCode && <><h3 className={styles.label}>Claimed</h3>
      <p className={`${styles.value} ${styles.code}`}>{extra.claim.sorCode}{extra.claim.claimedQuantity ? ` × ${extra.claim.claimedQuantity}` : ""}</p></>}
    {extra.orderChangedSincePrice && <p className={styles.warning}>The order has changed since this was priced. Check it before you decide.</p>}
    {extra.overdue && <p className={styles.warning}>{extra.escalated ? "Late. The backup can decide too." : "Late."}</p>}
    <MainLink href={`/approvals/extras#extra-${extra.extraId}`}>Open to approve or reject</MainLink>
  </>;
}

export function SupervisorHomeView({ loaded, open, onOpen, onRetry }: { loaded: Loaded<HomeData> | null; open: string | null; onOpen: (id: string | null) => void; onRetry: () => void }) {
  if (loaded?.status !== "ready") return <NotLoaded loaded={loaded} onRetry={onRetry}/>;
  if (!supervisorRoles.includes(loaded.data.role)) return <WrongHome who="supervisors"/>;

  const { waiting, total, also, complete } = supervisorHome(loaded.data);
  const partial = !complete && <PartLoaded onRetry={onRetry}/>;
  if (waiting.length === 0) {
    if (also.length === 0 && complete) return <NothingWaiting/>;
    return <><h1 className={frame.heading}>{complete ? supervisorHeading(0) : "We couldn't check everything."}</h1>{partial}<AlsoWaiting lines={also}/></>;
  }
  return <ListAndDetail open={open} onOpen={onOpen} label="Waiting for your decision" back={`${waiting.length} to decide`}
    rows={waiting.map(x => ({ id: x.extraId, title: x.orderReference, line: x.description, side: x.pence !== null ? pounds(x.pence) : null }))}
    head={<>
      <h1 className={frame.heading}>{supervisorHeading(waiting.length)}</h1>
      {waiting.length > 1 && total !== null && <p className={frame.under}>Worth {pounds(total)} together.</p>}
    </>}
    partial={partial} others={<AlsoWaiting lines={also}/>} detail={id => <Detail extra={waiting.find(x => x.extraId === id)!}/>}/>;
}

export function SupervisorHome() {
  const { loaded, retry } = useLoaded(loadSupervisorHome);
  const [open, setOpen] = useOpenRow();
  return <SupervisorHomeView loaded={loaded} open={open} onOpen={setOpen} onRetry={retry}/>;
}
