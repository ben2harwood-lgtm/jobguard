import { notFound } from "next/navigation";
import { DesignedPracticeExtra } from "../../practice-job-screens";

export const dynamic = "force-dynamic";
export const metadata = { title: "Add an extra" };

// CW-22, V2 only: step 4 of the guided practice job.
export default function PracticeExtraPage() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") notFound();
  return <DesignedPracticeExtra/>;
}
