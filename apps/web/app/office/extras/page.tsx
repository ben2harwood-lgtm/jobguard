import React from "react";
import { ExtrasList } from "./extras-list";
import { stageFrom } from "./model";

export default async function Page({ searchParams }: { searchParams: Promise<{ q?: string | string[]; stage?: string | string[] }> }) {
  const { q, stage } = await searchParams;
  const initialStage = stageFrom(stage);
  return <ExtrasList key={initialStage ?? "all"} q={typeof q === "string" ? q.trim() : ""} initialStage={initialStage}/>;
}
