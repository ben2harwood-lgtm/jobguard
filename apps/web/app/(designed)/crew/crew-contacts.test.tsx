import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CrewPicker } from "../jobs/[id]/work/work-plan";
import { CREW_PATH, CREW_SAVED_EVENT, CrewAddForm, CrewContext, CrewProvider, CrewSaveError, CrewStore, crewCommand, crewRefusal, crewSavedHandler,
  finishCrewSave, saveCrew,
  useCrewContacts, type CrewContact } from "./crew-contacts";
import { PageSessionContext } from "../page-session-context";
import { readFileSync } from "node:fs";
import { CrewList } from "./crew-screen";

const jordan: CrewContact = { crewId: "00000000-0000-4000-8000-000000000021", revision: 1, displayName: "Jordan Fictional",
  trade: "Electrician", phone: "07700900123", email: "jordan@crew.example.invalid" };
const sam: CrewContact = { ...jordan, crewId: "00000000-0000-4000-8000-000000000022", displayName: "Sam Fictional", trade: "Plasterer" };
const draft = { displayName: " Jordan Fictional ", trade: "Electrician", phone: "07700 900123", email: "" };
const request = vi.fn<typeof fetch>();
// Each screen owns one store; a test renders its components inside that store's provider.
let store: CrewStore;
const within = (store: CrewStore, node: React.ReactNode) =>
  renderToStaticMarkup(<CrewContext.Provider value={store}>{node}</CrewContext.Provider>);
const show = (node: React.ReactNode) => within(store, node);
const add = async (screen: CrewStore) => { screen.saved(await saveCrew(draft, { current: null }, "page-1")); };

beforeEach(() => { request.mockReset(); vi.stubGlobal("fetch", request); vi.stubGlobal("React", React); store = new CrewStore(request, "page-1"); });
afterEach(() => vi.unstubAllGlobals());

