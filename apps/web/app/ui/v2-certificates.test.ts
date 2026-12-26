import { afterEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { workPlanTemplates } from "../../../../packages/db/src/v2-work-plan-templates";
import JobRecordsPage from "../(designed)/jobs/[id]/records/page";
import { V2CertificatesPanel } from "./v2-certificates-panel";
import { certificatesForTemplate, certificateStorageKey, clearCertificateDrafts, isCertificateTickValid, parseCertificateTicks,
  saveCertificateEdit, serialiseCertificateTicks, v2Certificates, V2_CERTIFICATES_TEMPLATE_KEY, writeCertificateTicks } from "./v2-certificates";

vi.mock("../(designed)/jobs-screens", () => ({ DesignedJob: () => null }));
vi.mock("./job-sources", () => ({ JobDiary: () => null, ConnectedDiary: () => null, CustomerMessages: () => null }));
vi.mock("./v2-certificates-panel", () => ({ V2CertificatesPanel: () => null }));
vi.mock("./v2-site-attendance", () => ({ SiteAttendanceCard: () => null }));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("Q30 V2-G0 certificate drafts", () => {
  it("has five complete, uniquely keyed records for the existing template", () => {
    const certificates = v2Certificates[V2_CERTIFICATES_TEMPLATE_KEY]!;
    expect(certificates).toHaveLength(5);
    expect(new Set(certificates.map(certificate => certificate.key)).size).toBe(5);
    for (const certificate of certificates) {
      for (const field of [certificate.key, certificate.label, certificate.when, certificate.whoIssues]) {
        expect(field.trim()).not.toBe("");
      }
      expect(["always", "if"]).toContain(certificate.needed);
      if (certificate.needed === "if") expect(certificate.when).toMatch(/^If /);
    }
    expect(certificates.filter(certificate => certificate.needed === "always").map(certificate => certificate.key))
      .toEqual(["tile-data", "paint-data"]);
    expect(certificates[0]!.label).toBe("Minor Electrical Installation Works Certificate (BS 7671)");
    expect(certificates.some(certificate => certificate.label.includes("Part P"))).toBe(false);
  });

  it("CE-01: covers every registered work-plan template and keeps trades.v1 generic", () => {
    for (const templateKey of workPlanTemplates.keys()) {
      const certificates = certificatesForTemplate(templateKey);
      expect(certificates.length).toBeGreaterThan(0);
      expect(new Set(certificates.map(certificate => certificate.key)).size).toBe(certificates.length);
      for (const certificate of certificates) {
        for (const field of [certificate.key, certificate.label, certificate.when, certificate.whoIssues]) {
          expect(field.trim()).not.toBe("");
        }
        expect(["always", "if"]).toContain(certificate.needed);
        if (certificate.needed === "if") expect(certificate.when).toMatch(/^If /);
        expect(certificate.label).not.toContain("Part P");
      }
    }
    const trades = certificatesForTemplate("trades.v1");
    expect(trades.map(certificate => certificate.key)).toContain("building-control");
    expect(trades.map(certificate => certificate.key)).toContain("product-data");
    const tradesText = trades.map(certificate => `${certificate.label} ${certificate.when} ${certificate.whoIssues}`).join(" ");
    expect(tradesText).not.toMatch(/splashback|\bhall\b/iu);
    expect(certificatesForTemplate("unknown-template")).toEqual([]);
    expect(certificatesForTemplate("toString")).toEqual([]);
  });

  it("CE-01: serialises and parses trades.v1 ticks separately from splashback-decorating.v1", () => {
    const saved = serialiseCertificateTicks({
      "building-control": { status: "not_needed", reason: "  Not notifiable work.  " },
      "product-data": { status: "got_it", reason: "" },
      "tile-data": { status: "got_it", reason: "" },
    }, "trades.v1");
    expect(parseCertificateTicks(saved, "trades.v1")).toEqual({
      "building-control": { status: "not_needed", reason: "Not notifiable work." },
      "product-data": { status: "got_it", reason: "" },
    });
    expect(parseCertificateTicks(saved, V2_CERTIFICATES_TEMPLATE_KEY)).toEqual({});
  });

  it("requires a nonblank reason of at most 200 characters for Not needed", () => {
    for (const reason of ["", "   ", "x".repeat(201)]) {
      expect(isCertificateTickValid({ status: "not_needed", reason })).toBe(false);
    }
    expect(isCertificateTickValid({ status: "not_needed", reason: "No sockets moved." })).toBe(true);
    expect(isCertificateTickValid({ status: "not_needed", reason: "x".repeat(200) })).toBe(true);
    for (const status of ["got_it", "still_needed"] as const) {
      expect(isCertificateTickValid({ status, reason: "" })).toBe(true);
    }
  });

  it("round-trips valid device drafts, excluding an unexplained exemption and unknown entries", () => {
    const saved = serialiseCertificateTicks({
      electrical: { status: "not_needed", reason: "  No sockets moved.  " },
      gas: { status: "not_needed", reason: "" },
      "tile-data": { status: "got_it", reason: "" },
      "paint-data": { status: "still_needed", reason: "" },
      unknown: { status: "got_it", reason: "" },
    });
    expect(parseCertificateTicks(saved)).toEqual({
      electrical: { status: "not_needed", reason: "No sockets moved." },
      "tile-data": { status: "got_it", reason: "" },
      "paint-data": { status: "still_needed", reason: "" },
    });
    expect(parseCertificateTicks(null)).toEqual({});
    expect(parseCertificateTicks(saved, "unknown-template")).toEqual({});
  });

  it("rejects corrupt, unversioned, invalid or overlong saved ticks", () => {
    for (const raw of ["not JSON", "null", "[]", '{}', '{"version":"old","ticks":{}}',
      ...["", "x".repeat(201)].map(reason => JSON.stringify({ version: "v2-certificates.v1",
        ticks: { gas: { status: "not_needed", reason } } })),
      '{"version":"v2-certificates.v1","ticks":{"gas":{"status":"issued","reason":""}}}',
    ]) expect(() => parseCertificateTicks(raw)).toThrow();
  });

  it("separates storage by job and template without delimiter collisions", () => {
    expect(certificateStorageKey("job-a")).toContain("job-a");
    expect(certificateStorageKey("job-a")).not.toBe(certificateStorageKey("job-b"));
    expect(certificateStorageKey("job-a", "other")).not.toBe(certificateStorageKey("job-a"));
    expect(certificateStorageKey("a:b", "c")).not.toBe(certificateStorageKey("a", "b:c"));
  });

  it("mounts the checklist exactly once only in V2 and keeps the job binding", async () => {
    vi.stubGlobal("React", React);
    for (const mode of [undefined, "0", "true", "1"]) {
      vi.stubEnv("JOBGUARD_LOCAL_V2", mode);
      const page = await JobRecordsPage({ params: Promise.resolve({ id: "job-a" }) });
      const children = page.props.children.filter((child: unknown) => child && typeof child === "object");
      const panels = children.filter((child: { type: unknown }) => child.type === V2CertificatesPanel);
      expect(panels).toHaveLength(mode === "1" ? 1 : 0);
      // V2 also mounts the F8 site attendance card first.
      expect(children).toHaveLength(mode === "1" ? 4 : 2);
      if (mode === "1") expect(panels[0].props.jobId).toBe("job-a");
    }
  });
});

describe("H1 CE-02 certificate drafts on a shared device", () => {
  const storageWith = (entries: Record<string, string>, failSet = false) => {
    const map = new Map(Object.entries(entries));
    return { map, storage: { get length() { return map.size; }, key: (index: number) => [...map.keys()][index] ?? null,
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { if (failSet) throw new Error("quota"); map.set(key, value); },
      removeItem: (key: string) => void map.delete(key) } };
  };
  const saved = (ticks: Record<string, unknown>) => JSON.stringify({ version: "v2-certificates.v1", ticks });
  const key = certificateStorageKey("job-a");

  it("clears every job's drafts and leaves other keys", () => {
    const { map, storage } = storageWith({ [key]: saved({ gas: { status: "not_needed", reason: "No gas" } }),
      [certificateStorageKey("job-b")]: saved({}), other: "x" });
    expect(clearCertificateDrafts(storage)).toBe(true);
    expect([...map.keys()]).toEqual(["other"]);
  });

  it("after a read failure, an edit never overwrites a list that still can't be read", () => {
    const { map, storage } = storageWith({ [key]: "not json" });
    const result = saveCertificateEdit(storage, "job-a", {}, "electrical", { status: "got_it", reason: "" }, true);
    expect(result).toEqual({ saved: false, reason: "unreadable", ticks: { electrical: { status: "got_it", reason: "" } } });
    expect(map.get(key)).toBe("not json");
  });

  it("after a read failure, an edit is added to the list once it reads again, keeping the items not touched", () => {
    const { map, storage } = storageWith({ [key]: saved({ gas: { status: "not_needed", reason: "No gas" }, waste: { status: "got_it", reason: "" } }) });
    const result = saveCertificateEdit(storage, "job-a", {}, "electrical", { status: "got_it", reason: "" }, true);
    expect(result.saved).toBe(true);
    expect(parseCertificateTicks(map.get(key)!)).toEqual({ electrical: { status: "got_it", reason: "" },
      gas: { status: "not_needed", reason: "No gas" }, waste: { status: "got_it", reason: "" } });
  });

  it("a normal edit writes the list on screen, and a refused write says so", () => {
    const { map, storage } = storageWith({});
    expect(saveCertificateEdit(storage, "job-a", { waste: { status: "got_it", reason: "" } }, "gas", { status: "still_needed", reason: "" }, false).saved).toBe(true);
    expect(parseCertificateTicks(map.get(key)!)).toEqual({ waste: { status: "got_it", reason: "" }, gas: { status: "still_needed", reason: "" } });
    const refused = storageWith({}, true);
    expect(saveCertificateEdit(refused.storage, "job-a", {}, "gas", { status: "got_it", reason: "" }, false))
      .toMatchObject({ saved: false, reason: "unwritable" });
  });

  it("replacing an unreadable list is explicit", () => {
    const { map, storage } = storageWith({ [key]: "not json" });
    expect(writeCertificateTicks(storage, "job-a", { gas: { status: "got_it", reason: "" } }).saved).toBe(true);
    expect(parseCertificateTicks(map.get(key)!)).toEqual({ gas: { status: "got_it", reason: "" } });
  });
});
