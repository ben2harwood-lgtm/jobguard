import { afterEach, expect, it, vi } from "vitest";
import { batchJobReader } from "./job-reads";

const tenantId = "11111111-1111-4111-8111-111111111111";
const job = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const asked = (url: unknown) => new URL(String(url), "http://test.invalid").searchParams.get("jobs")!.split(",");
const answer = (ids: string[]) => reply({ version: "job-reads.v1", jobs: ids.map(jobId => ({ jobId, tenantId, reads: { value: { status: 200, body: { jobId } } } })) });
afterEach(() => vi.unstubAllGlobals());

it("asks for 60 jobs in three requests, two at a time", async () => {
  const waiting: (() => void)[] = [];
  const fetch = vi.fn((url: unknown) => new Promise<Response>(resolve => waiting.push(() => resolve(answer(asked(url))))));
  vi.stubGlobal("fetch", fetch);
  const ids = Array.from({ length: 60 }, (_, n) => job(n)), reader = batchJobReader(ids, ["value"]);
  const all = Promise.all(ids.map(id => reader.read(id, "value")));
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  waiting.shift()!();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
  waiting.splice(0).forEach(done => done());
  expect(await all).toEqual(ids.map(jobId => ({ jobId })));
  expect(fetch.mock.calls.map(([url]) => asked(url).length)).toEqual([25, 25, 10]);
});

it("fails only the jobs of the request that failed, with the code their own route would give", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: unknown) => asked(url).includes(job(0)) ? reply({ code: "DATABASE_UNAVAILABLE" }, 503) : answer(asked(url))));
  const reader = batchJobReader(Array.from({ length: 30 }, (_, n) => job(n)), ["value"]);
  await expect(reader.read(job(1), "value")).rejects.toThrow("UNAVAILABLE");
  expect(await reader.read(job(29), "value")).toEqual({ jobId: job(29) });
});

it("never gives an answer for a job that isn't the firm's, was refused, or came back under another id", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => reply({ version: "job-reads.v1", jobs: [
    { jobId: job(1), tenantId: null, reads: {} },
    { jobId: job(2), tenantId, reads: { value: { status: 403, body: null } } },
    { jobId: job(9), tenantId, reads: { value: { status: 200, body: { jobId: job(9) } } } },
  ] })));
  const reader = batchJobReader([job(1), job(2), job(3)], ["value"]);
  await expect(reader.tenant(job(1))).rejects.toThrow("FORBIDDEN");
  await expect(reader.read(job(1), "value")).rejects.toThrow("UNAVAILABLE");
  expect(await reader.tenant(job(2))).toBe(tenantId);
  await expect(reader.read(job(2), "value")).rejects.toThrow("FORBIDDEN");
  await expect(reader.read(job(3), "value")).rejects.toThrow("WRONG_JOB_RESPONSE");
  await expect(reader.read(job(9), "value")).rejects.toThrow("WRONG_JOB_RESPONSE");
});

it("says the session ended when it has", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => reply({ code: "UNAUTHENTICATED" }, 401)));
  await expect(batchJobReader([job(1), job(2)], ["value"]).tenant(job(2))).rejects.toThrow("UNAUTHENTICATED");
});
