import type { JobSummary } from "../../lib/contracts";
import type { Row } from "./frame";

// DB-C4: which feature sits under which stage (brief 03, "Which feature sits where"). Each row opens today's screen.
// DB-C5 and DB-C6 swap the help line for the saved state.

/** Today's job screens that are not switched on everywhere. A test holds this list to each page's own gate. */
export const GATED_JOB_PAGES = ["walk", "rams", "friday-update", "snags", "handover"] as const;
const CLOSED = "Not switched on for the pilot yet";

/** One list of rows for each of the five stages, in the order of `STAGES`. */
export function stageRows(jobId: string, status: JobSummary["status"], pagesOn: boolean): Row[][] {
  const base = `/jobs/${encodeURIComponent(jobId)}`, work = (anchor: string) => `${base}/work#${anchor}`;
  const open = (title: string, text: string, href: string): Row => ({ id: title, title, text, href });
  const page = (title: string, text: string, name: (typeof GATED_JOB_PAGES)[number]): Row =>
    pagesOn ? open(title, text, `${base}/${name}`) : { id: title, title, text: CLOSED };
  const coming = (title: string): Row => ({ id: title, title, text: "Coming" });
  return [
    [
      open("The quote", "What you’re charging, and the customer’s answer.", work("quote")),
      ...(status === "draft" ? [open("Check the draft", "Read it line by line before you send it.", `${base}/review`)] : []),
      open("Things to answer", "Anything unclear is asked, not guessed.", work("scope")),
      open("Don’t forget", "Things jobs like this usually need.", work("quote-prompts-title")),
      open("The customer’s yes", "Send it by link for a yes.", work("quote")),
      open("Who it’s for", "The customer, the site and who pays.", work(`parties-${jobId}`)),
      coming("Customer choices"),
    ],
    [
      page("Walk the job", "Room by room on site.", "walk"),
      open("Work plan", "Tasks and days, made from the agreed quote.", work("work-plan")),
      open("Materials", "Measure, order and track what is used.", work("work-materials")),
      page("Risk assessment (RAMS)", "A draft from the job, for you to check and sign.", "rams"),
      open("Certificates", "The certificates and product records this job needs.", `${base}/records#v2-certificates-title`),
      coming("Briefs in their language"),
    ],
    [
      open("Tomorrow’s check", "What could stop tomorrow’s work.", work("afternoon-check")),
      open("Swap a day", "Move work when something changes.", work("work-plan")),
      open("Crew lists", "Each person’s list for tomorrow, sent when you say.", work("crew-lists")),
      open("Questions you’ve asked", "Ask by link and see the reply on the job.", work("fact-replies-heading")),
      page("Friday update", "This week and next, for you to check and send.", "friday-update"),
      open("Job diary", "What you said and wrote, kept with the job.", `${base}/records#job-diary-title`),
    ],
    [
      open("Extras", "Price an extra and get the customer’s yes.", work("variations-title")),
      open("Payment plan", "Deposit and stage payments, as agreed.", `${base}/money#payment-schedule-heading`),
      open("Profit so far", "Quoted, spent and extras, including your crew’s labour.", work("job-profit")),
      open("Agreed and billed", "What was agreed, invoiced and paid.", `${base}/money`),
      coming("Card and bank payments"),
    ],
    [
      page("Snags", "Snags found, fixed and checked.", "snags"),
      open("Final Check", "We look for work you did and didn’t bill.", work("final-check")),
      open("Final account", "The agreed quote plus approved extras, then locked.", work("final-account-title")),
      open("Invoices", "Invoices and what has been paid.", `${base}/money#customer-invoices`),
      page("Handover pack", "Everything the customer needs at the end.", "handover"),
      open("Records", "What is kept about this job.", `${base}/records`),
      open("Records kept properly", "Download everything held about a job.", work("data-keeping-heading")),
      coming("Aftercare"),
    ],
  ];
}
