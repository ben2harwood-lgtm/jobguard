import { v2FeatureMode } from "@jobguard/core";
import { DesignedMore } from "../home-screens";

export const metadata = { title: "More" };
// CW-27: on Complete Works (V2) More lists every feature in job order; the older build keeps its practice views.
// The practice job entry is off in the pilot for now (see today/page.tsx).
export const dynamic = "force-dynamic";
export default function MorePage() {
  if (v2FeatureMode(process.env) === "pilot") return <DesignedMore v2 practice={false}/>;
  return <DesignedMore v2={process.env.JOBGUARD_LOCAL_V2 === "1"}/>;
}
