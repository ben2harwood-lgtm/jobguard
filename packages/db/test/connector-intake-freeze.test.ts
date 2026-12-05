import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// EP-A4c: the SQL side of the frozen connector intake (docs/contracts/connector-intake-freeze-v1.md).
// Bodies may change in later migrations; the callable signature and who may call it may not.
const dir = new URL("../migrations/", import.meta.url);
const migrations = readdirSync(dir).filter(f => f.endsWith(".sql")).sort()
  .map(f => ({ f, sql: readFileSync(new URL(f, dir), "utf8") }));
const frozen = {
  "connector.intake": { args: "binding_id uuid, token text, input jsonb", types: "uuid,text,jsonb", grantee: "jobguard_connector" },
  "connector.machine_stage": { args: "c uuid,token text,expected jsonb,key_ref text,nonce text,stamp bigint,input jsonb",
    types: "uuid,text,jsonb,text,text,bigint,jsonb", grantee: "jobguard_machine" },
} as const;
const squash = (s: string) => s.replace(/\s+/gu, " ").replace(/\s*,\s*/gu, ",").trim();

describe("EP-A4c connector intake SQL freeze v1", () => {
  for (const [name, want] of Object.entries(frozen)) {
    const esc = name.replace(".", "\\.");
    it(`${name} keeps its frozen signature and returns jsonb in every migration that defines it`, () => {
      const defs = migrations.flatMap(({ f, sql }) =>
        [...sql.matchAll(new RegExp(`CREATE (?:OR REPLACE )?FUNCTION ${esc}\\(([^)]*)\\)\\s*RETURNS (\\w+)`, "gu"))]
          .map(m => ({ f, args: squash(m[1]!), returns: m[2] })));
      expect(defs.length).toBeGreaterThan(0);
      for (const d of defs) expect({ f: d.f, args: d.args, returns: d.returns }).toEqual({ f: d.f, args: squash(want.args), returns: "jsonb" });
    });
    it(`${name} is executable only by ${want.grantee}`, () => {
      const grants = migrations.flatMap(({ f, sql }) =>
        [...sql.matchAll(new RegExp(`GRANT EXECUTE ON FUNCTION ${esc}\\(([^)]*)\\) TO ([^;]+);`, "gu"))]
          .map(m => ({ f, types: squash(m[1]!), to: squash(m[2]!) })));
      expect(grants.length).toBeGreaterThan(0);
      for (const g of grants) expect(g).toEqual({ f: g.f, types: want.types, to: want.grantee });
      // No other overload of the same name may appear.
      const overloads = migrations.flatMap(({ sql }) =>
        [...sql.matchAll(new RegExp(`FUNCTION ${esc}\\(([^)]*)\\)`, "gu"))].map(m => squash(m[1]!)))
        .filter(a => a !== squash(want.args) && a !== want.types);
      expect(overloads).toEqual([]);
    });
  }
});
