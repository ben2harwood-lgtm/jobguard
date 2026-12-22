import React from "react";
import { ExtrasList } from "./extras-list";

export default async function Page({ searchParams }: { searchParams: Promise<{ q?: string | string[] }> }) {
  const { q } = await searchParams;
  return <ExtrasList q={typeof q === "string" ? q.trim() : ""}/>;
}
