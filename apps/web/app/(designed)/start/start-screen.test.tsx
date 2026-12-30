import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { loadGettingStarted, PageEnded, StepList } from "./start-screen";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
// The routes' real answers: GET /api/firm-profile is a firm-profile-view.v1 with the profile inside it.
const view = (profile: unknown, canSave = true) => json({ version: "firm-profile-view.v1", profile, isPractice: true, canSave });
const sources = (firm: Response | Promise<Response>, rates: unknown, crew: unknown) => vi.fn<typeof fetch>(async input =>
  String(input) === "/api/firm-profile" ? firm : String(input) === "/api/v2-backend/price-book" ? json(rates) : json(crew));
const saved = { version: "firm-profile.v1", tradingName: "Harbour Build", addressLines: ["1 Quay Road"], contactEmail: "", contactPhone: "" };

describe("V2-DF-17 getting started screen", () => {
  it("reads the three setup sources with this page's session and writes nothing", async () => {
    const request = sources(view(saved), { rates: [{ kind: "labour" }], canEdit: true }, { crew: [], canEdit: true });
    const steps = await loadGettingStarted("page-1", request);
    expect(request.mock.calls.map(([path, init]) => [path, init?.method ?? "GET", (init?.headers as Record<string, string>)["x-jobguard-page-session"]])).toEqual([
      ["/api/firm-profile", "GET", "page-1"], ["/api/v2-backend/price-book", "GET", "page-1"], ["/api/v2-backend/crew", "GET", "page-1"]]);
    expect(steps.map(step => step.state)).toEqual(["done", "done", "missing"]);
  });

  // #1370 desktop Codex P1 (7640748609): the profile is inside the view, so a saved firm reads as done and the list can
  // reach "All set up".
  it("reads the saved profile from inside the firm-profile view", async () => {
    const steps = await loadGettingStarted("page-1", sources(view(saved), { rates: [{ kind: "labour" }], canEdit: true }, { crew: [{ crewId: "a" }], canEdit: true }));
    expect(steps.map(step => step.state)).toEqual(["done", "done", "done"]);
    expect(steps[0]!.detail).toBe("Saved as Harbour Build.");
  });

  it("a refused, broken or malformed source shows as not checked", async () => {
    const request = sources(json({ code: "DATABASE_UNAVAILABLE" }, 503), { nothing: true }, { crew: [null], canEdit: true });
    expect((await loadGettingStarted("page-1", request)).map(step => step.state)).toEqual(["unknown", "unknown", "unknown"]);
    const broken = sources(Promise.reject(new Error("offline")), { rates: [null], canEdit: true }, { crew: [{}], canEdit: true });
    expect((await loadGettingStarted("page-1", broken)).map(step => step.state)).toEqual(["unknown", "unknown", "unknown"]);
    // The old flat profile shape is not the route's answer.
    expect((await loadGettingStarted("page-1", sources(json(saved), { rates: [], canEdit: true }, { crew: [], canEdit: true })))[0]!.state).toBe("unknown");
  });

  // P2: a sign-out or an account switch in another tab ends the page instead of showing another firm's setup.
  it("ends the page on a sign-out or an account switch", async () => {
    await expect(loadGettingStarted("page-1", sources(json({ code: "UNAUTHENTICATED" }, 401), { rates: [], canEdit: true }, { crew: [], canEdit: true })))
      .rejects.toMatchObject({ reason: "signed_out" });
    await expect(loadGettingStarted("page-1", sources(view(null), { code: "SESSION_CHANGED" }, { crew: [], canEdit: true }).mockImplementation(async input =>
      String(input) === "/api/v2-backend/price-book" ? json({ code: "SESSION_CHANGED" }, 409) : String(input) === "/api/firm-profile" ? view(null) : json({ crew: [], canEdit: true }))))
      .rejects.toBeInstanceOf(PageEnded);
  });

  it("a firm with no saved profile is a step to do", async () => {
    const steps = await loadGettingStarted("page-1", sources(view(null), { rates: [], canEdit: true }, { crew: [], canEdit: true }));
    expect(steps.map(step => step.state)).toEqual(["missing", "missing", "missing"]);
  });

  // P2: someone who can't change the firm (the example firm) isn't told to add things, and those aren't counted as to do.
  it("a read-only session gets no add actions", async () => {
    const steps = await loadGettingStarted("page-1", sources(view(null, false), { rates: [], canEdit: false }, { crew: [], canEdit: false }));
    expect(steps.map(step => [step.state, step.editable, step.action])).toEqual([["missing", false, "See your details"],
      ["missing", false, "See your prices"], ["missing", false, "See your crew"]]);
    expect(steps.every(step => step.detail.includes("sign in to your own firm"))).toBe(true);
  });

  it("links each step to the screen that sets it up and says what it unlocks", async () => {
    const steps = await loadGettingStarted("page-1", sources(view(null), { rates: [], canEdit: true }, { crew: [], canEdit: true }));
    const html = renderToStaticMarkup(<StepList steps={steps}/>);
    for (const href of ["/firm-details", "/prices", "/crew"]) expect(html).toContain(`href="${href}"`);
    expect(html).toContain("To do");
    expect(html).toContain("Unlocks:");
  });
  it("CW-46 pilot: never reads the crew list and shows no link to /crew, which stays shut until CREW-PS", async () => {
    const request = sources(view(saved), { rates: [{ kind: "labour" }], canEdit: true }, { crew: [], canEdit: true });
    const steps = await loadGettingStarted("page-1", request, false);
    expect(request.mock.calls.map(([input]) => String(input))).toEqual(["/api/firm-profile", "/api/v2-backend/price-book"]);
    const html = renderToStaticMarkup(<StepList steps={steps}/>);
    expect(html).not.toContain('href="/crew"');
    expect(html).toContain("Coming soon");
    expect(html).toContain("Adding your crew comes with the crew pages.");
  });
});
