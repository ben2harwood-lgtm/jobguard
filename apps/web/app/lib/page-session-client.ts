// A bound read can fail in any panel. Only the workspace that issued it should
// drop its chrome and children, even if the reply arrives after a reload.
export const PAGE_SESSION_CHANGED = "jobguard:page-session-changed";

export async function sessionChanged(response: Response, pageSession?: string) {
  if (response.status !== 409) return false;
  const body: unknown = await response.json().catch(() => null);
  if (!body || typeof body !== "object" || !("code" in body) || body.code !== "SESSION_CHANGED") return false;
  if (pageSession && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(PAGE_SESSION_CHANGED, { detail: pageSession }));
  }
  return true;
}
