// Sign-in details, link credentials and API keys can also occur inside snapshots and notes.
const SECRET_KEY = /token|secret|credential|session|password|cookie|authorization|api[_-]?key|private[_-]?key|rawTranscript|rawFinalText|originalText/iu;
const SECRET_VALUE = [
  /\b(?:bearer\s+[a-z0-9._~+/-]+|basic\s+[a-z0-9+/]{12,})/iu,
  /(?:token|secret|password|cookie|credential|session|api[_-]?key|signature|jg_session|[?&](?:key|code|sig))["']?\s*[:=]\s*\S/iu,
  /(?:^|[^a-z0-9_-])[a-z0-9_-]{43}(?![a-z0-9_-])/iu, // V2 reply, calendar and handover links
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+/u,
  /\b(?:sk[-_]|rk_(?:test|live)_|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{8,}/iu,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s/:]+:[^\s/]+@/iu,
];

export function exportText(value: string): string {
  return SECRET_VALUE.some(pattern => pattern.test(value)) ? "[redacted]" : value;
}

export function withoutSecrets(value: unknown): unknown {
  if (typeof value === "string") return exportText(value);
  if (Array.isArray(value)) return value.map(withoutSecrets);
  if (!value || typeof value !== "object") return value;
  // Final Check can hold a JSON copy of a capture, including a second, hex-encoded copy of the words.
  const fixture = "kind" in value && value.kind === "deepgram_transcript";
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== "content_bytes" && !(fixture && key === "content_text"))
    .filter(([key]) => !SECRET_KEY.test(key) && exportText(key) === key)
    .map(([key, child]) => [key, withoutSecrets(child)]));
}
