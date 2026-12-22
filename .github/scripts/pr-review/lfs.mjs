import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { appendOutput, writeJson } from "./common.mjs";

const MAX_OBJECT_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_OBJECTS = 1024;
const DEFAULT_COMMAND_TIMEOUT_MS = 300_000;
const DEFAULT_OBJECT_TIMEOUT_MS = 600_000;
const MAX_OBJECT_TIMEOUT_MS = 1_200_000;
const MIN_TRANSFER_BYTES_PER_SECOND = 32 * 1024;
const DEFAULT_CONCURRENCY = 6;
const MAX_CONCURRENCY = 8;
const DEFAULT_MAX_ATTEMPTS = 3;
const MAX_ATTEMPTS_LIMIT = 5;
const DEFAULT_RETRY_DELAY_MS = 2_000;
const DEFAULT_KILL_GRACE_MS = 5_000;
const MAX_STDERR_BYTES = 8192;

function gitEnv(env = process.env) {
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_TRACE: "0",
    GIT_CURL_VERBOSE: "0",
    GIT_LFS_SKIP_SMUDGE: "0",
  };
}

export function objectTimeoutMs(size, overrideMs) {
  if (Number.isFinite(overrideMs) && overrideMs > 0) return Math.floor(overrideMs);
  const scaled = Math.ceil(Math.max(0, Number(size) || 0) / MIN_TRANSFER_BYTES_PER_SECOND) * 1000;
  return Math.min(MAX_OBJECT_TIMEOUT_MS, Math.max(DEFAULT_OBJECT_TIMEOUT_MS, scaled));
}

