import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { load } from "../src/vendor/js-yaml.mjs";

const jobs = name => load(readFileSync(`.github/workflows/${name}.yml`, "utf8")).jobs;
const build = jobs("build");
const tagPush = "github.event_name == 'push' && github.ref_protected && startsWith(github.ref, 'refs/tags/v')";

test("manual Windows builds never request production keys or publish updates", () => {
  for (const [name, job] of Object.entries(build)) {
    if (job.if === tagPush) continue;
    const reachable = { ...job, steps: job.steps.filter(step => step.if !== tagPush) };
    assert.doesNotMatch(JSON.stringify(reachable), /secrets\.|signer sign|action-gh-release/, name);
  }
  const windows = build["build-windows"];
  const commands = windows.steps.map(s => s.run || "").join("\n");
  assert.match(commands, /--config src-tauri\/tauri\.unsigned\.conf\.json/);
  const config = JSON.parse(readFileSync("src-tauri/tauri.unsigned.conf.json", "utf8"));
  assert.equal(config.bundle.createUpdaterArtifacts, false);
  assert.match(commands, /release-smoke\.ps1 -Unsigned/);
  assert.match(commands, /git merge-base --is-ancestor HEAD origin\/main/);
});

test("only a separate tag job signs the two qualified hashes", () => {
  const sign = build["sign-windows"];
  assert.equal(sign.if, tagPush);
  assert.equal(sign.environment, "release-signing");
  assert.equal(sign.needs, "build-windows");
  assert.equal(sign.permissions.contents, "read");
  assert.equal(sign.steps.find(s => s.uses?.startsWith("actions/checkout@")).with.ref, "main");
  const consumers = sign.steps.filter(s => JSON.stringify(s).includes("secrets."));
  assert.equal(consumers.length, 1);
  assert.match(consumers[0].run, /signer sign/);
  assert.doesNotMatch(consumers[0].run, /--private-key|npm run|npx/);
  const before = sign.steps.slice(0, sign.steps.indexOf(consumers[0])).map(s => s.run).join("\n");
  assert.match(before, /npm ci --ignore-scripts/);
  assert.match(before, /sha256sum.*SETUP_HASH/);
  assert.match(before, /sha256sum.*PORTABLE_HASH/);
  assert.equal(build["release-on-tag"].needs, "sign-windows");
  assert.equal(build["release-on-tag"].if, tagPush);
});

test("manual DPI signing and OTA rollback are limited to protected main", () => {
  for (const job of [jobs("dpi-channel").sync, jobs("ota-rollback")["rollback-gitlab"]]) {
    assert.equal(job.if, "github.ref == 'refs/heads/main' && github.ref_protected");
    assert.doesNotMatch(JSON.stringify(job), /--private-key/);
  }
});
