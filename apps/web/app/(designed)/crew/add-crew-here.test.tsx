import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddCrewHere } from "./add-crew-here";
import { CREW_SAVED_EVENT, CrewStore, crewSavedHandler, type CrewContact } from "./crew-contacts";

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
    handle(new CustomEvent(CREW_SAVED_EVENT, { detail: jordan }));
    handle(new CustomEvent(CREW_SAVED_EVENT, { detail: jordan }));
    expect(store.snapshot().crew).toEqual([jordan]);
  });
});
