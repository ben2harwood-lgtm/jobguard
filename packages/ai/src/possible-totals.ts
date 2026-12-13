import { calculateNetLine, money, parseQuantity, type JobRecordProposal, type JobUnderstanding } from "@jobguard/core";

type Line = JobRecordProposal["lines"][number] | JobUnderstanding["lines"][number];

function figure(line: Line): bigint | null {
  const rate = line.unitPricePence.value;
  if (rate === null) return null;
  if ("priceBasis" in line && line.priceBasis === "line") return BigInt(rate);
  if (line.quantity.value === null) return null;
  try {
    const quantity = parseQuantity(line.quantity.value);
    return quantity.scaled > 0n ? BigInt(calculateNetLine(quantity, money(rate)).pence) : null;
  } catch { return null; }
}

function gcd(a: bigint, b: bigint): bigint {
  while (b) [a, b] = [b, a % b];
  return a;
}

// Use each other row at most once, largest first. A single equal price cannot
// qualify unless there's also a zero row. Never allocate by the size of a price.
function possibleSum(target: bigint, others: bigint[]): boolean {
  if (others.length < 2) return false;
  if (target === 0n) return others.filter(p => p === 0n).length >= 2;
  if (others.includes(0n) && others.includes(target)) return true;
  const prices = others.filter(p => p > 0n && p < target).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  if (prices.length < 2 || prices[0]! + prices[1]! > target) return false;
  // Each prefix can only make multiples of its common divisor, up to its sum.
  let sum = 0n, divisor = 0n;
  const available = prices.map(price => sum += price);
  const step = prices.map(price => divisor = gcd(divisor, price));
  const seen = prices.map(() => new Set<bigint>());
  // Bound even adversarial notes with many distinct penny amounts. If we can't
  // rule out a total in budget, leave it open for the builder.
  let budget = 20_000;
  function search(i: number, left: bigint): boolean {
    if (left === 0n) return true;
    if (i < 0 || left < prices[0]! || left > available[i]! || left % step[i]! !== 0n || seen[i]!.has(left)) return false;
    if (--budget === 0) return true;
    seen[i]!.add(left);
    const price = prices[i]!;
    return (price <= left && search(i - 1, left - price)) || search(i - 1, left);
  }
  return search(prices.length - 1, target);
}

// Snapshot before opening any rows so one subtotal can contribute to another.
export function possibleTotals(text: string, lines: readonly Line[]) {
  if (lines.length < 3) return [];
  const figures = lines.map(figure);
  return figures.flatMap((target, index) => {
    if (target === null) return [];
    const others = figures.filter((p, i): p is bigint => i !== index && p !== null);
    if (!possibleSum(target, others)) return [];
    const { provenance } = lines[index]!.unitPricePence;
    const span = provenance.kind === "extracted" ? provenance.span : null;
    const said = span ? `You said “${text.slice(span.start, span.end).slice(0, 200)}” (source characters ${span.start + 1}-${span.end}). ` : "";
    const pounds = `£${target / 100n}.${String(target % 100n).padStart(2, "0")}`;
    const rows = index === lines.length - 1 ? "the lines above" : "other lines";
    return [{ index, question: `${said}Is ${pounds} a total of ${rows}, or a separate item?` }];
  });
}
