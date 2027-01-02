import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { appendAuditBatch, type AuditEventInput } from "./audit.js";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";
import { CrewAvailabilityError, CrewAvailabilityRepository } from "./v2-crew-availability-repository.js";
import { CrewContactError, CrewContactRepository, crewEditor, type CrewContact } from "./v2-crew-contact-repository.js";

/**
 * V2-DF-3 crew import. A builder pastes rows from a spreadsheet (tab separated) or a CSV file: name, trade, phone,
 * then optionally email and working days, with or without a header row. Every row is checked by the same rules as
 * one crew record. A row that can't be read is left open with its reason, never guessed at or partly saved.
 */
export const CREW_IMPORT_MAX_ROWS = 200;
const text = z.string().max(20_000);
export const crewImportPreviewV1 = z.strictObject({ version: z.literal("crew-import-preview.v1"), text });
export const crewImportV1 = z.strictObject({
  version: z.literal("crew-import.v1"),
  commandId: z.uuid().transform(value => value.toLowerCase()),
  text,
});

export type CrewImportReason = "name" | "trade" | "phone" | "email" | "working_days" | "columns" | "repeated_column" |
  "line_break" | "repeated_phone" | "already_on_crew";
export type CrewImportRow =
  | { line: number; status: "ready" | "imported"; displayName: string; trade: string; phone: string; email: string | null;
    workingDays: number[] | null; text: string; crewId?: string }
  | { line: number; status: "open"; reason: CrewImportReason; text: string };
export type CrewImportResult = { version: "crew-import-result.v1"; confirmed: boolean; rows: CrewImportRow[] };

export class CrewImportError extends Error {
  constructor(readonly code: "CREW_IMPORT_INVALID" | "CREW_IMPORT_TOO_MANY_ROWS" | "CREW_IMPORT_COMMAND_CONFLICT" |
    "CREW_IMPORT_EDITOR_REQUIRED" | "IDEMPOTENCY_CONFLICT") {
    super(code);
  }
}

const field = z.string().trim().min(1).max(100);
const phone = (value: string) => {
  const digits = value.replace(/\s+/gu, "");
  return /^(07700900\d{3}|01632960\d{3}|02079460\d{3})$/u.test(digits) ? digits : null;
};
const email = (value: string) => {
  const address = value.trim().toLowerCase();
  if (!address) return { ok: true as const, value: null };
  return address.length <= 200 && /^[a-z0-9._+-]{1,64}@([a-z0-9-]{1,63}\.)*invalid$/u.test(address)
    ? { ok: true as const, value: address } : { ok: false as const };
};

const dayNames: Record<string, number> = {
  mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, weds: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4,
  thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6, sun: 7, sunday: 7,
};
const wholeWeeks: Record<string, number[]> = {
  weekdays: [1, 2, 3, 4, 5], "mon-fri": [1, 2, 3, 4, 5], "every day": [1, 2, 3, 4, 5, 6, 7], daily: [1, 2, 3, 4, 5, 6, 7],
  "all week": [1, 2, 3, 4, 5, 6, 7], weekends: [6, 7],
};

/**
 * "Mon-Fri", "Mon, Tue, Thu", "weekdays", "Tue to Sat", "every day". Blank means not given (null: no availability is
 * set, so nothing ever warns). Anything else is unclear (undefined) and leaves the row open.
 */
export function parseWorkingDays(value: string): number[] | null | undefined {
  const words = value.trim().toLowerCase().replace(/\s*(?:\bto\b|–|-)\s*/gu, "-").replace(/\s+/gu, " ");
  if (!words) return null;
  if (wholeWeeks[words]) return wholeWeeks[words];
  const days = new Set<number>();
  for (const part of words.split(/[\s,/&;]+|\band\b/u)) {
    if (!part) continue;
    const range = /^([a-z]+)-([a-z]+)$/u.exec(part);
    if (range) {
      const [from, to] = [dayNames[range[1]!], dayNames[range[2]!]];
      if (!from || !to || to < from) return undefined;
      for (let day = from; day <= to; day += 1) days.add(day);
      continue;
    }
    const day = dayNames[part];
    if (!day) return undefined;
    days.add(day);
  }
  return days.size ? [...days].sort((a, b) => a - b) : undefined;
}

