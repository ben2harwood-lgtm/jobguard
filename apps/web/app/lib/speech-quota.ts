// V2-SQ-P: the hosted-speech usage limits, shared by every Worker instance.
// The state lives in one Durable Object ("jobguard-speech-quota" Worker); each operation runs there one at a time, so
// a reservation is atomic across instances. The same core runs in memory for tests and local runs.
// Nothing here holds audio or words: only a per-session digest, timestamps and Neuron counts.

/** Audio seconds one practice session may send in any hour, however it is split into clips (V2-SQ-Q). */
export const QUOTA_SECONDS_PER_HOUR = 900;
/** A cap on the number of clips too, so very short clips cannot flood the quota itself. */
export const QUOTA_CLIPS_PER_HOUR = 120;
const OLD_ROUTE_CLIP_SECONDS = 45;
/** Our own daily ceiling, below the 10,000 free Workers AI Neurons. */
export const QUOTA_DAILY_NEURONS = 6_000;
const HOUR_MS = 3_600_000;

// HS-05: each entry keeps its reservation id, so a release removes its own entry even beside one of the same millisecond.
type HourEntry = { at: number; seconds: number; id?: string };
export type QuotaState = { day: string; neurons: number; hours: Record<string, HourEntry[]>; holds: Record<string, { principal: string; at: number; neurons: number }> };
export type QuotaRequest =
  | { op: "status"; principal: string; need: number; seconds?: number; now: number }
  | { op: "reserve"; principal: string; neurons: number; seconds?: number; now: number; id: string }
  | { op: "extend"; id: string; neurons: number; now: number }
  | { op: "settle"; id: string; neurons: number; now: number }
  | { op: "release"; id: string; now: number };
export type QuotaAnswer = { ok: boolean; code?: "TOO_MANY_CLIPS" | "DAILY_ALLOWANCE_USED" | "UNKNOWN_HOLD" | "BAD_REQUEST" };

export const emptyQuota = (): QuotaState => ({ day: "", neurons: 0, hours: {}, holds: {} });
const day = (now: number) => new Date(now).toISOString().slice(0, 10);
const finite = (value: unknown, max = Number.MAX_SAFE_INTEGER): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max;
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 128;

// A clip still in flight at midnight carries its hold (and its Neurons) into the new day, so its settle still counts;
// the hourly lists carry over too, so midnight does not hand out a fresh hour of audio. Holds older than this are abandoned.
const HOLD_MAX_MS = 10 * 60_000;
function rollDay(state: QuotaState, today: string, now: number) {
  state.day = today;
  const holds: QuotaState["holds"] = {};
  let neurons = 0;
  for (const [id, hold] of Object.entries(state.holds)) if (now - hold.at < HOLD_MAX_MS) { holds[id] = hold; neurons += hold.neurons; }
  const hours: QuotaState["hours"] = {};
  for (const [principal, list] of Object.entries(state.hours)) {
    const recent = list.map(entry).filter(item => now - item.at < HOUR_MS);
    if (recent.length) hours[principal] = recent;
  }
  state.holds = holds; state.neurons = neurons; state.hours = hours;
}

// State saved before V2-SQ-Q holds bare timestamps; each counts as a full two-minute clip.
const entry = (item: HourEntry | number): HourEntry => typeof item === "number" ? { at: item, seconds: 120 } : item;

