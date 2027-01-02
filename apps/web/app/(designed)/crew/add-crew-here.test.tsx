import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddCrewHere } from "./add-crew-here";
import { CREW_SAVED_EVENT, CrewStore, crewSavedEvent, crewSavedHandler, type CrewContact } from "./crew-contacts";

const jordan: CrewContact = { crewId: "00000000-0000-4000-8000-000000000021", revision: 1, displayName: "Jordan Fictional",
  trade: "Electrician", phone: "07700900123", email: null };
const request = vi.fn<typeof fetch>();
beforeEach(() => { request.mockReset(); vi.stubGlobal("React", React); });
afterEach(() => vi.unstubAllGlobals());

describe("CW-16 add crew where crew is missing", () => {
  it("offers one plain 'Add a crew member' button, closed until pressed", () => {
    const html = renderToStaticMarkup(<AddCrewHere/>);
    expect(html).toContain(">Add a crew member</button>");
    expect(html).toContain('class="btn primary"');
    expect(html).not.toContain("Add to crew");
  });
  it("a crew member saved anywhere on the screen joins every crew list on it, and junk on the event is ignored", async () => {
    const store = new CrewStore(request, "page-1");
    request.mockResolvedValueOnce(Response.json({ crew: [] }));
    await store.load();
    const handle = crewSavedHandler(store);
    handle(new CustomEvent(CREW_SAVED_EVENT, { detail: { crewId: 7 } }));
    handle(new CustomEvent(CREW_SAVED_EVENT, { detail: null }));
    expect(store.snapshot().crew).toEqual([]);
    handle(crewSavedEvent("page-1", jordan));
    handle(crewSavedEvent("page-1", jordan));
    expect(store.snapshot().crew).toEqual([jordan]);
  });
  it("outside review P1: a saved contact reaches only a live store of the page session that saved it", async () => {
    const firmB = new CrewStore(request, "page-B");
    request.mockResolvedValueOnce(Response.json({ crew: [] }));
    await firmB.load();
    const handle = crewSavedHandler(firmB);
    // Another firm's save, and events that name no page session at all, are refused.
    handle(crewSavedEvent("page-A", jordan));
    handle(new CustomEvent(CREW_SAVED_EVENT, { detail: jordan }));
    handle(new CustomEvent(CREW_SAVED_EVENT, { detail: { contact: jordan } }));
    handle(new CustomEvent(CREW_SAVED_EVENT, { detail: { pageSession: "", contact: jordan } }));
    expect(firmB.snapshot().crew).toEqual([]);
    // Unbound screens never take one either, even an event that names no session.
    const unbound = new CrewStore(request);
    crewSavedHandler(unbound)(new CustomEvent(CREW_SAVED_EVENT, { detail: { pageSession: undefined, contact: jordan } }));
    expect(unbound.snapshot().crew).toBeUndefined();
    handle(crewSavedEvent("page-B", jordan));
    expect(firmB.snapshot().crew).toEqual([jordan]);
    // Once firm B's screen has gone, nothing more lands in it.
    firmB.invalidate();
    handle(crewSavedEvent("page-B", { ...jordan, crewId: "00000000-0000-4000-8000-000000000022", displayName: "Sam Fictional" }));
    expect(firmB.snapshot().crew).toEqual([jordan]);
  });
});
