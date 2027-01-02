import { v2FeatureMode } from "@jobguard/core";

/** CW-05: the Friday update page is open wherever its route is: rehearsal, or (CW-47) the V2 pilot, where the builder's Send emails the job's saved customer one link. */
export const fridayUpdateOpen = () => v2FeatureMode(process.env) !== null;

/** A normal secondary button to the job's Friday update, above the tab's content. */
export function FridayUpdateLink({ jobId }: { jobId: string }) {
  return <p className="friday-update-link" style={{ margin: "0 0 16px" }}>
    <a className="btn" href={`/jobs/${jobId}/friday-update`}>Friday update for the customer →</a>
  </p>;
}