describe("V2-C3C-UI crew contacts", () => {
  it("the add form asks for name, trade, made-up phone and an optional .invalid email", () => {
    const html = show(<CrewAddForm/>);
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
    await expect(saveCrew(draft, pending, "page-1")).rejects.toBeInstanceOf(CrewSaveError);
    await saveCrew(draft, pending, "page-1");
    const [first, second] = request.mock.calls.map(([url, init]) => ({ url, body: JSON.parse(String(init!.body)) }));
    expect(first!.url).toBe(CREW_PATH);
    expect(second!.body.commandId).toBe(first!.body.commandId);
    expect(second!.body.crewId).toBe(first!.body.crewId);
    expect(pending.current).toBeNull();
  });

  it("shows the CHECK's refusal of a real-looking phone or email in plain words", async () => {
    request.mockResolvedValueOnce(Response.json({ code: "CREW_CONTACT_INVALID" }, { status: 400 }));
    const refused = await saveCrew({ ...draft, phone: "07911123456", email: "jordan@gmail.com" }, { current: null }, "page-1")
      .then(() => "saved", (error: CrewSaveError) => error.message);
    expect(refused).toBe("CREW_CONTACT_INVALID");
    expect(crewRefusal(refused)).toBe("Check the details. The phone must be a made-up practice number, such as 07700 900123, " +
      "01632 960123 or 020 7946 0123, and an email must end in .invalid. Nothing was saved.");
    expect(crewRefusal("FORBIDDEN")).toContain("Only the signed-in builder can add crew");
    expect(crewRefusal(undefined)).toBe("The crew member could not be saved. Check your connection and try again.");
  });

  // CREW-PS: a screen that knows the session it was loaded under sends it with every read and save, so the server can
  // refuse it after a sign-in to another firm in a second tab, and the builder is told plainly that nothing was saved.
  it("CREW-PS: a bound screen sends its page session on the read and the save, and a switched session is explained", async () => {
    const bound = new CrewStore(request, "page-binding");
    request.mockResolvedValueOnce(Response.json({ crew: [] }));
    await bound.load();
    expect(new Headers(request.mock.calls[0]![1]!.headers).get("x-jobguard-page-session")).toBe("page-binding");
    request.mockResolvedValueOnce(Response.json({ code: "SESSION_CHANGED" }, { status: 409 }));
    const refused = await saveCrew(draft, { current: null }, "page-binding").then(() => "saved", (error: CrewSaveError) => error.message);
    const init = request.mock.calls[1]![1]!;
    expect(new Headers(init.headers).get("x-jobguard-page-session")).toBe("page-binding");
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
    expect(refused).toBe("SESSION_CHANGED");
    expect(crewRefusal(refused)).toBe("You signed in to a different account in another tab. Nothing was saved. Reload this page to add crew to that account.");
    // Outside review P1: a screen that doesn't know its page's session (once, the job plan's picker) reads and saves
    // nothing, and says why, instead of acting for whichever firm is signed in now.
    const unbound = new CrewStore(request);
    await unbound.load();
    expect(unbound.snapshot()).toMatchObject({ failed: true, complete: false });
    expect(await saveCrew(draft, { current: null }).then(() => "saved", (error: CrewSaveError) => error.message)).toBe("SESSION_CHANGED");
    expect(request).toHaveBeenCalledTimes(2);
  });

  // Outside review P1: the job plan's picker and "Add a crew member" have no pageSession prop; they take the page's
  // own session from the Shell around them, so a screen left open after a switch is refused like the crew page.
  it("CREW-PS: a crew screen inside a page takes that page's session from the Shell, and the Shell provides it", () => {
    const Shown = () => <>{useCrewContacts().pageSession ?? "none"}</>;
    expect(renderToStaticMarkup(<PageSessionContext.Provider value="page-shell"><CrewProvider><Shown/></CrewProvider></PageSessionContext.Provider>))
      .toBe("page-shell");
    expect(renderToStaticMarkup(<PageSessionContext.Provider value="page-shell"><CrewProvider pageSession="page-own"><Shown/></CrewProvider></PageSessionContext.Provider>))
      .toBe("page-own");
    expect(renderToStaticMarkup(<CrewProvider><Shown/></CrewProvider>)).toBe("none");
    const shell = readFileSync("app/(designed)/designed-ui.tsx", "utf8");
    expect(shell).toContain("<PageSessionContext.Provider value={workspace?.session.pageSession}>{children}</PageSessionContext.Provider>");
  });

  it("a saved contact is in the crew list and the work plan's picker at once, without a reload", async () => {
    request.mockResolvedValueOnce(Response.json({ crew: [sam] }));
    await store.load();
    expect(show(<CrewPicker disabled={false}/>)).not.toContain("Jordan Fictional");
    request.mockResolvedValueOnce(Response.json(jordan, { status: 201 }));
    await add(store);
    expect(request).toHaveBeenCalledTimes(2);
    const picker = show(<CrewPicker disabled={false}/>);
    expect(picker).toContain(`<option value="${jordan.crewId}">Jordan Fictional · Electrician</option>`);
    expect(picker.indexOf("Jordan Fictional")).toBeLessThan(picker.indexOf("Sam Fictional"));
    expect(picker).toContain("Add someone");
    const list = show(<CrewList/>);
    expect(list).toContain("<strong>Jordan Fictional</strong><span>Electrician</span>");
    expect(list).not.toContain("07700900123");
    store.saved({ ...jordan, revision: 2, trade: "Electrical" });
    const corrected = show(<CrewList/>);
    expect(corrected.match(/<strong>Jordan Fictional<\/strong>/gu)).toHaveLength(1);
    expect(corrected).toContain("<strong>Jordan Fictional</strong><span>Electrical</span>");
  });

  it("Codex P2: a contact saved while the first read is in flight survives that read, and the read still runs", async () => {
    let answer!: (response: Response) => void;
    request.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }))
      .mockResolvedValueOnce(Response.json(jordan, { status: 201 }));
    const read = store.load();
    await add(store);
    answer(Response.json({ crew: [sam, { ...jordan, revision: 0 }] }));
    await read;
    const list = show(<CrewList/>);
    expect(list).toContain("<strong>Jordan Fictional</strong><span>Electrician</span>");
    expect(list).toContain("<strong>Sam Fictional</strong>");
    // Saved before any read: the read is not skipped, and the server's full list (which holds the save) replaces it.
    store = new CrewStore(request, "page-1");
    request.mockResolvedValueOnce(Response.json(jordan, { status: 201 })).mockResolvedValueOnce(Response.json({ crew: [sam, jordan] }));
    await add(store);
    await store.load();
    expect(request).toHaveBeenCalledTimes(4);
    expect(show(<CrewList/>)).toContain("<strong>Sam Fictional</strong>");
    expect(show(<CrewList/>)).toContain("<strong>Jordan Fictional</strong>");
  });

  it("the picker stays out of the form until the full crew loads, so it never clears a crew assignment", async () => {
    const html = show(<CrewPicker assigneeRef={jordan.crewId} disabled={false}/>);
    expect(html).toMatch(/<select name="assigneeRef" disabled=""/u);
    store.saved(sam);
    expect(show(<CrewPicker assigneeRef={jordan.crewId} disabled={false}/>)).toMatch(/<select name="assigneeRef" disabled=""/u);
    request.mockResolvedValueOnce(Response.json({ crew: [sam] }));
    await store.load();
    const loaded = show(<CrewPicker assigneeRef={jordan.crewId} disabled={false}/>);
    expect(loaded).not.toMatch(/<select name="assigneeRef" disabled=""/u);
    expect(loaded).toContain(`<option value="${jordan.crewId}" selected="">Crew member assigned</option>`);
  });

  it("desktop Codex P1s: each screen reads its own firm's crew; a reply after its screen has gone lands nowhere", async () => {
    // Firm A's work plan screen, with its read still in flight.
    let late!: (response: Response) => void;
    request.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
    const firmA = new CrewStore(request, "page-A");
    const pending = firmA.load();
    // Another tab signs into firm B; this tab navigates, so A's screen unmounts and B's screen mounts with its own store.
    firmA.invalidate();
    const firmB = new CrewStore(request, "page-B");
    request.mockResolvedValueOnce(Response.json({ crew: [sam] }));
    const waiting = within(firmB, <CrewPicker disabled={false}/>);
    expect(waiting).not.toContain("Jordan Fictional");
    expect(waiting).toMatch(/<select name="assigneeRef" disabled=""/u);
    await firmB.load();
    late(Response.json({ crew: [jordan] }));
    await pending;
    expect(within(firmB, <CrewList/>)).toContain("<strong>Sam Fictional</strong>");
    expect(within(firmB, <CrewList/>)).not.toContain("<strong>Jordan Fictional</strong>");
    // A's late reply did not land in A's dropped store either, and nothing is shared between stores.
    expect(within(firmA, <CrewList/>)).not.toContain("<strong>Jordan Fictional</strong>");
    expect(within(new CrewStore(request, "page-1"), <CrewPicker disabled={false}/>)).not.toContain("Sam Fictional ·");
  });

  it("outside review P1: a firm A save that lands after the switch to firm B shows nowhere", async () => {
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    // Firm A's screen, loaded under its own page session, starts a save whose reply is slow.
    const firmA = new CrewStore(request, "page-A");
    request.mockResolvedValueOnce(Response.json({ crew: [] }));
    await firmA.load();
    let late!: (response: Response) => void;
    request.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
    const saving = saveCrew(draft, { current: null }, "page-A").then(contact => finishCrewSave(firmA, "page-A", contact));
    // The tab switches to firm B: A's screen goes, B's screen mounts with a different page session and listens.
    firmA.invalidate();
    const firmB = new CrewStore(request, "page-B");
    page.addEventListener(CREW_SAVED_EVENT, crewSavedHandler(firmB));
    const heard = vi.fn();
    page.addEventListener(CREW_SAVED_EVENT, heard);
    const robin: CrewContact = { ...sam, displayName: "Robin Fictional", phone: "01632960123", email: null };
    request.mockResolvedValueOnce(Response.json({ crew: [robin] }));
    await firmB.load();
    // Firm A's save now succeeds.
    late(Response.json(jordan, { status: 201 }));
    expect(await saving).toBe(false);
    expect(heard).not.toHaveBeenCalled();
    const shownB = JSON.stringify(firmB.snapshot());
    for (const detail of [jordan.displayName, jordan.phone, jordan.email!, jordan.crewId]) expect(shownB).not.toContain(detail);
    expect(within(firmB, <CrewList/>)).toContain("<strong>Robin Fictional</strong>");
    expect(JSON.stringify(firmA.snapshot())).not.toContain(jordan.phone);
  });

  it("outside review P1: a save that lands on its own live screen shows there and tells that page session only", async () => {
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    const heard: unknown[] = [];
    page.addEventListener(CREW_SAVED_EVENT, event => heard.push((event as CustomEvent).detail));
    request.mockResolvedValueOnce(Response.json({ crew: [] }));
    await store.load();
    request.mockResolvedValueOnce(Response.json(jordan, { status: 201 }));
    expect(await saveCrew(draft, { current: null }, "page-1").then(contact => finishCrewSave(store, "page-1", contact))).toBe(true);
    expect(store.snapshot().crew).toEqual([jordan]);
    expect(heard).toEqual([{ pageSession: "page-1", contact: jordan }]);
    // A reply for a session this screen was not loaded under is not shown or announced.
    expect(finishCrewSave(store, "page-2", sam)).toBe(false);
    expect(heard).toHaveLength(1);
  });

  it("desktop Codex P2: someone added while the list is loading is still sent with the task save", async () => {
    store.saved(jordan);
    const html = show(<CrewPicker disabled={false}/>);
    // The select is disabled (so left out of the form) until the full list loads ...
    expect(html).toMatch(/<select name="assigneeRef" disabled=""/u);
    // ... and with nothing picked there is no hidden field, so the task keeps its crew member.
    expect(html).not.toContain('type="hidden"');
  });

  it("desktop Codex P2: the add form never blocks the enclosing task form's validation", () => {
    const html = show(<CrewAddForm/>);
    expect(html).not.toMatch(/\srequired=""/u);
    expect(html).toContain('aria-required="true"');
    expect(html).not.toContain('type="email"');
  });

  it("pre-review P2: while the list loads, an assigned crew member is still shown as assigned", () => {
    const html = show(<CrewPicker assigneeRef={jordan.crewId} disabled={false}/>);
    expect(html).toContain(`<option value="${jordan.crewId}" selected="">Crew member assigned</option>`);
  });

  it("desktop Codex P2: a failed read stays shown after a save, with a retry that fills in the rest", async () => {
    request.mockResolvedValueOnce(Response.json({ code: "UNAVAILABLE" }, { status: 503 }));
    await store.load();
    request.mockResolvedValueOnce(Response.json(jordan, { status: 201 }));
    await add(store);
    const partial = show(<CrewList/>);
    expect(partial).toContain("Your crew could not load, so only the people you just added are shown.");
    expect(partial).toContain(">Try again</button>");
    expect(partial).toContain("<strong>Jordan Fictional</strong>");
    const picker = show(<CrewPicker disabled={false}/>);
    expect(picker).toMatch(/<select name="assigneeRef" disabled=""/u);
    expect(picker).toContain("Your crew could not load. The task keeps its crew member.");
    request.mockResolvedValueOnce(Response.json({ crew: [sam, jordan] }));
    await store.load();
    const full = show(<CrewList/>);
    expect(full).not.toContain("could not load");
    expect(full).toContain("<strong>Sam Fictional</strong>");
  });
});
