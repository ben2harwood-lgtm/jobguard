import { notFound } from "next/navigation";
import { PricesMock } from "./prices-mock";

export const dynamic = "force-dynamic";

export default function V2MockPricesPage() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") notFound();
  return <PricesMock/>;
}
