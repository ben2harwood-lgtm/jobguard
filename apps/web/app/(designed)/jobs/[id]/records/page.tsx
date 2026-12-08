import { DesignedJob } from "../../../jobs-screens";
import { CustomerMessages, JobDiary } from "../../../../ui/job-sources";
// F8 mount: card only.
import { SiteAttendanceCard } from "../../../../ui/v2-site-attendance";
import { V2CertificatesPanel } from "../../../../ui/v2-certificates-panel";

export const metadata = { title: "JobGuard · Job records" };
export default async function JobRecordsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const v2 = process.env.JOBGUARD_LOCAL_V2 === "1";
  return <DesignedJob jobId={id} tab="records">{v2 && <SiteAttendanceCard key={id} jobId={id}/>}<JobDiary jobId={id} extrasHref={`/jobs/${id}/work#variations-title`}/><CustomerMessages jobId={id}/>{v2 && <V2CertificatesPanel key={`certificates-${id}`} jobId={id}/>}</DesignedJob>;
}