/**
 * The text's records, each with the line it starts on. A quote that opens a cell runs on to its closing quote, so a
 * cell with a line break inside it stays one record (left open whole, never read as two people).
 */
function records(input: string, delimiter: string): { raw: string; line: number }[] {
  const out: { raw: string; line: number }[] = [];
  let raw = "", line = 1, start = 1, quoted = false, cellStart = true;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]!;
    const newline = char === "\n" || char === "\r";
    if (newline && char === "\r" && input[i + 1] === "\n") i += 1;
    if (quoted) {
      if (char === "\"" && input[i + 1] === "\"") { raw += "\"\""; i += 1; }
      else if (char === "\"") { quoted = false; raw += char; }
      else if (newline) { raw += "\n"; line += 1; }
      else raw += char;
      continue;
    }
    if (newline) {
      out.push({ raw, line: start });
      raw = ""; line += 1; start = line; cellStart = true;
      continue;
    }
    raw += char;
    if (char === delimiter) cellStart = true;
    else if (char === "\"" && cellStart && delimiter === ",") { quoted = true; cellStart = false; }
    else if (char.trim()) cellStart = false;
  }
  out.push({ raw, line: start });
  return out;
}

/** One line of a CSV (quotes allowed, "" inside quotes) or of a tab-separated paste. */
function cells(line: string, delimiter: string): string[] | null {
  if (delimiter === "\t") {
    const out = line.split("\t");
    while (out.length && !out[out.length - 1]!.trim()) out.pop();
    return out;
  }
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]!;
    if (quoted) {
      if (char === "\"" && line[i + 1] === "\"") { current += "\""; i += 1; }
      else if (char === "\"") quoted = false;
      else current += char;
    } else if (char === "\"" && !current.trim()) { quoted = true; current = ""; }
    else if (char === delimiter) { out.push(current); current = ""; }
    else current += char;
  }
  if (quoted) return null;
  out.push(current);
  // Trailing empty cells (a spreadsheet's blank columns) are not values.
  while (out.length && !out[out.length - 1]!.trim()) out.pop();
  return out;
}

type Column = "displayName" | "trade" | "phone" | "email" | "workingDays";
const headings: Record<string, Column> = {
  name: "displayName", "full name": "displayName", "display name": "displayName",
  trade: "trade", role: "trade",
  phone: "phone", mobile: "phone", "phone number": "phone", "mobile number": "phone", tel: "phone",
  email: "email", "e-mail": "email", "email address": "email",
  "working days": "workingDays", "work days": "workingDays", days: "workingDays", availability: "workingDays",
};
const positional: Column[] = ["displayName", "trade", "phone", "email", "workingDays"];

/** Pure. Reads the pasted text into rows. Line numbers count every line of the text, from 1. */
export function parseCrewImport(input: string): CrewImportRow[] {
  const delimiter = input.includes("\t") ? "\t" : ",";
  const lines = records(input.replace(/^﻿/u, ""), delimiter).filter(({ raw }) => raw.trim());
  if (lines.length > CREW_IMPORT_MAX_ROWS + 1) throw new CrewImportError("CREW_IMPORT_TOO_MANY_ROWS");
  let columns = positional;
  const first = lines[0] && cells(lines[0].raw, delimiter);
  const named = first?.map(cell => headings[cell.trim().toLowerCase().replace(/\s+/gu, " ")]);
  let repeated = false;
  if (named?.some(Boolean)) {
    // A header row names its columns; one it doesn't know is ignored. Name, trade and phone must all be there.
    columns = named.map(column => column ?? null) as Column[];
    // Two headings for one field (Phone and Mobile, Days and Working days): which one is meant isn't guessed.
    repeated = new Set(named.filter(Boolean)).size !== named.filter(Boolean).length;
    lines.shift();
  }
  if (lines.length > CREW_IMPORT_MAX_ROWS) throw new CrewImportError("CREW_IMPORT_TOO_MANY_ROWS");
  const missing = (["displayName", "trade", "phone"] as const).find(column => !columns.includes(column));
  const phones = new Map<string, number>();
  return lines.map(({ raw, line }): CrewImportRow => {
    const open = (reason: CrewImportReason): CrewImportRow => ({ line, status: "open", reason, text: raw.trim().slice(0, 300) });
    if (repeated) return open("repeated_column");
    if (missing) return open("columns");
    if (raw.includes("\n")) return open("line_break");
    const values = cells(raw, delimiter);
    // A row with more cells than columns has a value nobody named, so it is not read.
    if (!values || values.length > columns.length) return open("columns");
    const get = (column: Column) => values[columns.indexOf(column)] ?? "";
    const displayName = field.safeParse(get("displayName"));
    if (!displayName.success) return open("name");
    const trade = field.safeParse(get("trade"));
    if (!trade.success) return open("trade");
    const number = phone(get("phone"));
    if (!number) return open("phone");
    const address = email(get("email"));
    if (!address.ok) return open("email");
    const workingDays = parseWorkingDays(get("workingDays"));
    if (workingDays === undefined) return open("working_days");
    // The same person twice in one paste is never merged: the second is left for the builder.
    if (phones.has(number)) return open("repeated_phone");
    phones.set(number, line);
    return { line, status: "ready", displayName: displayName.data, trade: trade.data, phone: number,
      email: address.value, workingDays, text: raw.trim().slice(0, 300) };
  });
}

