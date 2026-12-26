import type { Loaded } from "../inbox";
import type { SurveyorData } from "./model";

export async function loadSurveyorHome(read: typeof fetch = fetch): Promise<Loaded<SurveyorData>> {
  try {
    // The extras read first: it says who is signed in, and only some roles may read the work list.
    const first = await read("/api/northside/extras", { cache: "no-store" });
    if (first.status === 401) return { status: "signedOut" };
    if (first.status === 403) return { status: "refused" };
    if (!first.ok) return { status: "failed" };
    const body = await first.json() as { role: string; extras: SurveyorData["extras"] };
    if (!Array.isArray(body.extras)) return { status: "failed" };
    if (body.role !== "surveyor") return { status: "ready", data: { role: body.role, items: [], unreadable: 0, extras: [] } };
    const second = await read("/api/contractor/extra-work-list", { cache: "no-store" });
    if (second.status === 401) return { status: "signedOut" };
    if (second.status === 403) return { status: "refused" };
    if (!second.ok) return { status: "failed" };
    const list = await second.json() as { items?: SurveyorData["items"]; unreadable?: unknown[] };
    if (!Array.isArray(list.items) || !Array.isArray(list.unreadable)) return { status: "failed" };
    return { status: "ready", data: { role: body.role, items: list.items, unreadable: list.unreadable.length, extras: body.extras } };
  } catch { return { status: "failed" }; }
}
