import { expect, it } from "vitest";
import { IMPORT_BYTES, importBody } from "./body";

const post = (body: string, declared?: string) => new Request("https://example.invalid", {
  method: "POST", body, headers: declared ? { "content-length": declared } : {},
});

it("Q-06 rejects an oversized declaration and counts actual UTF-8 bytes when it is absent or false", async () => {
  const declared = post("{}", String(IMPORT_BYTES + 1));
  expect(await importBody(declared)).toEqual({ status: 413 });
  expect(declared.bodyUsed).toBe(false);
  const exact = JSON.stringify("é".repeat(IMPORT_BYTES / 2 - 1));
  expect(await importBody(post(exact))).toEqual({ value: JSON.parse(exact) });
  for (const length of [undefined, "1"]) expect(await importBody(post(exact + " ", length))).toEqual({ status: 413 });
  expect(await importBody(post("{"))).toEqual({ status: 400 });
});

it("Q-06 cancels a chunked upload as soon as the byte budget runs out", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(65536)); },
    cancel() { cancelled = true; },
  });
  expect(await importBody({ body, headers: new Headers() } as Request)).toEqual({ status: 413 });
  expect(cancelled).toBe(true);
});
