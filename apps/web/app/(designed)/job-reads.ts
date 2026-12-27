"use client";

import { JOB_READS_MAX_JOBS, jobReadsResponseV1, type JobReadName } from "@jobguard/api/job-reads-contracts";

/** How a screen reads one job: who it belongs to, then its facts. Failures use readJson's codes. */
export type JobReader = { tenant: (jobId: string) => Promise<string>; read: (jobId: string, name: JobReadName | "final-account/lock") => Promise<unknown> };

const REQUESTS_AT_ONCE = 2;
/** The same codes readJson gives for a status, so a failed read means the same whichever way it was asked for. */
export function readFailure(status: number) {
  return new Error(status === 401 ? "UNAUTHENTICATED" : status === 409 ? "SESSION_CHANGED" : status === 403 || status === 404 ? "FORBIDDEN" : "UNAVAILABLE");
}

/**
 * V2: the named reads for many jobs, up to 25 jobs to a request and two requests at a time. A request that fails fails
 * only its own jobs' reads.
 */
export function batchJobReader(jobIds: readonly string[], names: readonly JobReadName[], signal?: AbortSignal): JobReader {
  type Answer = Awaited<ReturnType<typeof ask>>;
  async function ask(ids: string[]) {
    signal?.throwIfAborted();
    const response = await fetch(`/api/job-reads?reads=${names.join(",")}&jobs=${ids.join(",")}`, { cache: "no-store", ...(signal ? { signal } : {}) });
    if (!response.ok) throw readFailure(response.status);
    return new Map(jobReadsResponseV1.parse(await response.json()).jobs.map(job => [job.jobId, job]));
  }
  const answers = new Map<string, Promise<Answer>>();
  const lanes: Promise<unknown>[] = Array.from({ length: REQUESTS_AT_ONCE }, () => Promise.resolve());
  for (let start = 0; start < jobIds.length; start += JOB_READS_MAX_JOBS) {
    const ids = jobIds.slice(start, start + JOB_READS_MAX_JOBS), lane = (start / JOB_READS_MAX_JOBS) % REQUESTS_AT_ONCE;
    const answer = lanes[lane]!.then(() => ask(ids));
    lanes[lane] = answer.catch(() => undefined);
    for (const id of ids) answers.set(id, answer);
  }
  async function job(jobId: string) {
    const found = (await answers.get(jobId))?.get(jobId);
    if (!found) throw new Error("WRONG_JOB_RESPONSE");
    return found;
  }
  return {
    async tenant(jobId) {
      const { tenantId } = await job(jobId);
      if (!tenantId) throw readFailure(404);
      return tenantId;
    },
    async read(jobId, name) {
      const answer = (await job(jobId)).reads[name as JobReadName];
      if (!answer || answer.status !== 200) throw readFailure(answer?.status ?? 503);
      return answer.body;
    },
  };
}
