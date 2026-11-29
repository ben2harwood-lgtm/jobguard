import { DesignedReview } from "./focused-review";

export const metadata = { title: "JobGuard · Check your quote" };
// V2-SQ-N: the itemised quote on its own, straight after "Check and edit my draft".
export default async function JobReviewPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <DesignedReview jobId={id}/>;
}
