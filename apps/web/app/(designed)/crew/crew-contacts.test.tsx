import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CrewPicker } from "../jobs/[id]/work/work-plan";
import { CREW_PATH, crewScopeHeader } from "../../lib/crew-request";
import { CrewAddForm, CrewSaveError, CrewStoreContext, createCrewStore, crewCommand, crewRefusal,
  type CrewContact } from "./crew-contacts";
import { CrewList } from "./crew-screen";

const jordan: CrewContact = { crewId: "00000000-0000-4000-8000-000000000021", revision: 1, displayName: "Jordan Fictional",
  trade: "Electrician", phone: "07700900123", email: "jordan@crew.example.invalid" };
const sam: CrewContact = { ...jordan, crewId: "00000000-0000-4000-8000-000000000022", displayName: "Sam Fictional", trade: "Plasterer" };
const draft = { displayName: " Jordan Fictional ", trade: "Electrician", phone: "07700 900123", email: "" };
const request = vi.fn<typeof fetch>();

let store: ReturnType<typeof createCrewStore>;
const render = (child: React.ReactNode, workspace = store) =>
  renderToStaticMarkup(<CrewStoreContext.Provider value={workspace}>{child}</CrewStoreContext.Provider>);

beforeEach(() => { store = createCrewStore("firm-a"); request.mockReset(); vi.stubGlobal("fetch", request); vi.stubGlobal("React", React); });
afterEach(() => vi.unstubAllGlobals());

