import { officePlaces, type OfficeLink } from "./places";

/**
 * DB-E2: which home each stored contractor role opens on. The role comes from the signed-in membership; this grants
 * nothing. Every screen behind a link still does its own check. The owner is the brief's "director", and the commercial
 * manager shares the supervisor's home. Null means the work is not in the office.
 */
export const officeHomes = {
  owner: "director", admin: "admin", commercial_manager: "supervisor", supervisor: "supervisor", surveyor: "surveyor",
  finance: "finance", read_only: "reader", operative: "site", client_approver: "client",
} as const;
export type OfficeHome = (typeof officeHomes)[keyof typeof officeHomes];

export function homeForRole(role: string): OfficeHome | null {
  return Object.hasOwn(officeHomes, role) ? officeHomes[role as keyof typeof officeHomes] : null;
}

const links = new Map(officePlaces.flatMap(place => place.links.map(link => [link.href, link] as const)));
const pick = (...hrefs: string[]): readonly OfficeLink[] => hrefs.map(href => links.get(href)!);
const approvals = "/approvals/extras", dashboard = "/contractor/dashboard", orders = "/contractor/work-orders", statements = "/contractor/statements";

/** Until a role's own home is built, it opens on today's screens for that job, most used first. */
export const homeLinks: Readonly<Record<Exclude<OfficeHome, "site" | "client">, readonly OfficeLink[]>> = {
  director: pick(dashboard, statements, approvals, orders),
  admin: pick("/admin/contractor", "/admin/contractor/operatives", orders, approvals),
  supervisor: pick(approvals, orders),
  surveyor: pick(approvals, orders),
  finance: pick(statements, orders),
  reader: pick(dashboard, orders),
};
