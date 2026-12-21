"use client";

import { useEffect, useState } from "react";
import type { Workspace } from "../../(designed)/designed-ui";
import { loadGettingStarted } from "../../(designed)/start/start-screen";
import { Frame, Rows, type Open, type Row } from "./frame";
import styles from "./frame.module.css";

// DB-C7: "Your firm". One card of rows, each opening today's screen. Switching firm has its own card at the bottom.

/** Today's screens that are not switched on everywhere. The server says which are, by asking each page's own gate. */
export type Gated = "/start" | "/prices" | "/customers/import" | "/crew" | "/inbound-mail" | "/accounts";
export type ClosedPages = readonly Gated[];
const CLOSED = "Not switched on for the pilot yet";

/** True once everything "Getting started" reads is done. Until then, or if it can't be read, it stays at the top. */
function useSetupDone(pageSession: string | undefined, closed: boolean) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (closed) return;
    let live = true;
    void loadGettingStarted(pageSession).then(steps => {
      if (live) setDone(steps.every(step => step.state === "done" || (step.state === "missing" && !step.editable)));
    }, () => { if (live) setDone(false); });
    return () => { live = false; };
  }, [pageSession, closed]);
  return done;
}

export function firmRows(closed: ClosedPages, setupDone: boolean, messages: () => void): Row[] {
  const page = (title: string, text: string, href: Gated | "/firm-details"): Row =>
    href !== "/firm-details" && closed.includes(href) ? { id: title, title, text: CLOSED } : { id: title, title, text, href };
  const coming = (title: string): Row => ({ id: title, title, text: "Coming" });
  const start = page("Getting started", "What to set up first.", "/start");
  const rows: Row[] = [
    page("Your prices", "Your own rates fill in the quote.", "/prices"),
    page("Add prices from a list", "Paste or upload the price list you already use.", "/prices"),
    page("Your customers", "Add your customer list in one go.", "/customers/import"),
    page("Your crew", "Who works with you and when.", "/crew"),
    page("Merchant emails", "Supplier emails you forward, matched to jobs.", "/inbound-mail"),
    { id: "Sent messages", title: "Sent messages", text: "What you have sent.", press: messages },
    coming("Reminders"),
    page("Export for your accountant", "Invoices and payments for your accountant.", "/accounts"),
    page("Firm details", "Name, address and VAT on your paperwork.", "/firm-details"),
    coming("Try a practice job"),
    coming("Help"),
  ];
  return setupDone ? [...rows, start] : [start, ...rows];
}

function Firm({ workspace, open, closed }: { workspace: Workspace; open: Open; closed: ClosedPages }) {
  const setupDone = useSetupDone(workspace.session.pageSession, closed.includes("/start"));
  return <>
    <Rows label="Your firm" rows={firmRows(closed, setupDone, open.messages)}/>
    <h2 className={styles.section}>This app</h2>
    <Rows label="Switch firm" rows={[{ title: "Switch firm, sign out", text: "Choose which of your firms you’re working in, or sign out.", press: open.settings }]}/>
  </>;
}

export function NextFirm({ closed = [] }: { closed?: ClosedPages }) {
  return <Frame heading="Your firm" back={{ href: "/next/today", label: "Today" }}>{(workspace, open) => <Firm workspace={workspace} open={open} closed={closed}/>}</Frame>;
}
