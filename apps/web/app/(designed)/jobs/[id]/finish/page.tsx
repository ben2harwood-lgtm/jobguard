import { v2FeatureMode } from "@jobguard/core";
import { DesignedJob } from "../../../jobs-screens";
import { FinishWalk } from "./finish-walk";

export const metadata = { title: "Finish and bill" };

// CW-28: one walk from "the work is done" to the invoice, on the job's Work tab.
export default async function FinishAndBillPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <DesignedJob jobId={id} tab="work"><FinishWalk jobId={id} practice={v2FeatureMode(process.env) !== "pilot"}/></DesignedJob>;
}