export function redactDiagnostics(text, secrets = [], maxLength = 220) {
  let value = String(text ?? "");
  for (const secret of secrets) {
    if (!secret) continue;
    const raw = String(secret);
    if (!raw) continue;
    value = value.split(raw).join("[REDACTED]");
    const encoded = encodeURIComponent(raw);
    if (encoded && encoded !== raw) value = value.split(encoded).join("[REDACTED]");
  }
  value = value
    .replace(/(authorization\s*:\s*(?:basic|bearer)\s+)\S+/gi, "$1[REDACTED]")
    .replace(/(x-access-token:)[^\s@"'<>]+/gi, "$1[REDACTED]")
    .replace(/(https?:\/\/)[^/\s@"'<>]+@/gi, "$1[REDACTED]@")
    .replace(/(https?:\/\/[^\s?#"'<>)]+)[?#][^\s"'<>)]*/gi, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return value.slice(0, maxLength);
}

function resolveBoundedInt(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min) return fallback;
  return Math.min(max, parsed);
}

function command(repo, args, {
  statuses = [0], env = process.env, encoding = "utf8", input,
  timeout = DEFAULT_COMMAND_TIMEOUT_MS, gitBin = "git", secrets = [],
} = {}) {
  const result = spawnSync(gitBin, ["--git-dir", repo, ...args], {
    encoding,
    input,
    maxBuffer: encoding === null ? MAX_OBJECT_BYTES + 4096 : 16 * 1024 * 1024,
    timeout,
    env: gitEnv(env),
  });
  if (!statuses.includes(result.status)) {
    const stderr = Buffer.isBuffer(result.stderr)
      ? result.stderr.toString("utf8")
      : String(result.stderr ?? "");
    const parts = [];
    if (result.error?.code === "ETIMEDOUT") parts.push(`timed out after ${Math.round(timeout / 1000)}s`);
    else if (result.error?.message) parts.push(result.error.message);
    if (result.signal) parts.push(`signal ${result.signal}`);
    if (result.status !== null && result.status !== undefined) parts.push(`exit ${result.status}`);
    const detail = redactDiagnostics(stderr, secrets);
    if (detail) parts.push(detail);
    const suffix = parts.length ? `: ${redactDiagnostics(parts.join("; "), secrets)}` : "";
    throw new Error(`Git LFS input acquisition failed${suffix}`);
  }
  return result.stdout;
}

export function includePatterns(value) {
  const patterns = String(value).split(",").map((item) => item.trim()).filter(Boolean);
  if (!patterns.length || patterns.length > 32 || patterns.some((item) => (
    !/^[A-Za-z0-9_.*?/-]+$/.test(item) || item.startsWith("/")
    || item.split("/").includes("..") || item.length > 256
  ))) throw new Error("Invalid trusted LFS context paths");
  return patterns;
}

export function lfsContextIdentity(value) {
  if (!String(value || "").trim()) return "";
  const patterns = [...new Set(includePatterns(value))].sort();
  return crypto.createHash("sha256").update(JSON.stringify({ version: 1, patterns })).digest("hex");
}

export function pointer(value) {
  const match = value.match(/^version https:\/\/git-lfs.github.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize ([0-9]+)\n?$/);
  if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error("Invalid Git LFS pointer");
  return { oid: match[1], size: Number(match[2]) };
}

function safeRelative(value) {
  return value && !path.posix.isAbsolute(value) && path.posix.normalize(value) === value
    && !value.split("/").includes("..") && !/[\x00-\x1f\x7f]/.test(value);
}

function collect(repo, revision, patterns) {
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error("Invalid LFS context revision");
  const matchers = patterns.map((pattern) => {
    let expression = "^";
    for (let index = 0; index < pattern.length; index++) {
      if (pattern.slice(index, index + 3) === "**/") { expression += "(?:[^/]+/)*"; index += 2; }
      else if (pattern.slice(index, index + 2) === "**") { expression += ".*"; index++; }
      else if (pattern[index] === "*") expression += "[^/]*";
      else if (pattern[index] === "?") expression += "[^/]";
      else expression += pattern[index].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp(expression + "$");
  });
  const rows = [];
  for (const entry of command(repo, ["ls-tree", "-r", "-l", "-z", revision]).split("\0").filter(Boolean)) {
    const split = entry.indexOf("\t"), file = entry.slice(split + 1);
    if (!matchers.some((pattern) => pattern.test(file))) continue;
    if (!safeRelative(file)) throw new Error("Unsafe Git LFS context path");
    const blob = entry.slice(0, split).match(/^100(?:644|755) blob ([0-9a-f]{40}) +([0-9]+)$/);
    if (!blob) throw new Error("Git LFS context must be a regular tracked file");
    if (Number(blob[2]) > 1024) continue;
    const text = command(repo, ["cat-file", "blob", blob[1]]);
    if (!text.startsWith("version https://git-lfs.github.com/spec/v1")) continue;
    rows.push({ path: file, revision, ...pointer(text) });
  }
  return rows;
}

function storageObjectPath(directory, oid) {
  return path.join(directory, "storage", "objects", oid.slice(0, 2), oid.slice(2, 4), oid);
}

function verified(file, object) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== object.size) {
    throw new Error("Git LFS object size or file type mismatch");
  }
  const digest = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  if (digest !== object.oid) throw new Error("Git LFS object SHA256 mismatch");
}

function isVerifiedObject(file, object) {
  try {
    verified(file, object);
    return true;
  } catch {
    return false;
  }
}

function clearCorruptCachedObject(file) {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isFile() || stat.isSymbolicLink()) fs.rmSync(file, { force: true });
  } catch {
    // Nothing to remove.
  }
}

function hydrateBase(workspace, row, source) {
  const target = path.join(workspace, row.path);
  let parent = path.dirname(target);
  while (parent !== workspace) {
    if (!parent.startsWith(workspace + path.sep) || !fs.lstatSync(parent).isDirectory()
      || fs.lstatSync(parent).isSymbolicLink()) throw new Error("Unsafe trusted-base LFS destination");
    parent = path.dirname(parent);
  }
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Unsafe trusted-base LFS file");
  if (stat.size === row.size) {
    try { verified(target, row); return; } catch { /* Require the exact pointer below. */ }
  }
  const current = pointer(fs.readFileSync(target, "utf8"));
  if (current.oid !== row.oid || current.size !== row.size) throw new Error("Trusted-base LFS pointer changed");
  fs.copyFileSync(source, target);
  fs.chmodSync(target, 0o600);
}

function buildFetchConfig({ directory, token, server, repository }) {
  if (!token || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error("Missing trusted LFS repository identity or credential");
  }
  const url = new URL(server);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/"
    || url.search || url.hash) throw new Error("Invalid trusted GitHub server URL");
  const origin = `${url.origin}/${repository}.git`;
  const auth = Buffer.from(`x-access-token:${token}`).toString("base64");
  const configuration = [
    "-c", `lfs.url=${origin}/info/lfs`,
    "-c", `remote.origin.lfsurl=${origin}/info/lfs`,
    "-c", `remote.origin.url=${origin}`,
    "-c", `lfs.storage=${path.join(directory, "storage")}`,
    "-c", "lfs.basictransfersonly=true",
    "-c", "lfs.skipdownloaderrors=false",
    "-c", "lfs.fetchinclude=",
    "-c", "lfs.fetchexclude=",
    "-c", "lfs.activitytimeout=60",
    "-c", "lfs.dialtimeout=30",
    "-c", "lfs.tlstimeout=30",
    "-c", "lfs.transfer.maxretries=4",
    "-c", "lfs.transfer.maxretrydelay=10",
    "-c", "credential.helper=",
    "-c", "core.hooksPath=/dev/null",
    "-c", `http.extraheader=AUTHORIZATION: basic ${auth}`,
  ];
  return { configuration, secrets: [token, auth] };
}

function formatObjectFailure(object, attempts, error, secrets) {
  const reason = redactDiagnostics(error?.message ?? error, secrets);
  return `Git LFS input acquisition failed for ${object.path} (${object.oid.slice(0, 12)}, ${object.size} bytes) after ${attempts} attempt(s): ${reason}`;
}

function fetchObjects({
  repo, directory, objects, token, server, repository,
  env = process.env, gitBin = "git", objectTimeoutMs: timeoutOverride,
  maxAttempts: maxAttemptsOverride,
}) {
  const { configuration, secrets } = buildFetchConfig({ directory, token, server, repository });
  const maxAttempts = resolveBoundedInt(maxAttemptsOverride, DEFAULT_MAX_ATTEMPTS, 1, MAX_ATTEMPTS_LIMIT);
  // Feed only already-admitted pointers to the official LFS client. Never let
  // fetch path matching download extra, uncounted objects from a PR tree.
  for (const object of objects) {
    const input = `version https://git-lfs.github.com/spec/v1\noid sha256:${object.oid}\nsize ${object.size}\n`;
    const cached = storageObjectPath(directory, object.oid);
    const timeout = objectTimeoutMs(object.size, timeoutOverride);
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (attempt > 1) {
        if (isVerifiedObject(cached, object)) { lastError = null; break; }
        clearCorruptCachedObject(cached);
      }
      try {
        const data = command(repo, [...configuration, "lfs", "smudge", "--", object.path], {
          encoding: null, input, env, timeout, gitBin, secrets,
        });
        if (data.length !== object.size || crypto.createHash("sha256").update(data).digest("hex") !== object.oid) {
          throw new Error("Git LFS downloaded content does not match its pointer");
        }
        verified(cached, object);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts) {
          const detail = redactDiagnostics(error?.message ?? error, secrets);
          process.stderr.write(`Retrying Git LFS object ${object.path} (${object.oid.slice(0, 12)}, ${object.size} bytes), attempt ${attempt + 1}/${maxAttempts}: ${detail}\n`);
        }
      }
    }
    if (lastError) throw new Error(formatObjectFailure(object, maxAttempts, lastError, secrets));
  }
}

function isProcessGroupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function terminateProcessGroup(child, killGraceMs) {
  const pid = child.pid;
  const useGroup = process.platform !== "win32" && Number.isInteger(pid) && pid > 0;
  const send = (sig) => {
    if (useGroup) {
      try { process.kill(-pid, sig); return; } catch { /* Fall back to direct child kill. */ }
    }
    try { child.kill(sig); } catch { /* Process already exited. */ }
  };
  send("SIGTERM");
  if (!useGroup) {
    return new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
      const killTimer = setTimeout(() => send("SIGKILL"), killGraceMs);
      killTimer.unref?.();
      child.once("close", () => {
        clearTimeout(killTimer);
        resolve();
      });
    });
  }
  return new Promise((resolve) => {
    const pollMs = Math.min(50, Math.max(10, Math.floor(killGraceMs / 4)));
    const deadline = Date.now() + killGraceMs;
    let hardKillSent = false;
    let hardKillDeadline = 0;
    const check = () => {
      if (!isProcessGroupAlive(pid)) { resolve(); return; }
      const now = Date.now();
      if (!hardKillSent) {
        if (now >= deadline) {
          hardKillSent = true;
          hardKillDeadline = now + 500;
          send("SIGKILL");
        }
      } else if (now >= hardKillDeadline) {
        resolve();
        return;
      }
      setTimeout(check, pollMs);
    };
    setTimeout(check, pollMs);
  });
}

