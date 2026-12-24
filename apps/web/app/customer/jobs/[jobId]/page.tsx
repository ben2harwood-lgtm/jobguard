import CustomerStages from "../../stages";
import { newCustomerPages, showPracticeLine } from "../../../customer-frame/switch";
export const dynamic = "force-dynamic";
export const metadata = {title:"Customer job",referrer:"no-referrer"};
export default async function CustomerJob({params}: {params: Promise<{jobId:string}>}) {
  const {jobId} = await params;
  if (newCustomerPages()) return <CustomerStages jobId={jobId} designed practice={showPracticeLine()}/>;
  return <main><CustomerStages jobId={jobId}/><a href="/customer/sign-in">Customer sign-in and sign-out</a></main>;
}
