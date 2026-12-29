import { notFound } from "next/navigation";
import { v2FeatureMode } from "@jobguard/core";
import { DesignedJob } from "../../../jobs-screens";
import { HandoverScreen } from "../../../../ui/v2-handover";

export const metadata = { title: "Handover" };
// V2-G2: Job › Records › Handover. Local V2 rehearsal and (HO-SEND) the pilot.
export default async function JobHandoverPage({ params }: { params: Promise<{ id: string }> }) {
  // Rehearsal, or (HO-SEND) the V2 pilot.
  if (v2FeatureMode(process.env) === null) notFound();
  const { id } = await params;
  return <DesignedJob jobId={id} tab="records"><HandoverScreen jobId={id}/></DesignedJob>;
}
