"use client";
import { taskTime } from "./work-plan";
import { useRef, useState } from "react";
import { briefDisplayText, briefLanguages, type CrewBrief, type CrewBriefTranslation, type CrewBriefTranslationCommand,
  type Lang } from "../../../../lib/brief-display-text";

// Shown only for a brief with content: one made under older brief rules (content null) has to be made again first.
export function BriefLanguage({ path, brief }: { path: string; brief: CrewBrief & { current?: boolean; content: NonNullable<CrewBrief["content"]> } }) {
  const [retry, setRetry] = useState<Lang | null>(null);
  const [translation, setTranslation] = useState<CrewBriefTranslation | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [stale, setStale] = useState(false);
  const inFlight = useRef(false);
  const replay = useRef<CrewBriefTranslationCommand | null>(null);

  async function choose(lang: Lang | "") {
    if (inFlight.current) return;
    setRetry(null); setProblem("");
    if (!lang) { setTranslation(null); return; }
    // No client cache: every pick asks the server, which refuses a brief another session has since outdated.
    inFlight.current = true; setBusy(true);
    const query = new URLSearchParams({ trade: brief.trade, version: String(brief.version), lang });
    const read = () => fetch(`${path}?${query}`, { cache: "no-store" });
    try {
      let response = await read();
      // The server refuses to show a translation of a brief that is no longer the trade's current one.
      if (response.status === 404) {
        if (replay.current?.lang !== lang) replay.current = { version: "v2-crew-brief-translation-command.v1",
          commandId: crypto.randomUUID(), trade: brief.trade, expectedVersion: brief.version, lang };
        response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify(replay.current) });
        // Another tab may have cached this language first; read the immutable result.
        if (response.status === 409) {
          const conflict = await response.json();
          if (conflict.code === "CREW_BRIEF_TRANSLATION_EXISTS_CONFLICT") response = await read();
        }
      }
      if (response.status === 409) throw new Error("STALE");
      if (!response.ok) throw new Error("UNAVAILABLE");
      const saved: CrewBriefTranslation = await response.json();
      replay.current = null; setTranslation(saved);
    } catch (error) {
      if (error instanceof Error && error.message === "STALE") {
        setStale(true); setTranslation(null);
        setProblem("The brief changed. Reload the page and pick a language again.");
      } else {
        setRetry(lang);
        const name = briefLanguages.find(option => option.code === lang)!.name;
        setProblem(`${name} is not saved yet. You can still read the brief in English.`);
      }
    } finally { inFlight.current = false; setBusy(false); }
  }

  const translated = brief.current !== false && translation !== null;
  const content = briefDisplayText(brief.content, translated ? translation.content : null);
  return <div className="card-body form">
    {brief.current !== false && <label>Language<select style={{ minHeight: 48 }} value={translation?.lang ?? ""} disabled={busy || stale}
      onChange={event => void choose(event.target.value as Lang | "")}>
      <option value="">English</option>{briefLanguages.map(lang => <option key={lang.code} value={lang.code}>{lang.name}</option>)}
    </select></label>}
    {busy && <p role="status">Opening the brief…</p>}
    {translated && <>
      <p>Practice only. The words stay in English. The code in brackets shows the language you picked.</p>
      <p><strong>Trade</strong> · {content.trade}</p>
    </>}
    {problem && <p role="alert">{problem} {retry && <button type="button" className="btn" style={{ minHeight: 48 }} onClick={() => void choose(retry)}>Try again</button>}</p>}
    <p><strong>Access</strong> · {content.accessWindow}</p>
    <ol>{content.tasks.map(task => <li key={`${task.scopeItemId}/${task.taskKey}`}>
      <h4>{task.title}</h4>
      {/* D4 (#1139): a brief carries no quote wording, only a quantity in an allowed unit. */}
      {task.scope.quantity !== null && <p><strong>Quantity</strong> · {task.scope.quantity} {task.scope.unit ?? ""}</p>}
      <p><strong>Duration</strong> · {taskTime(task.durationMinutes)}</p>
      <p><strong>When</strong> · {task.visit ?? "To be agreed"}{task.owner && ` · ${task.owner}`}</p>
      <p><strong>Proof needed</strong> · {task.proofNeeded.join("; ") || "None recorded"}</p>
    </li>)}</ol>
    <p>Photos: {content.photos.length} attached</p>
    <p><strong>Proof needed</strong> · {content.proofNeeded.join("; ") || "None recorded"}</p>
    {translated && <button disabled={busy} type="button" className="btn" style={{ minHeight: 48 }} onClick={() => void choose("")}>Show the English original</button>}
  </div>;
}
