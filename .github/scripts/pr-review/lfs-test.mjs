import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  includePatterns,
  pointer,
  prepareLfs,
  prepareLfsAsync,
  lfsContextIdentity,
  objectTimeoutMs,
  redactDiagnostics,
} from "./lfs.mjs";

const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");
const encoded = (value, size = Buffer.byteLength(value)) =>
  `version https://git-lfs.github.com/spec/v1\noid sha256:${sha(value)}\nsize ${size}\n`;

function git(repo, ...args) {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function fixture({ oversized = false, symlink = false } = {}) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "lfs-review-"));
  const workspace = path.join(temporary, "workspace"), repo = path.join(temporary, "diff.git");
  fs.mkdirSync(workspace);
  git(workspace, "init", "-q");
  git(workspace, "config", "user.name", "Fixture");
  git(workspace, "config", "user.email", "fixture@example.test");
  const relative = "terraform/dev/terraform.tfstate", file = path.join(workspace, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const before = '{"serial":1,"resources":[]}\n';
  const after = '{"serial":2,"resources":[{"type":"fixture"}]}\n';
  fs.writeFileSync(file, encoded(before));
  fs.writeFileSync(path.join(workspace, ".lfsconfig"), '[lfs]\nurl = https://invalid.example.test/untrusted\n');
  git(workspace, "add", "."); git(workspace, "commit", "-qm", "base");
  const base = git(workspace, "rev-parse", "HEAD");
  fs.rmSync(file);
  if (symlink) fs.symlinkSync(encoded(after), file);
  else fs.writeFileSync(file, encoded(after, oversized ? 64 * 1024 * 1024 + 1 : undefined));
  fs.writeFileSync(path.join(workspace, "head-only.sh"), "exit 99\n");
  git(workspace, "add", "."); git(workspace, "commit", "-qm", "head");
  const head = git(workspace, "rev-parse", "HEAD");
  git(temporary, "clone", "-q", "--bare", workspace, repo);
  git(workspace, "checkout", "-q", "--detach", base);
  const directory = path.join(temporary, "lfs-inputs");
  const bytes = new Map([[sha(before), before], [sha(after), after]]);
  const fetcher = ({ objects }) => {
    for (const object of objects) {
      const destination = path.join(directory, "storage", "objects", object.oid.slice(0, 2), object.oid.slice(2, 4), object.oid);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, bytes.get(object.oid));
    }
  };
  return { temporary, repo, workspace, directory, base, head, before, after, file, relative,
    include: "terraform/**/terraform.tfstate", fetcher, bytes };
}

