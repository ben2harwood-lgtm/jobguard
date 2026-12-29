"use client";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { BRAND_NAME } from "../brand";

type Prompt = Event & { prompt(): Promise<unknown> };
const Install = createContext<(() => Promise<boolean>) | null>(null);

export function PhoneInstall({ capture, children }: { capture: boolean; children: ReactNode }) {
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [installed, setInstalled] = useState(false);
  useEffect(() => {
    if (capture && "serviceWorker" in navigator) void navigator.serviceWorker.register("/cw-worker.js").catch(() => undefined);
    const offer = (event: Event) => { event.preventDefault(); setPrompt(event as Prompt); };
    const done = () => setInstalled(true);
    window.addEventListener("beforeinstallprompt", offer);
    window.addEventListener("appinstalled", done);
    if (window.matchMedia("(display-mode: standalone)").matches ||
      (navigator as Navigator & { standalone?: boolean }).standalone) done();
    return () => {
      window.removeEventListener("beforeinstallprompt", offer);
      window.removeEventListener("appinstalled", done);
    };
  }, [capture]);
  async function install() {
    if (!prompt) return false;
    setPrompt(null);
    try { await prompt.prompt(); return true; }
    catch { return false; }
  }
  return <Install.Provider value={installed ? null : install}>{children}</Install.Provider>;
}

export function HomeScreenButton() {
  const install = useContext(Install);
  const [help, setHelp] = useState(false);
  return install && <section className="card card-body" style={{ marginTop: 16 }}>
    <h2>Open {BRAND_NAME} from your home screen</h2>
    {help && <p role="status">On iPhone, open Safari and tap Share, then Add to Home Screen. On Android, open the browser menu and tap Add to Home screen.</p>}
    <button type="button" className="btn primary wide" style={{ minHeight: 48, marginTop: 12 }}
      onClick={async () => setHelp(!await install())}>Add to home screen</button>
  </section>;
}
