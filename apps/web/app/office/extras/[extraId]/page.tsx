import { notFound } from "next/navigation";
import React from "react";
import { ExtraRecord } from "./record";

export default async function Page({ params, searchParams }: { params: Promise<{ extraId: string }>; searchParams: Promise<{ job?: string | string[] }> }) {
  const [{ extraId }, { job }] = await Promise.all([params, searchParams]);
  if (typeof job !== "string" || !job) notFound();
  return <ExtraRecord key={`${job}/${extraId}`} job={job} extra={extraId}/>;
}