function delay(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("aborted")); return; }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function smudgeObjectAsync({
  repo, configuration, object, env, gitBin, timeout, killGraceMs, secrets, signal,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("aborted")); return; }
    const input = `version https://git-lfs.github.com/spec/v1\noid sha256:${object.oid}\nsize ${object.size}\n`;
    const child = spawn(gitBin, ["--git-dir", repo, ...configuration, "lfs", "smudge", "--", object.path], {
      stdio: ["pipe", "pipe", "pipe"],
      env: gitEnv(env),
      detached: process.platform !== "win32",
    });

    let settled = false;
    let timedOut = false;
    let aborted = false;
    let exceeded = false;
    let bytes = 0;
    let terminationPromise = null;
    const hash = crypto.createHash("sha256");
    const stderrChunks = [];
    let stderrBytes = 0;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const stopChild = () => {
      if (!terminationPromise) terminationPromise = terminateProcessGroup(child, killGraceMs);
    };

    const onAbort = () => {
      aborted = true;
      stopChild();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, timeout);

    child.stdin.on("error", () => {});
    child.stdin.end(input);

    child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > object.size) {
        if (!exceeded) {
          exceeded = true;
          stopChild();
        }
        return;
      }
      hash.update(chunk);
    });

    child.stderr.on("data", (chunk) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const slice = chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.on("error", (error) => {
      fail(new Error(redactDiagnostics(error?.message ?? error, secrets)));
    });

    child.on("close", (code, exitSignal) => {
      cleanup();
      const finish = () => {
        const stderr = redactDiagnostics(Buffer.concat(stderrChunks).toString("utf8"), secrets);
        if (aborted) { fail(new Error("aborted")); return; }
        if (timedOut) {
          const suffix = stderr ? `; ${stderr}` : "";
          fail(new Error(`timed out after ${Math.round(timeout / 1000)}s${suffix}`));
          return;
        }
        if (exceeded) {
          fail(new Error("Git LFS downloaded content does not match its pointer (exceeded expected size)"));
          return;
        }
        if (code !== 0) {
          const parts = [];
          if (exitSignal) parts.push(`signal ${exitSignal}`);
          if (code !== null && code !== undefined) parts.push(`exit ${code}`);
          if (stderr) parts.push(stderr);
          fail(new Error(parts.join("; ") || "unknown git lfs smudge failure"));
          return;
        }
        if (bytes !== object.size || hash.digest("hex") !== object.oid) {
          fail(new Error("Git LFS downloaded content does not match its pointer"));
          return;
        }
        succeed();
      };
      if (terminationPromise) terminationPromise.finally(finish);
      else finish();
    });
  });
}

async function fetchObjectsAsync({
  repo, directory, objects, token, server, repository,
  env = process.env, gitBin = "git", objectTimeoutMs: timeoutOverride,
  concurrency: concurrencyOverride, maxAttempts: maxAttemptsOverride,
  retryDelayMs: retryDelayOverride, killGraceMs: killGraceOverride,
}) {
  const { configuration, secrets } = buildFetchConfig({ directory, token, server, repository });
  const maxAttempts = resolveBoundedInt(maxAttemptsOverride, DEFAULT_MAX_ATTEMPTS, 1, MAX_ATTEMPTS_LIMIT);
  const concurrency = Math.min(
    objects.length,
    resolveBoundedInt(concurrencyOverride ?? env.LFS_CONCURRENCY, DEFAULT_CONCURRENCY, 1, MAX_CONCURRENCY),
  );
  const retryDelayMs = Number.isFinite(retryDelayOverride) && retryDelayOverride >= 0
    ? retryDelayOverride : DEFAULT_RETRY_DELAY_MS;
  const killGraceMs = Number.isFinite(killGraceOverride) && killGraceOverride > 0
    ? killGraceOverride : DEFAULT_KILL_GRACE_MS;

  // Schedule larger objects first (LPT) so slow uncached downloads overlap maximally.
  const queue = [...objects].sort((left, right) => right.size - left.size);
  const controller = new AbortController();
  let nextIndex = 0;
  let fatalError = null;

  async function fetchOne(object) {
    const cached = storageObjectPath(directory, object.oid);
    const timeout = objectTimeoutMs(object.size, timeoutOverride);
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (controller.signal.aborted) return;
      if (attempt > 1) {
        if (isVerifiedObject(cached, object)) return;
        clearCorruptCachedObject(cached);
        try {
          await delay(retryDelayMs * (attempt - 1), controller.signal);
        } catch {
          return;
        }
      }
      try {
        await smudgeObjectAsync({
          repo, configuration, object, env, gitBin, timeout, killGraceMs, secrets,
          signal: controller.signal,
        });
        verified(cached, object);
        return;
      } catch (error) {
        if (controller.signal.aborted) return;
        lastError = error;
        if (attempt < maxAttempts) {
          const detail = redactDiagnostics(error?.message ?? error, secrets);
          process.stderr.write(`Retrying Git LFS object ${object.path} (${object.oid.slice(0, 12)}, ${object.size} bytes), attempt ${attempt + 1}/${maxAttempts}: ${detail}\n`);
        }
      }
    }
    if (!fatalError) {
      fatalError = new Error(formatObjectFailure(object, maxAttempts, lastError, secrets));
      controller.abort();
    }
  }

  async function worker() {
    while (!controller.signal.aborted) {
      const index = nextIndex++;
      if (index >= queue.length) return;
      await fetchOne(queue[index]);
    }
  }

  // Feed only already-admitted pointers to the official LFS client. Never let
  // fetch path matching download extra, uncounted objects from a PR tree.
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (fatalError) throw fatalError;
}

