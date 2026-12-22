"use client";
import { createContext, useContext } from "react";

/**
 * CREW-PS (outside review, 22 Dec): the session a designed page was loaded under, for anything deep inside the page that
 * talks to the server on its own (the job plan's crew picker, "Add a crew member" on Crew lists and On site today).
 * Shell provides it from the page's workspace, so a screen left open after signing in to another firm in a second
 * tab keeps sending its own page's binding and is refused, instead of acting for the new firm.
 */
export const PageSessionContext = createContext<string | undefined>(undefined);

export function usePageSession() { return useContext(PageSessionContext); }
