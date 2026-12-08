import { notFound } from "next/navigation";
import { DesignedJob } from "../../../jobs-screens";
import { ChangeDrafts } from "./view";

export const dynamic = "force-dynamic";
export const metadata = { title: "JobGuard · Change a quantity" };
// V2-F3: change a quantity on the accepted quote; pending changes stay apart until the customer agrees.
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || process.env.JOBGUARD_ENV !== "synthetic_demo") notFound();
  const { id } = await params;
  return <DesignedJob jobId={id} tab="work"><ChangeDrafts key={id} jobId={id}/></DesignedJob>;
}
