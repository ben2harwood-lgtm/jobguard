import { createElement } from "react";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { officeAccess, OfficeFrameView } from "./office-frame";
import { officePlaces } from "./places";

const answer = (status: number, body: unknown = {}) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("office access follows the existing contractor read", () => {
  it.each([
    [200, {}, "open"], [401, { code: "UNAUTHENTICATED" }, "signedOut"], [403, { code: "MODE_FORBIDDEN" }, "refused"],
    [403, { code: "PERMISSION_DENIED" }, "noList"], [409, { code: "INCONSISTENT_WORK_INPUT" }, "open"], [503, { code: "DATABASE_UNAVAILABLE" }, "open"],
  ])("answer %i %o leaves the frame %s", async (status, body, expected) => {
    expect(await officeAccess(answer(status, body))).toBe(expected);
  });
  it("keeps the links when the read cannot be made", async () => {
    expect(await officeAccess(vi.fn(async () => { throw new TypeError("offline"); }) as unknown as typeof fetch)).toBe("open");
  });
});

describe("office frame", () => {
  const html = (access: "checking" | "open" | "signedOut" | "refused", menu = true) => renderToStaticMarkup(createElement(OfficeFrameView, { access, menu, path: "/office/reports", children: "PLACE" }));
  it("shows no menu and no page until the answer is in, or once refused", () => {
    for (const access of ["checking", "signedOut", "refused"] as const) {
      expect(html(access)).not.toContain("<nav");
      expect(html(access)).not.toContain("PLACE");
    }
    expect(html("refused")).toContain("Your office admin can change that.");
    expect(html("refused")).not.toContain("href=");
    expect(html("signedOut")).toMatch(/href="\/admin\/contractor"[^>]*>Sign in</);
  });
  it("keeps the name and the page but no menu for someone with no office work", () => {
    expect(html("open", false)).not.toContain("<nav");
    expect(html("open", false)).not.toContain("href=");
    expect(html("open", false)).toContain("Complete Works Enterprise");
    expect(html("open", false)).toContain("PLACE");
  });
  it("marks only the current place", () => {
    expect(html("open").match(/aria-current="page"/g)).toHaveLength(1);
    expect(html("open")).toMatch(/aria-current="page"[^>]*href="\/office\/reports"/);
  });
  it("links every contractor office screen, and only screens that exist", () => {
    const linked = new Set(officePlaces.flatMap(place => place.links.map(link => link.href)));
    for (const href of linked) expect(existsSync(join(process.cwd(), "app", href, "page.tsx")), href).toBe(true);
    for (const href of ["/contractor/dashboard", "/approvals/extras", "/contractor/statements", "/contractor/work-orders", "/contractor/connector-exceptions",
      "/contractor/connector-promotions", "/admin/contractor", "/admin/contractor/operatives", "/admin/contractor/identity", "/admin/contractor/audit-exports"]) expect(linked).toContain(href);
  });
});
