import { DesignedJob } from "../../../jobs-screens";
import { fridayUpdateOpen } from "../friday-update/link";
import { CustomerMessages, ConnectedDiary as JobDiary } from "../../../../ui/job-sources";
// F8 mount: card only.
import { SiteAttendanceCard } from "../../../../ui/v2-site-attendance";
import { V2CertificatesPanel } from "../../../../ui/v2-certificates-panel";

export const metadata = { title: "Job records" };
export default async function JobRecordsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const v2 = process.env.JOBGUARD_LOCAL_V2 === "1";
  return <DesignedJob jobId={id} tab="records" fridayUpdate={fridayUpdateOpen()}>{/* V2 mounts before the diary: the G1 link to Snags and the F8 site attendance card. */}{v2 && <><p><a href={`/jobs/${id}/snags`}>Snags</a>{/* V2-G2 mount: one link to Handover. */} · <a href={`/jobs/${id}/handover`}>Handover</a></p><SiteAttendanceCard key={id} jobId={id}/></>}<JobDiary jobId={id} extrasHref={`/jobs/${id}/work#variations-title`}/><CustomerMessages jobId={id}/>{v2 && <V2CertificatesPanel key={`certificates-${id}`} jobId={id}/>}</DesignedJob>;
}
