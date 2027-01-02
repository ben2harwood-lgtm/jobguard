export const dynamic = "force-dynamic";
export const metadata = { referrer: "no-referrer", robots: { index: false, follow: false } } as const;
import { notFound } from "next/navigation";
import { v2FeatureMode } from "@jobguard/core";
import PilotCustomerFriday from "./pilot-friday";
// CW-47 Friday update send: only the V2 pilot has this page; the customer arrives from the update link.
export default function Page() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || v2FeatureMode(process.env) !== "pilot") notFound();
  return <PilotCustomerFriday/>;
}
