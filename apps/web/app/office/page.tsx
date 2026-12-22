import React from "react";
import { redirect } from "next/navigation";
import { demoActor } from "../lib/northside-server";
import { LinkCard } from "./place-screen";
import { homeForRole, homeLinks, type OfficeHome } from "./role-home";
import styles from "./office.module.css";

export const dynamic = "force-dynamic";

/** The role of the signed-in member, through the check the approvals screen already uses. Null when it can't be read. */
async function currentHome(): Promise<{ home: OfficeHome | null } | null> {
  try { return { home: homeForRole((await demoActor()).role) }; } catch { return null; }
}

export default async function Page() {
  const answer = await currentHome();
  // Signed out and forbidden modes are the frame's to say; it never shows this page then. What is left is a failed read.
  if (answer === null) return <>
    <h1 className={styles.heading}>Your work didn&apos;t load.</h1>
    <p className={styles.under}>Nothing has changed or been lost.</p>
    <p><a className={styles.button} href="/office">Try again</a></p>
  </>;
  if (answer.home === "site") redirect("/site/extra");
  if (answer.home === "client") return <>
    <h1 className={styles.heading}>Your approvals come by email.</h1>
    <p className={styles.under}>Open the link in the email to see the extra and answer it.</p>
  </>;
  if (answer.home === null) return <>
    <h1 className={styles.heading}>You don&apos;t have access to this.</h1>
    <p className={styles.under}>Your office admin can change that.</p>
  </>;
  return <>
    <h1 className={styles.heading}>Home</h1>
    <p className={styles.under}>Coming: a home that shows what is waiting on you. For now, use these.</p>
    <LinkCard links={homeLinks[answer.home]}/>
  </>;
}
