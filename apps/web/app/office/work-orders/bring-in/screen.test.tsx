import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { BringInView, type Read } from "./screen";
import { headline, rowWords } from "./words";

vi.stubGlobal("React", React);
const noop = () => {};
const view = (props: Partial<Parameters<typeof BringInView>[0]>) => renderToStaticMarkup(<BringInView read={undefined} chosen="" busy={false} problem="" result={null} onChoose={noop} onSend={noop} onRetry={noop} onAnother={noop} {...props}/>);
const result = (replayed: boolean) => ({ replayed, source: { name: "orders.csv" }, counts: { rows: 3, created: 2, revised: 0, unchanged: 0, rejected: 1 }, rows: [
  { rowNumber: 4, reference: "FICTIONAL-4", outcome: "rejected", errorCode: "PARTY_NOT_FOUND" },
] }) as never;

describe("bring in a file", () => {
  it("has words for every reason the old screen explains", () => {
    const old = readFileSync(resolve(process.cwd(), "app/ui/work-order-imports.tsx"), "utf8");
    const codes = old.slice(old.indexOf("const reasons"), old.indexOf("const fileErrors")).match(/[A-Z_]{5,}(?=:)/g) ?? [];
    expect(codes.length).toBeGreaterThan(15);
    expect(codes.filter(code => !rowWords[code])).toEqual([]);
  });
  it("counts in plain words", () => {
    expect(headline({ created: 1, revised: 2, unchanged: 0, rejected: 1 })).toBe("1 order brought in, 2 orders updated, 1 row to look at.");
  });
  it("cannot send until a file is chosen", () => {
    const read: Read = { samples: [{ id: "starter_orders", label: "Starter orders", description: "Five orders." }] };
    expect(view({ read })).toContain("disabled=\"\"");
    expect(view({ read, chosen: "starter_orders" })).not.toContain("disabled=\"\"");
  });
  it("says each refused row's number and reason, with the code only in the record", () => {
    const html = view({ result: result(false) }), [face, record] = html.split("<details");
    expect(face).toContain("Row 4, FICTIONAL-4");
    expect(face).toContain("The client, contract or site isn&#x27;t set up yet.");
    expect(face).not.toContain("PARTY_NOT_FOUND");
    expect(record).toContain("PARTY_NOT_FOUND");
  });
  it("says nothing was added when the file was already brought in", () => {
    const html = view({ result: result(true) });
    expect(html).toContain("This file was already brought in.");
    expect(html).toContain("Nothing new was added.");
  });
  it("tells someone without the role who can", () => {
    expect(view({ read: { refused: "NOT_FOUND" } })).toContain("Only an owner, an admin or finance can bring in work orders.");
  });
});
