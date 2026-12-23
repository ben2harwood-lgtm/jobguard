import { parsePoundsToPence, parseQuantity } from "@jobguard/core";

export type OrderForm = { quantity: string; unitPrice: string; recipient: string; requiredDate: string };
type Preview = { quantity: string; unitPricePence: number; recipient: string; requiredDate: string; differencePence: number };

export function orderMatchesForm(order: Preview, form: OrderForm): boolean {
  try {
    const shown = parseQuantity(order.quantity), entered = parseQuantity(form.quantity);
    return shown.scaled * entered.scale === entered.scaled * shown.scale
      && order.unitPricePence === parsePoundsToPence(form.unitPrice)
      && order.recipient === form.recipient && order.requiredDate === form.requiredDate;
  } catch { return false; }
}

export function canApproveOrder(order: Preview | null, form: OrderForm, busy: boolean): boolean {
  return !busy && order !== null && order.differencePence === 0 && orderMatchesForm(order, form);
}

/** Whether the waiting-for-materials poll should read now: only while the panel is on screen (not inside a closed fold,
 * which leaves it with no layout box) and the page is not hidden in a background tab. */
export function orderPollShown(panel: { getClientRects(): { length: number } } | null, page: { hidden: boolean }): boolean {
  return !page.hidden && panel !== null && panel.getClientRects().length > 0;
}
