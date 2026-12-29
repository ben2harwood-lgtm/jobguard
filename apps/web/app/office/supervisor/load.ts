import type { Loaded } from "../inbox";
import type { HomeData } from "./model";

/** Two existing reads. The second only counts included extras nobody has withdrawn yet, which the first cannot say. */
export async function loadSupervisorHome(read: typeof fetch = fetch): Promise<Loaded<HomeData>> {
  try {
    const response = await read("/api/northside/extras", { cache: "no-store" });
    if (response.status === 401) return { status: "signedOut" };
    if (response.status === 403) return { status: "refused" };
    if (!response.ok) return { status: "failed" };
    const body = await response.json() as Pick<HomeData, "role" | "extras" | "queue">;
    if (!Array.isArray(body.extras) || !Array.isArray(body.queue)) return { status: "failed" };
    let toWithdraw: number | null = null;
    try {
      const list = await read("/api/contractor/extra-work-list?state=included_withdraw", { cache: "no-store" });
      if (list.ok) {
        const found = await list.json() as { items?: unknown[]; unreadable?: unknown[] };
        if (Array.isArray(found.items) && found.unreadable?.length === 0) toWithdraw = found.items.length;
      }
    } catch { /* Left unknown: the page says part of it could not be loaded. */ }
    return { status: "ready", data: { role: body.role, extras: body.extras, queue: body.queue, toWithdraw } };
  } catch { return { status: "failed" }; }
}
