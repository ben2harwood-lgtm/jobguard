import React from "react";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import { EnterpriseLivePromptRepository } from "@jobguard/db";
import { syntheticPool } from "../../../../lib/synthetic-server";
import { OfficePossibleExtras } from "./screen";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Possible extras" };

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // Finishing a job stays on today's screen; the link to it shows only to someone the server says can finish.
  let canFinish = false;
  if (process.env.JOBGUARD_ENV === "synthetic_demo") {
    const session = (await cookies()).get("jg_session")?.value;
    if (session) {
      try { canFinish = (await new EnterpriseLivePromptRepository(syntheticPool()).finishStatus(session, id)).canFinish === true; }
      catch { /* Missing or refused authority shows no finishing link. */ }
    }
  }
  return <OfficePossibleExtras key={id} jobId={id} canFinish={canFinish}/>;
}
