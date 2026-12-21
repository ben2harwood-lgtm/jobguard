import { NextJob } from "../../job-screen";

export const metadata = { title: "Job" };
export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const local = process.env.JOBGUARD_LOCAL_V2 === "1";
  return <NextJob jobId={(await params).id} planned={local} pagesOn={local && process.env.JOBGUARD_ENV === "synthetic_demo"}/>;
}
