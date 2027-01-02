// CW-27 (with CW-40a): everything Complete Works does, in job order. Every feature the website lists has one plainly
// named entry under its stage: Quote, Plan, Run, Change, Close. Nothing is hidden or switched off; the order is the help.
// A feature that lives on a job opens the job the builder chose (their latest by default), so it is two taps from More.

export type MenuStage = "quote" | "plan" | "run" | "change" | "close";
type JobPlace = { tab: "work" | "money" | "records" | "walk" | "rams" | "friday-update" | "snags" | "handover"; anchor?: string };
/** practiceOnly: shown only where the practice job is offered (not in the pilot, for now). */
type Entry = { label: string; help: string; practiceOnly?: true } & ({ href: string } | { job: JobPlace });
export type MenuItem = { label: string; help: string; href: string | null; onJob: boolean };

export const STAGES: [MenuStage, string, string][] = [
  ["quote", "Quote", "Say the job, price it from your rates and get a yes."],
  ["plan", "Plan", "Turn the quote into days, people and materials."],
  ["run", "Run", "Keep the job moving and the customer in the loop."],
  ["change", "Change", "Extras, payments and what the job is making."],
  ["close", "Close", "Finish, bill and keep the records."],
];

const ENTRIES: Record<MenuStage, Entry[]> = {
  quote: [
    { label: "Say or type a new quote, room by room", help: "Walk round and say what you see.", href: "/jobs/new" },
    { label: "Your prices", help: "Your own rates fill in the quote.", href: "/prices" },
    { label: "Add prices from a list", help: "Paste or upload the price list you already use.", href: "/prices" },
    { label: "Unsure figures become questions", help: "Anything unclear is asked, not guessed.", job: { tab: "work", anchor: "scope" } },
    { label: "Don't forget prompts", help: "Things jobs like this usually need.", job: { tab: "work", anchor: "quote-prompts-title" } },
    { label: "Send the quote for a yes by link", help: "The customer accepts on their phone.", job: { tab: "work", anchor: "quote" } },
    { label: "Bring your customers in", help: "Add your customer list in one go.", href: "/customers/import" },
    // CW-22: the guided practice job, reopened from here as well as from Today's offer.
    { label: "Try it with a practice job (2 minutes)", help: "A sample job from note to final account. Nothing is sent.", href: "/practice-job", practiceOnly: true },
    { label: "Getting started checklist", help: "What to set up first.", href: "/start" },
    { label: "Your firm details", help: "Your name and address on your paperwork.", href: "/firm-details" },
  ],
  plan: [
    { label: "Walk the job", help: "Room by room on site, with photos.", job: { tab: "walk" } },
    { label: "Work plan from the quote", help: "Tasks and days, made from the agreed quote.", job: { tab: "work", anchor: "work-plan" } },
    { label: "Risk assessment (RAMS)", help: "A draft from the job, for you to check and sign.", job: { tab: "rams" } },
    { label: "Materials without waste", help: "Measure, order and track what is used.", job: { tab: "work", anchor: "work-materials" } },
    { label: "Your crew, day rates and days off", help: "Who works with you and when.", href: "/crew" },
    { label: "Crew briefs", help: "See each trade’s tasks and try the language picker.", job: { tab: "work", anchor: "work-briefs" } },
    { label: "Certificates checklist", help: "The certificates and product records this job needs.", job: { tab: "records", anchor: "v2-certificates-title" } },
  ],
  run: [
    { label: "Tomorrow's check", help: "What could stop tomorrow's work, checked the afternoon before.", job: { tab: "work", anchor: "afternoon-check" } },
    { label: "Swap a day and tell people", help: "Move work when something changes, and let the crew know.", job: { tab: "work", anchor: "work-plan" } },
    { label: "Hired kit", help: "Skips, towers and tools on hire, and when to send them back.", job: { tab: "work", anchor: "hire-items" } },
    { label: "6pm crew lists", help: "Each person's list for tomorrow, sent when you say.", job: { tab: "work", anchor: "crew-lists" } },
    { label: "Questions that chase themselves", help: "Ask the customer by link and see the reply on the job.", job: { tab: "work", anchor: "fact-replies-heading" } },
    { label: "Friday update for the customer", help: "This week and next, ready for you to check and send.", job: { tab: "friday-update" } },
    { label: "Reminders: end of day and Friday", help: "A prompt on Today when a job has nothing added, or the update isn't sent.", href: "/reminders" },
    { label: "Your words kept", help: "What you said and wrote, kept with the job.", job: { tab: "records", anchor: "job-diary-title" } },
    { label: "Forwarded merchant mail", help: "Supplier emails you forward, matched to jobs.", href: "/inbound-mail" },
  ],
  change: [
    { label: "Extras approved by link", help: "Price an extra and get the customer's yes.", job: { tab: "work", anchor: "variations-title" } },
    { label: "Payment schedule", help: "Deposit and stage payments, as agreed.", job: { tab: "money", anchor: "payment-schedule-heading" } },
    { label: "Job profit so far", help: "Quoted, spent and extras, including your crew's labour.", job: { tab: "work", anchor: "job-profit" } },
    { label: "Agreed against billed", help: "What was agreed, invoiced and paid.", job: { tab: "money" } },
  ],
  close: [
    { label: "Snag list", help: "Snags found, fixed and checked.", job: { tab: "snags" } },
    { label: "Handover pack", help: "Everything the customer needs at the end.", job: { tab: "handover" } },
    { label: "Final account and lock", help: "The agreed quote plus approved extras, then locked.", job: { tab: "work", anchor: "final-account-title" } },
    { label: "Final Check", help: "We look for work you did and didn't bill.", job: { tab: "work", anchor: "final-check" } },
    { label: "Export for your accounts", help: "Invoices and payments for your accountant.", href: "/accounts" },
    { label: "Records kept properly", help: "Download everything held about a job.", job: { tab: "work", anchor: "data-keeping-heading" } },
  ],
};

/** The menu for a builder whose chosen job is `jobId` (null when they have no job yet: those entries say so). */
export function featureMenu(jobId: string | null, { practice = true }: { practice?: boolean } = {}): { stage: MenuStage; title: string; intro: string; items: MenuItem[] }[] {
  return STAGES.map(([stage, title, intro]) => ({ stage, title, intro, items: ENTRIES[stage].filter(entry => practice || !entry.practiceOnly).map(entry => {
    if ("href" in entry) return { label: entry.label, help: entry.help, href: entry.href, onJob: false };
    const { tab, anchor } = entry.job;
    return { label: entry.label, help: entry.help, onJob: true,
      href: jobId ? `/jobs/${encodeURIComponent(jobId)}/${tab}${anchor ? `#${anchor}` : ""}` : null };
  }) }));
}
