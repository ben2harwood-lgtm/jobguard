"use client";

// V2-SQ-N: one simple path from words to an itemised quote. Only the job title, the review (rows by room,
// prices, questions, add/remove/merge, save) and a running total. No materials, orders, receipts, fees,
// proof or practice tools: those stay on the full job's Work page.
// Route: /api/jobs/[id]/proposal (read), then the review component's own saves.
import { useCallback, useEffect, useState } from "react";
import { captureWorkspaceResponseV1, type CaptureWorkspaceResponse } from "@jobguard/api/capture-contracts";
import { Card, Empty, Screen, Shell, type Workspace } from "../../../designed-ui";
import { ReviewProposal } from "../../../../ui/review-proposal";
import { draftTotal, reviewRows } from "../../../../ui/draft-rooms";
import { pounds, priceFromText } from "../../../../ui/review-pricing";
import { assertReviewConfirmable, proposalReviewV1, suggestCapturePartyClause, unconfirmedBareRows } from "@jobguard/core";
import { z } from "zod";
import { EMPTY_DETAILS, SAVING_LABELS, STRAIGHT_LABEL, markStraight, readDetailsNeeded, saveNeededDetails, type DetailsForm, type DetailsNeeded } from "../../../../ui/straight-quote";
import { DetailsStep } from "./details-step";
import { pilotModeNow } from "../../../../ui/pilot-mode";

/** The part of the job read this screen needs: whose job it is. */
const jobOwnerV1 = z.object({ job: z.object({ id: z.string(), tenantId: z.string() }).passthrough() }).passthrough();

export function DesignedReview({ jobId }: { jobId: string }) {
  return <Screen title="Check your quote" active="jobs">{workspace => <FocusedReview key={`${workspace.tenantId}:${jobId}`} workspace={workspace} jobId={jobId}/>}</Screen>;
}

type Checks = { unchecked: number; open: number };
type Summary = { total: string; needed: string; unchecked: number; open: number; unsaved: boolean; complete: boolean };

/** "Total so far £x" and how many rows still need a price, for the rows that still count. */
export function totalSummary(capture: CaptureWorkspaceResponse) {
  const total = draftTotal(reviewRows(capture));
  return { total: `Total so far ${pounds(total.pence)}`, needed: total.unpriced === 0 ? "Every row has a price" : `${total.unpriced} ${total.unpriced === 1 ? "row needs" : "rows need"} a price`, rows: total.counted };
}

/** The review component's own live total ("Total so far £x · complete" or "· incomplete: N rows need a price"), split
 * the way this screen shows it. It follows every edit before a save. Null when the text is not that label. */
export function summaryFromLabel(label: string): { total: string; needed: string } | null {
  const match = /^(Total so far \S+) · (?:(complete)|incomplete: (\d+ rows? needs? a price))$/u.exec(label.trim());
  if (!match) return null;
  return { total: match[1]!, needed: match[2] ? "Every row has a price" : match[3]! };
}

/** Confirm scope's own rule (packages/core assertReviewConfirmable) on the saved review. A fresh draft has no
 * saved review and is not confirmable yet. */
export function savedConfirmable(capture: CaptureWorkspaceResponse) {
  if (!capture.review) return false;
  // The same blank-field checks Confirm scope makes before it saves (a unit of only spaces is no unit).
  const blank = (text: string | null | undefined) => !text?.trim();
  for (const line of capture.review.lines) {
    if (line.disposition === "proposed" || blank(line.description)) return false;
    if (line.disposition === "accepted" && (line.quantity === null || blank(line.unit))) return false;
    if (line.disposition === "dismissed" && blank(line.dismissalReason)) return false;
  }
  for (const q of capture.review.questions) {
    if ((q.blocking && q.disposition !== "answered") || (!q.blocking && q.disposition === "unresolved") ||
      (q.disposition === "answered" && blank(q.answer))) return false;
  }
  // SQ-29 review round 2 P2-5: a saved review with an unconfirmed bare amount is not complete, as Confirm scope says.
  if (unconfirmedBareRows(capture.review.lines, capture.review.questions, capture.proposal.lines.map(line => ({ scopeItemId: line.scopeItemId,
    description: line.description.value, unitPricePence: line.unitPricePence.value }))).length) return false;
  try { assertReviewConfirmable(proposalReviewV1.parse(capture.review)); return true; } catch { return false; }
}

