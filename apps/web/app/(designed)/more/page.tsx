import { DesignedMore } from "../home-screens";

export const metadata = { title: "JobGuard · More" };
// V2-Q92-UI / V2-C3C-UI / V2-DF-11 / Q151: only V2 has a price book, a crew, the accounts export and customer import, so only V2 links to them.
export default function MorePage() { const v2 = process.env.JOBGUARD_LOCAL_V2 === "1"; return <DesignedMore prices={v2} crew={v2} accounts={v2} customers={v2}/>; }
