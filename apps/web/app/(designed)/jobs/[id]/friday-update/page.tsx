import { notFound } from "next/navigation";
import { FridayUpdateScreen } from "./screen";
import { fridayUpdateOpen } from "./link";
export const dynamic = "force-dynamic";
export default async function FridayUpdatePage({ params }: { params: Promise<{ id: string }> }) {
  // Rehearsal, or (CW-47) the V2 pilot, where the builder's Send emails the job's saved customer one link.
  if (!fridayUpdateOpen()) notFound();
  return <FridayUpdateScreen jobId={(await params).id}/>;
}