function writeFakeGit(temporary, scriptBody) {
  const script = path.join(temporary, "fake-git.mjs");
  fs.writeFileSync(script, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return script;
}

assert.throws(() => includePatterns("../outside"), /Invalid/);
assert.throws(() => includePatterns("/absolute/*"), /Invalid/);
assert.throws(() => includePatterns(":(exclude)*"), /Invalid/);
assert.throws(() => pointer("version https://git-lfs.github.com/spec/v1\noid sha256:invalid\nsize 2\n"), /Invalid/);
assert.equal(lfsContextIdentity(""), "");
assert.equal(lfsContextIdentity("a/**, b/**,a/**"), lfsContextIdentity("b/**,a/**"));
assert.notEqual(lfsContextIdentity("a/**"), lfsContextIdentity("a/**,b/**"));

// Timeout scaling and secret redaction helpers.
assert.equal(objectTimeoutMs(1024), 600_000);
assert.equal(objectTimeoutMs(16 * 1024 * 1024), 600_000);
assert.equal(objectTimeoutMs(32 * 1024 * 1024), 1_024_000);
assert.equal(objectTimeoutMs(64 * 1024 * 1024), 1_200_000);
assert.equal(objectTimeoutMs(1024, 1500), 1500);
const secretToken = "ghs_TopSecretToken12345";
const secretAuth = Buffer.from(`x-access-token:${secretToken}`).toString("base64");
const redacted = redactDiagnostics(
  `Authorization: Basic ${secretAuth} failed fetching https://x-access-token:${secretToken}@github-cloud.githubusercontent.com/obj/123?X-Amz-Signature=verysecret&token=${secretToken}`,
  [secretToken, secretAuth],
);
assert.equal(redacted.includes(secretToken), false);
assert.equal(redacted.includes(secretAuth), false);
assert.equal(redacted.includes("X-Amz-Signature"), false);
assert.equal(redacted.includes("https://[REDACTED]@github-cloud.githubusercontent.com/obj/123"), true);

for (const mode of ["sync", "async"]) {
  for (const scenario of ["complete", "incremental", "hash-mismatch", "oversized", "total-bound", "symlink", "ancestor-symlink", "native-cached-fetch"]) {
    const f = fixture({ oversized: scenario === "oversized", symlink: scenario === "symlink" });
    try {
      let prior;
      if (scenario === "incremental") {
        prior = f.after;
        f.from = f.head;
        git(f.workspace, "checkout", "-q", "--detach", f.head);
        f.after = '{"serial":3,"resources":[{"type":"next"}]}\n';
        f.bytes.set(sha(f.after), f.after);
        fs.writeFileSync(f.file, encoded(f.after));
        git(f.workspace, "add", "."); git(f.workspace, "commit", "-qm", "next head");
        f.head = git(f.workspace, "rev-parse", "HEAD");
        git(f.repo, "fetch", "-q", f.workspace, f.head);
        git(f.workspace, "checkout", "-q", "--detach", f.base);
      }
      if (scenario === "total-bound") {
        git(f.workspace, "checkout", "-q", "--detach", f.head);
        for (let index = 0; index < 9; index++) {
          fs.writeFileSync(path.join(f.workspace, "terraform", "dev", `${index}.tfstate`), encoded(`fixture-${index}`, 64 * 1024 * 1024));
        }
        git(f.workspace, "add", "."); git(f.workspace, "commit", "-qm", "oversized batch");
        f.head = git(f.workspace, "rev-parse", "HEAD");
        git(f.repo, "fetch", "-q", f.workspace, f.head);
        git(f.workspace, "checkout", "-q", "--detach", f.base);
        f.include = "terraform/**/*.tfstate";
      }
      let fetched = 0;
      const fetcher = (options) => {
        fetched++;
        f.fetcher(options);
        if (scenario === "hash-mismatch") {
          const object = options.objects[0];
          const destination = path.join(f.directory, "storage", "objects", object.oid.slice(0, 2), object.oid.slice(2, 4), object.oid);
          fs.writeFileSync(destination, "x".repeat(object.size));
        }
      };
      if (scenario === "ancestor-symlink") {
        fs.renameSync(path.join(f.workspace, "terraform"), path.join(f.temporary, "outside"));
        fs.symlinkSync(path.join(f.temporary, "outside"), path.join(f.workspace, "terraform"));
      }
      if (["oversized", "total-bound", "symlink", "hash-mismatch", "ancestor-symlink"].includes(scenario)) {
        if (mode === "sync") {
          assert.throws(() => prepareLfs({ ...f, fetcher }), /exceeds|regular|SHA256|Unsafe/, `${mode}:${scenario}`);
        } else {
          await assert.rejects(() => prepareLfsAsync({ ...f, fetcher }), /exceeds|regular|SHA256|Unsafe/, `${mode}:${scenario}`);
        }
        if (["oversized", "total-bound", "symlink"].includes(scenario)) assert.equal(fetched, 0);
        assert.equal(fs.readFileSync(f.file, "utf8"), encoded(f.before));
        continue;
      }
      let manifest;
      if (scenario === "native-cached-fetch") {
        f.fetcher({ objects: [{ oid: sha(f.before) }, { oid: sha(f.after) }] });
        const options = { ...f, token: "fixture-token", server: "https://github.com", repository: "GizClaw/deploy" };
        delete options.fetcher;
        manifest = mode === "sync" ? prepareLfs(options) : await prepareLfsAsync(options);
      } else {
        manifest = mode === "sync" ? prepareLfs({ ...f, fetcher }) : await prepareLfsAsync({ ...f, fetcher });
      }
      const content = JSON.parse(fs.readFileSync(manifest));
      assert.equal(content.base_sha, f.base);
      assert.equal(content.head_sha, f.head);
      assert.equal(fs.readFileSync(f.file, "utf8"), f.before);
      assert.equal(fs.readFileSync(content.head[0].file, "utf8"), f.after);
      assert.equal(content.head[0].oid, sha(f.after));
      if (scenario === "incremental") {
        assert.equal(content.from_sha, f.from);
        assert.equal(fs.readFileSync(content.from[0].file, "utf8"), prior);
        assert.notEqual(content.from[0].oid, content.head[0].oid);
      }
      assert.equal(fs.existsSync(path.join(f.workspace, "head-only.sh")), false);
      assert.equal(git(f.workspace, "rev-parse", "HEAD"), f.base);
    } finally { fs.rmSync(f.temporary, { recursive: true, force: true }); }
  }
}

// Async retry recovery after transient timeout (including SIGTERM-resistant descendant
// with ignored stdio after wrapper exits on SIGTERM) and verified-cache skip.
{
  const f = fixture();
  try {
    const stateDir = path.join(f.temporary, "fake-state");
    fs.mkdirSync(stateDir, { recursive: true });
    const payloadsFile = path.join(stateDir, "payloads.json");
    fs.writeFileSync(payloadsFile, JSON.stringify({ [sha(f.before)]: f.before, [sha(f.after)]: f.after }));
    const childPidFile = path.join(stateDir, "grandchild.pid");
    const retryAliveFile = path.join(stateDir, "grandchild-alive-on-retry.txt");
    const fakeGit = writeFakeGit(f.temporary, `
      import fs from "node:fs";
      import path from "node:path";
      import { spawn } from "node:child_process";
      const storageArg = process.argv.find((arg) => arg.startsWith("lfs.storage="));
      const storage = storageArg.slice("lfs.storage=".length);
      const input = fs.readFileSync(0, "utf8");
      const oid = input.match(/oid sha256:([0-9a-f]{64})/)[1];
      const countFile = path.join(${JSON.stringify(stateDir)}, oid + ".count");
      const attempt = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0) + 1;
      fs.writeFileSync(countFile, String(attempt));
      const payloads = JSON.parse(fs.readFileSync(${JSON.stringify(payloadsFile)}, "utf8"));
      const data = payloads[oid];
      const dest = path.join(storage, "objects", oid.slice(0, 2), oid.slice(2, 4), oid);
      if (oid === ${JSON.stringify(sha(f.before))} && attempt === 1) {
        const readyFile = path.join(${JSON.stringify(stateDir)}, "grandchild.ready");
        const grandchild = spawn(
          process.execPath,
          ["-e", "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(" + JSON.stringify(readyFile) + ", '1'); setInterval(() => {}, 1000);"],
          { stdio: "ignore" },
        );
        fs.writeFileSync(${JSON.stringify(childPidFile)}, String(grandchild.pid));
        // Exit wrapper immediately on SIGTERM while the SIGTERM-resistant descendant stays in the process group.
        process.on("SIGTERM", () => process.exit(143));
        setInterval(() => {}, 1000);
      } else if (oid === ${JSON.stringify(sha(f.before))} && attempt === 2) {
        const grandchildPid = Number(fs.readFileSync(${JSON.stringify(childPidFile)}, "utf8"));
        let aliveAtRetryStart = true;
        try { process.kill(grandchildPid, 0); } catch { aliveAtRetryStart = false; }
        fs.writeFileSync(${JSON.stringify(retryAliveFile)}, String(aliveAtRetryStart));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, data);
        process.stdout.write(data);
      } else if (oid === ${JSON.stringify(sha(f.after))} && attempt === 1) {
        // Simulate file written to storage right before a transient exit failure.
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, data);
        process.stderr.write("transient EOF\\n");
        process.exit(2);
      } else {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, data);
        process.stdout.write(data);
      }
    `);
    const options = {
      ...f,
      token: secretToken,
      server: "https://github.com",
      repository: "GizClaw/deploy",
      gitBin: fakeGit,
      objectTimeoutMs: 1500,
      retryDelayMs: 20,
      killGraceMs: 150,
      maxAttempts: 3,
      concurrency: 2,
    };
    delete options.fetcher;
    const manifest = await prepareLfsAsync(options);
    const content = JSON.parse(fs.readFileSync(manifest, "utf8"));
    assert.equal(fs.readFileSync(f.file, "utf8"), f.before);
    assert.equal(fs.readFileSync(content.head[0].file, "utf8"), f.after);
    // Confirm the hanging attempt was retried once and the already-verified object skipped re-fetching.
    assert.equal(Number(fs.readFileSync(path.join(stateDir, `${sha(f.before)}.count`), "utf8")), 2);
    assert.equal(Number(fs.readFileSync(path.join(stateDir, `${sha(f.after)}.count`), "utf8")), 1);
    assert.equal(fs.existsSync(path.join(stateDir, "grandchild.ready")), true, "grandchild should have installed its SIGTERM handler before timeout");
    // Confirm the SIGTERM-resistant descendant had already been SIGKILLed before attempt 2 started.
    assert.equal(fs.readFileSync(retryAliveFile, "utf8"), "false", "SIGTERM-resistant descendant was still alive when retry started");
    const grandchildPid = Number(fs.readFileSync(childPidFile, "utf8"));
    let alive = true;
    try { process.kill(grandchildPid, 0); } catch { alive = false; }
    assert.equal(alive, false, "timed-out git lfs smudge left a SIGTERM-resistant orphan descendant");
  } finally { fs.rmSync(f.temporary, { recursive: true, force: true }); }
}

// Bounded concurrency test: 6 distinct objects with concurrency=3 must run in parallel and stay <= 3.
{
  const f = fixture();
  try {
    git(f.workspace, "checkout", "-q", "--detach", f.head);
    const payloads = { [sha(f.before)]: f.before, [sha(f.after)]: f.after };
    for (let i = 0; i < 4; i++) {
      const value = `{"idx":${i},"pad":"${"x".repeat(64 * (i + 1))}"}\n`;
      payloads[sha(value)] = value;
      fs.writeFileSync(path.join(f.workspace, "terraform", "dev", `s${i}.tfstate`), encoded(value));
    }
    git(f.workspace, "add", "."); git(f.workspace, "commit", "-qm", "six objects");
    f.head = git(f.workspace, "rev-parse", "HEAD");
    git(f.repo, "fetch", "-q", f.workspace, f.head);
    git(f.workspace, "checkout", "-q", "--detach", f.base);
    f.include = "terraform/**/*.tfstate";

    const stateDir = path.join(f.temporary, "concurrency");
    const activeDir = path.join(stateDir, "active");
    fs.mkdirSync(activeDir, { recursive: true });
    const payloadsFile = path.join(stateDir, "payloads.json");
    const logFile = path.join(stateDir, "active.log");
    fs.writeFileSync(payloadsFile, JSON.stringify(payloads));
    const fakeGit = writeFakeGit(f.temporary, `
      import fs from "node:fs";
      import path from "node:path";
      const storageArg = process.argv.find((arg) => arg.startsWith("lfs.storage="));
      const storage = storageArg.slice("lfs.storage=".length);
      const input = fs.readFileSync(0, "utf8");
      const oid = input.match(/oid sha256:([0-9a-f]{64})/)[1];
      const marker = path.join(${JSON.stringify(activeDir)}, oid + "-" + process.pid);
      fs.writeFileSync(marker, "1");
      const current = fs.readdirSync(${JSON.stringify(activeDir)}).length;
      fs.appendFileSync(${JSON.stringify(logFile)}, current + "\\n");
      setTimeout(() => {
        const payloads = JSON.parse(fs.readFileSync(${JSON.stringify(payloadsFile)}, "utf8"));
        const data = payloads[oid];
        const dest = path.join(storage, "objects", oid.slice(0, 2), oid.slice(2, 4), oid);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, data);
        fs.rmSync(marker, { force: true });
        process.stdout.write(data);
      }, 120);
    `);
    const options = {
      ...f,
      token: "fixture-token",
      server: "https://github.com",
      repository: "GizClaw/deploy",
      gitBin: fakeGit,
      concurrency: 3,
      maxAttempts: 1,
    };
    delete options.fetcher;
    const manifest = await prepareLfsAsync(options);
    const content = JSON.parse(fs.readFileSync(manifest, "utf8"));
    assert.equal(content.head.length, 5);
    const counts = fs.readFileSync(logFile, "utf8").trim().split("\n").map(Number);
    const maxActive = Math.max(...counts);
    assert.ok(maxActive >= 2 && maxActive <= 3, `expected 2..3 concurrent workers, got ${maxActive}`);
  } finally { fs.rmSync(f.temporary, { recursive: true, force: true }); }
}

// Permanent failure redacts secrets, reports object metadata, and aborts oversized streams.
for (const failureMode of ["secret-stderr", "oversized-stdout"]) {
  const f = fixture();
  try {
    const fakeGit = writeFakeGit(f.temporary, failureMode === "secret-stderr" ? `
      const header = process.argv.find((arg) => arg.startsWith("http.extraheader=")) || "";
      process.stderr.write("fatal: " + header + " token=${secretToken} url=https://github-cloud.githubusercontent.com/o?sig=leak\\n");
      process.exit(1);
    ` : `
      process.stdout.write("A".repeat(4096));
    `);
    const options = {
      ...f,
      token: secretToken,
      server: "https://github.com",
      repository: "GizClaw/deploy",
      gitBin: fakeGit,
      maxAttempts: 2,
      retryDelayMs: 5,
      concurrency: 2,
    };
    delete options.fetcher;
    let caught = null;
    try {
      await prepareLfsAsync(options);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught, `${failureMode} should fail`);
    assert.match(caught.message, /Git LFS input acquisition failed for terraform\/dev\/terraform\.tfstate/);
    assert.match(caught.message, /after 2 attempt\(s\)/);
    assert.equal(caught.message.includes(secretToken), false);
    assert.equal(caught.message.includes(secretAuth), false);
    assert.equal(caught.message.includes("sig=leak"), false);
    if (failureMode === "oversized-stdout") {
      assert.match(caught.message, /exceeded expected size/);
    }
  } finally { fs.rmSync(f.temporary, { recursive: true, force: true }); }
}

console.log("Git LFS review input tests passed");
