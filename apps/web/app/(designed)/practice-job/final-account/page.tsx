import { notFound } from "next/navigation";
import { DesignedPracticeFinalAccount } from "../../practice-job-screens";

export const dynamic = "force-dynamic";
export const metadata = { title: "Your final account" };

// CW-22 step 5, V2 only: the practice job's final account, read-only.
export default function PracticeFinalAccountPage() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") notFound();
  return <DesignedPracticeFinalAccount/>;
}
