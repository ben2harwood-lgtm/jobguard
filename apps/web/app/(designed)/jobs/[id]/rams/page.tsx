import { v2FeatureMode } from "@jobguard/core";
import { notFound } from "next/navigation";
import { RamsScreen } from "./rams-screen";
import "./rams.css";

export const metadata = { title: "RAMS draft" };
export default async function RamsPage({ params }: { params: Promise<{ id: string }> }) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || v2FeatureMode(process.env) === null) notFound();
  // In the V2 pilot this is a real job's safety document: no practice wording on screen or in print.
  return <RamsScreen jobId={(await params).id} pilot={v2FeatureMode(process.env) === "pilot"}/>;
}