/** Applies one operation to the state in place. Returns the answer; the caller persists the state. */
export function applyQuota(state: QuotaState, request: QuotaRequest): QuotaAnswer {
  if (!request || !finite(request.now)) return { ok: false, code: "BAD_REQUEST" };
  const today = day(request.now);
  if (state.day !== today) rollDay(state, today, request.now);
  const recent = (principal: string) => (state.hours[principal] ?? []).map(entry).filter(item => request.now - item.at < HOUR_MS);
  const full = (hour: HourEntry[], seconds: number) =>
    hour.length >= QUOTA_CLIPS_PER_HOUR || hour.reduce((sum, item) => sum + item.seconds, 0) + seconds > QUOTA_SECONDS_PER_HOUR;
  switch (request.op) {
    case "status": {
      const seconds = request.seconds ?? 1;
      if (!text(request.principal) || !finite(request.need, 1e6) || !finite(seconds, 3_600)) return { ok: false, code: "BAD_REQUEST" };
      if (full(recent(request.principal), seconds)) return { ok: false, code: "TOO_MANY_CLIPS" };
      return state.neurons + request.need <= QUOTA_DAILY_NEURONS ? { ok: true } : { ok: false, code: "DAILY_ALLOWANCE_USED" };
    }
    case "reserve": {
      // A route from before V2-SQ-Q sends no seconds: each of its clips counts as 45 s, its old 20 clips an hour.
      const seconds = request.seconds ?? OLD_ROUTE_CLIP_SECONDS;
      if (!text(request.principal) || !text(request.id) || !finite(request.neurons, 1e6) || !finite(seconds, 3_600) || seconds < 1 || state.holds[request.id]) return { ok: false, code: "BAD_REQUEST" };
      const hour = recent(request.principal);
      if (full(hour, seconds)) return { ok: false, code: "TOO_MANY_CLIPS" };
      if (state.neurons + request.neurons > QUOTA_DAILY_NEURONS) return { ok: false, code: "DAILY_ALLOWANCE_USED" };
      state.hours[request.principal] = [...hour, { at: request.now, seconds, id: request.id }];
      state.holds[request.id] = { principal: request.principal, at: request.now, neurons: request.neurons };
      state.neurons += request.neurons;
      return { ok: true };
    }
    case "extend": {
      const hold = text(request.id) ? state.holds[request.id] : undefined;
      if (!hold || !finite(request.neurons, 1e6)) return { ok: false, code: hold ? "BAD_REQUEST" : "UNKNOWN_HOLD" };
      if (state.neurons + request.neurons > QUOTA_DAILY_NEURONS) return { ok: false, code: "DAILY_ALLOWANCE_USED" };
      hold.neurons += request.neurons; state.neurons += request.neurons;
      return { ok: true };
    }
    case "settle": {
      // Sets what this clip finally cost. Never refused: usage already happened, so it is recorded even past the ceiling.
      const hold = text(request.id) ? state.holds[request.id] : undefined;
      if (!hold || !finite(request.neurons, 1e6)) return { ok: false, code: hold ? "BAD_REQUEST" : "UNKNOWN_HOLD" };
      state.neurons = Math.max(0, state.neurons + request.neurons - hold.neurons);
      delete state.holds[request.id];
      return { ok: true };
    }
    case "release": {
      // A clip refused before any model call gives back its Neurons and its hourly slot.
      const hold = text(request.id) ? state.holds[request.id] : undefined;
      if (!hold) return { ok: false, code: "UNKNOWN_HOLD" };
      state.neurons = Math.max(0, state.neurons - hold.neurons);
      // Entries saved before HS-05 carry no id: those still fall back to the hold's timestamp.
      const list = (state.hours[hold.principal] ?? []).map(entry), byId = list.findIndex(item => item.id === request.id);
      const at = byId >= 0 ? byId : list.map(item => item.id === undefined ? item.at : -1).lastIndexOf(hold.at);
      state.hours[hold.principal] = list;
      if (at >= 0) list.splice(at, 1);
      delete state.holds[request.id];
      return { ok: true };
    }
    default: return { ok: false, code: "BAD_REQUEST" };
  }
}

/** What the route calls. One shared instance in the Worker; an in-memory one for tests and local runs. */
export type SpeechQuota = { run(request: QuotaRequest): Promise<QuotaAnswer> };

export function memoryQuota(state: QuotaState = emptyQuota()): SpeechQuota {
  return { async run(request) { return applyQuota(state, request); } };
}

/** The shared quota through the service binding to the "jobguard-speech-quota" Worker. Any failure refuses. */
export function remoteQuota(binding: { fetch(input: string, init?: RequestInit): Promise<Response> }): SpeechQuota {
  return {
    async run(request) {
      try {
        const response = await binding.fetch("https://speech-quota.internal/op", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) });
        if (!response.ok) return { ok: false, code: "BAD_REQUEST" };
        const answer = await response.json() as QuotaAnswer;
        return typeof answer?.ok === "boolean" ? answer : { ok: false, code: "BAD_REQUEST" };
      } catch { return { ok: false, code: "BAD_REQUEST" }; }
    },
  };
}
