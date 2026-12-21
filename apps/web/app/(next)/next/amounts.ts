/** Amounts on the /next screens: whole pounds without pence ("£180"), both pence digits when there are any. */
export function pounds(pence: number | null) {
  if (pence === null) return "Not recorded yet";
  const digits = pence % 100 === 0 ? 0 : 2;
  return `${pence < 0 ? "-" : ""}£${(Math.abs(pence) / 100).toLocaleString("en-GB", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}
