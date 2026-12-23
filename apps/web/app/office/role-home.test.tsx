import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { homeForRole, homeLinks, officeHomes } from "./role-home";
import Page from "./page";
import OfficeLayout from "./layout";
import { officePlaces } from "./places";

vi.stubGlobal("React", React);
const state = vi.hoisted(() => ({ actor: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("../lib/northside-server", () => ({ demoActor: state.actor }));
vi.mock("next/font/local", () => ({ default: () => ({ className: "font" }) }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`REDIRECT ${to}`); } }));
const page = async () => renderToStaticMarkup(await Page());
const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map(match => match[1]);

describe("DB-E2 the home each role opens on", () => {
  beforeEach(() => { state.actor.mockReset(); });

  it("has one answer for every stored contractor role and none for anything else", () => {
    // The nine roles the database allows on app.role_grant (0054).
    expect(Object.keys(officeHomes).sort()).toEqual(["admin", "client_approver", "commercial_manager", "finance", "operative", "owner", "read_only", "supervisor", "surveyor"]);
    for (const role of ["", "director", "Owner", "toString", "__proto__"]) expect(homeForRole(role), role).toBeNull();
  });

  it.each([["owner", "director"], ["admin", "admin"], ["read_only", "reader"]] as const)(
    "%s opens the %s home with that home's own screens", async (role, home) => {
      state.actor.mockResolvedValue({ role });
      expect(homeForRole(role)).toBe(home);
      expect(hrefs(await page())).toEqual(homeLinks[home].map(link => link.href));
    });

  it("opens finance on its own home, which reads its work before saying anything", async () => {
    state.actor.mockResolvedValue({ role: "finance" });
    const html = await page();
    expect(html).toContain("Getting your work…");
    expect(html).not.toContain("Nothing is waiting");
  });

  it("only offers screens the menu already offers", () => {
    const known = new Set(officePlaces.flatMap(place => place.links));
    for (const links of Object.values(homeLinks)) for (const link of links) expect(known.has(link)).toBe(true);
  });

  it.each([["operative", "/office/phone"], ["supervisor", "/office/supervisor"], ["commercial_manager", "/office/supervisor"], ["surveyor", "/office/surveyor"]] as const)("sends %s straight to %s", async (role, home) => {
    state.actor.mockResolvedValue({ role });
    await expect(page()).rejects.toThrow(`REDIRECT ${home}`);
  });

  it("offers a client approver and an unknown role no office screen", async () => {
    state.actor.mockResolvedValue({ role: "client_approver" });
    expect(hrefs(await page())).toEqual([]);
    state.actor.mockResolvedValue({ role: "something_new" });
    const html = await page();
    expect(html).toContain("You don&#x27;t have access to this.");
    expect(hrefs(html)).toEqual([]);
  });

  it("takes the menu away only from a client approver and a role with no office work", async () => {
    const menu = async () => ((await OfficeLayout({ children: null })).props as { menu: boolean }).menu;
    for (const role of [...Object.keys(officeHomes), "something_new"]) {
      state.actor.mockResolvedValue({ role });
      expect(await menu(), role).toBe(!["client_approver", "something_new"].includes(role));
    }
    state.actor.mockRejectedValue(new Error("DATABASE_UNAVAILABLE"));
    expect(await menu()).toBe(true);
  });

  it("never guesses a role when the check refuses or fails", async () => {
    state.actor.mockRejectedValue(new Error("UNAUTHENTICATED"));
    const html = await page();
    expect(html).toContain("Your work didn&#x27;t load.");
    expect(hrefs(html)).toEqual(["/office"]);
  });
});