describe("V2-C3C-UI crew contacts", () => {
  it("the add form asks for name, trade, made-up phone and an optional .invalid email", () => {
    const html = render(<CrewAddForm/>);
    for (const label of ["Name", "Trade", "Phone (made-up practice number)", "Email (optional, ends in .invalid)"]) {
      expect(html).toContain(label);
    }
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Add to crew<\/button>/u);
    expect(html).not.toContain("<form");
  });

  it("sends crew-contact.v1 unchanged, and a retry of the same details keeps its commandId", async () => {
    expect(crewCommand(draft, { commandId: "c", crewId: "k" })).toEqual({ version: "crew-contact.v1", commandId: "c", crewId: "k",
      expectedRevision: 0, displayName: "Jordan Fictional", trade: "Electrician", phone: "07700 900123", email: null });
    const pending = { current: null as { payload: string; commandId: string; crewId: string } | null };
    request.mockResolvedValueOnce(Response.json({ code: "CREW_CONTACT_UNAVAILABLE" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json(jordan, { status: 201 }));
    await expect(store.save(draft, pending)).rejects.toBeInstanceOf(CrewSaveError);
    await store.save(draft, pending);
    const [first, second] = request.mock.calls.map(([url, init]) => ({ url, body: JSON.parse(String(init!.body)) }));
    expect(first!.url).toBe(CREW_PATH);
    expect(second!.body.commandId).toBe(first!.body.commandId);
    expect(second!.body.crewId).toBe(first!.body.crewId);
    expect(pending.current).toBeNull();
  });

  it("shows the CHECK's refusal of a real-looking phone or email in plain words", async () => {
    request.mockResolvedValueOnce(Response.json({ code: "CREW_CONTACT_INVALID" }, { status: 400 }));
    const refused = await store.save({ ...draft, phone: "07911123456", email: "jordan@gmail.com" }, { current: null })
      .then(() => "saved", (error: CrewSaveError) => error.message);
    expect(refused).toBe("CREW_CONTACT_INVALID");
    expect(crewRefusal(refused)).toBe("Check the details. The phone must be a made-up practice number, such as 07700 900123, " +
      "01632 960123 or 020 7946 0123, and an email must end in .invalid. Nothing was saved.");
    expect(crewRefusal("FORBIDDEN")).toContain("Only the signed-in builder can add crew");
    expect(crewRefusal(undefined)).toBe("The crew member could not be saved. Check your connection and try again.");
  });

  it("a saved contact is in the crew list and the work plan's picker at once, without a reload", async () => {
    request.mockResolvedValueOnce(Response.json({ crew: [sam] }));
    await store.load();
    expect(render(<CrewPicker disabled={false}/>)).not.toContain("Jordan Fictional");
    request.mockResolvedValueOnce(Response.json(jordan, { status: 201 }));
    await store.save(draft, { current: null });
    expect(request).toHaveBeenCalledTimes(2);
    const picker = render(<CrewPicker disabled={false}/>);
    expect(picker).toContain(`<option value="${jordan.crewId}">Jordan Fictional · Electrician</option>`);
    expect(picker.indexOf("Jordan Fictional")).toBeLessThan(picker.indexOf("Sam Fictional"));
    expect(picker).toContain("Add someone");
    const list = render(<CrewList/>);
    expect(list).toContain("<strong>Jordan Fictional</strong><span>Electrician</span>");
    expect(list).not.toContain("07700900123");
    request.mockResolvedValueOnce(Response.json({ ...jordan, revision: 2, trade: "Electrical" }, { status: 201 }));
    await store.save({ ...draft, trade: "Electrical" }, { current: null });
    const corrected = render(<CrewList/>);
    expect(corrected.match(/<strong>Jordan Fictional<\/strong>/gu)).toHaveLength(1);
    expect(corrected).toContain("<strong>Jordan Fictional</strong><span>Electrical</span>");
  });

  it("Codex P2: a contact saved while the first read is in flight survives that read, and the read still runs", async () => {
    let answer!: (response: Response) => void;
    request.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }))
      .mockResolvedValueOnce(Response.json(jordan, { status: 201 }));
    const read = store.load();
    await store.save(draft, { current: null });
    answer(Response.json({ crew: [sam, { ...jordan, revision: 0 }] }));
    await read;
    const list = render(<CrewList/>);
    expect(list).toContain("<strong>Jordan Fictional</strong><span>Electrician</span>");
    expect(list).toContain("<strong>Sam Fictional</strong>");
    // Saved before any read: the read is not skipped, and the server's full list (which holds the save) replaces it.
    store = createCrewStore("firm-a");
    request.mockResolvedValueOnce(Response.json(jordan, { status: 201 })).mockResolvedValueOnce(Response.json({ crew: [sam, jordan] }));
    await store.save(draft, { current: null });
    await store.load();
    expect(request).toHaveBeenCalledTimes(4);
    expect(render(<CrewList/>)).toContain("<strong>Sam Fictional</strong>");
    expect(render(<CrewList/>)).toContain("<strong>Jordan Fictional</strong>");
  });

  it("the picker stays out of the form until the full crew loads, so it never clears a crew assignment", async () => {
    const html = render(<CrewPicker assigneeRef={jordan.crewId} disabled={false}/>);
    expect(html).toMatch(/<select name="assigneeRef" disabled=""/u);
    request.mockResolvedValueOnce(Response.json(sam, { status: 201 }));
    await store.save(draft, { current: null });
    expect(render(<CrewPicker assigneeRef={jordan.crewId} disabled={false}/>)).toMatch(/<select name="assigneeRef" disabled=""/u);
    request.mockResolvedValueOnce(Response.json({ crew: [sam] }));
    await store.load();
    const loaded = render(<CrewPicker assigneeRef={jordan.crewId} disabled={false}/>);
    expect(loaded).not.toMatch(/<select name="assigneeRef" disabled=""/u);
    expect(loaded).toContain(`<option value="${jordan.crewId}" selected="">Crew member assigned</option>`);
  });

  it("desktop Codex P1: after another tab signs into a different firm, the next screen shows only that firm's crew", async () => {
    request.mockResolvedValueOnce(Response.json({ crew: [jordan] }));
    await store.load();
    expect(render(<CrewPicker disabled={false}/>)).toContain("Jordan Fictional");
    // Start another read under A, then leave its screen while both a read and a save are pending.
    let lateRead!: (response: Response) => void;
    let lateSave!: (response: Response) => void;
    request.mockImplementationOnce(() => new Promise(resolve => { lateRead = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { lateSave = resolve; }));
    const staleRead = store.load();
    const staleSave = store.save(draft, { current: null });

    const next = createCrewStore("firm-b");
    let answer!: (response: Response) => void;
    request.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    const read = next.load();
    expect(read).not.toBe(staleRead);
    expect(request.mock.calls.slice(1).map(([, init]) => new Headers(init?.headers).get(crewScopeHeader)))
      .toEqual(["firm-a", "firm-a", "firm-b"]);
    const waiting = render(<CrewPicker disabled={false}/>, next);
    expect(waiting).not.toContain("Jordan Fictional");
    expect(waiting).toMatch(/<select name="assigneeRef" disabled=""/u);

    store.close(); // The provider does this when the authenticated screen unmounts.
    expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    expect(request.mock.calls[2]?.[1]?.signal?.aborted).toBe(true);

    lateRead(Response.json({ crew: [jordan] }));
    lateSave(Response.json(jordan, { status: 201 }));
    await staleRead;
    await expect(staleSave).resolves.toBeUndefined();
    expect(store.snapshot().crew).toBeUndefined();
    expect(next.snapshot()).toEqual({ failed: false, complete: false });
    answer(Response.json({ crew: [sam] }));
    await read;
    const firmB = render(<CrewList/>, next);
    expect(firmB).toContain("<strong>Sam Fictional</strong>");
    expect(firmB).not.toContain("<strong>Jordan Fictional</strong>");
  });

  it("desktop Codex P2: a failed read stays shown after a save, with a retry that fills in the rest", async () => {
    request.mockResolvedValueOnce(Response.json({ code: "UNAVAILABLE" }, { status: 503 }));
    await store.load();
    request.mockResolvedValueOnce(Response.json(jordan, { status: 201 }));
    await store.save(draft, { current: null });
    const partial = render(<CrewList/>);
    expect(partial).toContain("Your crew could not load, so only the people you just added are shown.");
    expect(partial).toContain(">Try again</button>");
    expect(partial).toContain("<strong>Jordan Fictional</strong>");
    const picker = render(<CrewPicker disabled={false}/>);
    expect(picker).toMatch(/<select name="assigneeRef" disabled=""/u);
    expect(picker).toContain("Your crew could not load. The task keeps its crew member.");
    request.mockResolvedValueOnce(Response.json({ crew: [sam, jordan] }));
    await store.load();
    const full = render(<CrewList/>);
    expect(full).not.toContain("could not load");
    expect(full).toContain("<strong>Sam Fictional</strong>");
  });
});
