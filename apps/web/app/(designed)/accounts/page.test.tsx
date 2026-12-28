import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.stubGlobal("React", React);
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); } }));
vi.mock("./accounts-screen", () => ({ AccountsScreen: () => null }));
import Page from "./page";
import { AccountsScreen } from "./accounts-screen";

afterEach(() => vi.unstubAllEnvs());

describe("V2-DF-11 accounts export page gate", () => {
  it.each([[undefined, "synthetic_demo"], ["0", "synthetic_demo"], ["true", "synthetic_demo"], ["1", "production"], ["1", undefined]])(
    "is not found with local V2 flag %s in %s", (flag, env) => {
      vi.stubEnv("JOBGUARD_LOCAL_V2", flag);
      vi.stubEnv("JOBGUARD_ENV", env);
      expect(() => Page()).toThrow("NEXT_NOT_FOUND");
    });
  it("shows the screen only on the local V2 practice stack", () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
    expect(Page().type).toBe(AccountsScreen);
  });
});
