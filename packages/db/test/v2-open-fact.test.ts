import { createHash } from "node:crypto";
import { expect, test, vi } from "vitest";
import type { Pool } from "pg";
import type { TenantTransaction, VerifiedTenantContext } from "../src/tenant-context.js";
import { OpenFactRepository } from "../src/v2-open-fact-repository.js";

vi.mock("../src/practice-session.js", () => ({ PracticeAccessError: Error }));

const jobId = "aabbccdd-1234-4234-8234-123456789abc";
const mixed = "AAbbCCdd-1234-4234-8234-123456789aBC";
// A pre-fix cancel, in the stored digest's canonical key order.
const command = { action: "cancel", commandId: "aaaaaaaa-1234-4234-8234-123456789abc", expectedVersion: 1,
  factId: "bbbbbbbb-1234-4234-8234-123456789abc", version: "v2-open-fact-command.v1" } as const;

test.each([jobId, mixed])("replays a stored cancel for %s without another write", async storedId => {
  const requestDigest = createHash("sha256").update(JSON.stringify({ command, jobId: storedId })).digest("hex");
  const query = vi.fn().mockResolvedValueOnce({ rows: [{ id: "editor" }] })
    .mockResolvedValueOnce({ rows: [{ ...command, requestDigest, actorMembershipId: "editor", status: "cancelled" }] });
  const transaction = { $client: { query } } as unknown as TenantTransaction;
  const context = { tenantId: "tenant" } as VerifiedTenantContext;
  await expect(new OpenFactRepository({} as Pool).commandIn(transaction, context, mixed, "session", command))
    .resolves.toMatchObject({ commandId: command.commandId, status: "cancelled", version: 2 });
  expect(query).toHaveBeenCalledTimes(2);
});
