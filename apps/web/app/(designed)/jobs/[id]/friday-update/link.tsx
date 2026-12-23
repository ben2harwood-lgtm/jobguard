/** CW-05: the Friday update page is open wherever its route is (the V2 practice mode its page and API check). */
export const fridayUpdateOpen = () => process.env.JOBGUARD_LOCAL_V2 === "1" && process.env.JOBGUARD_ENV === "synthetic_demo";

/** A normal secondary button to the job's Friday update, above the tab's content. */
export function FridayUpdateLink({ jobId }: { jobId: string }) {
  return <p className="friday-update-link" style={{ margin: "0 0 16px" }}>
    <a className="btn" href={`/jobs/${jobId}/friday-update`}>Friday update for the customer →</a>
  </p>;
}
