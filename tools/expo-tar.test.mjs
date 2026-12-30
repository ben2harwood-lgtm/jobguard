import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

const mobile = createRequire(new URL("../apps/mobile/package.json", import.meta.url));
const expo = createRequire(mobile.resolve("expo/package.json"));
const cli = createRequire(expo.resolve("@expo/cli/package.json"));
const { extractNpmTarballAsync } = cli("./build/src/utils/npm.js");

test("Expo extracts a streamed template, hashes the original bytes and applies its file rules", async t => {
  const root = await mkdtemp(join(tmpdir(), "expo-tar-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "output");
  await mkdir(join(root, "package"));
  await writeFile(join(root, "package/gitignore"), "dist\n");
  await writeFile(join(root, "package/unwanted"), "skip");
  const file = join(root, "fixture.tgz");
  await cli("tar").create({ cwd: root, gzip: true, file }, ["package/gitignore", "package/unwanted"]);
  const bytes = await readFile(file);
  const stream = Readable.from([bytes.subarray(0, 13), bytes.subarray(13)]);
  const hash = await extractNpmTarballAsync(stream, {
    cwd, checksumAlgorithm: "sha256", filter: path => !path.endsWith("unwanted")
  });
  assert.equal(hash, createHash("sha256").update(bytes).digest("hex"));
  assert.deepEqual(await readdir(cwd), [".gitignore"]);
  assert.equal(await readFile(join(cwd, ".gitignore"), "utf8"), "dist\n");
});

test("Expo propagates archive stream failures", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "expo-broken-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const broken = Readable.from((async function* () {
    yield Buffer.from([0x1f, 0x8b]);
    throw new Error("interrupted template download");
  })());
  await assert.rejects(extractNpmTarballAsync(broken, { cwd }), /interrupted template download/);
});

test("Expo hashes the complete download and rejects an interrupted trailer after tar has finished", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "expo-trailer-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const bytes = await readFile(mobile.resolve("expo/template.tgz"));
  async function* delayed(fail) {
    yield bytes.subarray(0, -8);
    await new Promise(resolve => setTimeout(resolve, 10));
    if (fail) throw new Error("interrupted trailer");
    yield bytes.subarray(-8);
  }
  const options = { cwd, filter: () => false, checksumAlgorithm: "sha256" };
  const hash = await extractNpmTarballAsync(Readable.from(delayed(false)), options);
  assert.equal(hash, createHash("sha256").update(bytes).digest("hex"));
  await assert.rejects(extractNpmTarballAsync(Readable.from(delayed(true)), options), /interrupted trailer/);
});
