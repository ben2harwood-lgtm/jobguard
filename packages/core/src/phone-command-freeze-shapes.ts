// EP-A4b: the phone command shapes the freeze compares (see phone-command-freeze.test.ts). Not exported from the package.
import { z } from "zod";
import { offlineCaptureItemV1, offlineCaptureStatusV1 } from "./offline-capture.js";
import { offlineClientMetadataV1, offlineIntentV1, offlinePolicyV1 } from "./offline-contract.js";
import { offlineUploadResultV1, offlineUploadV1 } from "./offline-upload-contract.js";
import { logSiteExtraV1, logSiteExtraV2, siteExtraFailureV1, siteExtraLoggedV1 } from "./site-extra.js";

const schemas = { offlineClientMetadataV1, offlineIntentV1, offlineUploadV1, offlineUploadResultV1, logSiteExtraV1, logSiteExtraV2,
  siteExtraLoggedV1, siteExtraFailureV1, offlineCaptureItemV1, offlineCaptureStatusV1 } as const;

/** Each frozen schema as JSON Schema (the input side, which is what the phone sends or reads), plus the offline policy value. */
export function phoneCommandShapes() {
  return {
    schemas: Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, JSON.parse(JSON.stringify(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" })))])),
    offlinePolicy: JSON.parse(JSON.stringify(offlinePolicyV1)),
  };
}
