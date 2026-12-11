// Shared by the price holds (XM-1 rate basis, XM-6 supplier, XM-4 options): a held amount is never kept as a room or
// whole-job total either. Reader A drops such a total and asks the hold's question, as it does for a held line price.
export type HeldAmount = { priceStart: number; priceEnd: number; pence: number | null; question: string };
type Placed = { pence: number; provenance: { kind: string; span?: { start: number; end: number } } };

/** True when the price was read from a held amount's own words (the same span and the same pence). */
export function isHeldAmount(holds: readonly HeldAmount[], value: number | null, provenance: Placed["provenance"]): HeldAmount | undefined {
  const span = provenance.kind === "extracted" ? provenance.span : undefined;
  if (!span || value === null) return undefined;
  return holds.find(hold => (hold.pence === null || hold.pence === value) && span.start < hold.priceEnd && span.end > hold.priceStart);
}

/** Drops each room or whole-job total read from a held amount; returns the questions of the holds that matched. */
export function withoutHeldTotals<O extends { areaPrices: Placed[]; wholeJobPrice: Placed | null }>(output: O, holds: readonly HeldAmount[]): string[] {
  if (!holds.length) return [];
  const asked = new Set<HeldAmount>();
  output.areaPrices = output.areaPrices.filter(price => {
    const hold = isHeldAmount(holds, price.pence, price.provenance);
    if (hold) asked.add(hold);
    return !hold;
  });
  const whole = output.wholeJobPrice && isHeldAmount(holds, output.wholeJobPrice.pence, output.wholeJobPrice.provenance);
  if (whole) { asked.add(whole); output.wholeJobPrice = null; }
  return holds.filter(hold => asked.has(hold)).map(hold => hold.question);
}
