import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@nestjs/common";
import type { Pool } from "pg";
import { ApplicationAuthGuard } from "./application-auth.guard.js";
import type { IdentityApplication } from "./identity.application.js";
import { readFile } from "node:fs/promises";
import { sourceFixtureUrl } from "../source-fixture-url.js";
import { linkedPracticePairCheck, pairingCookie, practicePairReceipt, verifyPracticePair } from "./linked-practice-pair.js";

const secret = "fictional-pairing-secret-over-32-characters";
const practice = randomUUID(), identityToken = "fictional-identity-session";
const query = vi.fn(), session = vi.fn();
const pool = { query } as unknown as Pool;
const application = () => ({ session }) as unknown as IdentityApplication;
const guardFor = () => new ApplicationAuthGuard(application, linkedPracticePairCheck(pool, application, process.env));
const owner = { memberships: [{ id: randomUUID(), tenantId: randomUUID(), role: "owner", name: "Fictional Firm" }] };
const contextFor = (cookie: string) => ({ switchToHttp: () => ({ getRequest: () => ({ method: "GET", path: `/jobs/${randomUUID()}/quotes`, headers: { cookie } }) }) }) as ExecutionContext;
const paired = (extra: Record<string, string | undefined> = {}) => Object.entries({ jg_session: practice, jobguard_session: identityToken,
  [pairingCookie]: practicePairReceipt(identityToken, practice, secret), ...extra }).filter(([, value]) => value !== undefined).map(([k, v]) => `${k}=${v}`).join("; ");

beforeEach(() => {
  vi.clearAllMocks(); vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("AUTH_CODE_SECRET", secret);
  query.mockResolvedValue({ rows: [{ linked: true }] }); session.mockResolvedValue(owner);
});
afterEach(() => vi.unstubAllEnvs());

it("V2-PAIR-1: the API guard admits a linked practice session only with its exact browser pairing and a live owner sign-in", async () => {
  const guard = guardFor();
  expect(await guard.canActivate(contextFor(paired()))).toBe(true);
  expect(session).toHaveBeenCalledWith(identityToken);
  expect(query).toHaveBeenCalledWith(expect.stringContaining("app.is_linked_practice_session"), [expect.stringMatching(/^[0-9a-f]{64}$/u)]);
  const tampered = practicePairReceipt(identityToken, practice, secret).replace(/.$/u, last => last === "0" ? "1" : "0");
  for (const cookie of [paired({ [pairingCookie]: undefined }), paired({ jobguard_session: undefined }), paired({ [pairingCookie]: tampered }),
    paired({ jobguard_session: "another-identity" }), paired({ [pairingCookie]: practicePairReceipt(identityToken, randomUUID(), secret) })])
    await expect(guard.canActivate(contextFor(cookie))).rejects.toMatchObject({ status: 401 });
});

it("refuses when the live sign-in is gone or is not the single owner, or when the secret is missing", async () => {
  const guard = guardFor();
  session.mockRejectedValueOnce(new Error("UNAUTHENTICATED"));
  await expect(guard.canActivate(contextFor(paired()))).rejects.toMatchObject({ status: 401 });
  session.mockResolvedValueOnce({ memberships: [{ ...owner.memberships[0], role: "member" }] });
  await expect(guard.canActivate(contextFor(paired()))).rejects.toMatchObject({ status: 401 });
  session.mockResolvedValueOnce({ memberships: [...owner.memberships, ...owner.memberships] });
  await expect(guard.canActivate(contextFor(paired()))).rejects.toMatchObject({ status: 401 });
  vi.stubEnv("AUTH_CODE_SECRET", "");
  await expect(guard.canActivate(contextFor(paired()))).rejects.toMatchObject({ status: 401 });
});

it("an unlinked practice session passes unchanged; a failed or malformed lookup, or a missing check, fails closed", async () => {
  query.mockResolvedValue({ rows: [{ linked: false }] });
  expect(await guardFor().canActivate(contextFor(`jg_session=${practice}`))).toBe(true);
  expect(session).not.toHaveBeenCalled();
  query.mockRejectedValueOnce(new Error("database unavailable"));
  await expect(guardFor().canActivate(contextFor(`jg_session=${practice}`))).rejects.toMatchObject({ status: 401 });
  query.mockResolvedValueOnce({ rows: [] });
  await expect(guardFor().canActivate(contextFor(`jg_session=${practice}`))).rejects.toMatchObject({ status: 401 });
  // In the local V2 stack a guard composed without the check refuses every practice cookie.
  await expect(new ApplicationAuthGuard(application).canActivate(contextFor(`jg_session=${practice}`))).rejects.toMatchObject({ status: 401 });
});

it("the receipt binds the exact identity and device and contains neither", () => {
  const receipt = practicePairReceipt(identityToken, practice, secret);
  expect(receipt).not.toContain(identityToken); expect(receipt).not.toContain(practice);
  expect(verifyPracticePair(receipt, identityToken, practice, secret)).toBe(true);
  expect(verifyPracticePair(receipt, identityToken, practice, `${secret}-other`)).toBe(false);
});

it("app.module gives the guard the check, built on the API pool and the identity application", async () => {
  const module = await readFile(sourceFixtureUrl("../app.module.ts", import.meta.url), "utf8");
  expect(module).toContain("{provide:LINKED_PRACTICE_PAIR,useFactory:(pool:Pool,identity:()=>IdentityApplication)=>linkedPracticePairCheck(pool,identity,process.env),inject:[Pool,IDENTITY_APPLICATION]}");
  expect(module).toContain("{provide:APP_GUARD,useClass:machineRegistrationEnabled(process.env)?MachineApplicationAuthGuard:ApplicationAuthGuard}");
});
