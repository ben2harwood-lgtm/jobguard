import React from "react";
import { Completion } from "./screen";
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Completion key={id} jobId={id}/>;
}