/** An amount as pence, read by the editor's own price parser, so "900", "900.00" and "£900" match and "12,50"
 * (which the editor refuses) matches nothing. Blank or unreadable is NaN, which matches nothing either. */
export const amountPence = (text: string | undefined) => {
  const { pence, error } = priceFromText(text ?? "");
  return error || pence === null ? Number.NaN : pence;
};

/** A room change typed but not applied, which Save review would not save, so it counts as unsaved: a one-price
 * amount not applied (or different from the amount applied), a room name typed but not renamed, a new room's
 * name typed but not added, or a row's move to a new room typed but not made. */
export function pendingRoomChange(root: ParentNode, applied: ReadonlyMap<string, string> = new Map()): "price" | "rename" | "room" | "move" | null {
  for (const input of root.querySelectorAll<HTMLInputElement>('input[aria-label^="Room price "]')) {
    const value = input.value.trim();
    if (value && amountPence(applied.get((input.getAttribute("aria-label") ?? "").slice("Room price ".length))) !== amountPence(value)) return "price";
  }
  for (const input of root.querySelectorAll<HTMLInputElement>('input[aria-label^="Rename "]')) {
    if (input.value.trim() !== (input.getAttribute("aria-label") ?? "").slice("Rename ".length)) return "rename";
  }
  for (const input of root.querySelectorAll<HTMLInputElement>('input[aria-label="Add a room"]')) if (input.value.trim()) return "room";
  // Desktop P2 on 80a2df11: an open Move to… with a new room's name typed would confirm the row in its old room.
  for (const input of root.querySelectorAll<HTMLInputElement>('input[aria-label="New room name"]')) if (input.value.trim()) return "move";
  return null;
}
/** What a room's applied one price covers: each row's state (accepted, merged, …) and its wording, quantity, unit and
 * price as the editor shows them, so re-accepting a row the price absorbed changes it too. */
export function roomRows(root: ParentNode, room: string) {
  const group = [...root.querySelectorAll<HTMLElement>("section.room-group")].find(section => section.getAttribute("aria-label") === room);
  if (!group) return null;
  return JSON.stringify([...group.querySelectorAll("article.review-line")].map(row => [
    row.querySelector(".review-line-head strong")?.textContent ?? "",
    ...[...row.querySelectorAll<HTMLInputElement>(
      'input[aria-label^="Description "], input[aria-label^="Quantity "], input[aria-label^="Unit "], input[aria-label^="Price "]')]
      .map(input => input.value)]));
}
/** A room whose rows changed after its one price was applied (a quantity edited while Undo shows, or a row moved in),
 * so the applied price no longer covers what is shown. A room the builder switched to Itemised is priced by its rows. */
export function staleRoomPrice(root: ParentNode, covered: ReadonlyMap<string, string | null>, renamed: ReadonlySet<string> = new Set()) {
  for (const [room, rows] of covered) {
    if (rows === null) continue;
    const group = [...root.querySelectorAll<HTMLElement>("section.room-group")].find(section => section.getAttribute("aria-label") === room);
    // A room every row moved out of is gone: its price covers nothing now (desktop P1 on cbfc159b). Rows moved into
    // another priced room are checked against that room's own price.
    if (!group) continue;
    // A room with no row counted toward the total (its last row dismissed, or moved out of a room made with Add room)
    // shows no pricing choice, so its price covers nothing until a row counts there again (desktop P1 on 3134ded1).
    if (!group.querySelector("fieldset.room-quote")) continue;
    // Itemised is the builder's choice only once they pick it: a rename or merge resets the editor's choice to
    // Itemised, so a renamed room keeps its check until a choice is pressed there (desktop P1 on cbfc159b).
    if (!renamed.has(room) && group.querySelector<HTMLInputElement>("fieldset.room-quote input[type=radio]")?.checked) continue;
    if (roomRows(root, room) !== rows) return room;
  }
  return null;
}
/** A room renamed (or merged into another) keeps its applied one price under its new name, so the price guard
 * follows the rows rather than looking for a room that no longer exists (desktop P1 on 80a2df11). */
