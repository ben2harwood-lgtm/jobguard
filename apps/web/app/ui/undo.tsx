"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** CW-35: how long "Undo" stays on screen after a removal. */
export const UNDO_MS = 10_000;

/**
 * One undoable change. `restore` puts back exactly what was there. `commit`, when given, is the server step: it runs only
 * once the Undo window closes (after 10 seconds, when another undoable change starts, or when the page is left), so an
 * undone change never reaches the server. `leaving` is true when the page is going away, so the request must use
 * `keepalive`. A commit that fails puts its change back itself and says so in plain words.
 */
export type UndoOffer = { message: string; restore: () => void; commit?: (leaving: boolean) => void | Promise<void> };

type Pending = UndoOffer & { id: number };

export type Undo = {
  pending: { id: number; message: string } | null;
  offer: (offer: UndoOffer) => void;
  undo: () => void;
  /** Ends the Undo window now, keeping the change (its server step runs). Call it when a save starts, so an Undo can't
   * bring back on screen something that was just saved without it. */
  close: () => void;
};

let lastId = 0;

export function useUndo(ms: number = UNDO_MS): Undo {
  const [pending, setPending] = useState<Pending | null>(null);
  const current = useRef<Pending | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const take = useCallback(() => {
    const taken = current.current;
    current.current = null;
    clearTimeout(timer.current);
    return taken;
  }, []);
  const settle = useCallback((leaving: boolean) => {
    const taken = take();
    if (!taken) return;
    if (!leaving) setPending(null);
    if (taken.commit) void Promise.resolve().then(() => taken.commit!(leaving)).catch(() => undefined);
  }, [take]);
  const offer = useCallback((next: UndoOffer) => {
    settle(false);
    const made: Pending = { ...next, id: ++lastId };
    current.current = made;
    setPending(made);
    timer.current = setTimeout(() => settle(false), ms);
  }, [ms, settle]);
  const undo = useCallback(() => {
    const taken = take();
    if (!taken) return;
    setPending(null);
    taken.restore();
  }, [take]);
  useEffect(() => {
    const leave = () => settle(true);
    // Leaving settles the change but keeps the screen as it was. If the browser brings the page back from its
    // back-forward cache, the Undo still showing would do nothing (its change has already been kept), so it goes.
    const back = () => { if (!current.current) setPending(null); };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", back);
    return () => { window.removeEventListener("pagehide", leave); window.removeEventListener("pageshow", back); settle(true); };
  }, [settle]);
  const close = useCallback(() => settle(false), [settle]);
  return { pending: pending && { id: pending.id, message: pending.message }, offer, undo, close };
}

/**
 * Says what was just removed and offers "Undo" for 10 seconds. The line is a polite live region, so it is read out. If
 * focus was lost because the pressed button went away with what it removed, focus moves to Undo.
 */
export function UndoBar({ undo, className = "undo-bar" }: { undo: Undo; className?: string }) {
  const button = useRef<HTMLButtonElement>(null);
  const id = undo.pending?.id;
  useEffect(() => {
    if (id === undefined) return;
    const active = document.activeElement;
    if (!active || active === document.body) button.current?.focus();
  }, [id]);
  return <div role="status" aria-live="polite" className={className} data-testid="undo-bar">
    {undo.pending && <p style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, margin: 0 }}>
      <span>{undo.pending.message}</span>
      <button ref={button} type="button" className="btn small" style={{ minHeight: 44 }} onClick={undo.undo}>Undo</button>
    </p>}
  </div>;
}
