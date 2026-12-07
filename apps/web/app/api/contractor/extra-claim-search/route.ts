import "server-only";
import { claimSearchQuery, commercialFailure, commercialJson, commercialReader } from "../extra-work-list/transport";
/** GET: every extra on the caller's covered jobs, open or closed, newest first (contract extra-commercial-reads-v1, claim search). */
export async function GET(request: Request) {
 try {
  const query = claimSearchQuery(request);
  const { repository, context, session } = await commercialReader();
  return commercialJson(await repository.claimSearch(context, session, query));
 } catch (error) { return commercialFailure(error); }
}
