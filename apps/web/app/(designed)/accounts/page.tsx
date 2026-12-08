import { notFound } from "next/navigation";
import { AccountsScreen } from "./accounts-screen";

export const metadata = { title: "JobGuard · Export for your accounts" };
// V2-DF-11, V2 only.
export default function AccountsPage() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || process.env.JOBGUARD_ENV !== "synthetic_demo") notFound();
  return <AccountsScreen/>;
}
