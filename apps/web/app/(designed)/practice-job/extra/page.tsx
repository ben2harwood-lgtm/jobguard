import { v2FeatureMode } from "@jobguard/core";
import { notFound } from "next/navigation";
import { DesignedPracticeExtra } from "../../practice-job-screens";

export const dynamic = "force-dynamic";
export const metadata = { title: "Add an extra" };

// CW-22, V2 only: step 4 of the guided practice job.
export default function PracticeExtraPage() {
  // Not offered in the pilot for now (see today/page.tsx).
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || v2FeatureMode(process.env) === "pilot") notFound();
  return <DesignedPracticeExtra/>;
}
