import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the site names exactly the Android app's package, with well-formed fingerprints", () => {
  const links = JSON.parse(read("apps/web/public/.well-known/assetlinks.json"));
  const appId = /applicationId "([^"]+)"/u.exec(read("apps/android-shell/app/build.gradle"))[1];
  assert.equal(links.length, 1);
  assert.deepEqual(links[0].relation, ["delegate_permission/common.handle_all_urls"]);
  assert.equal(links[0].target.namespace, "android_app");
  assert.equal(links[0].target.package_name, appId);
  assert.ok(links[0].target.sha256_cert_fingerprints.length > 0);
  for (const print of links[0].target.sha256_cert_fingerprints) assert.match(print, /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/u);
});
