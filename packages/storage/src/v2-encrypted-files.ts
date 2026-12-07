import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { V2FilesystemStorage } from "./v2-filesystem.js";

/**
 * K6B: forwarded merchant files at rest, V2 practice only. Each file gets its own random AES-256-GCM data key;
 * that key is wrapped by the local V2 file key (.jobguard/v2/file-key, 0600, never committed). There is no
 * plaintext fallback: without a usable key the file is refused and nothing is written.
 */
export class V2FileKeyError extends Error {
  constructor(readonly code: "V2_FILE_KEY_MISSING" | "V2_FILE_KEY_UNSAFE" | "V2_FILE_STORAGE_MISSING") { super(code); }
}

export type V2EncryptedFile = { objectKey: string; versionId: string; wrappedKey: string; sha256: string; byteLength: number };

const magic = Buffer.from("JGV2F1");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const contentContext = (objectKey: string, mediaType: string) => Buffer.from(`jobguard-v2-file.v1\n${objectKey}\n${mediaType}`);
const keyContext = (objectKey: string) => Buffer.from(`jobguard-v2-file-key.v1\n${objectKey}`);

function seal(key: Buffer, plain: Uint8Array, context: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(context);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function unseal(key: Buffer, sealed: Buffer, context: Buffer) {
  if (sealed.length < 28) throw new Error("V2 encrypted file is truncated");
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
  decipher.setAAD(context);
  decipher.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
}

export class V2EncryptedFiles {
  /** Undefined outside the embedded V2 rehearsal (no local storage directory). */
  static fromEnvironment(): V2EncryptedFiles | undefined {
    const storage = V2FilesystemStorage.fromEnvironment();
    const root = process.env.JOBGUARD_V2_STORAGE_DIR;
    return storage && root ? new V2EncryptedFiles(storage, join(dirname(root), "file-key")) : undefined;
  }

  private constructor(private readonly storage: V2FilesystemStorage, private readonly keyPath: string) {}

  /** The local key, read fresh for every file so a removed or loosened key stops new writes at once. */
  private async key(): Promise<Buffer> {
    let info;
    try { info = lstatSync(this.keyPath); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new V2FileKeyError("V2_FILE_KEY_MISSING");
      throw error;
    }
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new V2FileKeyError("V2_FILE_KEY_UNSAFE");
    await using file = await open(this.keyPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const text = (await file.readFile("utf8")).trim();
    if (!/^[a-f0-9]{64}$/u.test(text)) throw new V2FileKeyError("V2_FILE_KEY_UNSAFE");
    return Buffer.from(text, "hex");
  }

  async put(objectKey: string, mediaType: string, plain: Uint8Array): Promise<V2EncryptedFile> {
    const key = await this.key();
    const dataKey = randomBytes(32);
    const body = Buffer.concat([magic, seal(dataKey, plain, contentContext(objectKey, mediaType))]);
    const wrappedKey = `v1:${seal(key, dataKey, keyContext(objectKey)).toString("base64")}`;
    const versionId = await this.storage.put(objectKey, "application/octet-stream", body);
    return { objectKey, versionId, wrappedKey, sha256: sha256(plain), byteLength: plain.length };
  }

  async read(file: { objectKey: string; versionId: string; wrappedKey: string; mediaType: string; sha256: string }): Promise<Buffer> {
    const key = await this.key();
    if (!file.wrappedKey.startsWith("v1:")) throw new Error("Unknown V2 file key format");
    const dataKey = unseal(key, Buffer.from(file.wrappedKey.slice(3), "base64"), keyContext(file.objectKey));
    const stored = await this.storage.readExactVersion(file.objectKey, file.versionId);
    const body = Buffer.from(stored.bytes);
    if (!body.subarray(0, magic.length).equals(magic)) throw new Error("V2 file is not encrypted");
    const plain = unseal(dataKey, body.subarray(magic.length), contentContext(file.objectKey, file.mediaType));
    if (sha256(plain) !== file.sha256) throw new Error("V2 file integrity check failed");
    return plain;
  }
}
