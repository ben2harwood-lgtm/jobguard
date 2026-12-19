import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import Page, { dynamic } from "./page";
import { PriceBookMock } from "./price-book-mock";

vi.stubGlobal("React", React);
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); } }));

afterEach(() => vi.unstubAllEnvs());

describe("Your prices mock route", () => {
  it.each([undefined, "", "0", "true", " 1"])("refuses local V2 flag %s", flag => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", flag);
    vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
    expect(() => Page()).toThrow("NEXT_NOT_FOUND");
  });

  it.each([undefined, "", "production", "pilot_no_charge"])("refuses environment %s with the V2 flag on", environment => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    vi.stubEnv("JOBGUARD_ENV", environment);
    expect(() => Page()).toThrow("NEXT_NOT_FOUND");
  });

  it("renders the fixture screen at request time in local V2 practice", () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
    const page = Page();
    expect(page.type).toBe(PriceBookMock);
    expect(dynamic).toBe("force-dynamic");
    const html = renderToStaticMarkup(page);
    expect(html).toContain("<h1>Your prices</h1>");
    expect(html).toContain('aria-label="Carpentry rates"');
    expect(html).toContain("<strong>£87.50</strong> / each");
    expect(html).toContain('aria-label="Restore Strip wallpaper"');
  });
});
