import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.stubGlobal("React", React);
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); } }));
vi.mock("./prices-mock", () => ({ PricesMock: () => null }));
import Page, { dynamic } from "./page";
import { PricesMock } from "./prices-mock";

afterEach(() => vi.unstubAllEnvs());

describe("Q92-UI fixture route gate", () => {
  it.each([undefined, "", "0", "false", "true", " 1"])("refuses local V2 flag %s", flag => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", flag);
    expect(() => Page()).toThrow("NEXT_NOT_FOUND");
  });

  it("returns only the mock with the exact local V2 flag", () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    expect(Page().type).toBe(PricesMock);
    expect(dynamic).toBe("force-dynamic");
  });

  it("PH-1: refuses on the pilot even with the local V2 flag", () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    expect(() => Page()).toThrow("NEXT_NOT_FOUND");
  });
});
