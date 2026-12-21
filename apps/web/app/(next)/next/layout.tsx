import type { ReactNode } from "react";
import { notFound } from "next/navigation";
// The new screens reuse today's search and messages panels, whose styles are scoped under .jgd.
import "../../(designed)/design.css";
import "../../(designed)/design-fit.css";
import "../../(designed)/design-tools.css";
import { V2CloseOutRoute } from "../../ui/close-out-route";

// DB-C1: the new dashboard screens are built beside today's, under /next, and exist only when the server setting
// JOBGUARD_NEW_DASHBOARD=1 is set. It is read on every request (CW-40c: a static page would bake in the build's value).
export const dynamic = "force-dynamic";

export default function NextDashboardLayout({ children }: Readonly<{ children: ReactNode }>) {
  if (process.env.JOBGUARD_NEW_DASHBOARD !== "1") notFound();
  // As in (designed)/layout.tsx: V2 reads and writes close-out through its own route.
  return process.env.JOBGUARD_LOCAL_V2 === "1" ? <V2CloseOutRoute>{children}</V2CloseOutRoute> : <>{children}</>;
}
