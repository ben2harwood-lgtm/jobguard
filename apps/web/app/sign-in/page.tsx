import { v2FeatureMode } from "@jobguard/core";
import { IdentitySignIn } from "./sign-in";

export const dynamic = "force-dynamic";
export default function SignInPage() {
  return <IdentitySignIn pilot={v2FeatureMode(process.env) === "pilot"}/>;
}
