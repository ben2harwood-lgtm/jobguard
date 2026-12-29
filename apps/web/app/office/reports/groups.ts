import type { Group } from "../groups";

export const reportGroups: readonly Group[] = [
  { title: "See how it's going", rows: [
    { name: "Portfolio", line: "Extras captured, approved, billed and paid.", href: "/contractor/dashboard" },
    // The register on main belongs to the small-builder app, not to contractors.
    { name: "Weekly extras register", line: "One week's extras on one sheet." },
    { name: "Pilot comparison", line: "Pilot teams against the rest." },
  ] },
  { title: "Answer a question", rows: [
    { name: "Find any extra", line: "Open and finished, by work order or code.", href: "/office/extras" },
    { name: "Statements", line: "The month's extras in one statement.", href: "/contractor/statements" },
    { name: "Accounting exports", line: "Open a work order, then its billing.", href: "/contractor/work-orders" },
    { name: "Audit trail", line: "Download the record of what happened.", href: "/admin/contractor/audit-exports" },
  ] },
];