export function renameRoom(nav: { applied: Map<string, string>; covered: Map<string, string | null>; recover: Set<string>;
  renamed: Set<string> }, from: string, to: string) {
  if (!to || to === from) return;
  if (nav.covered.has(from)) nav.renamed.add(to);
  nav.renamed.delete(from);
  for (const map of [nav.applied, nav.covered] as Map<string, unknown>[]) {
    if (map.has(from)) { map.set(to, map.get(from)); map.delete(from); }
  }
  if (nav.recover.delete(from)) nav.recover.add(to);
}
const pushReviewCopy = () => history.pushState(history.state, "", location.href);

/** Controls that take the builder off this review: links to another page, and the shell's route buttons (rail,
 * bottom bar, brand, the bell, search results, workspace switch). Same-page links and panel buttons stay usable. */
export function leavesReview(control: Element, here: string) {
  if (control.tagName === "A") {
    const href = control.getAttribute("href") ?? "";
    if (href.startsWith("#")) return false;
    try { return new URL(href, here).pathname !== new URL(here).pathname; } catch { return true; }
  }
  return Boolean(control.closest(".rr-navigation, .rr-mobile-nav, .rr-notify, .rr-search-results, .rr-profile-options"));
}

/** Rows still to choose and questions still to answer, from the saved draft (before the screen has read the review). */
export function savedChecks(capture: CaptureWorkspaceResponse): Checks {
  if (!capture.review) return { unchecked: reviewRows(capture).length, open: capture.proposal.questions.length };
  return { unchecked: capture.review.lines.filter(line => line.disposition === "proposed").length,
    open: capture.review.questions.filter(question => question.disposition !== "answered").length };
}

/** The same counts from the review on screen, so unsaved choices show: each row still proposed, each empty answer. */
export function liveChecks(root: ParentNode): Checks {
  const unchecked = [...root.querySelectorAll(".review-line .review-line-head > strong")].filter(node => node.textContent?.trim() === "proposed").length;
  const open = [...root.querySelectorAll<HTMLInputElement>('.questions input[aria-label^="Answer "]')].filter(input => !input.value.trim()).length;
  return { unchecked, open };
}

/** What the review shows that a save keeps: every field (not the merge picks), each row's choice and the rooms.
 * Compared with the same read at the last load or save, it says whether anything is unsaved. */
export function editorState(root: ParentNode) {
  const editor = root.querySelector("[data-focused-review-editor]") ?? root;
  const fields = [...editor.querySelectorAll<HTMLInputElement>("input, select, textarea")]
    .filter(field => !(field.getAttribute("aria-label") ?? "").startsWith("Select ") && field.getAttribute("aria-label") !== "New room name"
      // CW-26: the short customer step is saved by its own route, not by Save review.
      && !field.closest?.("[data-straight-details]"))
    .map(field => `${field.getAttribute("aria-label") ?? field.name}=${field.type === "checkbox" || field.type === "radio" ? String(field.checked) : field.value}`);
  const rows = [...editor.querySelectorAll(".review-line .review-line-head > strong")].map(node => node.textContent?.trim() ?? "");
  const rooms = [...editor.querySelectorAll(".room-head h2")].map(node => node.textContent?.trim() ?? "");
  return JSON.stringify([fields, rows, rooms]);
}

/** "complete" only when every row has a price, nothing is left to choose or answer, nothing is unsaved, and the saved
 * review passes Confirm scope's own rule. Otherwise "incomplete", with what is left. */
export function withChecks(price: { total: string; needed: string }, checks: Checks, confirmable: boolean, unsaved: boolean): Summary {
  return { ...price, ...checks, unsaved,
    complete: price.needed === "Every row has a price" && checks.unchecked === 0 && checks.open === 0 && !unsaved && confirmable };
}

function Summary({ summary, where }: { summary: Summary; where: "top" | "bottom" }) {
  const parts = [summary.needed];
  if (summary.unchecked) parts.push(`${summary.unchecked} ${summary.unchecked === 1 ? "row" : "rows"} to check`);
  if (summary.open) parts.push(`${summary.open} ${summary.open === 1 ? "question" : "questions"} to answer`);
  if (summary.unsaved) parts.push("unsaved changes");
  if (!summary.complete && parts.length === 1 && summary.needed === "Every row has a price") parts.push("check each row before confirming");
  return <p className="focused-review-total" data-testid={`focused-review-total-${where}`} aria-live={where === "top" ? "polite" : undefined}
    style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: "4px 12px", margin: "8px 0", fontWeight: 600 }}>
    <span>{summary.total} · {summary.complete ? "complete" : "incomplete"}</span><span>{parts.join(" · ")}</span>
  </p>;
}

