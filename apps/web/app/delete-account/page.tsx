import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DeleteAccount } from "./delete-account";

export const metadata: Metadata = { title: "Delete your account" };
export const dynamic = "force-dynamic";
// Public on purpose: both app stores need a web address where someone without the app can ask for this.
export default function DeleteAccountPage() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") notFound();
  return <DeleteAccount/>;
}
