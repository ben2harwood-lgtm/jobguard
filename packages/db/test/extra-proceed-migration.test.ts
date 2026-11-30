import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { loadMigrationProofs } from "./migration-proof-loader.js";
import { extraProceedRegistryRow, currentCommandRegistryRows, duplicateDispositionLifecycleRegistryRow } from "./lp5-command-catalog.js";
const sql = readFileSync(new URL("../migrations/0634_extra_proceed_statement.sql", import.meta.url), "utf8");
const previous = readFileSync(new URL("../migrations/0606_dark_merchant_order.sql", import.meta.url), "utf8");
it("extends only the result adapter, preserving all previous branches byte for byte", () => {
 const body = (s: string) => s.slice(s.indexOf("CREATE OR REPLACE FUNCTION app.lp5_command_result"), s.lastIndexOf("COMMIT;")).trim();
 expect(body(sql).replace(/ WHEN 'extra_proceed' THEN[\s\S]*?(?= WHEN 'managed_recovery' THEN)/u, "")).toBe(body(previous));
});
it("registers the operational command, side-table proof and no commercial writer or fingerprinted columns", () => {
 expect(currentCommandRegistryRows.filter(row => row.command_type === "RecordExtraProceed")).toEqual([extraProceedRegistryRow]);
 expect(sql).toContain("('RecordExtraProceed','repository-command.v1','active_member','route_before_begin','extra_proceed','operational',NULL)");
 const writer = sql.split("CREATE FUNCTION app.xa_proceed(p_job")[1]!.split("END $$;")[0]!;
 expect(writer.match(/INSERT INTO app\.[a-z_]+/gu)).toEqual(["INSERT INTO app.extra_proceed_statement"]);
 expect(writer).not.toMatch(/UPDATE app\.|DELETE FROM app\.|app\.xa_(?:approve|price|open_request|resolve_decision|event)\(/u);
 expect(sql).not.toMatch(/ADD COLUMN|SET app\./u);
 const proof = loadMigrationProofs().proofs.find(p => p.migration === "0634_extra_proceed_statement.sql")!;
 const predecessor = loadMigrationProofs().proofs.find(p => p.migration === "0606_dark_merchant_order.sql")!;
 const registry = proof.upgrade.find(c => c.section === "rows" && c.after?.table === "app.command_type_registry");
 const previousRegistry = predecessor.upgrade.find(c => c.section === "rows" && c.after?.table === "app.command_type_registry");
 if (registry?.section !== "rows" || previousRegistry?.section !== "rows") throw new Error("Missing exact registry proof");
 const historical = (rows: NonNullable<typeof registry.after>["data"]) => rows.filter(row => (row as { command_type: string }).command_type !== "rate.suggestion_accept" && (row as { command_type: string }).command_type !== "EndCheck" && (row as { command_type: string }).command_type !== "ResolveDuplicateCandidates");
 expect(historical(registry.before!.data)).toEqual(expect.arrayContaining(previousRegistry.after!.data));
 expect(historical(registry.before!.data)).toHaveLength(previousRegistry.after!.data.length);
 const latestRegistry = loadMigrationProofs().proofs.find(p => p.migration === "0623_extra_duplicate_disposition.sql")!.upgrade.find(c => c.section === "rows" && c.after?.table === "app.command_type_registry");
 expect(registry.before).toEqual(latestRegistry?.after);
 // Preserve PostgreSQL's jsonb-text snapshot order, including main's EndCheck and duplicate-disposition rows.
 const insertion = registry.before!.data.findIndex(row => (row as { command_type: string }).command_type === "RecordOfficeExtra");
 expect(insertion).toBeGreaterThan(0);
 expect(registry.after!.data).toEqual([...registry.before!.data.slice(0, insertion), extraProceedRegistryRow, ...registry.before!.data.slice(insertion)]);
 const withoutProceed = registry.after!.data.filter(row => (row as { command_type: string }).command_type !== "RecordExtraProceed");
 expect(withoutProceed).toEqual(expect.arrayContaining(registry.before!.data));
 expect(withoutProceed).toHaveLength(registry.before!.data.length);
 const historicalCommandRegistryRows = currentCommandRegistryRows.filter(row => row.command_type !== "CloseAbandonedSiteVisit" && row.command_type !== "job.discard_draft" && row.command_type !== "customer_invoice.send" && row.command_type !== "DecideExtraEntitlement"
  && !(row.command_type === duplicateDispositionLifecycleRegistryRow.command_type && row.version === duplicateDispositionLifecycleRegistryRow.version));
 expect(registry.after?.data).toHaveLength(historicalCommandRegistryRows.length);
 // 0634 predates 0722, 0729 and 0642: exclude the exact successors; client sends still require owner.
 expect(registry.after?.data).toEqual(expect.arrayContaining(historicalCommandRegistryRows.map(row =>
  row.command_type === "IssueClientApproval" ? { ...row, permission_rule: "owner" } : row)));
 expect(proof.tenancy).toEqual([{ relname: "extra_proceed_statement", before: null, after: { relrowsecurity: true, relforcerowsecurity: true, guarded: true, owner: "jobguard_migration" } }]);
});
