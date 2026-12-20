import { DesignedMore } from "../home-screens";

export const metadata = { title: "More" };
// CW-27: on Complete Works (V2) More lists every feature in job order; the older build keeps its practice views.
export default function MorePage() { return <DesignedMore v2={process.env.JOBGUARD_LOCAL_V2 === "1"}/>; }
