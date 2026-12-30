import { notFound } from "next/navigation";
import { v2FeatureMode } from "@jobguard/core";
import { InboundMailTray } from "./tray";

export const metadata = { title: "Forwarded merchant mail" };
export const dynamic = "force-dynamic";
// Inbound mail stays off in the pilot (Ben, 18 Dec): the page opens there only to say so, and reads nothing.
export default function InboundMailPage() {
  const mode = v2FeatureMode(process.env);
  if (mode === null) notFound();
  return <InboundMailTray pilot={mode === "pilot"}/>;
}
