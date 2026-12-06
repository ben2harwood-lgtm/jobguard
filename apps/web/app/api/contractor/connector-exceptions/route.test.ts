import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ list: vi.fn(), acknowledge: vi.fn(), acknowledgeInbound: vi.fn(), cookie: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: mocks.cookie }) }));
vi.mock("../../../lib/synthetic-server", () => ({ syntheticPool: () => ({}) }));
vi.mock("@jobguard/api/workspace", () => ({ ConnectorExceptionsApplication: class { list = mocks.list; acknowledge = mocks.acknowledge; acknowledgeInbound = mocks.acknowledgeInbound; },
  connectorExceptionHttpFailure: () => ({ status: 404, body: { version: "connector-exception-error.v1", code: "NOT_FOUND", recoverable: false } }) }));
import { GET, POST } from "./route";
const url = "http://localhost/api/contractor/connector-exceptions";
beforeEach(() => { vi.clearAllMocks(); mocks.cookie.mockReturnValue({ value: "human-session" }); });
it("refuses a foreign origin before calling the application", async () => {
  const response = await POST(new Request(url, { method: "POST", headers: { origin: "https://foreign.invalid" }, body: "{}" }));
  expect(response.status).toBe(404); expect(mocks.acknowledge).not.toHaveBeenCalled();
});
it("lists with no-store from the cookie session only and sends the exact ack body", async () => {
  mocks.list.mockResolvedValue({ version: "connector-exceptions.v2" });
  const listed = await GET();
  expect(listed.headers.get("cache-control")).toBe("no-store");
  expect(mocks.list).toHaveBeenCalledWith({ version: "contractor-principal.v1", sessionId: "human-session" });
  const body = { version: "connector-exception-ack.v1", commandId: "11111111-1111-4111-8111-111111111111", kind: "quarantine", target: "22222222-2222-4222-8222-222222222222", reason: "Fictional" };
  mocks.acknowledge.mockResolvedValue({ replayed: false });
  const response = await POST(new Request(url, { method: "POST", headers: { origin: "http://localhost" }, body: JSON.stringify(body) }));
  expect(response.status).toBe(200);
  expect(mocks.acknowledge).toHaveBeenCalledWith({ version: "contractor-principal.v1", sessionId: "human-session" }, body);
  expect(mocks.acknowledgeInbound).not.toHaveBeenCalled();
});
it("sends a rejected inbound report acknowledgement to the inbound contract only", async () => {
  const body = { version: "connector-exception-inbound-ack.v1", commandId: "11111111-1111-4111-8111-111111111111", namespace: "fixture:ns", eventId: "fixture:e", reason: "Fictional" };
  mocks.acknowledgeInbound.mockResolvedValue({ replayed: false });
  const response = await POST(new Request(url, { method: "POST", headers: { origin: "http://localhost" }, body: JSON.stringify(body) }));
  expect(response.status).toBe(200);
  expect(mocks.acknowledgeInbound).toHaveBeenCalledWith({ version: "contractor-principal.v1", sessionId: "human-session" }, body);
  expect(mocks.acknowledge).not.toHaveBeenCalled();
});
it("answers a refusal with the contract error and no-store", async () => {
  mocks.list.mockRejectedValue(new Error("NOT_FOUND"));
  const response = await GET();
  expect(response.status).toBe(404); expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ version: "connector-exception-error.v1", code: "NOT_FOUND", recoverable: false });
});
