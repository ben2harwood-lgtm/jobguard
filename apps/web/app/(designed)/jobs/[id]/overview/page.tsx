import { fridayUpdateOpen } from "../friday-update/link";
import { DesignedJob } from "../../../jobs-screens";

export const metadata = { title: "Job overview" };
export default async function JobOverviewPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <DesignedJob jobId={id} tab="overview" fridayUpdate={fridayUpdateOpen()}/>;
}
