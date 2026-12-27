import { v2FeatureMode } from "@jobguard/core";
import { notFound } from "next/navigation";
import { DesignedPracticeJob } from "../practice-job-screens";

export const dynamic = "force-dynamic";
export const metadata = { title: "Try it with a practice job" };

// CW-22, V2 only: the practice job is marked by V2's migration 2345, which main does not have.
export default function PracticeJobPage() {
  // Not offered in the pilot for now (see today/page.tsx).
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || v2FeatureMode(process.env) === "pilot") notFound();
  return <DesignedPracticeJob/>;
}
