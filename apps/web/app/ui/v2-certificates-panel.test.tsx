import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { V2CertificatesPanel } from "./v2-certificates-panel";
import { certificateStorageKey, serialiseCertificateTicks } from "./v2-certificates";

// Exercise V2CertificatesPanel's real hooks, fetch and localStorage interactions.
const hooks = vi.hoisted(() => ({ values: [] as unknown[], slot: 0, effects: [] as Array<() => void | (() => void)>, collecting: true }));
vi.mock("react", async original => ({ ...(await original<typeof import("react")>()),
  useRef: () => ({ current: {} }),
  useState: (initial: unknown) => {
    const slot = hooks.slot++;
    if (!(slot in hooks.values)) hooks.values[slot] = initial;
    return [hooks.values[slot], (value: unknown) => { hooks.values[slot] = typeof value === "function" ? value(hooks.values[slot]) : value; }];
  },
  useEffect: (effect: () => void | (() => void)) => { if (hooks.collecting) hooks.effects.push(effect); },
}));

const jobId = "11111111-1111-4111-8111-111111111111";
const planPath = `/api/v2-backend/jobs/${jobId}/work-plan`;

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

let cleanups: Array<() => void> = [];
let storage: ReturnType<typeof memoryStorage>;
const request = vi.fn<typeof fetch>();

function render() {
  hooks.slot = 0;
  const wrapper = V2CertificatesPanel({ jobId });
  expect(wrapper.key).toBe(jobId);
  const Draft = wrapper.type as (props: { jobId: string }) => React.ReactElement;
  return Draft(wrapper.props as { jobId: string });
}

function elements(node: React.ReactNode): React.ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return [];
  return [node as React.ReactElement<Record<string, unknown>>, ...elements(node.props.children)];
}

function text(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) return text(node.props.children);
  return node == null || typeof node === "boolean" ? "" : String(node);
}

const shown = () => elements(render());
const legends = () => shown().filter(node => node.type === "legend").map(node => text(node.props.children as React.ReactNode));
const alerts = () => shown().filter(node => node.props.role === "alert").map(node => text(node.props.children as React.ReactNode));
const paragraphs = () => shown().filter(node => node.type === "p").map(node => text(node.props.children as React.ReactNode));

async function mount() {
  render();
  hooks.collecting = false;
  cleanups = hooks.effects.map(effect => effect()).filter((cleanup): cleanup is () => void => typeof cleanup === "function");
  await vi.waitFor(() => expect(shown().find(node => node.type === "section")?.props["aria-busy"]).toBe(false));
  // Run the storage effect again with the loaded job, without repeating the initial fetch.
  hooks.effects = [];
  hooks.collecting = true;
  render();
  hooks.collecting = false;
  const cleanup = hooks.effects[1]?.();
  if (cleanup) cleanups.push(cleanup);
}

beforeEach(() => {
  hooks.values = [];
  hooks.effects = [];
  hooks.collecting = true;
  request.mockReset();
  request.mockImplementation(async () => proofResponse(null));
  storage = memoryStorage();
  vi.stubGlobal("React", React);
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("localStorage", storage);
});

afterEach(() => {
  cleanups.forEach(cleanup => cleanup());
  cleanups = [];
  vi.unstubAllGlobals();
});

function proofResponse(answer: boolean | null, upload: unknown = null) {
  return Response.json({ version: "practice-proof-view.v1", jobId,
    statement: answer === null ? null : { includesElectricalWork: answer },
    requiredEvidenceType: answer === false ? "completion_photo" : "electrical_certificate",
    upload, completion: null });
}

