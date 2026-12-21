import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { load } from "../src/vendor/js-yaml.mjs";

const workflows = Object.fromEntries(readdirSync(".github/workflows")
  .filter(name => /\.ya?ml$/.test(name))
  .map(name => [name, load(readFileSync(`.github/workflows/${name}`, "utf8"))]));
const build = workflows["build.yml"].jobs;
const dpi = workflows["dpi-channel.yml"];
const rollback = workflows["ota-rollback.yml"];
const tagPush = "github.event_name == 'push' && github.ref_protected && startsWith(github.ref, 'refs/tags/v')";
const protectedMain = "github.ref == 'refs/heads/main' && github.ref_protected";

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
  assert.equal(consumers[0].env.TAURI_SIGNING_PRIVATE_KEY, "${{ secrets.OTA_SIGNING_PRIVATE_KEY }}");
  assert.match(consumers[0].run, /TAURI_SIGNING_PRIVATE_KEY:\?/);
  assert.match(consumers[0].run, /signer sign/);
  assert.doesNotMatch(consumers[0].run, /--private-key|npm run|npx/);
  const before = sign.steps.slice(0, sign.steps.indexOf(consumers[0])).map(s => s.run).join("\n");
  assert.match(before, /npm ci --ignore-scripts/);
  assert.match(before, /sha256sum.*SETUP_HASH/);
  assert.match(before, /sha256sum.*PORTABLE_HASH/);
});

