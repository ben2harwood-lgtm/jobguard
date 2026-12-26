import type { ExtraWorkAction } from "@jobguard/core";

/** What the surveyor's home shows: the existing work list says what each extra needs; the extras read supplies the detail (DB-E4). */
export type WorkItem = Readonly<{ jobId: string; extraId: string; description: string; orderReference: string; rateCode: string | null;
  ownerRoles: readonly string[]; nextAction: ExtraWorkAction; state: string }>;
export type SurveyorExtra = Readonly<{
  extraId: string; jobId: string; note: string; hasPhoto: boolean; residentConfirmed: boolean; requestId: string | null;
  orderLines?: ReadonlyArray<{ code: string; quantity: string }> | null;
  claim?: { sorCode: string | null; claimedQuantity: string | null } | null;
  orderChangedSincePrice?: boolean | null;
}>;
export type SurveyorData = Readonly<{ role: string; items: readonly WorkItem[]; unreadable: number; extras: readonly SurveyorExtra[] }>;

export type Kind = "Price" | "Price again" | "Check" | "Duplicate";
const kinds: Partial<Record<ExtraWorkAction, Kind>> = {
  price: "Price", revise: "Price again", correct_price: "Price again",
  decide_entitlement: "Check", obtain_instruction: "Check", resolve_duplicate: "Duplicate",
};
export const openWords: Readonly<Record<Kind, string>> = { Price: "Open to price", "Price again": "Open to price again", Check: "Open to check", Duplicate: "Open to clear the duplicate" };

export function surveyorHome({ items, unreadable, extras }: SurveyorData) {
  const mine = items.filter(item => item.ownerRoles.includes("surveyor"));
  const needs = mine.flatMap(item => {
    const kind = kinds[item.nextAction];
    return kind ? [{ ...item, kind, extra: extras.find(x => x.extraId === item.extraId && x.jobId === item.jobId) ?? null }] : [];
  });
  const count = (action: ExtraWorkAction) => mine.filter(item => item.nextAction === action).length;
  const submit = count("submit"), withdraw = count("withdraw");
  const also = [
    ...(submit ? [submit === 1 ? "One priced extra is ready to submit." : `${submit} priced extras are ready to submit.`] : []),
    ...(withdraw ? [withdraw === 1 ? "One extra to withdraw." : `${withdraw} extras to withdraw.`] : []),
  ];
  return { needs, also, complete: unreadable === 0 };
}

export function surveyorHeading(count: number): string {
  return count === 0 ? "Nothing to price or check." : count === 1 ? "One extra needs you." : `${count} extras need you.`;
}
