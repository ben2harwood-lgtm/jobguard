import React from "react";
import type { Metadata } from "next";
import { OfficeWorkOrder } from "./screen";

export const metadata: Metadata = { title: "Work order" };

export default async function Page({ params }: { params: Promise<{ workOrderId: string }> }) {
  const { workOrderId } = await params;
  return <OfficeWorkOrder key={workOrderId} workOrderId={workOrderId}/>;
}
