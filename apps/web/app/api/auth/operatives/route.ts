import { identityApplication, identityCredentials, identityReply } from "../../../lib/identity-server";
import { pilotIdentityRequest } from "../../../lib/pilot-identity-server";
import type { IdentityApplication, TenantRequestCredentials } from "@jobguard/api/identity";

// C4: the firm owner adds code-only operatives, issues/cancels their one-time codes and signs them
// out everywhere. One route, dispatched by the contract version; every call is owner-only in the database.
async function dispatch(application: IdentityApplication, body: unknown, credentials: TenantRequestCredentials) {
  const operatives = application.requireOperatives();
  const version = (body as { version?: unknown } | null)?.version;
  if (version === "operative-add.v1") return operatives.add(body, credentials);
  if (version === "operative-command.v1") return operatives.command(body, credentials);
  if (version === "operative-roster-query.v1") return operatives.roster(body, credentials);
  return operatives.command(body, credentials); // the strict contract refuses anything else as INVALID_AUTH_INPUT
}

export async function POST(request: Request) {
  if (process.env.JOBGUARD_ENV === "pilot_no_charge") return pilotIdentityRequest(request, async (app, credentials, reply) =>
    reply(await dispatch(app, await request.json(), credentials)));
  return identityReply(async () => dispatch(identityApplication(), await request.json(), await identityCredentials(request)));
}
