// V2-DF-17 (Q148): the getting-started checklist. It only reads what the firm has already set up and says what
// each step unlocks; it stores nothing of its own. A source that could not be read is "not checked", never "missing".
export type Read<T> = { ok: true; value: T; canEdit: boolean } | { ok: false };
export type Profile = { tradingName: string; addressLines: string[] } | null;
export type Rate = { kind: string };
export type CrewContact = { crewId: string };
/** "later": the step's screen isn't open on this site yet (CW-46: the crew pages in the pilot wait for CREW-PS). */
export type StepState = "done" | "missing" | "unknown" | "later";
export type Step = { key: "firm" | "prices" | "crew"; title: string; state: StepState; detail: string; unlocks: string; /** No link for a "later" step. */ href: string | null; action: string;
  /** False when this session can't change it (the example firm, or a member who isn't the owner): not counted as to do. */
  editable: boolean };

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const READ_ONLY = " You can't change this here: sign in to your own firm as its owner to add it.";

type Base = Pick<Step, "key" | "title" | "href" | "unlocks"> & { add: string; check: string; unread: string };
/** One step from what was read: unknown when the read failed, otherwise done or missing, and read-only when it can't be changed. */
function step<T>(base: Base, read: Read<T>, describe: (value: T) => { done: boolean; detail: string }): Step {
  const { add, check, unread, ...rest } = base;
  if (!read.ok) return { ...rest, state: "unknown", detail: unread, action: check, editable: true };
  const { done, detail } = describe(read.value);
  return { ...rest, state: done ? "done" : "missing", editable: read.canEdit,
    detail: done || read.canEdit ? detail : detail + READ_ONLY, action: done || !read.canEdit ? check : add };
}

export function gettingStartedSteps(input: { profile: Read<Profile>; rates: Read<Rate[]>; crew: Read<CrewContact[]>;
  /** False in the pilot until the crew pages open there: the step says so and links nowhere. */ crewOpen?: boolean }): Step[] {
  return [
    step({ key: "firm", title: "Your firm's details", href: "/firm-details", add: "Add your details", check: "See your details",
      unlocks: "Your trading name on the quotes and invoices you issue from now on.", unread: "Could not check your firm's details. Reload the page to try again." },
    input.profile, profile => {
      const name = profile?.tradingName.trim();
      return name ? { done: true, detail: `Saved as ${name}${profile!.addressLines.length ? "" : ", with no address yet"}.` }
        : { done: false, detail: "No trading name saved yet." };
    }),
    step({ key: "prices", title: "Your prices", href: "/prices", add: "Add or paste your prices", check: "See your prices",
      unlocks: "Price suggestions when you speak or type a quote, from your own rates.", unread: "Could not check your prices. Reload the page to try again." },
    input.rates, rates => {
      if (!rates.length) return { done: false, detail: "No prices saved yet. You can paste a price list from a spreadsheet." };
      const labour = rates.filter(rate => rate.kind === "labour").length, materials = rates.filter(rate => rate.kind === "material").length;
      const other = rates.length - labour - materials;
      return { done: true, detail: `${plural(rates.length, "price")} saved: ${plural(labour, "labour rate")}, ${plural(materials, "material")}${other ? `, ${plural(other, "other item")}` : ""}.` };
    }),
    step({ key: "crew", title: "Your crew", href: "/crew", add: "Add your crew", check: "See your crew",
      unlocks: "Named people on a job's work plan, crew briefs and the day list.", unread: "Could not check your crew. Reload the page to try again." },
    input.crew, crew => crew.length ? { done: true, detail: `${plural(crew.length, "person", "people")} added.` } : { done: false, detail: "Nobody added yet." }),
  ].map(step => step.key === "crew" && input.crewOpen === false ? { ...step, state: "later" as const, href: null, editable: false,
    action: "", detail: "Adding your crew comes with the crew pages. There's nothing to do here yet." } : step);
}

/** Steps still to do that this session can do. */
export function stepsLeft(steps: Step[]) { return steps.filter(step => step.state === "missing" && step.editable).length; }
