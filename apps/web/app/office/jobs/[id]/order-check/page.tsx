import React from "react";
import { OrderCheck } from "./screen";
export default async function Page({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ extraId?: string; requestId?: string }> }) {
  const { id } = await params, { extraId = "", requestId = "" } = await searchParams;
  return <OrderCheck key={`${id}/${extraId}/${requestId}`} jobId={id} extraId={extraId} requestId={requestId}/>;
}
