// 200,000 UTF-16 units even as JSON escapes, plus the envelopes of up to 500 confirmed rows.
export const IMPORT_BYTES = 2 * 1024 * 1024;

export async function importBody(request: Request): Promise<{ value: unknown } | { status: 400 | 413 }> {
  if (Number(request.headers.get("content-length")) > IMPORT_BYTES) return { status: 413 };
  const reader = request.body?.getReader();
  if (!reader) return { status: 400 };
  try {
    let size = 0, text = "";
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > IMPORT_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { status: 413 };
      }
      text += decoder.decode(value, { stream: true });
    }
    return { value: JSON.parse(text + decoder.decode()) };
  } catch {
    return { status: 400 };
  } finally {
    reader.releaseLock();
  }
}
