import type { Loaded } from "../inbox";
import type { ExtraRow } from "./model";

export type ExtrasData = Readonly<{ rows: readonly ExtraRow[]; unreadable: number; truncated: boolean }>;

async function list(read: typeof fetch, url: string): Promise<Loaded<ExtrasData>> {
  const response = await read(url, { cache: "no-store" });
  if (response.status === 401) return { status: "signedOut" };
  if (response.status === 403) return { status: "refused" };
  if (!response.ok) return { status: "failed" };
  const body = await response.json() as { items?: ExtraRow[]; unreadable?: unknown[]; truncated?: boolean };
  if (!Array.isArray(body.items) || !Array.isArray(body.unreadable)) return { status: "failed" };
  return { status: "ready", data: { rows: body.items, unreadable: body.unreadable.length, truncated: body.truncated === true } };
}

/**
 * Open extras come from the work list. A search, or "finished" extras, comes from the claim search, which takes an exact
 * work order or rate code and no address, so a typed code is asked both ways and the answers joined.
 */
export async function loadExtras({ q, finished }: { q: string; finished: boolean }, read: typeof fetch = fetch): Promise<Loaded<ExtrasData>> {
  try {
    if (!q && !finished) return await list(read, "/api/contractor/extra-work-list");
    const status = q ? "all" : "closed";
    const urls = q ? [
      ...(q.length <= 100 ? [`/api/contractor/extra-claim-search?status=${status}&limit=200&orderReference=${encodeURIComponent(q)}`] : []),
      ...(q.length <= 80 ? [`/api/contractor/extra-claim-search?status=${status}&limit=200&rateCode=${encodeURIComponent(q)}`] : []),
    ] : [`/api/contractor/extra-claim-search?status=${status}&limit=200`];
    const answers = await Promise.all(urls.map(url => list(read, url)));
    const bad = answers.find(answer => answer.status !== "ready");
    if (bad) return bad;
    const data = answers.map(answer => (answer as Extract<Loaded<ExtrasData>, { status: "ready" }>).data);
    const rows = new Map(data.flatMap(d => d.rows).map(row => [`${row.jobId}/${row.extraId}`, row]));
    return { status: "ready", data: { rows: [...rows.values()], unreadable: Math.max(0, ...data.map(d => d.unreadable)), truncated: data.some(d => d.truncated) } };
  } catch { return { status: "failed" }; }
}