describe("D4 electrical proof on Records", () => {
  it.each([[true, "Yes"], [false, "No"], [null, "Not answered yet"]] as const)(
    "reads the saved answer %s even before a plan exists", async (answer, label) => {
      request.mockResolvedValueOnce(Response.json({ planMade: false })).mockResolvedValueOnce(proofResponse(answer));
      await mount();
      expect(request).toHaveBeenCalledWith(`/api/jobs/${jobId}/proof`, { cache: "no-store" });
      expect(text(render())).toContain(`Electrical work: ${label}`);
    });

  const key = certificateStorageKey(jobId, "trades.v1");
  const gotIt = { status: "got_it", reason: "" } as const;
  const draft = serialiseCertificateTicks({ electrical: gotIt, gas: gotIt }, "trades.v1");
  async function withDraft(response: Response) {
    storage.setItem(key, draft);
    request.mockResolvedValueOnce(Response.json({ planMade: true, templateKey: "trades.v1" }))
      .mockResolvedValueOnce(response);
    await mount();
  }

  it("retains Got it until the reminder is seen, even for a Yes without a matching file", async () => {
    let visible!: (entries: { intersectionRatio: number }[]) => void;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: typeof visible) { visible = callback; }
      observe() {}
      disconnect() {}
    });
    await withDraft(proofResponse(true, { state: "verified", matchesRequirement: false }));
    visible([{ intersectionRatio: 0 }]);
    expect(storage.getItem(key)).toBe(draft);
    visible([{ intersectionRatio: 1 }]);
    expect(text(render())).toContain("Got it. Please add your proof");
    expect(JSON.parse(storage.getItem(key)!).ticks).toEqual({ gas: gotIt });
  });

  it("retires a matching tick without asking for the same file again", async () => {
    await withDraft(proofResponse(true, { state: "verified", matchesRequirement: true }));
    expect(text(render())).toContain("Certificate file attached.");
    expect(text(render())).not.toContain("Your old tick");
    expect(JSON.parse(storage.getItem(key)!).ticks).toEqual({ gas: gotIt });
  });

  it.each(["unavailable", "wrong job"])("keeps the draft when proof is %s", async failure => {
    await withDraft(failure === "unavailable" ? new Response(null, { status: 503 }) :
      Response.json({ ...await proofResponse(false).json(), jobId: "other" }));
    expect(alerts()).toContain("We could not load the job’s proof. Reload to try again.");
    expect(storage.getItem(key)).toBe(draft);
  });

  it("keeps a device reason visible when it differs from the job and offers the usual proof question", async () => {
    storage.setItem(certificateStorageKey(jobId), serialiseCertificateTicks({
      electrical: { status: "not_needed", reason: "No sockets moved" },
    }));
    request.mockResolvedValueOnce(Response.json({ planMade: true, templateKey: "splashback-decorating.v1" }))
      .mockResolvedValueOnce(proofResponse(true));
    await mount();
    expect(text(render())).toContain("Not needed. No sockets moved");
    expect(shown().find(node => node.type === "a")?.props.href).toBe(`/jobs/${jobId}/work#work-proof`);
    expect(shown().some(node => node.props.id === "certificate-electrical")).toBe(false);
  });
});

