"use client";
import React from "react";
import { RequestEvidence } from "../../approvals/extras/request-evidence";
import { AlsoWaiting, DetailTitle, ListAndDetail, MainLink, NothingWaiting, NotLoaded, PartLoaded, useLoaded, useOpenRow, WrongHome, type Loaded } from "../inbox";
import { loadSurveyorHome } from "./load";
import { openWords, surveyorHeading, surveyorHome, type SurveyorData } from "./model";
import frame from "../office.module.css";
import styles from "../inbox.module.css";

type Need = ReturnType<typeof surveyorHome>["needs"][number];

function Detail({ need }: { need: Need }) {
  const extra = need.extra;
  return <>
    <DetailTitle title={need.description} side={need.kind}/>
    <p className={styles.muted}>Order {need.orderReference}</p>
    {need.kind === "Price" && <p>No price yet.</p>}
    {need.kind === "Check" && <p>Is this really extra?</p>}
    {need.kind === "Duplicate" && <p>Is it the same work twice?</p>}
    {extra && (extra.hasPhoto || extra.residentConfirmed) && <p>{extra.hasPhoto && "Photo attached."} {extra.residentConfirmed && "Resident said yes."}</p>}
    {extra?.requestId != null && <RequestEvidence key={extra.requestId} jobId={extra.jobId} extraId={extra.extraId} requestId={extra.requestId}/>}
    {extra?.note && <><h3 className={styles.label}>Noted on site</h3><p className={styles.value}>“{extra.note}”</p></>}
    {extra?.orderLines?.length ? <><h3 className={styles.label}>Already on the order</h3>
      <ul className={styles.value}>{extra.orderLines.map((line, i) => <li key={i} className={styles.code}>{line.code} × {line.quantity}</li>)}</ul></> : null}
    {need.rateCode && <><h3 className={styles.label}>Claimed</h3>
      <p className={`${styles.value} ${styles.code}`}>{need.rateCode}{extra?.claim?.sorCode === need.rateCode && extra.claim.claimedQuantity ? ` × ${extra.claim.claimedQuantity}` : ""}</p></>}
    {(extra?.orderChangedSincePrice || need.nextAction === "correct_price") && <p className={styles.warning}>The order has changed since this was priced.</p>}
    <MainLink href={`/approvals/extras#extra-${need.extraId}`}>{openWords[need.kind]}</MainLink>
  </>;
}

export function SurveyorHomeView({ loaded, open, onOpen, onRetry }: { loaded: Loaded<SurveyorData> | null; open: string | null; onOpen: (id: string | null) => void; onRetry: () => void }) {
  if (loaded?.status !== "ready") return <NotLoaded loaded={loaded} onRetry={onRetry}/>;
  if (loaded.data.role !== "surveyor") return <WrongHome who="surveyors"/>;

  const { needs, also, complete } = surveyorHome(loaded.data);
  const partial = !complete && <PartLoaded onRetry={onRetry}/>;
  if (needs.length === 0) {
    if (also.length === 0 && complete) return <NothingWaiting/>;
    return <><h1 className={frame.heading}>{complete ? surveyorHeading(0) : "We couldn't check everything."}</h1>{partial}<AlsoWaiting lines={also}/></>;
  }
  return <ListAndDetail open={open} onOpen={onOpen} label="Waiting for you" back={`${needs.length} to do`}
    rows={needs.map(x => ({ id: x.extraId, title: x.orderReference, line: x.description, side: x.kind }))}
    head={<><h1 className={frame.heading}>{surveyorHeading(needs.length)}</h1><p className={frame.under}>Price it, check it, or clear a duplicate.</p></>}
    partial={partial} others={<AlsoWaiting lines={also}/>} detail={id => <Detail need={needs.find(x => x.extraId === id)!}/>}/>;
}

export function SurveyorHome() {
  const { loaded, retry } = useLoaded(loadSurveyorHome);
  const [open, setOpen] = useOpenRow();
  return <SurveyorHomeView loaded={loaded} open={open} onOpen={setOpen} onRetry={retry}/>;
}
