import * as React from "react";
import type { FormEvent } from "react";
import type { ReplyLinkView } from "@jobguard/api/workspace";
import { Alert, CustomerFrame, Heading, customerStyles as styles } from "../../customer-frame/frame";

type Props = {
  practice?: boolean;
  view: ReplyLinkView | null; failure: "refused" | "problem" | null; error: "refused" | "answered" | "invalid" | "problem" | null;
  busy: boolean; submit: (event: FormEvent<HTMLFormElement>) => void; sent: { text: string; current: boolean } | null; answered: string | null;
  ready: boolean; pick: string; setPick: (value: string) => void; other: string; setOther: (value: string) => void;
  date: string; setDate: (value: string) => void; text: string; setText: (value: string) => void;
};

/** The customer's own words in quotes, with one full stop whether or not they typed one. */
export const youAnswered = (text: string) => `You answered “${text}”${/[.!?…]$/u.test(text) ? "" : "."}`;

/** Design brief 16, one question. The saved read has no firm name, so the page says "your builder". */
export function DesignedReply({ view, failure, error, busy, submit, sent, answered, ready, pick, setPick, other, setOther, date, setDate, text, setText, practice }: Props) {
  if (failure === "refused" || error === "refused") return <CustomerFrame practice={practice} testId="reply-page">
    <Heading>This link has stopped working.</Heading>
    <Alert>If you already answered, your builder has your answer. If not, ask your builder for a new link.</Alert>
  </CustomerFrame>;
  if (failure === "problem" || !view) return <CustomerFrame practice={practice} testId="reply-page">
    <Heading>This page could not open.</Heading><Alert>No answer has been sent. Try the link again later.</Alert>
  </CustomerFrame>;
  const heading = <Heading sub="One question from your builder">{view.question}</Heading>;
  if (sent) return <CustomerFrame practice={practice} testId="reply-page">{heading}
    <div role="status" className={styles.card}><p className={styles.title}>Answer sent.</p><p>{youAnswered(sent.text)}</p>
      <p>{sent.current ? "Thank you. You can close this page."
        : "The builder changed this question after sending the link, so they will check your answer before using it."}</p></div>
  </CustomerFrame>;
  if (view.status === "answered" || error === "answered") return <CustomerFrame practice={practice} testId="reply-page">{heading}
    <div role="status" className={styles.card}><p className={styles.title}>Already answered.</p>
      {answered !== null && <p>{youAnswered(answered)}</p>}<p>Nothing more is needed. To change your answer, contact your builder.</p></div>
  </CustomerFrame>;

  const row = (value: string, label: string) => <label key={value} className={styles.answer}>
    <input type="radio" name="answer" value={value} checked={pick === value} onChange={() => setPick(value)}/>{label}
  </label>;
  return <CustomerFrame practice={practice} testId="reply-page">{heading}
    <form onSubmit={submit}>
      {!view.current && <Alert role="status">This question has changed since the link was sent. You can still answer. Your answer is kept and the builder checks it before using it.</Alert>}
      {view.kind === "customer_choice" && <fieldset className={styles.group}><legend className={styles.under}>Choose one answer</legend>
        <div className={`${styles.card} ${styles.rows}`}>{view.options.map(option => row(option, option))}
          {view.allowOther && row("__other", "Something else")}</div>
        {pick === "__other" && <label className={styles.field}>Your answer<textarea maxLength={500} value={other} onChange={event => setOther(event.target.value)}/></label>}
      </fieldset>}
      {view.kind === "merchant_delivery_date" && <label className={styles.field}>Delivery date<input type="date" required value={date} onChange={event => setDate(event.target.value)}/></label>}
      {view.kind === "crew_availability" && <fieldset className={styles.group}><legend className={styles.under}>Can you do it?</legend>
        <div className={`${styles.card} ${styles.rows}`}>{row("yes", "Yes, I can")}{row("no", "No, I can’t")}</div>
      </fieldset>}
      {view.kind === "access" && <label className={styles.field}>Your answer<textarea required maxLength={500} value={text} onChange={event => setText(event.target.value)}/></label>}
      {error === "invalid" && <Alert>That answer can’t be used for this question. Check it and try again.</Alert>}
      {error === "problem" && <Alert>Your answer was not sent. Try again in a moment.</Alert>}
      <button className={styles.press} disabled={!ready || busy}>{busy ? "Sending…" : "Send answer"}</button>
      <p className={styles.under}>Your answer goes only to your builder. You can answer once.</p>
    </form>
  </CustomerFrame>;
}
