"use client";
import { createContext, useContext } from "react";

/** CW-22: true on the firm's practice job (migration 2345). Its screens show a practice note in place of the steps
 * that would reach a customer or count money (send, customer link, approving an extra); the database refuses them too. */
export const PracticeJobContext = createContext(false);
export const usePracticeJob = () => useContext(PracticeJobContext);

export const PRACTICE_SEND_NOTE = "Practice job: nothing is sent. On a real job you send this quote to your customer from here.";
export const PRACTICE_APPROVAL_NOTE = "Practice view: on a real job the customer approves this by link.";
