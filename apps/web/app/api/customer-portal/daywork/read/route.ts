import { CustomerDayworkApplication, customerDayworkHttp } from "@jobguard/api/identity";
import { identityApplication } from "../../../../lib/identity-server";
// V2-F7: every line of the exact daywork sheet version behind each extra the customer can approve.
export async function POST(request: Request) {
  return customerDayworkHttp(() => new CustomerDayworkApplication(identityApplication(), process.env.JOBGUARD_ENV), request);
}
