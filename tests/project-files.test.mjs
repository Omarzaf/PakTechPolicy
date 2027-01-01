import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm, cp, access, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { inspectProjectPath, readProjectFile, writeProjectFile, mkdirProjectDirectory, readProjectDirectory } from "../tools/project-files.mjs";

const exec = promisify(execFile);
async function fixture(t, cli = false) {
  const temp = await mkdtemp(join(await realpath(tmpdir()), "paktech-path-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, "project"), outside = join(temp, "outside");
  await mkdir(root); await mkdir(outside);
  await writeFile(join(outside, "sentinel.json"), '{"sentinel":"unchanged"}\n');
  if (cli) {
    await mkdir(join(root, "tools"));
    for (const name of ["discovery", "check-sources", "check-official-sources", "public-url-probe", "project-files", "release-contract", "official-source-contract"]) {
      await cp(new URL(`../tools/${name}.mjs`, import.meta.url), join(root, "tools", `${name}.mjs`));
    }
    await mkdir(join(root, "research/discovery/proposals"), { recursive: true });
    await mkdir(join(root, "data"));
    await writeFile(join(root, "data/policies.json"), "[]");
    await writeFile(join(root, "research/discovery/state.json"), '{"iteration":0}');
    await writeFile(join(root, "research/access-protection-allowlist.json"), '{"hosts":[]}');
  }
  return { root, outside, temp };
}

async function rejectedCli(root, script, args) {
  await assert.rejects(exec(process.execPath, [`tools/${script}.mjs`, ...args], { cwd: root }), (error) => {
    assert.match(error.stderr, /symlink|inside the project|regular project file/);
    assert.doesNotMatch(error.stdout + error.stderr, /"sentinel":"unchanged"/);
    return true;
  });
}

test("ordinary project reads, existing writes and new nested outputs work", async (t) => {
  const { root } = await fixture(t);
  await writeProjectFile(root, "new/nested/file.json", '{"ok":true}');
  assert.equal(await readProjectFile(root, "new/nested/../nested/file.json"), '{"ok":true}');
  await writeProjectFile(root, "new/nested/file.json", "short");
  assert.equal(await readProjectFile(root, "new/nested/file.json"), "short");
  assert.deepEqual(await readProjectDirectory(root, "new/nested"), ["file.json"]);
});

test("absolute repository paths and an aliased trusted root resolve consistently", async (t) => {
  const { root, temp } = await fixture(t);
  const alias = join(temp, "root-alias");
  await symlink(root, alias);
  await writeProjectFile(alias, "nested/file.json", "safe");
  assert.equal(await readProjectFile(alias, join(root, "nested/file.json")), "safe");
});

test("relative escape, absolute outside paths and sibling prefix collisions are rejected", async (t) => {
  const { root, outside, temp } = await fixture(t);
  await mkdir(join(temp, "project-other"));
  for (const name of ["../outside/sentinel.json", join(outside, "sentinel.json"), join(temp, "project-other/file.json")]) {
    await assert.rejects(inspectProjectPath(root, name, { allowMissing: true }), /inside the project/);
  }
});

test("input symlinks outside, inside and dangling are rejected", async (t) => {
  const { root, outside } = await fixture(t);
  await writeFile(join(root, "safe.json"), "safe");
  for (const [name, target] of [["outside.json", join(outside, "sentinel.json")], ["inside.json", join(root, "safe.json")], ["dangling.json", join(outside, "missing.json")]]) {
    await symlink(target, join(root, name));
    await assert.rejects(readProjectFile(root, name), /symlink/);
  }
});

test("output leaf symlink is rejected and outside bytes remain unchanged", async (t) => {
  const { root, outside } = await fixture(t);
  await symlink(join(outside, "sentinel.json"), join(root, "result.json"));
  await assert.rejects(writeProjectFile(root, "result.json", "overwritten"), /symlink/);
  assert.equal(await readFile(join(outside, "sentinel.json"), "utf8"), '{"sentinel":"unchanged"}\n');
});

test("missing output parent beneath a symlink is rejected before any mkdir", async (t) => {
  const { root, outside } = await fixture(t);
  await symlink(outside, join(root, "linked"));
  await assert.rejects(writeProjectFile(root, "linked/missing/deep/result.json", "bad"), /symlink/);
  await assert.rejects(mkdirProjectDirectory(root, "linked/also-missing"), /symlink/);
  await assert.rejects(access(join(outside, "missing")), { code: "ENOENT" });
  await assert.rejects(access(join(outside, "also-missing")), { code: "ENOENT" });
});

test("directories cannot be read/written as files and files cannot become parents", async (t) => {
  const { root } = await fixture(t);
  await mkdir(join(root, "dir"));
  await writeFile(join(root, "file"), "safe");
  await assert.rejects(readProjectFile(root, "dir"), /regular project file/);
  await assert.rejects(writeProjectFile(root, "dir", "bad"), /regular project file/);
  await assert.rejects(writeProjectFile(root, "file/missing.json", "bad"), /directory/);
});

test("discovery check and ingest reject a symlink packet without exposing content", async (t) => {
  const { root, outside } = await fixture(t, true);
  await symlink(join(outside, "sentinel.json"), join(root, "packet.json"));
  await rejectedCli(root, "discovery", ["check", "--file", "packet.json"]);
  await rejectedCli(root, "discovery", ["ingest", "packet.json"]);
});

test("discovery refuses a symlink proposals directory", async (t) => {
  const { root, outside } = await fixture(t, true);
  await rm(join(root, "research/discovery/proposals"), { recursive: true });
  await symlink(outside, join(root, "research/discovery/proposals"));
  await rejectedCli(root, "discovery", ["stats"]);
});

test("discovery backlog cannot overwrite a symlink target", async (t) => {
  const { root, outside } = await fixture(t, true);
  await symlink(join(outside, "sentinel.json"), join(root, "research/discovery/BACKLOG.md"));
  await rejectedCli(root, "discovery", ["backlog"]);
  assert.equal(await readFile(join(outside, "sentinel.json"), "utf8"), '{"sentinel":"unchanged"}\n');
});

test("discovery check cannot create audits through a symlink directory", async (t) => {
  const { root, outside } = await fixture(t, true);
  await symlink(outside, join(root, "research/discovery/audits"));
  await writeFile(join(root, "packet.json"), JSON.stringify({ proposals: [{ evidence: [{ url: "https://127.0.0.1/" }] }] }));
  await rejectedCli(root, "discovery", ["check", "--file", "packet.json"]);
  await assert.rejects(access(join(outside, "packet-link-audit.json")), { code: "ENOENT" });
});

test("source checker rejects a missing output below an external symlink before network work", async (t) => {
  const { root, outside } = await fixture(t, true);
  await symlink(outside, join(root, "linked"));
  await rejectedCli(root, "check-sources", ["--output", "linked/missing/audit.json"]);
  await assert.rejects(access(join(outside, "missing")), { code: "ENOENT" });
});

test("normal source checker can create a new nested audit with empty synthetic input", async (t) => {
  const { root } = await fixture(t, true);
  await exec(process.execPath, ["tools/check-sources.mjs", "--output", "new/deep/audit.json"], { cwd: root });
  assert.equal(JSON.parse(await readFile(join(root, "new/deep/audit.json"), "utf8")).record_count, 0);
});

test("official-source checker rejects symlink output before reading input or networking", async (t) => {
  const { root, outside } = await fixture(t, true);
  await symlink(join(outside, "sentinel.json"), join(root, "research/official-sources-link-audit.json"));
  await rejectedCli(root, "check-official-sources", []);
  assert.equal(await readFile(join(outside, "sentinel.json"), "utf8"), '{"sentinel":"unchanged"}\n');
});
