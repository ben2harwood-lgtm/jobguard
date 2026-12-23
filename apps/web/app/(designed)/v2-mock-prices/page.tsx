import { notFound } from "next/navigation";
import { v2FeatureMode } from "@jobguard/core";
import { PricesMock } from "./prices-mock";

export const dynamic = "force-dynamic";

export default function V2MockPricesPage() {
  // Design mocks: local V2 only, never on the public pilot (PH-1).
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || v2FeatureMode(process.env) === "pilot") notFound();
  return <PricesMock/>;
}
