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

/**
 * A poll tick that does nothing while a materials command runs or while the previous read is still out. A slow server
 * (next dev compiling, a weak phone signal) answered later than the 1.5 s tick, so reads piled up: about seven at once,
 * filling the browser's six connections to the site and holding every other save on the job page behind them.
 */
export function pollWithoutPileUp(read: () => Promise<unknown>, busy: () => boolean) {
  let reading = false;
  return () => {
    if (reading || busy()) return;
    reading = true;
    void read().finally(() => { reading = false; });
  };
}

type PollPanel = { checkVisibility?: () => boolean; closest(selector: string): unknown };

/** Whether the waiting-for-materials poll should read now: only while the panel can be seen and the page is not hidden in
 * a background tab. A closed fold keeps its content's layout box (Chromium hides it with content-visibility), so layout
 * alone can't tell: ask the browser, or failing that look for a closed fold around the panel. */
export function orderPollShown(panel: PollPanel | null, page: { hidden: boolean }): boolean {
  if (page.hidden || panel === null) return false;
  return typeof panel.checkVisibility === "function" ? panel.checkVisibility() : panel.closest("details:not([open])") === null;
}
