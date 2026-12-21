import { z } from "zod";

// Default legacy template key kept for callers that omit templateKey; the panel reads the job's own plan template.
export const V2_CERTIFICATES_TEMPLATE_KEY = "splashback-decorating.v1";
export interface Certificate {
  key: string;
  label: string;
  when: string;
  whoIssues: string;
  needed: "always" | "if";
}

export const v2Certificates: Readonly<Record<string, readonly Certificate[]>> = {
  [V2_CERTIFICATES_TEMPLATE_KEY]: [
    { key: "electrical", label: "Minor Electrical Installation Works Certificate (BS 7671)",
      when: "If a socket or spur is moved or added behind the splashback.",
      whoIssues: "Issued by a registered electrician.", needed: "if" },
    { key: "gas", label: "Gas Safe check",
      when: "If a hob or gas pipe is disconnected or moved.",
      whoIssues: "Carried out by a Gas Safe engineer.", needed: "if" },
    { key: "tile-data", label: "Manufacturer's tile adhesive and grout data sheets",
      when: "Always keep these for the handover pack.",
      whoIssues: "Supplied by the adhesive and grout manufacturers.", needed: "always" },
    { key: "paint-data", label: "Paint product data and colour references",
      when: "Always keep these for touch-ups.",
      whoIssues: "Product data from the paint manufacturer; colour references recorded by the builder.", needed: "always" },
    { key: "waste", label: "Waste transfer note",
      when: "If a skip or waste carrier is used.",
      whoIssues: "Provided by the skip company or waste carrier.", needed: "if" },
  ],
  "trades.v1": [
    { key: "electrical", label: "Electrical Installation Certificate or Minor Works Certificate (BS 7671)",
      when: "If electrical work is carried out.",
      whoIssues: "Issued by a registered electrician.", needed: "if" },
    { key: "gas", label: "Gas Safe check",
      when: "If a gas appliance or pipe is fitted, disconnected or moved.",
      whoIssues: "Carried out by a Gas Safe engineer.", needed: "if" },
    { key: "building-control", label: "Building control completion certificate",
      when: "If the work is notifiable or inspected by building control.",
      whoIssues: "Issued by the local authority or registered building control approver.", needed: "if" },
    { key: "product-data", label: "Manufacturer's product data sheets and warranties",
      when: "Always keep product data, care instructions and warranties for the handover pack.",
      whoIssues: "Supplied by the product manufacturers.", needed: "always" },
    { key: "waste", label: "Waste transfer note",
      when: "If a skip or waste carrier is used.",
      whoIssues: "Provided by the skip company or waste carrier.", needed: "if" },
  ],
};

export function certificatesForTemplate(templateKey: string): readonly Certificate[] {
  return Object.hasOwn(v2Certificates, templateKey) ? v2Certificates[templateKey]! : [];
}

export type CertificateStatus = "got_it" | "not_needed" | "still_needed";
export interface CertificateTick { status: CertificateStatus; reason: string }
export type CertificateTicks = Record<string, CertificateTick>;
const tickV1 = z.discriminatedUnion("status", [
  z.object({ status: z.literal("got_it"), reason: z.literal("") }).strict(),
  z.object({ status: z.literal("still_needed"), reason: z.literal("") }).strict(),
  z.object({ status: z.literal("not_needed"), reason: z.string().trim().min(1).max(200) }).strict(),
]);
const savedV1 = z.object({ version: z.literal("v2-certificates.v1"), ticks: z.record(z.string(), tickV1) }).strict();

export const certificateStorageKey = (jobId: string, templateKey = V2_CERTIFICATES_TEMPLATE_KEY) =>
  `jobguard:v2-certificates:${encodeURIComponent(jobId)}:${encodeURIComponent(templateKey)}`;

export const isCertificateTickValid = (tick: CertificateTick) => tickV1.safeParse(tick).success;

/** Keep only this template's valid drafts; an unexplained exemption is never saved. */
export function serialiseCertificateTicks(ticks: CertificateTicks, templateKey = V2_CERTIFICATES_TEMPLATE_KEY) {
  const valid: CertificateTicks = {};
  for (const certificate of certificatesForTemplate(templateKey)) {
    const parsed = tickV1.safeParse(ticks[certificate.key]);
    if (parsed.success) valid[certificate.key] = parsed.data;
  }
  return JSON.stringify({ version: "v2-certificates.v1", ticks: valid });
}

export function parseCertificateTicks(raw: string | null, templateKey = V2_CERTIFICATES_TEMPLATE_KEY): CertificateTicks {
  if (raw === null) return {};
  const saved = savedV1.parse(JSON.parse(raw));
  return Object.fromEntries(certificatesForTemplate(templateKey)
    .filter(certificate => Object.hasOwn(saved.ticks, certificate.key))
    .map(certificate => [certificate.key, saved.ticks[certificate.key]!]));
}

const CERTIFICATE_KEY_PREFIX = "jobguard:v2-certificates:";
type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

/** H1 CE-02: every certificate draft on this device (free-text reasons included) is removed when a builder signs out,
 * so the next person on a shared device can't read them. Returns false if the device's storage can't be cleared. */
export function clearCertificateDrafts(storage: DraftStorage): boolean {
  try {
    const keys: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key?.startsWith(CERTIFICATE_KEY_PREFIX)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
    return true;
  } catch { return false; }
}

export type CertificateSave =
  | { saved: true; ticks: CertificateTicks }
  | { saved: false; ticks: CertificateTicks; reason: "unreadable" | "unwritable" };

/** H1 CE-02: one edit. After the saved list couldn't be read (`readFailed`), it is read again first: if it now reads,
 * the edit is added to it; if it still can't be read, nothing is written, so the first edit never overwrites the
 * whole stored list. `replace` writes what is on screen in place of an unreadable list, only when the builder asks. */
export function saveCertificateEdit(storage: DraftStorage, jobId: string, onScreen: CertificateTicks, key: string,
  tick: CertificateTick, readFailed: boolean, templateKey = V2_CERTIFICATES_TEMPLATE_KEY): CertificateSave {
  let ticks: CertificateTicks = { ...onScreen, [key]: tick };
  if (readFailed) {
    try { ticks = { ...parseCertificateTicks(storage.getItem(certificateStorageKey(jobId, templateKey)), templateKey), ...ticks }; }
    catch { return { saved: false, ticks, reason: "unreadable" }; }
  }
  return writeCertificateTicks(storage, jobId, ticks, templateKey);
}

export function writeCertificateTicks(storage: DraftStorage, jobId: string, ticks: CertificateTicks,
  templateKey = V2_CERTIFICATES_TEMPLATE_KEY): CertificateSave {
  try { storage.setItem(certificateStorageKey(jobId, templateKey), serialiseCertificateTicks(ticks, templateKey)); return { saved: true, ticks }; }
  catch { return { saved: false, ticks, reason: "unwritable" }; }
}
