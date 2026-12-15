// EP-E-a: the phone's HTTP transports for native evidence and the note -> scope item read.
import { expect, it, vi } from "vitest";
import { encodeChunkBase64, localNativeCaptures, localSiteExtraLookup, type LocalRequest } from "./local-api";

vi.mock("react-native", () => ({ View: "View", Text: "Text", TextInput: "TextInput", Button: "Button" }));
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

it("encodes every chunk length as canonical base64 that the server's decoder round-trips", () => {
 for (const length of [1, 2, 3, 4, 5, 32 * 1024 - 1, 32 * 1024]) {
  const bytes = Uint8Array.from({ length }, (_, i) => (i * 37 + length) & 255);
  const encoded = encodeChunkBase64(bytes);
  expect(encoded).toBe(btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join("")));
  expect(btoa(atob(encoded))).toBe(encoded);
 }
});

it("posts each step to /native/captures with bytes as bytesBase64 and returns only a 200 answer", async () => {
 const calls: Array<[string, RequestInit | undefined]> = [];
 const request: LocalRequest = async (url, init) => { calls.push([url, init]); return reply(200, { nextOffset: 3 }); };
 const transport = localNativeCaptures("http://127.0.0.1:4000/", request);
 const step = { version: "native-capture-upload.v1", uploadId: id(1), jobId: id(2), action: "append", offset: 0, bytes: Uint8Array.of(1, 2, 3) };
 await expect(transport.transfer(step)).resolves.toEqual({ nextOffset: 3 });
 const [url, init] = calls[0]!;
 expect(url).toBe("http://127.0.0.1:4000/native/captures");
 expect(init).toMatchObject({ method: "POST", redirect: "error", cache: "no-store", headers: { Origin: "http://localhost:3000" } });
 expect(JSON.parse(String(init!.body))).toEqual({ version: "native-capture-upload.v1", uploadId: id(1), jobId: id(2), action: "append", offset: 0, bytesBase64: "AQID" });
 await transport.transfer({ version: "native-capture-upload.v1", uploadId: id(1), jobId: id(2), action: "status" });
 expect(JSON.parse(String(calls[1]![1]!.body))).not.toHaveProperty("bytesBase64");
});

it.each([400, 401, 403, 404, 409, 500, 503])("throws on %i so the driver keeps the same intent queued", async status => {
 const transport = localNativeCaptures("http://localhost:4000/", async () => reply(status, { outcome: "rejected" }));
 await expect(transport.transfer({ action: "status" })).rejects.toThrow("CAPTURE_STEP_UNANSWERED");
});

it("refuses non-local bases and a non-binary chunk before any request", async () => {
 const request = vi.fn<LocalRequest>();
 expect(() => localNativeCaptures("https://api.example.test/", request)).toThrow("LOCAL_API_ONLY");
 await expect(localNativeCaptures("http://localhost:4000/", request).transfer({ action: "append", bytes: [1, 2, 3] })).rejects.toThrow("CAPTURE_REQUEST_INVALID");
 expect(request).not.toHaveBeenCalled();
});

it("reads the note's extra by job and command, and throws on anything but 200", async () => {
 const calls: string[] = [];
 const lookup = localSiteExtraLookup("http://10.0.2.2:4000/", async url => { calls.push(url); return reply(200, { extraId: id(3) }); });
 await expect(lookup.resolve(id(1), id(2))).resolves.toEqual({ extraId: id(3) });
 expect(calls).toEqual([`http://10.0.2.2:4000/contractor/jobs/${id(1)}/site-extras/by-command/${id(2)}`]);
 await expect(localSiteExtraLookup("http://localhost:4000/", async () => reply(404, { code: "NOT_FOUND" })).resolve(id(1), id(2))).rejects.toThrow("AUTHORIZED_READ_REFUSED");
 await expect(lookup.resolve("../admin", id(2))).rejects.toThrow();
});