export function FocusedReview({ workspace, jobId }: { workspace: Workspace | null; jobId: string }) {
  const [capture, setCapture] = useState<CaptureWorkspaceResponse | null>(null);
  const [failed, setFailed] = useState<"forbidden" | "missing" | "unavailable" | null>(null);
  // The component keeps unsaved edits to itself; its running total shows them, so the two summaries follow that text.
  // Not read yet (undefined), the label's text, or null once the label is gone (the quote editor has its own totals).
  const [live, setLive] = useState<string | null | undefined>(undefined);
  const [checks, setChecks] = useState<Checks | null>(null);
  // Unsaved edits: what the review shows now, against what it showed when it last loaded or saved. Leaving with
  // unsaved edits never saves for the builder; the screen stays and says to save first.
  const [nav] = useState(() => ({ base: null as string | null, pending: null as string | null, dirty: false,
    onCopy: false, applied: new Map<string, string>(), covered: new Map<string, string | null>(), recover: new Set<string>(),
    renamed: new Set<string>(),
    // CW-26: customer details typed in the short step and not saved yet (Save review doesn't save them).
    details: false }));
  const [unsaved, setUnsaved] = useState(false);
  const [leaveProblem, setLeaveProblem] = useState("");
  // CW-26: whether the one bottom button was pressed, and the email typed in the short step when only that was missing.
  const [straight] = useState(() => ({ pressed: false, recipient: null as string | null }));
  const [details, setDetails] = useState<DetailsNeeded | null>(null);
  const [detailsForm, setDetailsForm] = useState<DetailsForm>(EMPTY_DETAILS);
  const [detailsProblem, setDetailsProblem] = useState("");
  /** Typed customer details are held like unsaved edits until the one button saves them (or they are cleared). */
  const typedDetails = (form: DetailsForm) => {
    nav.details = Object.values(form).some(value => typeof value === "string" && value.trim() !== "");
    if (nav.details && !nav.onCopy) { pushReviewCopy(); nav.onCopy = true; }
  };
  const tenantId = workspace?.tenantId ?? null;
  const load = useCallback(async () => {
    setFailed(null);
    try {
      // As the Work page does: the job must belong to the workspace this screen shows, not only to the session.
      if (tenantId !== null) {
        const owner = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, { cache: "no-store" });
        if (!owner.ok) { setFailed([401, 403, 404].includes(owner.status) ? "forbidden" : "unavailable"); return; }
        const { job } = jobOwnerV1.parse(await owner.json());
        if (job.id !== jobId || job.tenantId !== tenantId) { setFailed("forbidden"); return; }
      }
      const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/proposal`, { cache: "no-store" });
      if (!response.ok) { setFailed(response.status === 404 ? "missing" : response.status === 401 || response.status === 403 ? "forbidden" : "unavailable"); return; }
      const parsed = captureWorkspaceResponseV1.parse(await response.json());
      if (parsed.jobId !== jobId) throw new Error("WRONG_JOB_RESPONSE");
      setCapture(parsed);
      void readDetailsNeeded(jobId).then(needed => {
        setDetails(needed);
        // CW-26: as the Customer and site form does, start from the name and address heard in the words (to check, never saved unasked).
        const heard = needed === "all" ? suggestCapturePartyClause(parsed.source.text) : null;
        if (heard) setDetailsForm(form => form.name || form.address ? form : { ...form, name: heard.customer.text, address: heard.site.text });
      });
    } catch { setFailed("unavailable"); }
  }, [jobId, tenantId]);
  useEffect(() => { void load(); }, [load]);
  // Once the scope is confirmed, pricing, the customer and site, and the preview live on the full job. Go there
  // after the confirmation is saved, so nothing typed on this screen is left behind.
  const full = `/jobs/${encodeURIComponent(jobId)}/work`;
  const handOff = capture !== null && capture.status !== "draft";
  const snapshot = (next: CaptureWorkspaceResponse) => {
    // A save that just landed holds what the review showed when Save was pressed. If nothing was typed since, what
    // the review shows next is saved; anything typed since stays unsaved against what was pressed.
    const at = root();
    nav.base = nav.pending !== null && at && editorState(at) !== nav.pending ? nav.pending : null;
    nav.pending = null;
    // What a saved one price covers is read again once the saved review shows, for a room whose rows were still the
    // ones it was applied to when Save was pressed. A room saved with other rows (itemised) keeps the rows of the
    // last Apply one price, so switching back to One price can't make the old amount cover more work.
    if (nav.base === null) for (const room of nav.recover) if (nav.covered.has(room)) nav.covered.set(room, null);
    nav.recover.clear();
    setCapture(next);
  };
  const root = () => typeof document === "undefined" ? null : document.querySelector(`[data-testid=focused-review][data-job-id="${CSS.escape(jobId)}"]`);
  const stay = (message = "You have unsaved changes. Press Save review first, then open the full job.") => {
    setLeaveProblem(message);
    setTimeout(() => root()?.querySelector("[data-focused-review-problem]")?.scrollIntoView({ block: "center" }), 0);
  };
  /** Open the full job, unless the review has unsaved edits: then stay, keep them, and say to save first. */
  const leave = () => {
    const at = root();
    if (nav.details) { stay("You have typed customer details that aren't saved. Press the button at the bottom to save them, or clear them, then open the full job."); return; }
    if (at && ((nav.base !== null && editorState(at) !== nav.base) || pendingRoomChange(at, nav.applied) || staleRoomPrice(at, nav.covered, nav.renamed))) { stay(); return; }
    location.assign(full);
  };
  // replace, so browser Back does not return to a confirmed review that would only redirect again.
  useEffect(() => {
    if (!handOff) return;
    nav.details = false; // the scope is confirmed and the job opens; the Work page has its own customer form
    // CW-26: the one bottom button carries on to the quote's own Save draft revision and Preview on the Work page.
    if (straight.pressed) markStraight(jobId, straight.recipient);
    location.replace(`${full}#quote`);
  }, [handOff, full, jobId, straight, nav]);
  useEffect(() => {
    if (!capture || typeof document === "undefined") return;
    const root = document.querySelector(`[data-testid=focused-review][data-job-id="${CSS.escape(jobId)}"]`);
    if (!root) return;
    const editor = root.querySelector("[data-focused-review-editor]");
    // The first read after a load or a save is what is saved. A save in flight keeps the earlier base.
    nav.base ??= editorState(root);
    const read = () => {
      const busy = [...root.querySelectorAll<HTMLButtonElement>("[data-focused-review-editor] button")]
        .some(button => [...SAVING_LABELS].includes(button.textContent?.trim() ?? "") && button.disabled);
      if (!busy && editor?.hasAttribute("inert")) { editor.removeAttribute("inert"); editor.removeAttribute("aria-busy"); }
      setLive(root.querySelector("[data-testid=running-total]")?.textContent ?? null);
      setChecks(liveChecks(root));
      // A one price just applied: record the rows it covers, as the editor now shows them.
      for (const [room, rows] of nav.covered) if (rows === null) nav.covered.set(room, roomRows(root, room));
      nav.dirty = (nav.base !== null && editorState(root) !== nav.base) || pendingRoomChange(root, nav.applied) !== null
        || staleRoomPrice(root, nav.covered, nav.renamed) !== null;
      // Browser Back and Forward between app routes change the page without unloading it. While edits are unsaved,
      // a copy of this entry is pushed once: that drops any Forward entries, and Back lands on this same page.
      // Nothing is stepped over when the edits are saved (that would race a reload); Back does it, below.
      if (nav.dirty && !nav.onCopy) { pushReviewCopy(); nav.onCopy = true; }
      setUnsaved(nav.dirty);
      if (!nav.dirty && !nav.details) setLeaveProblem("");
    };
    read();
    const watch = new MutationObserver(read);
    watch.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["disabled"] });
    // State set inside a native listener renders before React's own onChange sees the same event, which resets a
    // controlled input to its old value. So these listeners render on the next task.
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const later = () => { const timer = setTimeout(() => { timers.delete(timer); read(); }, 0); timers.add(timer); };
    // Save review and Confirm scope both save the review. Before React handles the press: a price the review
    // marks as wrong stops it (the review would save it as no price); otherwise what is being saved is recorded and
    // the review is locked until its buttons come back, so nothing typed meanwhile can be marked saved or left behind.
    const saving = (event: Event) => {
      const label = (event.target as Element | null)?.closest?.("button")?.textContent?.trim();
      if (label === "Apply one price") {
        // Record the amount the editor applies: the one its dialog states ("£900.00 for Kitchen"), fixed when the
        // dialog opened, not the box, which can be changed while the dialog is open (desktop P1 on d9c6d85a).
        const dialog = (event.target as Element).closest('[role="dialog"][aria-label^="One price for "]');
        const room = dialog?.getAttribute("aria-label")?.slice("One price for ".length);
        const stated = dialog?.querySelector("strong")?.textContent?.match(/^(£[\d,]+(?:\.\d{1,2})?) for /u)?.[1];
        // The box changed after the dialog opened (desktop P1 on 99b31afc): applying would save the dialog's amount
        // while the box shows another, and the box is hidden once applied. Nothing is applied.
        const box = room === undefined ? null : root.querySelector<HTMLInputElement>(`input[aria-label="Room price ${CSS.escape(room)}"]`);
        if (box && amountPence(box.value) !== amountPence(stated)) {
          event.preventDefault(); event.stopPropagation();
          stay("The room price was changed after it was checked. Press Cancel, then press Apply one price for the new amount.");
          return;
        }
        if (room !== undefined && stated) { nav.applied.set(room, stated); nav.covered.set(room, null); }
        later();
        return;
      }
      if (label === "Rename") {
        const from = (event.target as Element).closest("section.room-group")?.getAttribute("aria-label");
        const to = from == null ? "" : root.querySelector<HTMLInputElement>(`input[aria-label="Rename ${CSS.escape(from)}"]`)?.value.trim() ?? "";
        // Only once the editor has renamed it (a name it refuses, such as one over 100 characters, leaves the room as
        // it was): the room shows under its new name and no longer under the old one (desktop P2 on cbfc159b).
        if (from != null) {
          const timer = setTimeout(() => {
            timers.delete(timer);
            const named = (room: string) => [...root.querySelectorAll("section.room-group")].some(section => section.getAttribute("aria-label") === room);
            if (named(to) && !named(from)) renameRoom(nav, from, to);
            read();
          }, 0);
          timers.add(timer);
        }
        return;
      }
      if (label?.startsWith("Undo one price") || label?.startsWith("Clear room price for ")) {
        // Undo puts the rows back, so the room's price is no longer applied (desktop P1 on 99b31afc). Clear room price
        // itemises the room the same way, so its records go too (RT-FIX-24 repair 6, P2).
        const room = label.startsWith("Undo") ? label.slice("Undo one price for ".length) : label.slice("Clear room price for ".length);
        nav.applied.delete(room);
        nav.covered.delete(room);
        nav.recover.delete(room);
        later();
        return;
      }
      if (!label || !SAVING_LABELS.has(label)) return;
      // CW-26: only the one bottom button carries on to the quote; the separate buttons under More stop part-way.
      if (label !== STRAIGHT_LABEL) straight.pressed = false;
      if ([...root.querySelectorAll('[role="alert"]')].some(node => node.textContent?.startsWith("Check the price for"))) {
        event.preventDefault(); event.stopPropagation();
        stay("A price above is not a number Complete Works can read. Fix it, or clear it to leave that row without a price, then save.");
        return;
      }
      const room = pendingRoomChange(root, nav.applied);
      if (room) {
        event.preventDefault(); event.stopPropagation();
        stay(room === "price" ? "A room price above is not applied yet. Press Apply one price, or clear it, then save."
          : room === "room" ? "A new room above is not added yet. Press Add room, or clear its name, then save."
          : room === "move" ? "A row move above is not finished. Press Move to new room, or Cancel, then save."
          : "A room name above is not renamed yet. Press Rename, or put the name back, then save.");
        return;
      }
      const stale = staleRoomPrice(root, nav.covered, nav.renamed);
      if (stale !== null) {
        event.preventDefault(); event.stopPropagation();
        stay(`The rows in ${stale} changed after its one price was applied. Undo it, or press Set one price to apply it again, then save.`);
        return;
      }
      nav.pending = editorState(root);
      nav.recover = new Set([...nav.covered].filter(([room, rows]) => rows !== null && roomRows(root, room) === rows).map(([room]) => room));
      editor?.setAttribute("inert", "");
      editor?.setAttribute("aria-busy", "true");
      // If the review does not start saving (its buttons stay enabled), the next read unlocks it at once.
      later();
    };
    // Any other way off this page is held while edits are unsaved: the app's own navigation (its rail, bottom bar,
    // header and search results are buttons that change route in the app, not links), a reload or closing the tab.
    const elsewhere = (event: MouseEvent) => {
      const control = (event.target as Element | null)?.closest?.("a[href], button");
      if (!control || !(nav.dirty || nav.details) || root.contains(control) || !leavesReview(control, location.href)) return;
      event.preventDefault(); event.stopPropagation(); stay();
    };
    const unload = (event: BeforeUnloadEvent) => { if (nav.dirty || nav.details) event.preventDefault(); };
    // Back off the pushed copy lands on this page's own entry. With unsaved edits, push the copy again and say to
    // save first. With nothing unsaved, carry on back, so one press of Back still leaves the page.
    const back = () => {
      if (!nav.onCopy || !location.pathname.endsWith("/review")) return;
      if (nav.dirty || nav.details) { pushReviewCopy(); stay(); return; }
      nav.onCopy = false;
      history.back();
    };
    window.addEventListener("popstate", back);
    // A row's own price, quantity or unit changed after its room's price was applied: that room price no longer
    // stands (a quantity of 2 would double it). Other rooms keep theirs.
    const rowPrice = (event: Event) => {
      const target = event.target as Element | null;
      const label = target?.getAttribute?.("aria-label") ?? "";
      const room = target?.closest?.("section.room-group")?.getAttribute("aria-label");
      if (/^(?:Price|Quantity|Unit) /u.test(label) && room != null) nav.applied.delete(room);
    };
    const pricingChoice = (event: Event) => {
      const target = event.target as HTMLInputElement | null;
      if (target?.type !== "radio" || !target.closest?.("fieldset.room-quote")) return;
      const room = target.closest("section.room-group")?.getAttribute("aria-label");
      if (room != null) nav.renamed.delete(room);
    };
    root.addEventListener("change", pricingChoice, true);
    const mergeRoom = (event: Event) => {
      const target = event.target as HTMLSelectElement | null;
      const label = target?.getAttribute?.("aria-label") ?? "";
      const from = /^Merge (.+) into$/u.exec(label)?.[1];
      // RT-FIX-24 repair 5 (P2-6): move the records only once the editor has merged the rooms (a refused merge leaves both).
      const to = target?.value;
      if (from && to) setTimeout(() => {
        const left = [...root.querySelectorAll("section.room-group")].some(section => section.getAttribute("aria-label") === from);
        if (!left) renameRoom(nav, from, to);
      }, 0);
    };
    root.addEventListener("change", mergeRoom, true);
    root.addEventListener("input", rowPrice, true);
    root.addEventListener("input", later);
    root.addEventListener("change", later);
    root.addEventListener("click", later);
    root.addEventListener("click", saving, true);
    document.addEventListener("click", elsewhere, true);
    window.addEventListener("beforeunload", unload);
    return () => {
      watch.disconnect(); timers.forEach(clearTimeout);
      root.removeEventListener("change", mergeRoom, true); root.removeEventListener("change", pricingChoice, true); root.removeEventListener("input", rowPrice, true); root.removeEventListener("input", later); root.removeEventListener("change", later); root.removeEventListener("click", later);
      root.removeEventListener("click", saving, true); document.removeEventListener("click", elsewhere, true);
      window.removeEventListener("beforeunload", unload); window.removeEventListener("popstate", back);
    };
  }, [capture, jobId]);
  /** CW-26: before Confirm scope, save the customer and site the quote needs when they are missing, or keep the email
   * typed when only that is missing. Any problem stops here, says what to do, and keeps what was typed. */
  const before = async () => {
    straight.pressed = false;
    setDetailsProblem("");
    const result = await saveNeededDetails(jobId, details, detailsForm);
    if (!result.ok) { setDetailsProblem(result.problem); setTimeout(() => document.getElementById(`straight-details-${jobId}`)?.scrollIntoView({ block: "center" }), 0); return false; }
    straight.recipient = result.recipient;
    // Only details saved to the job are safe to leave; an email kept for the quote stays held until the hand-off.
    if (result.saved) nav.details = false;
    if (result.saved) setDetails(await readDetailsNeeded(jobId));
    straight.pressed = true;
    return true;
  };
  const price = !capture || live === null ? null : (live ? summaryFromLabel(live) : null) ?? totalSummary(capture);
  const summary = price && capture ? withChecks(price, checks ?? savedChecks(capture), savedConfirmable(capture), unsaved) : null;
  const links = <p className="focused-review-links" data-testid="focused-review-links" style={{ display: "flex", flexWrap: "wrap", gap: "8px 16px" }}>
    <a className="btn ghost" style={{ minHeight: 44, display: "inline-flex", alignItems: "center" }} href="#focused-review-words"
      onClick={() => { const words = document.getElementById("focused-review-words"); if (words instanceof HTMLDetailsElement) words.open = true; }}>See the original words</a>
    <a className="btn" style={{ minHeight: 44, display: "inline-flex", alignItems: "center" }} href={full}
      onClick={event => { event.preventDefault(); leave(); }}>Open the full job</a>
  </p>;
  return <Shell workspace={workspace} title={capture?.proposal.title ?? "Check your quote"} subtitle="Check each line and its price. Nothing is sent." active="jobs">
    <div data-testid="focused-review" data-job-id={jobId} style={{ maxWidth: "100%", overflowWrap: "anywhere" }}>
      {/* The Move to… sheet opens above the designed shell's phone navigation bar (z-index 100), not under it. */}
      {/* The review's own total says "complete" once every row is priced; this screen's two summaries say what is
          still left, so that line is hidden here and read only for its live total. */}
      <style>{"[data-testid=focused-review] .move-sheet{z-index:101}[data-testid=focused-review] [data-testid=running-total]{display:none}"}</style>
      {failed ? <Card title={failed === "forbidden" ? "You cannot open this job" : failed === "missing" ? "This job has no draft to check" : "Your draft could not load"}><div className="card-body">
        <p role="alert">{failed === "forbidden" ? (pilotModeNow() ? "You can't open this job. It may belong to another firm or have been removed, or your sign-in may have ended." : "Use a job available to this practice session.") : failed === "missing" ? "Open the full job to see what it has." : "Nothing changed. Try again."}</p>
        {failed === "unavailable" ? <button type="button" className="btn primary" style={{ minHeight: 44 }} onClick={() => void load()}>Try again</button> : <a className="btn" href={full}>Open the full job</a>}
      </div></Card>
      : !capture ? <Empty title="Loading your draft…" text="This takes a moment."/>
      : handOff ? <Empty title="Scope confirmed" text="Opening the full job to price the work, add the customer and site, and preview the quote."/>
      : <>
        {summary && <Summary summary={summary} where="top"/>}
        {leaveProblem && <p role="alert" data-focused-review-problem="">{leaveProblem}</p>}
        {/* The designed review, as on the Work page (V2-SQ-I-1): designed cards, 44 px controls and the fixed Move to… sheet. */}
        <div data-focused-review-editor=""><ReviewProposal designed key={jobId} result={capture} back={leave} straight={{ before, step: details && details !== "none" ? <DetailsStep jobId={jobId} needed={details} form={detailsForm} onChange={form => { typedDetails(form); setDetailsForm(form); }} problem={detailsProblem}/> : null }} proofStage={null} beforeProof={null} beforeInvoices={null} finalAccount={null} practiceTools={null} onSnapshot={snapshot} onScope={snapshot}/></div>
        {summary && <Summary summary={summary} where="bottom"/>}
        <details id="focused-review-words"><summary style={{ minHeight: 44, display: "flex", alignItems: "center" }}>The original words saved with this draft</summary><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{capture.source.text}</pre></details>
        {leaveProblem && <p>{leaveProblem}</p>}
        {links}
      </>}
    </div>
  </Shell>;
}
