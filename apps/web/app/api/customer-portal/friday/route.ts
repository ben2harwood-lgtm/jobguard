import { CustomerFridayApplication, customerFridayHttp } from "@jobguard/api/identity";
import { identityApplication } from "../../../lib/identity-server";
export async function POST(request: Request) {
  return customerFridayHttp(() => new CustomerFridayApplication(identityApplication(), process.env.JOBGUARD_ENV), request);
}
