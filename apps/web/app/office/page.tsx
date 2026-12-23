import React from "react";
import { redirect } from "next/navigation";
import { currentHome } from "./current-home";
import { FinanceHome } from "./finance-home";
import { LinkCard } from "./place-screen";
import { homeLinks } from "./role-home";
import styles from "./office.module.css";

export const dynamic = "force-dynamic";

export default async function Page() {
  const answer = await currentHome();
  // Signed out and forbidden modes are the frame's to say; it never shows this page then. What is left is a failed read.
  if (answer === null) return <>
    <h1 className={styles.heading}>Your work didn&apos;t load.</h1>
    <p className={styles.under}>Nothing has changed or been lost.</p>
    <p><a className={styles.button} href="/office">Try again</a></p>
  </>;
  if (answer.home === "site") redirect("/office/phone");
  if (answer.home === "supervisor") redirect("/office/supervisor");
  if (answer.home === "surveyor") redirect("/office/surveyor");
  if (answer.home === "client") return <>
    <h1 className={styles.heading}>Your approvals come by email.</h1>
    <p className={styles.under}>Open the link in the email to see the extra and answer it.</p>
  </>;
  if (answer.home === null) return <>
    <h1 className={styles.heading}>You don&apos;t have access to this.</h1>
    <p className={styles.under}>Your office admin can change that.</p>
  </>;
  if (answer.home === "finance") return <FinanceHome/>;
  return <>
    <h1 className={styles.heading}>Home</h1>
    <p className={styles.under}>Coming: a home that shows what is waiting on you. For now, use these.</p>
    <LinkCard links={homeLinks[answer.home]}/>
  </>;
}
