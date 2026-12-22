import { notFound } from "next/navigation";
import { v2FeatureMode } from "@jobguard/core";
import { FridayUpdateScreen } from "./screen";
export const dynamic = "force-dynamic";
export default async function FridayUpdatePage({ params }: { params: Promise<{ id: string }> }) {
  // Rehearsal, or (CW-47) the V2 pilot, where the builder's Send emails the job's saved customer one link.
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || v2FeatureMode(process.env) === null) notFound();
  return <FridayUpdateScreen jobId={(await params).id}/>;
}