test("publishing secrets are confined to the intended environment and step", () => {
  const expected = [
    ["build.yml", "sign-windows", "release-signing", "OTA_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY"],
    ["build.yml", "mirror-r2", "r2-publish", "R2_PUBLISH_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID"],
    ["build.yml", "mirror-r2", "r2-publish", "R2_PUBLISH_SECRET_ACCESS_KEY", "AWS_SECRET_ACCESS_KEY"],
    ["build.yml", "mirror-r2", "r2-publish", "R2_PUBLISH_ACCOUNT_ID", "R2_ACCOUNT_ID"],
    ["build.yml", "mirror-gitlab", "gitlab-ota", "GITLAB_OTA_TOKEN", "GITLAB_TOKEN"],
    ["ota-rollback.yml", "rollback-gitlab", "gitlab-ota", "GITLAB_OTA_TOKEN", "GITLAB_TOKEN"],
    ["dpi-channel.yml", "sign-dpi", "dpi-signing", "DPI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY"],
    ["dpi-channel.yml", "sign-dpi", "dpi-signing", "DPI_SIGNING_PRIVATE_KEY_PASSWORD", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"],
  ];
  const references = [];
  for (const [file, workflow] of Object.entries(workflows)) {
    const yaml = JSON.stringify(workflow);
    const secret = /\bsecrets\s*(?:\.\s*|\[\s*['"])((?:OTA|TAURI|R2|DPI|GITLAB)_\w+)/gi;
    for (const match of yaml.matchAll(secret)) references.push(`${file}/${match[1]}`);
  }
  assert.deepEqual(references.sort(), expected.map(([file, , , secret]) => `${file}/${secret}`).sort());
  for (const [file, id, environment, secret, variable] of expected) {
    const job = workflows[file].jobs[id];
    assert.equal(job.environment.name ?? job.environment, environment);
    const consumers = job.steps.filter(s => s.env?.[variable] === "${{ secrets." + secret + " }}");
    assert.equal(consumers.length, 1, secret);
    assert.doesNotMatch(consumers[0].run, /pip install|npm ci|--private-key|set -x/);
  }
});

test("both mirrors must verify the tagged files before publishing GitHub Latest", () => {
  const chain = ["sign-windows", "prepare-release", "mirror-r2", "mirror-gitlab", "release-on-tag"];
  for (const [index, id] of chain.entries()) {
    const job = build[id];
    assert.equal(job.if, tagPush);
    if (index) assert.equal(job.needs, chain[index - 1]);
    assert.equal(job.permissions.contents, id === "release-on-tag" ? "write" : "read");
    if (index < 2) continue;
    const downloads = job.steps.filter(s => s.uses?.startsWith("actions/download-artifact@"));
    assert.deepEqual(downloads.map(s => s.with.name), ["ninety-windows", "ninety-release-metadata"]);
    assert.ok(downloads.every(s => s.with.path === "release-files"));
    const verify = job.steps.findIndex(s => s.run?.includes("sha256sum --check"));
    const publish = job.steps.findIndex(s => s.run?.includes("_mirror.py") || s.uses?.includes("action-gh-release"));
    assert.ok(verify > job.steps.indexOf(downloads[1]) && verify < publish, id);
    assert.equal(job.steps[verify]["working-directory"], "release-files");
  }
  assert.equal(build["release-on-tag"].environment, undefined);
  assert.equal(build["prepare-release"].environment, undefined);
});

test("scheduled and manual DPI updates sign only changed bundles on protected main", () => {
  assert.equal(dpi.on.schedule[0].cron, "17 5 * * *");
  assert.ok(dpi.on.workflow_dispatch.inputs.upstream_tag);
  assert.equal(dpi.permissions.contents, "read");
  const { sync, "sign-dpi": sign, "publish-dpi": publish } = dpi.jobs;
  assert.equal(sync.if, protectedMain);
  assert.equal(sync.environment, undefined);
  assert.equal(sync.outputs.changed, "${{ steps.chk.outputs.changed }}");
  assert.equal(sync.outputs.bundle_sha, "${{ steps.pack.outputs.sha }}");
  assert.equal(sync.steps.at(-1).if, "steps.chk.outputs.changed == 'true'");
  assert.equal(sign.needs, "sync");
  assert.equal(sign.permissions.contents, "read");
  assert.deepEqual(publish.needs, ["sync", "sign-dpi"]);
  assert.equal(publish.permissions.contents, "write");
  assert.equal(publish.environment, undefined);
  for (const job of [sign, publish]) {
    assert.equal(job.if, protectedMain + " && needs.sync.outputs.changed == 'true'");
    const check = job.steps.findIndex(s => s.run?.includes("sha256sum channel/dpi-channel.zip"));
    const use = job.steps.findIndex(s => /signer sign|gh release upload/.test(s.run));
    assert.ok(check >= 0 && check < use);
    assert.equal(job.steps[check].env.BUNDLE_SHA256, "${{ needs.sync.outputs.bundle_sha }}");
  }
  assert.match(sign.steps.at(-2).run, /minisign -Vm channel\/dpi-channel\.zip/);
  assert.equal(sign.steps.at(-1).with.name, publish.steps[0].with.name);
  assert.equal(publish.steps.at(-1).env.GH_REPO, "${{ github.repository }}");
  assert.match(publish.steps.at(-1).run, /--prerelease/);
});

test("manual OTA rollback still promotes an existing version from protected main", () => {
  assert.deepEqual(Object.keys(rollback.on), ["workflow_dispatch"]);
  assert.equal(rollback.on.workflow_dispatch.inputs.version.required, true);
  assert.equal(rollback.permissions.contents, "read");
  const job = rollback.jobs["rollback-gitlab"];
  assert.equal(job.if, protectedMain);
  const restore = job.steps.find(s => s.env?.GITLAB_TOKEN);
  assert.equal(restore.env.ROLLBACK_VERSION, "${{ inputs.version }}");
  assert.equal(restore.env.GITLAB_PROJECT_ID, build["mirror-gitlab"].steps.at(-1).env.GITLAB_PROJECT_ID);
  assert.match(restore.run, /gitlab_mirror\.py --rollback "\$ROLLBACK_VERSION"/);
  assert.match(job.steps.at(-1).run, /stable\/latest\.json/);
});
