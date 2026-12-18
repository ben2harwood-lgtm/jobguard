import { notFound } from "next/navigation";
import { DesignedJob } from "../../../jobs-screens";
import { Walk } from "./walk";
import { v2FeatureMode } from "@jobguard/core";

export const metadata = { title: "Walk the job" };
export default async function WalkPage({ params }: { params: Promise<{ id: string }> }) {
  // CW-46: rehearsal and the V2 pilot.
  if (v2FeatureMode(process.env) === null) notFound();
  const { id } = await params;
  return <DesignedJob jobId={id} tab="work"><Walk key={id} jobId={id} pilot={v2FeatureMode(process.env) === "pilot"}/></DesignedJob>;
}
