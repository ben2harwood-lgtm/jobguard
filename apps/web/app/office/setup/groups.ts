import type { Group } from "../groups";

export const setupGroups: readonly Group[] = [
  { title: "People", rows: [
    { name: "Branches, teams and who sees what", line: "Who works where, and your clients and contracts.", href: "/admin/contractor" },
    { name: "Office sign-in and sessions", line: "Company sign-in settings.", href: "/admin/contractor/identity" },
    { name: "Operatives and sign-in codes", line: "Phone sign-in codes for people on site.", href: "/admin/contractor/operatives" },
    { name: "Who approves what", line: "The approval rules on each contract.", href: "/admin/contractor" },
    { name: "Single sign-on", line: "Sign in with your company account." },
  ] },
  { title: "What comes in", rows: [
    { name: "Work orders", line: "Import orders and see what changed.", href: "/contractor/work-orders" },
    { name: "Bring in a file", line: "Add work orders from a file.", href: "/office/work-orders/bring-in" },
    { name: "Rate lists", line: "The prices your contracts use." },
    { name: "Records that didn't come through", line: "Each one says why.", href: "/contractor/connector-exceptions" },
    { name: "Records from other systems", line: "Check them, then bring them in.", href: "/contractor/connector-promotions" },
    { name: "Links to named systems", line: "Connect the systems you already use." },
  ] },
  { title: "What goes out", rows: [
    { name: "Billing", line: "Open a work order, then its billing.", href: "/contractor/work-orders" },
    { name: "Audit trail", line: "Download the record of what happened.", href: "/admin/contractor/audit-exports" },
  ] },
  { title: "On site", rows: [
    { name: "Phone sign-in", line: "Open this on their phone.", href: "/sign-in/operative" },
    { name: "Fully offline phone app", line: "Log extras with no signal at all." },
  ] },
  { title: "Checks on one job", rows: [
    { name: "Choose a job to check", line: "Order check, materials, office signals, possible extras and completion.", href: "/office/setup/checks" },
  ] },
];
