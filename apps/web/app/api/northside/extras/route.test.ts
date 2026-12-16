import { beforeEach, expect, it, vi } from "vitest";
// #1186 round 6 P2-5: the surveyor's list loads each logged job's rate card on its own, so one job's failed lookup cannot turn the whole list into a 503.
const h = vi.hoisted(() => ({ actor: vi.fn(), extras: vi.fn(), rates: vi.fn(), queue: vi.fn(), run: vi.fn(), links: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@jobguard/db", () => ({
  ExtraApprovalRepository: class { queue = h.queue; },
  northsideExtras: h.extras, northsideRateCard: h.rates, northsideRun: h.run, northsideLocalLinks: h.links,
}));
vi.mock("../../../lib/northside-server", () => ({
  demoActor: h.actor, demoContext: async () => ({ tenantId: "tenant" }),
  json: (body: unknown) => Response.json(body),
  failure: (e: { code?: string }) => Response.json({ code: e.code ?? "DATABASE_UNAVAILABLE" }, { status: 503 }),
}));
import { GET } from "./route";
const logged = (job: string, n: number) => ({ extraId: `extra-${job}-${n}`, jobId: `job-${job}`, state: "logged" });
beforeEach(() => {
  vi.resetAllMocks();
  h.actor.mockResolvedValue({ pool: {}, member: { membershipId: "m" }, role: "surveyor", sessionId: "s" });
  h.queue.mockResolvedValue([]); h.run.mockResolvedValue({}); h.links.mockResolvedValue([]);
});
it("one job's failed rate card is named in rateErrors; the list and the other jobs' rates still load, and each job is looked up once", async () => {
  h.extras.mockResolvedValue([logged("a", 1), logged("b", 1), logged("b", 2), logged("c", 1)]);
  h.rates.mockImplementation(async (_pool: unknown, _member: unknown, jobId: string) => { if (jobId === "job-b") throw new Error("DATABASE_UNAVAILABLE"); return [{ code: jobId }]; });
  const response = await GET();
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.extras).toHaveLength(4);
  expect(body.rates).toEqual({ "job-a": [{ code: "job-a" }], "job-c": [{ code: "job-c" }] });
  expect(body.rateErrors).toEqual(["job-b"]);
  expect(h.rates.mock.calls.map(call => call[2])).toEqual(["job-a", "job-b", "job-c"]);
});
it("other roles get no rate lookups and an empty rateErrors", async () => {
  h.actor.mockResolvedValue({ pool: {}, member: { membershipId: "m" }, role: "supervisor", sessionId: "s" });
  h.extras.mockResolvedValue([logged("a", 1)]);
  const body = await (await GET()).json();
  expect(body.rates).toEqual({}); expect(body.rateErrors).toEqual([]); expect(h.rates).not.toHaveBeenCalled();
});
it("a failed list read is still a refusal for the whole response", async () => {
  h.extras.mockRejectedValue({ code: "PERMISSION_DENIED" });
  expect((await GET()).status).toBe(503);
});
