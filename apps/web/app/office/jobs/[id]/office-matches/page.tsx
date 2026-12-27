import React from "react";
import { OfficeMatches } from "./screen";
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <OfficeMatches key={id} jobId={id}/>;
}
