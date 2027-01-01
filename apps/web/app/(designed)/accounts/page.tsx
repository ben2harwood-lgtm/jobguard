import { v2FeatureMode } from "@jobguard/core";
import { notFound } from "next/navigation";
import { AccountsScreen } from "./accounts-screen";

export const metadata = { title: "Export for your accounts" };
// V2-DF-11, V2 only.
export default function AccountsPage() {
  if (v2FeatureMode(process.env) === null) notFound();
  return <AccountsScreen/>;
}
