import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.stubGlobal("React", React);
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); } }));
vi.mock("./prices-screen", () => ({ DesignedPrices: () => null }));
vi.mock("../home-screens", () => ({ DesignedMore: () => null }));
import Page, { dynamic } from "./page";
import MorePage from "../more/page";
import { DesignedPrices } from "./prices-screen";

afterEach(() => vi.unstubAllEnvs());

describe("V2-Q92-UI Your prices page gate", () => {
  it.each([undefined, "", "0", "false", "true", " 1"])("is not found with local V2 flag %s, and More has no link", flag => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", flag);
    expect(() => Page()).toThrow("NEXT_NOT_FOUND");
    expect(MorePage().props).toEqual({ prices: false, crew: false, accounts: false, customers: false });
  });

  it("shows the screen, and the More link, only with the exact local V2 flag", () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    expect(Page().type).toBe(DesignedPrices);
    expect(dynamic).toBe("force-dynamic");
    expect(MorePage().props).toEqual({ prices: true, crew: true, accounts: true, customers: true });
  });
});
