import { v2FeatureMode } from "@jobguard/core";
import { DesignedMoney } from "../home-screens";

export const metadata = { title: "Money" };
// Left out of the pilot for now; the Commercial value work (VALUE-COMM, due before 17 January) brings the button back.
export default function MoneyPage() { return <DesignedMoney businessValue={v2FeatureMode(process.env) !== "pilot"}/>; }
