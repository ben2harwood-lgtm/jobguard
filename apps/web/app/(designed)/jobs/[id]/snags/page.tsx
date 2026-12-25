import { v2FeatureMode } from "@jobguard/core";
import { notFound } from "next/navigation";
import { DesignedJob } from "../../../jobs-screens";
import { SnagRegisterScreen } from "../../../../ui/v2-snag-register";

export const metadata = { title: "Snags" };
// V2-G1: Job › Records › Snags. Local V2 practice only.
export default async function JobSnagsPage({ params }: { params: Promise<{ id: string }> }) {
  if (v2FeatureMode(process.env) === null) notFound();
  const { id } = await params;
  return <DesignedJob jobId={id} tab="records"><SnagRegisterScreen jobId={id} practicePhotos={v2FeatureMode(process.env) === "rehearsal"}/></DesignedJob>;
}
