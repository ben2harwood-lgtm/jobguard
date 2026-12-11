import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { loadGettingStarted, StepList } from "./start-screen";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("V2-DF-17 getting started screen", () => {
  it("reads the three setup sources and writes nothing", async () => {
    const request = vi.fn<typeof fetch>(async input => String(input) === "/api/firm-profile"
      ? json({ version: "firm-profile.v1", tradingName: "Harbour Build", addressLines: ["1 Quay Road"], contactEmail: "", contactPhone: "" })
      : String(input) === "/api/v2-backend/price-book" ? json({ rates: [{ kind: "labour" }], canEdit: true }) : json({ crew: [] }));
    const steps = await loadGettingStarted(request);
    expect(request.mock.calls.map(([path, init]) => [path, init?.method ?? "GET"])).toEqual([
      ["/api/firm-profile", "GET"], ["/api/v2-backend/price-book", "GET"], ["/api/v2-backend/crew", "GET"]]);
    expect(steps.map(step => step.state)).toEqual(["done", "done", "missing"]);
  });

  it("a refused or broken source shows as not checked", async () => {
    const request = vi.fn<typeof fetch>(async input => String(input) === "/api/firm-profile" ? json({ code: "UNAUTHENTICATED" }, 401)
      : String(input) === "/api/v2-backend/price-book" ? json({ nothing: true }) : Promise.reject(new Error("offline")));
    expect((await loadGettingStarted(request)).map(step => step.state)).toEqual(["unknown", "unknown", "unknown"]);
  });

  it("a firm with no saved profile is a step to do", async () => {
    const request = vi.fn<typeof fetch>(async input => String(input) === "/api/firm-profile" ? json(null) : json({ rates: [], crew: [] }));
    expect((await loadGettingStarted(request)).map(step => step.state)).toEqual(["missing", "missing", "missing"]);
  });

  it("links each step to the screen that sets it up and says what it unlocks", async () => {
    const steps = await loadGettingStarted(vi.fn<typeof fetch>(async input => String(input) === "/api/firm-profile" ? json(null) : json({ rates: [], crew: [] })));
    const html = renderToStaticMarkup(<StepList steps={steps}/>);
    for (const href of ["/firm-details", "/prices", "/crew"]) expect(html).toContain(`href="${href}"`);
    expect(html).toContain("To do");
    expect(html).toContain("Unlocks:");
  });
});
