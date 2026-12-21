import { subscriptionConsentText } from "@jobguard/core";
import { inBuilderApp } from "./builder-app";
import { PlanScreen } from "./plan-screen";
export const dynamic = "force-dynamic";
export default function PlansPage() {
  if (inBuilderApp()) return <main className="workspace-page"><h1>Prices aren’t set yet</h1>
    <p><a className="workspace-back" href="/today">Back to Today</a></p></main>;
  return <PlanScreen consentTerms={<p data-testid="subscription-consent">{subscriptionConsentText}</p>} consentText={subscriptionConsentText} />;
}
