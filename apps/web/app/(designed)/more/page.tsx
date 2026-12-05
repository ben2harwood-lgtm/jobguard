import { DesignedMore } from "../home-screens";

export const metadata = { title: "JobGuard · More" };
// V2-Q92-UI: only V2 has a price book, so only V2 links to Your prices.
export default function MorePage() { return <DesignedMore prices={process.env.JOBGUARD_LOCAL_V2 === "1"}/>; }