/** A stable id for one row of one import, so a retry of the same import replays instead of duplicating. */
export function importRowId(commandId: string, line: number, part: "crew" | "contact" | "availability" | "receipt") {
  const hex = createHash("sha256").update(`v2-crew-import:${commandId}:${line}:${part}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// The audit event's unique id is also the import receipt key. Two practice firms can share a tenant.
export function crewImportBinding(firm: string, { version, commandId, text }: z.infer<typeof crewImportV1>) {
  return {
    id: importRowId(`${firm}:${commandId}`, 0, "receipt"),
    digest: createHash("sha256").update(JSON.stringify({ version, commandId, text })).digest("hex"),
  };
}

export class CrewImportRepository {
  private readonly contacts: CrewContactRepository;
  private readonly availability: CrewAvailabilityRepository;

  constructor(private readonly pool: Pool) {
    this.contacts = new CrewContactRepository(pool);
    this.availability = new CrewAvailabilityRepository(pool);
  }

  /** Read-only. Shows what an import would do, including rows that match someone already on the firm's crew. */
  async preview(context: VerifiedTenantContext, input: unknown): Promise<CrewImportResult> {
    const parsed = crewImportPreviewV1.safeParse(input);
    if (!parsed.success) throw new CrewImportError("CREW_IMPORT_INVALID");
    const rows = parseCrewImport(parsed.data.text);
    return withTenant(this.pool, context, async ({ $client }) => {
      const existing = await this.crewPhones($client);
      return { version: "crew-import-result.v1", confirmed: false,
        rows: rows.map(row => row.status === "ready" && existing.has(row.phone) ? alreadyOnCrew(row) : row) };
    });
  }

  /**
   * Adds every readable row as a new crew record, with its working days when given, in one transaction. Rows left
   * open are not saved. The same commandId and text replays the same records; a changed row is a conflict.
   */
  async confirm(context: VerifiedTenantContext, sessionId: string, input: unknown): Promise<CrewImportResult> {
    const parsed = crewImportV1.safeParse(input);
    if (!parsed.success) throw new CrewImportError("CREW_IMPORT_INVALID");
    return withTenant(this.pool, context, async database => {
      const { $client: client } = database;
      const editor = await crewEditor(client, sessionId).catch(() => {
        throw new CrewImportError("CREW_IMPORT_EDITOR_REQUIRED");
      });
      // One import at a time per firm, so two imports of the same person can't both add them.
      const { rows: [scope] } = await client.query<{ firm: string }>(`SELECT app.current_firm_profile_key() AS firm,
        pg_advisory_xact_lock(hashtext('v2_crew_import:' || app.current_firm_profile_key()))`);
      const { id, digest } = crewImportBinding(scope!.firm, parsed.data);
      const { rows: [receipt] } = await client.query<{ actor: string; digest: string; imported: string }>(`
        SELECT actor_ref AS actor, payload->'hashes'->>'request' AS digest, payload->'references'->>'imported' AS imported
        FROM app.audit_event WHERE tenant_id = $1 AND id = $2 AND event_type = 'v2.crew_import.confirmed'`,
      [context.tenantId, id]);
      if (receipt && (receipt.digest !== digest || receipt.actor !== `membership:${editor}`)) {
        throw new CrewImportError("IDEMPOTENCY_CONFLICT");
      }
      const rows = parseCrewImport(parsed.data.text);
      if (receipt) {
        // Only the already-on-crew decision depends on mutable data. Replay from the original row outcomes.
        return { version: "crew-import-result.v1", confirmed: true, rows: rows.map((row, index): CrewImportRow => {
          if (row.status !== "ready") return row;
          return receipt.imported[index] === "1" ? { ...row, status: "imported", crewId: importRowId(id, row.line, "crew") }
            : alreadyOnCrew(row);
        }) };
      }
      const existing = await this.crewPhones(client);
      const out: CrewImportRow[] = [];
      let subject: string | undefined;
      // AGENTS 5.4: every record is written first, then the audit events go in one batch, so the audit head is the
      // last lock this transaction takes.
      const events: AuditEventInput[] = [];
      for (const row of rows) {
        if (row.status !== "ready") { out.push(row); continue; }
        const duplicate = existing.get(row.phone);
        if (duplicate) {
          subject ??= duplicate;
          out.push(alreadyOnCrew(row));
          continue;
        }
        const crewId = importRowId(id, row.line, "crew");
        subject ??= crewId;
        const contact = await this.contacts.recordIn(database, context.tenantId, editor, {
          version: "crew-contact.v1", commandId: importRowId(id, row.line, "contact"), crewId, expectedRevision: 0,
          displayName: row.displayName, trade: row.trade, phone: row.phone, email: row.email,
        }, events).catch((error: unknown) => {
          // The same import id with a different row in this place is a different import.
          if (error instanceof CrewContactError && error.code !== "CREW_CONTACT_INVALID") {
            throw new CrewImportError("CREW_IMPORT_COMMAND_CONFLICT");
          }
          throw error;
        });
        if (row.workingDays) {
          await this.availability.recordIn(database, context.tenantId, editor, {
            version: "crew-availability.v1", commandId: importRowId(id, row.line, "availability"), crewId,
            expectedRevision: 0, workingDays: row.workingDays, daysOff: [],
          }, events).catch((error: unknown) => {
            if (error instanceof CrewAvailabilityError && error.code !== "CREW_AVAILABILITY_INVALID") {
              throw new CrewImportError("CREW_IMPORT_COMMAND_CONFLICT");
            }
            throw error;
          });
        }
        out.push({ ...row, status: "imported", crewId: contact.crewId });
      }
      // An entirely unreadable list can be previewed but has no crew record to confirm. A contact subject
      // keeps the receipt under the existing firm policy. One digit per row (max 200) keeps pasted text out.
      if (!subject) throw new CrewImportError("CREW_IMPORT_INVALID");
      events.push({ id, version: "audit.v1", actorRef: `membership:${editor}`, eventType: "v2.crew_import.confirmed",
        subjectType: "crew_contact", subjectRef: subject, payload: { hashes: { request: digest },
          references: { imported: out.map(row => row.status === "imported" ? "1" : "0").join("") },
          classifications: { action: "operational" } } });
      await appendAuditBatch(database, events);
      return { version: "crew-import-result.v1", confirmed: true, rows: out };
    });
  }

  /** The current phone of each of the bound firm's crew records (row security). */
  private async crewPhones(client: PoolClient) {
    const { rows } = await client.query<Pick<CrewContact, "crewId" | "phone">>(`
      SELECT DISTINCT ON (crew_id) crew_id AS "crewId", phone FROM app.v2_crew_contact ORDER BY crew_id, revision DESC`);
    return new Map(rows.map(row => [row.phone, row.crewId]));
  }
}

// Someone with the same phone is already on the crew: left for the builder, never merged or overwritten.
function alreadyOnCrew(row: CrewImportRow): CrewImportRow {
  return { line: row.line, status: "open", reason: "already_on_crew", text: row.text };
}
