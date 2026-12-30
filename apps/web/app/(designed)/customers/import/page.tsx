import { notFound } from "next/navigation";
import { CustomerImportScreen } from "./customer-import-screen";
import { v2FeatureMode } from "@jobguard/core";

export const dynamic = "force-dynamic";
export const metadata = { title: "Bring your customers in" };

// Q151 V2-DF-6a, V2 only: main has no customer import, so the page does not exist there.
export default function CustomerImportPage() {
  // CW-46: rehearsal and the V2 pilot.
  if (v2FeatureMode(process.env) === null) notFound();
  return <CustomerImportScreen/>;
}
