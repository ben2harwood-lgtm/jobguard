import { notFound } from "next/navigation";
import { FridayUpdateScreen } from "./screen";
import { fridayUpdateOpen } from "./link";
export const dynamic = "force-dynamic";
export default async function FridayUpdatePage({ params }: { params: Promise<{ id: string }> }) {
  if (!fridayUpdateOpen()) notFound();
  return <FridayUpdateScreen jobId={(await params).id}/>;
}
