import { subscriptionConsentText, v2FeatureMode } from "@jobguard/core";
import { PlanScreen } from "./plan-screen";

export const dynamic = "force-dynamic";

export default function PlansPage() {
  // PLANS-PILOT: the pilot charges nothing and prices aren't approved, so it shows none and reads no subscription.
  if (v2FeatureMode(process.env) === "pilot") return <main className="workspace-page"><h1>Plans and prices</h1>
    <p>The pilot is free. Nothing is charged.</p>
    <p>Prices will be confirmed before sales open.</p>
    <p><a className="workspace-back" href="/sign-in">Back to sign in</a></p>
  </main>;
  return <PlanScreen consentTerms={<p data-testid="subscription-consent">{subscriptionConsentText}</p>} consentText={subscriptionConsentText} />;
}