function planLfs(options) {
  const { repo, workspace, directory, base, head } = options;
  const from = options.from || base;
  const patterns = includePatterns(options.include);
  const baseRows = collect(repo, base, patterns), headRows = collect(repo, head, patterns);
  const fromRows = from === base ? baseRows : from === head ? headRows : collect(repo, from, patterns);
  const objects = new Map();
  let totalBytes = 0;
  for (const row of [...baseRows, ...fromRows, ...headRows]) {
    if (row.size < 1 || row.size > MAX_OBJECT_BYTES) throw new Error("Git LFS context object exceeds 64 MiB");
    if (objects.has(row.oid)) {
      if (objects.get(row.oid).size !== row.size) throw new Error("Conflicting Git LFS object sizes");
    } else {
      objects.set(row.oid, row);
      totalBytes += row.size;
    }
  }
  if (objects.size > MAX_OBJECTS || totalBytes > MAX_TOTAL_BYTES) {
    throw new Error("Git LFS context exceeds its object count or 512 MiB total bound");
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return { workspace, directory, base, from, head, patterns, baseRows, fromRows, headRows, objects, totalBytes };
}

function finalizeLfs({ workspace, directory, base, from, head, baseRows, fromRows, headRows, objects }) {
  const files = new Map();
  for (const object of objects.values()) {
    const file = storageObjectPath(directory, object.oid);
    verified(file, object);
    files.set(object.oid, file);
  }
  // Verify the complete batch before replacing any trusted-base pointer.
  for (const row of baseRows) hydrateBase(path.resolve(workspace), row, files.get(row.oid));
  const rows = (entries) => entries.map((row) => ({ ...row, file: files.get(row.oid) }));
  const manifest = path.join(directory, "manifest.json");
  writeJson(manifest, {
    version: 1, base_sha: base, from_sha: from, head_sha: head,
    base: rows(baseRows), from: rows(fromRows), head: rows(headRows),
  });
  return manifest;
}

export function prepareLfs(options) {
  const plan = planLfs(options);
  const fetcher = options.fetcher || fetchObjects;
  if (plan.objects.size) fetcher({ ...options, patterns: plan.patterns, objects: [...plan.objects.values()] });
  return finalizeLfs(plan);
}

export async function prepareLfsAsync(options) {
  const startedAt = Date.now();
  const plan = planLfs(options);
  const fetcher = options.fetcher || fetchObjectsAsync;
  if (plan.objects.size) await fetcher({ ...options, patterns: plan.patterns, objects: [...plan.objects.values()] });
  const manifest = finalizeLfs(plan);
  if (plan.objects.size && options.logSummary) {
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    const mib = (plan.totalBytes / (1024 * 1024)).toFixed(1);
    process.stderr.write(`Prepared ${plan.objects.size} Git LFS object(s) (${mib} MiB) in ${seconds}s\n`);
  }
  return manifest;
}

async function main() {
  const manifest = await prepareLfsAsync({
    repo: process.env.PR_DIFF_REPOSITORY,
    workspace: process.env.GITHUB_WORKSPACE,
    directory: process.env.LFS_CONTEXT_DIR,
    base: process.env.PR_BASE_SHA,
    head: process.env.PR_HEAD_SHA,
    from: process.env.REVIEW_FROM_SHA,
    include: process.env.LFS_CONTEXT_PATHS,
    token: process.env.FETCH_TOKEN,
    server: process.env.GITHUB_SERVER_URL,
    repository: process.env.GITHUB_REPOSITORY,
    logSummary: true,
  });
  appendOutput("manifest", manifest);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    const token = process.env.FETCH_TOKEN || "";
    const auth = token ? Buffer.from(`x-access-token:${token}`).toString("base64") : "";
    const message = redactDiagnostics(error?.message ?? error, [token, auth], 300) || "Git LFS input acquisition failed";
    appendOutput("failure_reason", message);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
