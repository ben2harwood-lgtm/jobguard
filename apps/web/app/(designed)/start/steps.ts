// V2-DF-17 (Q148): the getting-started checklist. It only reads what the firm has already set up and says what
// each step unlocks; it stores nothing of its own. A source that could not be read is "not checked", never "missing".
export type Read<T> = { ok: true; value: T } | { ok: false };
export type Profile = { tradingName?: string; addressLines?: string[] } | null;
export type Rate = { kind?: string };
export type CrewContact = { crewId?: string };
export type StepState = "done" | "missing" | "unknown";
export type Step = { key: "firm" | "prices" | "crew"; title: string; state: StepState; detail: string; unlocks: string; href: string; action: string };

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

export function gettingStartedSteps(input: { profile: Read<Profile>; rates: Read<Rate[]>; crew: Read<CrewContact[]> }): Step[] {
  const firm: Step = { key: "firm", title: "Your firm's details", href: "/firm-details", action: "Add your details",
    unlocks: "Your name, address and contact details on every quote and invoice.", state: "unknown", detail: "Could not check your firm's details." };
  if (input.profile.ok) {
    const name = input.profile.value?.tradingName?.trim();
    Object.assign(firm, name
      ? { state: "done", detail: `Saved as ${name}${input.profile.value?.addressLines?.length ? "" : ", with no address yet"}.`, action: "Check your details" }
      : { state: "missing", detail: "No trading name saved yet." });
  }
  const prices: Step = { key: "prices", title: "Your prices", href: "/prices", action: "Add or paste your prices",
    unlocks: "Price suggestions when you speak or type a quote, from your own rates.", state: "unknown", detail: "Could not check your prices." };
  if (input.rates.ok) {
    const rates = input.rates.value, labour = rates.filter(rate => rate.kind === "labour").length, materials = rates.filter(rate => rate.kind === "material").length;
    Object.assign(prices, rates.length
      ? { state: "done", action: "Check your prices", detail: `${plural(rates.length, "price")} saved: ${plural(labour, "labour rate")}, ${plural(materials, "material")}${rates.length - labour - materials ? `, ${plural(rates.length - labour - materials, "other item")}` : ""}.` }
      : { state: "missing", detail: "No prices saved yet. You can paste a price list from a spreadsheet." });
  }
  const crew: Step = { key: "crew", title: "Your crew", href: "/crew", action: "Add your crew",
    unlocks: "Named people on a job's work plan, crew briefs and the day list.", state: "unknown", detail: "Could not check your crew." };
  if (input.crew.ok) {
    Object.assign(crew, input.crew.value.length
      ? { state: "done", action: "Check your crew", detail: `${plural(input.crew.value.length, "person", "people")} added.` }
      : { state: "missing", detail: "Nobody added yet." });
  }
  return [firm, prices, crew];
}

export function stepsLeft(steps: Step[]) { return steps.filter(step => step.state === "missing").length; }
