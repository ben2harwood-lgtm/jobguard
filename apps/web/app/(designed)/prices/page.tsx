import { notFound } from "next/navigation";
import { DesignedPrices } from "./prices-screen";

export const dynamic = "force-dynamic";
export const metadata = { title: "JobGuard · Your prices" };

// V2-Q92-UI: V2 only. Main has no price book, so the page does not exist there.
export default function PricesPage() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") notFound();
  return <DesignedPrices/>;
}