describe("CE-01 V2CertificatesPanel template selection", () => {
  it("uses the trades.v1 checklist and storage key when the job's plan template is trades.v1", async () => {
    storage.setItem(certificateStorageKey(jobId, "splashback-decorating.v1"),
      serialiseCertificateTicks({ "tile-data": { status: "got_it", reason: "" } }, "splashback-decorating.v1"));
    storage.setItem(certificateStorageKey(jobId, "trades.v1"),
      serialiseCertificateTicks({ "product-data": { status: "got_it", reason: "" } }, "trades.v1"));
    request.mockResolvedValueOnce(Response.json({ planMade: true, templateKey: "trades.v1" }));

    await mount();

    expect(request).toHaveBeenCalledWith(planPath, { cache: "no-store" });
    expect(shown().some(node => node.props.id === "certificate-electrical")).toBe(false);
    expect(legends()).toEqual([
      "Gas Safe check",
      "Building control completion certificate",
      "Manufacturer's product data sheets and warranties",
      "Waste transfer note",
    ]);
    expect(legends()).not.toContain("Manufacturer's tile adhesive and grout data sheets");
    expect(legends()).not.toContain("Paint product data and colour references");

    const productSelect = shown().find(node => node.type === "select" && node.props.id === "certificate-product-data");
    expect(productSelect?.props.value).toBe("got_it");

    const buildingSelect = shown().find(node => node.type === "select" && node.props.id === "certificate-building-control");
    (buildingSelect!.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "got_it" } });

    expect(JSON.parse(storage.getItem(certificateStorageKey(jobId, "trades.v1"))!)).toEqual({
      version: "v2-certificates.v1",
      ticks: {
        "building-control": { status: "got_it", reason: "" },
        "product-data": { status: "got_it", reason: "" },
      },
    });
    // Splashback storage for the same job stays untouched.
    expect(JSON.parse(storage.getItem(certificateStorageKey(jobId, "splashback-decorating.v1"))!)).toEqual({
      version: "v2-certificates.v1",
      ticks: { "tile-data": { status: "got_it", reason: "" } },
    });
  });

  it("uses the splashback-decorating.v1 checklist when the job's stored plan uses splashback-decorating.v1", async () => {
    request.mockResolvedValueOnce(Response.json({ planMade: true, templateKey: "splashback-decorating.v1" }));

    await mount();

    expect(shown().some(node => node.props.id === "certificate-electrical")).toBe(false);
    expect(legends()).toEqual([
      "Gas Safe check",
      "Manufacturer's tile adhesive and grout data sheets",
      "Paint product data and colour references",
      "Waste transfer note",
    ]);
    const tileSelect = shown().find(node => node.type === "select" && node.props.id === "certificate-tile-data");
    (tileSelect!.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "got_it" } });
    expect(JSON.parse(storage.getItem(certificateStorageKey(jobId, "splashback-decorating.v1"))!)).toEqual({
      version: "v2-certificates.v1",
      ticks: { "tile-data": { status: "got_it", reason: "" } },
    });
  });

  it("does not show the splashback checklist when no work plan has been made yet", async () => {
    for (const response of [
      Response.json({ planMade: false }),
      Response.json({ code: "QUOTE_REVISION_NOT_FOUND" }, { status: 404 }),
    ]) {
      hooks.values = [];
      hooks.effects = [];
      hooks.collecting = true;
      request.mockClear();
      request.mockResolvedValueOnce(response);

      await mount();

      expect(legends()).toEqual([]);
      expect(alerts()).toEqual([]);
      expect(paragraphs().some(line => line.includes("Make this job's work plan first"))).toBe(true);
    }
  });

  it("does not fall back to splashback-decorating for an unknown plan template", async () => {
    request.mockResolvedValueOnce(Response.json({ planMade: true, templateKey: "joinery.v1" }));

    await mount();

    expect(legends()).toEqual([]);
    expect(alerts()).toEqual([]);
    expect(paragraphs().some(line => line.includes("No standard certificates checklist"))).toBe(true);
  });

  it("shows an error and hides the checklist if the work plan cannot be loaded", async () => {
    for (const response of [
      Response.json({ code: "WORK_PLAN_UNAVAILABLE" }, { status: 503 }),
      Response.json({ code: "NOT_FOUND" }, { status: 404 }),
    ]) {
      hooks.values = [];
      hooks.effects = [];
      hooks.collecting = true;
      request.mockClear();
      request.mockResolvedValueOnce(response);

      await mount();

      expect(legends()).toEqual([]);
      expect(alerts()).toEqual(["The job's work plan could not be loaded, so the certificates list cannot be shown. Reload the page to try again."]);
    }
  });

  it("reports unavailable device storage while keeping the job's own trades.v1 checklist", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
    });
    request.mockResolvedValueOnce(Response.json({ planMade: true, templateKey: "trades.v1" }));

    await mount();

    expect(legends()).toContain("Building control completion certificate");
    expect(alerts()).toEqual(["The saved list could not be read on this device. Check each item again."]);
    const select = shown().find(node => node.type === "select" && node.props.id === "certificate-waste");
    (select!.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "got_it" } });
    // H1 CE-02 (on v2/main): the saved list still can't be read, so the edit never overwrites it.
    expect(alerts()).toEqual(["The saved list on this device still can't be read, so this change isn't saved. Reload to try again, or replace the saved list with what you see here."]);
  });
});
