import { notFound } from "next/navigation";
import { CustomerImportScreen } from "./customer-import-screen";

export const dynamic = "force-dynamic";
export const metadata = { title: "JobGuard · Bring your customers in" };

// Q151 V2-DF-6a, V2 only: main has no customer import, so the page does not exist there.
export default function CustomerImportPage() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || process.env.JOBGUARD_ENV !== "synthetic_demo") notFound();
  return <CustomerImportScreen/>;
}
