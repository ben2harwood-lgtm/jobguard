import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { supplierV1 } from "./v2-supplier-repository.js";

it("rejects embedded NULs in supplier text before persistence", () => {
  const command = { version: "supplier.v1", commandId: randomUUID(), supplierId: randomUUID(),
    expectedRevision: 0, displayName: "Timber Yard", branch: "York", trades: ["wood"] };
  expect(supplierV1.safeParse(command).success).toBe(true);
  for (const field of [{ displayName: "Timber\0Yard" }, { branch: "Yo\0rk" }, { trades: ["wo\0od"] }]) {
    expect(supplierV1.safeParse({ ...command, ...field }).success).toBe(false);
  }
});
