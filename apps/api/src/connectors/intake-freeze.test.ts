import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import {
  connectorInputV1, connectorReceiptV1, SyntheticConnectorInbound, SYNTHETIC_CONNECTOR_PROFILE,
  type ConnectorInput, type ConnectorIntake, type ConnectorReceipt, type ConnectorSecretStore,
} from "./inbound.js";
import { machineAuthorityV1, machineRequestV1, machineSigningBytes, MACHINE_MAX_BYTES, MACHINE_PATH } from "./machine.js";
import { sftpStageDescriptorV1 } from "./sftp.stage.js";

// EP-A4c: connector intake is FROZEN at these shapes (docs/contracts/connector-intake-freeze-v1.md).
// A failure here means a frozen v1 shape changed. Do not update the fixture to make it pass: add a
// new version beside v1 instead, and record it in the freeze contract.
const frozen = JSON.parse(readFileSync(new URL("./connector-intake-freeze-v1.json", import.meta.url), "utf8")) as {
  version: string; connectorInput: unknown; connectorReceipt: unknown; sftpStageDescriptor: unknown;
  profile: unknown; signing: { version: string; prefix: string[]; algorithm: string; digest: string };
  refusalCode: string;
  machine: { path: string; maxBytes: number; signingLines: string[]; request: unknown; authority: unknown };
};
const schema = (s: z.ZodType) => JSON.parse(JSON.stringify(z.toJSONSchema(s))) as unknown;

describe("EP-A4c connector intake freeze v1", () => {
  it("the fixture is the v1 freeze", () => expect(frozen.version).toBe("connector-intake-freeze.v1"));

  it("connector-input.v1 accepts exactly the frozen kinds and fields", () => {
    // The frozen JSON Schema lists every kind (one branch each), so it alone pins the kinds.
    expect(schema(connectorInputV1)).toEqual(frozen.connectorInput);
  });

  it("connector-receipt.v1 and sftp-stage-descriptor.v1 are unchanged", () => {
    expect(schema(connectorReceiptV1)).toEqual(frozen.connectorReceipt);
    expect(schema(sftpStageDescriptorV1)).toEqual(frozen.sftpStageDescriptor);
  });

  it("the synthetic transport profile is unchanged", () => {
    expect({ ...SYNTHETIC_CONNECTOR_PROFILE }).toEqual(frozen.profile);
    expect(Object.isFrozen(SYNTHETIC_CONNECTOR_PROFILE)).toBe(true);
  });

  it("a request signed with the frozen recipe is accepted, and the same body signed any other way is refused", async () => {
    const bindingId = "10000000-0000-4000-8000-0000000000a4", key = Buffer.alloc(32, 7), now = 1_798_000_000_000;
    const input = { version: "connector-input.v1", eventId: "fixture:freeze", kind: "billing_status",
      subject: "fixture:invoice", revision: 1, status: "billed" };
    const body = Buffer.from(JSON.stringify(input));
    const staged: unknown[][] = [], reads: string[] = [];
    const intake: ConnectorIntake = { stage: async (b, t, i) => { staged.push([b, t, i]);
      return { version: "connector-receipt.v1", eventId: i.eventId, state: "staged", domainEffects: 0 }; } };
    const secrets: ConnectorSecretStore = { read: async ref => { reads.push(ref); return { bindingId, databaseToken: "fixture-token", signingKeys: { k1: key } }; } };
    const inbound = new SyntheticConnectorInbound({ CONNECTOR_CONFIG_VERSION: "connector-environment.v1",
      JOBGUARD_ENV: "synthetic_demo", CONNECTOR_ENDPOINT_KIND: "fake", CONNECTOR_ENDPOINT_REF: "fixture:freeze",
      CONNECTOR_CREDENTIAL_REF: "fixture:freeze_keys" }, secrets, intake, () => now);
    const timestamp = String(now / 1000);
    const fields: Record<string, string> = { channel: "api_push", keyId: "k1", bindingId, timestamp };
    expect(frozen.signing.digest).toBe("hex");
    const sign = (prefix: string[]) => createHmac(frozen.signing.algorithm, key)
      .update(prefix.map(p => p.startsWith("<") ? fields[p.slice(1, -1)]! : p).join("\n") + "\n").update(body).digest(frozen.signing.digest as "hex");
    const headers = (signature: string) => ({ version: frozen.signing.version, keyId: "k1", timestamp, signature });

    expect(await inbound.receive("api_push", headers(sign(frozen.signing.prefix)), body))
      .toEqual({ version: "connector-receipt.v1", eventId: "fixture:freeze", state: "staged", domainEffects: 0 });
    const reordered = [frozen.signing.prefix[0]!, "<keyId>", "<channel>", ...frozen.signing.prefix.slice(3)];
    await expect(inbound.receive("api_push", headers(sign(reordered)), body)).rejects.toMatchObject({ code: frozen.refusalCode });
    await expect(inbound.receive("webhook", headers(sign(frozen.signing.prefix)), body)).rejects.toMatchObject({ code: frozen.refusalCode });
    // The adapter seam receives (bindingId, databaseToken, input) in that order, read with the configured credential ref.
    expect(staged).toEqual([[bindingId, "fixture-token", input]]);
    expect(new Set(reads)).toEqual(new Set(["fixture:freeze_keys"]));
  });

  it("machine intake keeps its frozen path, size limit, header and authority shapes and signing lines", () => {
    expect({ path: MACHINE_PATH, maxBytes: MACHINE_MAX_BYTES }).toEqual({ path: frozen.machine.path, maxBytes: frozen.machine.maxBytes });
    expect(schema(machineRequestV1)).toEqual(frozen.machine.request);
    expect(schema(machineAuthorityV1)).toEqual(frozen.machine.authority);
    const h = { version: "connector-machine-signature.v1" as const, connectionId: "10000000-0000-4000-8000-0000000000b1",
      tenantId: "10000000-0000-4000-8000-0000000000b2", environment: "synthetic_demo" as const,
      clientContract: "fixture:contract", keyRef: "fixture:key", timestamp: "1798000000", nonce: "fixture-nonce-0000001" };
    const body = Buffer.from("{}");
    const values: Record<string, string> = { ...h, path: MACHINE_PATH,
      "sha256(body) hex": createHash("sha256").update(body).digest("hex") };
    expect(machineSigningBytes(h, body))
      .toBe(frozen.machine.signingLines.map(l => l.startsWith("<") ? values[l.slice(1, -1)]! : l).join("\n"));
  });

  it("the adapter seam keeps its frozen TypeScript signatures", () => {
    expectTypeOf<ConnectorIntake["stage"]>().parameters.toEqualTypeOf<[bindingId: string, databaseToken: string, input: ConnectorInput]>();
    expectTypeOf<ConnectorIntake["stage"]>().returns.toEqualTypeOf<Promise<ConnectorReceipt>>();
    expectTypeOf<ConnectorSecretStore["read"]>().parameters.toEqualTypeOf<[ref: string]>();
    expectTypeOf<ConnectorSecretStore["read"]>().returns.toEqualTypeOf<Promise<Readonly<{
      bindingId: string; databaseToken: string; signingKeys: Readonly<Record<string, Uint8Array>>;
    }>>>();
  });
});
