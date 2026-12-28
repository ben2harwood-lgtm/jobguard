"use client";

import { useRef, useState } from "react";
import { CrewAddForm, CrewProvider, type CrewContact } from "./crew-contacts";

/**
 * CW-16: "Add a crew member" where a screen says crew is missing (Crew lists, On site today). It opens the same
 * crew-record form as Your crew, in place, so the builder never leaves the job; closing it puts focus back on the button.
 */
export function AddCrewHere({ onAdded }: { onAdded?: (contact: CrewContact) => void }) {
  const [open, setOpen] = useState(false);
  const [added, setAdded] = useState("");
  const button = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); requestAnimationFrame(() => button.current?.focus()); };
  return <div className="add-crew-here">
    {added && <p role="status">{added}</p>}
    {open
      ? <CrewProvider><CrewAddForm onCancel={close} onSaved={contact => {
        setAdded(`${contact.displayName} added to your crew. Give them a task on the plan.`);
        onAdded?.(contact);
        close();
      }}/></CrewProvider>
      : <button ref={button} type="button" className="btn primary" style={{ minHeight: 48 }} onClick={() => { setAdded(""); setOpen(true); }}>
        Add a crew member</button>}
  </div>;
}
