import { V2PaymentSchedule } from "../../../../ui/v2-payment-schedule";
import { V2ChoiceAllowances } from "../../../../ui/v2-choice-allowances";
import { cookies } from "next/headers";
import { DesignedJob } from "../../../jobs-screens";
import { JobInvoices } from "../../../job-invoices";
import { JobProfitCard } from "../../../job-profit-card";
import { Legacy } from "../../../designed-ui";
import { ValuePage } from "../../../../ui/job-value";
import { JobMappedValue } from "../../../../ui/mapped-value-receipt";
import { v2FeatureMode } from "@jobguard/core";

export const metadata = { title: "Job money" };
// Same content rule as /jobs/[id]/value: a company-session owner without a practice session sees the mapped value only.
// V2-SQ-I-3 (placement copied from #918): the invoices card and the paid report in the designed look; the mapped value
// receipt keeps its legacy look.
// The pilot never asks for that receipt: its fees are an illustration of a proposed policy, and the pilot charges nothing.
export default async function JobMoneyPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const jar = await cookies();
  const companyOnly = Boolean(jar.get("jobguard_session") && !jar.get("jg_session"));
  return <DesignedJob jobId={id} tab="money" planned={process.env.JOBGUARD_LOCAL_V2 === "1"}>
    {v2FeatureMode(process.env) !== null && !companyOnly && <>{process.env.JOBGUARD_LOCAL_V2 === "1" && process.env.JOBGUARD_ENV === "synthetic_demo" && <JobProfitCard jobId={id}/>}<V2PaymentSchedule jobId={id}/></>}
    {!companyOnly && <><JobInvoices jobId={id}/><ValuePage jobId={id} designed/></>}
    {process.env.JOBGUARD_LOCAL_V2 === "1" && !companyOnly && <V2ChoiceAllowances jobId={id}/>}
    {v2FeatureMode(process.env) !== "pilot" && <Legacy label="Value receipt" cards><JobMappedValue jobId={id}/></Legacy>}
  </DesignedJob>;
}
