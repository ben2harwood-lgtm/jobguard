/**
 * The four office places and the screens that do each job today (DB-E1). Nothing is rebuilt here: a place links to the
 * existing address. Screens that belong to one job (billing, possible extras) are reached through the work order.
 */
export type OfficeLink = Readonly<{ href: string; title: string; line: string }>;
export type OfficePlace = Readonly<{ href: string; label: "Home" | "Extras" | "Reports" | "Setup"; coming: string; links: readonly OfficeLink[] }>;

const workOrders: OfficeLink = { href: "/contractor/work-orders", title: "Work orders", line: "Import orders. Open one for its billing and possible extras." };
const approvals: OfficeLink = { href: "/approvals/extras", title: "Price, check and approve extras", line: "Every extra waiting on a price, a check or a decision." };
const dashboard: OfficeLink = { href: "/contractor/dashboard", title: "Contractor dashboard", line: "Extras captured, approved, billed and paid." };
const promotions: OfficeLink = { href: "/contractor/connector-promotions", title: "Staged connector events", line: "Promote records that arrived from another system." };

export const officePlaces: readonly OfficePlace[] = [
  { href: "/office", label: "Home", coming: "Coming: a home that shows what is waiting on you.", links: [approvals, dashboard, workOrders] },
  { href: "/office/extras", label: "Extras", coming: "Coming: every extra in one list, stage by stage.", links: [approvals, workOrders] },
  { href: "/office/reports", label: "Reports", coming: "Coming: reports in one place.", links: [dashboard,
    { href: "/contractor/statements", title: "Monthly statement", line: "The month's extras in one statement." }] },
  { href: "/office/setup", label: "Setup", coming: "Coming: setup in one place.", links: [
    { href: "/admin/contractor", title: "Company administration", line: "Branches, teams, people, clients and contracts." },
    { href: "/admin/contractor/operatives", title: "Operatives", line: "Phone sign-in codes for people on site." },
    { href: "/admin/contractor/identity", title: "Sign-in and identity", line: "Company sign-in settings." },
    { href: "/admin/contractor/audit-exports", title: "Audit exports", line: "Download the record of what happened." },
    workOrders,
    { href: "/contractor/connector-exceptions", title: "Connector exceptions", line: "Records that didn't come through." },
    promotions,
  ] },
];
