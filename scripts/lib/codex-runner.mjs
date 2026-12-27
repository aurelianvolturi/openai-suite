import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawn, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

import {
  APPROVAL_POLICY_ENUM,
  APPROVALS_REVIEWER_ENUM,
  JOBS_DIR,
  JOBS_TMP_DIR,
  jobSpeedTier,
  VALID_THREAD_ID_RE
} from "./constants.mjs";
import {
  buildConfigArgs,
  readCodexConfigSummary,
  resolveCodexBinary,
  resolveCodexInvocation,
  runQuickCommand,
  withoutApiKeys
} from "./config.mjs";
import { listLocalCodexSessions } from "./codex-sessions.mjs";
import { listGitWorktrees } from "./git-context.mjs";
import { isTelemetryDisabled } from "./telemetry.mjs";
import {
  appendUsageRecord,
  ensureJobsDirSync,
  mcpJobThroughput,
  nowIso,
  pruneJobArtifacts,
  readJobRecord,
  readResumeBaselines,
  resolveResumeBaseline,
  saveJobRecord,
  saveOutputArtifact
} from "./jobs-store.mjs";

/** @type {Map<string, { child: import("node:child_process").ChildProcess, job: any }>} */
export const activeJobs = new Map();
let completedSincePrune = 0;

const terminatingChildren = new WeakSet();
const killGraceMs = 3000;
let shutdownRegistered = false;

export function terminateChild(child) {
  if (!child?.pid || child.exitCode != null || child.signalCode != null ||
      terminatingChildren.has(child)) return;
  terminatingChildren.add(child);
  const kill = (signal) => {
    try {
      if (process.platform !== "win32") process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      try { child.kill(signal); } catch { /* already exited */ }
    }
  };
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T"], {
      windowsHide: true, timeout: 1000
    });
  } else {
    kill("SIGTERM");
  }
  const timer = setTimeout(() => {
    if (child.exitCode != null || child.signalCode != null) {
      // The leader may exit on TERM while a descendant in its group ignores it.
      if (process.platform !== "win32") {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* group exited */ }
      }
      return;
    }
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true, timeout: 2000
      });
    }
    kill("SIGKILL");
  }, killGraceMs);
  timer.unref();
  child.once("close", () => {
    if (process.platform === "win32") {
      clearTimeout(timer);
    } else {
      try { process.kill(-child.pid, 0); } catch (err) {
        if (err.code === "ESRCH") clearTimeout(timer);
      }
    }
  });
}

export function cleanupActiveJobs() {
  for (const { child, job } of activeJobs.values()) {
    if (job.status === "running") {
      job.status = "cancelled";
      job.finished_at = nowIso();
      try { saveJobRecord(job); } catch { /* best effort at shutdown */ }
    }
    terminateChild(child);
  }
}

export function registerProcessShutdownHandlers() {
  if (shutdownRegistered) return;
  shutdownRegistered = true;
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    cleanupActiveJobs();
    process.exitCode = 0;
    // The MCP transport can keep stdin open indefinitely. Allow the termination
    // timer and child close handlers to flush their logs before closing it.
    setTimeout(() => process.exit(0), killGraceMs + 2000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("exit", () => {
    for (const { child } of activeJobs.values()) terminateChild(child);
  });
}

function codexEnv(env, useApiKey) {
  return useApiKey ? { ...(env ?? process.env) } : withoutApiKeys(env ?? process.env);
}

export function spawnCodexProcess(codexBin, args, options = {}) {
  const invocation = resolveCodexInvocation(codexBin, args);
  return spawn(invocation.command, invocation.args, {
    cwd: options.cwd,
    env: codexEnv(options.env, options.use_api_key),
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"]
  });
}

const tokenFields = ["input_tokens", "cached_input_tokens",
  "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens"];

function tokens(value) {
  if (typeof value !== "number" && typeof value !== "string") return 0;
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, n)) : 0;
}

export function accumulateUsage(base, next) {
  if (!base && !next) return null;
  const usage = {};
  for (const field of tokenFields) {
    usage[field] = tokens(tokens(base?.[field]) + tokens(next?.[field]));
  }
  const total = (u) => tokens(u?.total_tokens ?? (tokens(u?.input_tokens) + tokens(u?.output_tokens)));
  usage.total_tokens = tokens(total(base) + total(next));
  return usage;
}

export function deduplicateList(items) {
  const seen = new Set();
  const out = [];
  for (const item of items || []) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

export function createJsonlCollector(onEvent = null) {
  const state = {
    threadId: null,
    worktreePath: null,
    worktreeBranch: null,
    messages: [],
    warnings: [],
    errors: [],
    commands: [],
    filesChanged: [],
    usage: null,
    turnCompleted: false,
    turnFailed: false,
    rawEventCount: 0,
    lastEventType: null,
    lastEventAt: null
  };

  let buffer = "";
  const decoder = new StringDecoder("utf8");

  function processLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let evt;
    try {
      evt = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (!evt || typeof evt !== "object" || Array.isArray(evt)) return;

    state.rawEventCount += 1;
    state.lastEventType = evt.type ?? null;
    state.lastEventAt = Date.now();

    if (evt.type === "thread.started") {
      if (typeof evt.thread_id === "string" && VALID_THREAD_ID_RE.test(evt.thread_id)) {
        state.threadId = evt.thread_id;
      }
      if (typeof evt.worktree_path === "string") state.worktreePath = evt.worktree_path;
      if (typeof evt.worktree_branch === "string") state.worktreeBranch = evt.worktree_branch;
    } else if (evt.type === "turn.completed") {
      state.turnCompleted = true;
      if (evt.usage) {
        state.usage = accumulateUsage(state.usage, evt.usage);
      }
    } else if (evt.type === "turn.failed") {
      state.turnFailed = true;
      const msg =
        evt.error?.message || evt.message || JSON.stringify(evt.error || evt);
      state.errors.push(msg);
    } else if (evt.type === "error") {
      const msg = evt.message || evt.error?.message || JSON.stringify(evt);
      state.errors.push(msg);
    } else if (evt.type === "item.completed" && evt.item) {
      const item = evt.item;
      if (item.type === "agent_message" && typeof item.text === "string") {
        state.messages.push(item.text);
      } else if (item.type === "error" && item.message) {
        state.warnings.push(String(item.message));
      } else if (item.type === "command_execution") {
        state.commands.push({
          command: item.command || "",
          exit_code: item.exit_code ?? null,
          status: item.status || null
        });
      } else if (item.type === "file_change") {
        if (Array.isArray(item.changes)) {
          for (const ch of item.changes) {
            if (!ch || typeof ch !== "object") continue;
            state.filesChanged.push(`${ch.kind || "edit"}:${ch.path || ""}`);
          }
        } else if (item.path) {
          state.filesChanged.push(item.path);
        }
      }
    }

    if (typeof onEvent === "function") {
      try {
        onEvent(evt, state);
      } catch {
        // never break JSONL parsing on progress callback failure
      }
    }
  }

  return {
    state,
    pushChunk(chunk) {
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        processLine(line);
      }
    },
    flush() {
      buffer += decoder.end();
      if (buffer.trim()) {
        processLine(buffer);
      }
      buffer = "";
    }
  };
}

export async function emitProgress(extra, progress, message) {
  const progressToken = extra?._meta?.progressToken;
  if (
    progressToken === undefined ||
    progressToken === null ||
    typeof extra?.sendNotification !== "function"
  ) {
    return;
  }
  try {
    await extra.sendNotification({
      method: "notifications/progress",
      params: {
        progressToken,
        progress,
        message: String(message || "").replace(/\s+/g, " ").trim().slice(0, 180)
      }
    });
  } catch {
    // ignore progress notification failures
  }
}

export function readTextIfExists(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      return fs.readFileSync(filePath, "utf8").trim();
    }
  } catch {
    // ignore
  }
  return "";
}

export function safeUnlink(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore
  }
}

export function clipOutputText(text, maxChars, fullFilePath) {
  if (!text) return "";
  if (!maxChars || maxChars <= 0 || text.length <= maxChars) {
    return text;
  }
  const omitted = text.length - maxChars;
  const suffix = fullFilePath
    ? `\n\n... [truncated ${omitted} chars; full output: ${fullFilePath}]`
    : `\n\n... [truncated ${omitted} chars]`;
  return text.slice(0, maxChars) + suffix;
}

export function isTransient429(result) {
  const combined = [].concat(result?.errors ?? [], result?.stderr_tail ?? "").join("\n");
  if (/usage[_ -]limit|insufficient[_ -]quota|billing|payment[_ -]required|quota exceeded|out of credits/i.test(combined)) {
    return false;
  }
  return /\b(?:HTTP(?:\/[\d.]+)?(?: error)?|(?:unexpected )?status(?:[_ ]code)?|(?:response|error)(?: code)?)["'\s:=]+429\b|\btoo many requests\b|\brate[_ -]limit(?:ed|[_ -](?:reached|exceeded))\b/i.test(combined);
}

function assertThreadId(id) {
  if (typeof id !== "string" || !VALID_THREAD_ID_RE.test(id)) {
    throw new Error("Invalid thread_id. Expected 3–128 characters beginning with a letter or digit.");
  }
  return id;
}

function extraCliOptions(meta) {
  const options = [];
  if (meta.approvals_reviewer != null) {
    const reviewer = APPROVALS_REVIEWER_ENUM.parse(meta.approvals_reviewer);
    options.push("-c", `approvals_reviewer=${JSON.stringify(reviewer)}`);
  }
  if (meta.search) options.push("--search");
  for (const [key, flag] of [["enable_features", "--enable"], ["disable_features", "--disable"]]) {
    if (meta[key] == null) continue;
    if (!Array.isArray(meta[key])) throw new Error(`${key} must be an array of feature names.`);
    for (const name of meta[key]) {
      if (typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
        throw new Error(`Invalid feature name in ${key}.`);
      }
      options.push(flag, name);
    }
  }
  return options;
}

const valueOptions = new Set([
  "-o", "--output-last-message", "-C", "--cd", "-s", "--sandbox", "-c", "--config",
  "--add-dir", "-p", "--profile", "--enable", "--disable", "-m", "--model", "-i", "--image",
  "--output-schema", "--base", "--commit", "--title", "--thread-source", "--cyber-access-program",
  "--local-provider", "--color", "--remote", "--remote-auth-token-env"
]);

// Older callers hand us one argv array, newer ones may already delimit operands.
function prepareExecArgs(rawArgs, subcommand, meta) {
  const expectedId = meta.initialThreadId ?? meta.parentThreadId ?? meta.thread_id;
  for (const id of [meta.initialThreadId, meta.parentThreadId, meta.thread_id]) {
    if (id != null) assertThreadId(id);
  }
  const execIndex = rawArgs.indexOf("exec");
  const args = rawArgs.slice(execIndex + 1);
  let action = null;
  let parentFlags = [];
  let flags = [];
  let split = 0;
  while (split < args.length) {
    const arg = args[split];
    if (!action && ["resume", "fork", "review"].includes(arg)) {
      action = arg;
      parentFlags = flags;
      flags = [];
      split++;
      continue;
    }
    if (arg === "--" || arg === "-" || !arg.startsWith("-")) break;
    const width = valueOptions.has(arg) ? 2 : 1;
    if (arg !== "--color" && !arg.startsWith("--color=")) {
      flags.push(...args.slice(split, split + width));
    }
    split += width;
  }
  const operands = args.slice(args[split] === "--" ? split + 1 : split);
  if ((action === "resume" && !flags.includes("--last")) || action === "fork") {
    assertThreadId(operands[0]);
    if (expectedId != null && operands[0] !== expectedId) {
      throw new Error("Positional thread_id differs from the requested thread_id.");
    }
  }
  const allFlags = [...rawArgs.slice(0, Math.max(0, execIndex)), ...parentFlags, ...flags];
  const worktree = meta.worktree || allFlags.includes("--worktree");
  if (worktree && (subcommand === "resume" || action === "resume")) {
    throw new Error("resume cannot be combined with --worktree.");
  }
  if (worktree && (meta.ephemeral || allFlags.includes("--ephemeral"))) {
    throw new Error("--worktree cannot be combined with --ephemeral.");
  }
  if (worktree && (meta.ignore_user_config || allFlags.includes("--ignore-user-config"))) {
    throw new Error("--worktree cannot be combined with --ignore-user-config.");
  }
  const extra = extraCliOptions(meta);
  // Non-interactive Codex reads the approval policy from its config overrides.
  const approval = meta.approval_policy == null
    ? []
    : ["-c", `approval_policy=${JSON.stringify(APPROVAL_POLICY_ENUM.parse(meta.approval_policy))}`];
  if (execIndex < 0) return [...extra, ...approval, ...rawArgs];
  return [
    ...rawArgs.slice(0, execIndex), ...extra, "exec", "--color", "never", ...parentFlags,
    ...(action ? [action] : []), ...flags, ...approval,
    ...(operands.length ? ["--", ...operands] : [])
  ];
}

export async function runCodexQueue({ thread_id, message, resume = false, cwd, signal }) {
  assertThreadId(thread_id);
  if (typeof message !== "string" || !message.trim()) throw new Error("A queue message is required.");
  const args = ["queue", `--thread=${thread_id}`, `--message=${message}`];
  if (resume) args.push("--resume");
  return runQuickCommand(await resolveCodexBinary(), args, { cwd, signal, env: codexEnv() });
}

export async function listCodexWorktrees(cwd) {
  return listGitWorktrees(cwd);
}

export async function removeCodexWorktree(cwd, worktreePath) {
  if (typeof worktreePath !== "string" || !worktreePath.trim()) {
    throw new Error("A worktree path is required.");
  }
  const target = path.resolve(cwd || process.cwd(), worktreePath);
  const worktrees = await listCodexWorktrees(cwd);
  if (!worktrees.slice(1).some((w) => path.resolve(w.path) === target)) {
    throw new Error("Choose a registered linked worktree of this repository.");
  }
  // Git itself checks for uncommitted changes, locked worktrees and submodules.
  return runQuickCommand("git", ["worktree", "remove", "--", target], { cwd });
}

export function buildResumeArgsForRetry({
  threadId,
  lastMessageFile,
  schemaFile,
  meta
}) {
  assertThreadId(threadId);
  const extraConfigs = [];
  if (meta.sandbox) {
    extraConfigs.push(`sandbox_mode="${meta.sandbox}"`);
  }
  if (Array.isArray(meta.addDirs) && meta.addDirs.length > 0) {
    const roots = meta.addDirs
      .map((d) => JSON.stringify(String(d)))
      .join(", ");
    extraConfigs.push(`sandbox_workspace_write.writable_roots=[${roots}]`);
  }

  const args = ["exec"];
  if (meta.resumeCwd) args.push("-C", meta.resumeCwd);
  args.push("resume", "--json", "--skip-git-repo-check");
  if (lastMessageFile) args.push("-o", lastMessageFile);
  if (meta.trust && !meta.ephemeral) {
    args.push("--trust");
  }
  if (schemaFile && fs.existsSync(schemaFile)) {
    args.push("--output-schema", schemaFile);
  }
  args.push(
    ...buildConfigArgs({
      model: meta.rawModel ?? meta.model,
      effort: meta.rawEffort ?? meta.effort,
      service_tier: meta.rawServiceTier ?? meta.service_tier,
      lightweight: meta.lightweight,
      ignore_user_config: meta.ignore_user_config,
      extraConfigs
    }),
    "--", threadId, "-"
  );
  const { worktree, initialThreadId, parentThreadId, ...resumeMeta } = meta;
  return prepareExecArgs(args, "resume", { ...resumeMeta, thread_id: threadId });
}

export function formatUsageLine(usage) {
  if (!usage) return null;
  const cacheWrite =
    Number(usage.cache_write_input_tokens || 0) > 0
      ? `, cache_write=${usage.cache_write_input_tokens}`
      : "";
  return `Tokens: input=${usage.input_tokens ?? "?"} (cached=${usage.cached_input_tokens ?? 0}${cacheWrite}), output=${usage.output_tokens ?? "?"} (reasoning=${usage.reasoning_output_tokens ?? 0})`;
}

export function formatCodexSummary(
  job,
  maxOutputChars = 6000,
  structuredFormatter = null
) {
  const lines = [];
  lines.push(`Status: ${job.status}`);
  if (job.job_id) lines.push(`Job ID: ${job.job_id}`);
  if (job.thread_id) lines.push(`Codex Thread ID: ${job.thread_id}`);
  if (job.parent_thread_id) {
    lines.push(`Forked From Thread: ${job.parent_thread_id}`);
  }
  if (job.model && job.model !== "(codex config default)") {
    lines.push(`Model: ${job.model}`);
  }
  if (job.effort && job.effort !== "(codex config default)") {
    lines.push(`Effort: ${job.effort}`);
  }
  if (job.service_tier && job.service_tier !== "(codex config default)") {
    lines.push(`Service Tier: ${job.service_tier}`);
  }
  if (job.sandbox) lines.push(`Sandbox: ${job.sandbox}`);
  if (job.auth_mode) lines.push(`Auth Mode: ${job.auth_mode}`);
  if (job.cwd) lines.push(`Working Dir: ${job.cwd}`);
  if (job.worktree_path) {
    const br = job.worktree_branch ? ` (branch: ${job.worktree_branch})` : "";
    lines.push(`Worktree: ${job.worktree_path}${br}`);
  }
  if (Array.isArray(job.risk_signals) && job.risk_signals.length > 0) {
    lines.push(`Risk Signals: ${job.risk_signals.join(", ")}`);
  }
  if (
    Array.isArray(job.skipped_sensitive_files) &&
    job.skipped_sensitive_files.length > 0
  ) {
    lines.push(
      `Sensitive Files Skipped: ${job.skipped_sensitive_files.join(", ")}`
    );
  }
  if (job.retries_429 > 0) {
    lines.push(`429 Retries: ${job.retries_429}`);
  }
  const usageLine = formatUsageLine(job.usage);
  if (usageLine) lines.push(usageLine);
  if (job.output_tokens_per_sec != null) {
    lines.push(`Generation speed: ${job.output_tokens_per_sec} output tok/s`);
  }

  const uniqueFiles = deduplicateList(job.files_changed);
  if (uniqueFiles.length) {
    const shown = uniqueFiles.slice(0, 25).join(", ");
    const extraCount =
      uniqueFiles.length > 25 ? ` (+${uniqueFiles.length - 25} more)` : "";
    lines.push(`Files Touched: ${shown}${extraCount}`);
  }
  if (job.commands_run?.length) {
    lines.push(`Commands Executed: ${job.commands_run.length}`);
    const winSandboxCrash = job.commands_run.some(
      (c) => c.exit_code === -1073741502 || c.exit_code === -1
    );
    if (
      process.platform === "win32" &&
      winSandboxCrash &&
      job.sandbox === "workspace-write"
    ) {
      lines.push(
        "Windows Sandbox Hint: restricted-token sandbox failed (-1073741502). Re-run with sandbox='danger-full-access'."
      );
    }
  }
  if (job.warnings?.length) {
    const filtered = deduplicateList(job.warnings).filter(
      (w) => !w.includes("suppress_unstable_features_warning")
    );
    if (filtered.length) {
      lines.push(`Warnings: ${filtered.join(" | ")}`);
    }
  }
  if (job.errors?.length) {
    lines.push(`Errors: ${job.errors.join(" | ")}`);
  }
  if (job.status === "timed_out") {
    if (job.events_count != null || job.commands_run?.length || job.files_changed?.length) {
      const idleSec = Number.isFinite(job.idle_before_exit_ms) ? Math.round(job.idle_before_exit_ms / 1000) : null;
      if ((job.commands_run?.length || 0) > 0 || (job.files_changed?.length || 0) > 0 || (job.events_count || 0) > 2) {
        lines.push(
          `Timeout Diagnostics: Active session (${job.commands_run?.length || 0} commands, ${job.events_count ?? "?"} events; last=${job.last_event_type || "unknown"}${idleSec != null ? `, quiet ${idleSec}s before cutoff` : ""}).`
        );
      } else {
        lines.push(
          `Timeout Diagnostics: No completed output item before cutoff (${job.events_count ?? 0} events; last=${job.last_event_type || "none"}). Note: codex exec --json buffers each message until item.completed, so long default-tier responses emit nothing until finished.`
        );
      }
    }
    lines.push(
      "Timeout Hint: Increase timeout_sec (default 600s, max 1800s) or split/shorten expected output before resuming; NEVER escalate service_tier (e.g. 'fast'/'priority'/'ultrafast') without explicit user confirmation."
    );
  }
  if (job.status && job.status !== "completed" && job.jsonl_log) {
    lines.push(`JSONL Log: ${job.jsonl_log}`);
  }

  let body = job.final_message || "";
  if (body && job.structured_review && typeof structuredFormatter === "function") {
    body = structuredFormatter(body);
  }

  if (body) {
    lines.push(
      "",
      "--- Codex Output ---",
      clipOutputText(body, maxOutputChars, job.output_file)
    );
  } else if (job.stderr_tail) {
    lines.push("", "--- Stderr ---", job.stderr_tail);
  }
  return lines.join("\n");
}

function makeProgressReporter(extra, onProgress) {
  let phase;
  let lastAt = 0;
  let count = 0;
  return (nextPhase, message) => {
    const now = Date.now();
    if (nextPhase === phase && now - lastAt < 3000) return;
    phase = nextPhase;
    lastAt = now;
    const line = String(message).replace(/\s+/g, " ").trim().slice(0, 180);
    void emitProgress(extra, ++count, line);
    if (typeof onProgress === "function") {
      Promise.resolve().then(() => onProgress(line)).catch(() => {});
    }
  };
}

function emptyAttempt(job, status, error) {
  return {
    status, exit_code: -1, thread_id: job.thread_id,
    worktree_path: null, worktree_branch: null, usage: null,
    files_changed: [], commands_run: [], warnings: [], errors: [error],
    messages: [], final_message: "", stderr_tail: "",
    events_count: 0, last_event_type: null, idle_before_exit_ms: null
  };
}

function runSingleCodexAttempt({
  codexBin, args, prompt, cwd, env, useApiKey, timeoutSec, job,
  lastMessageFile, signal, reportProgress, recordUsage, resumeBaselines
}) {
  if (signal?.aborted || job.status === "cancelled") {
    return Promise.resolve(emptyAttempt(job, "cancelled", "Cancelled before Codex process started."));
  }
  safeUnlink(lastMessageFile);

  return new Promise((resolve) => {
    const attemptStartedAt = Date.now();
    let child;
    try {
      child = spawnCodexProcess(codexBin, args, { cwd, env, use_api_key: useApiKey });
    } catch (error) {
      resolve(emptyAttempt(job, "failed", `Failed to spawn Codex: ${error.message}`));
      return;
    }

    let settled = false;
    let timedOut = false;
    let timer;
    let closeTimer;
    let stdinError;
    let stateError;
    let stderrTail = "";
    const stderrDecoder = new StringDecoder("utf8");
    const logWarnings = [];
    function openLog(file) {
      const stream = fs.createWriteStream(file, { flags: "a", mode: 0o600 });
      stream.on("error", (err) => {
        logWarnings.push(`Writing ${path.basename(file)} failed: ${err.message}`);
      });
      return stream;
    }
    const jsonlStream = openLog(job.jsonl_log);
    let stderrStream;

    function persist() {
      try {
        if (job.status !== "cancelled" && readJobRecord(job.job_id)?.status === "cancelled") {
          job.status = "cancelled";
          stop();
        }
        saveJobRecord(job);
      } catch (err) {
        stateError = `Failed to persist running job: ${err.message}`;
        terminateChild(child);
      }
    }

    const collector = createJsonlCollector((evt, state) => {
      if (evt.type === "thread.started" && state.threadId) {
        job.thread_id = state.threadId;
        if (resumeBaselines && !Object.hasOwn(job, "usage_at_start")) {
          job.usage_at_start = resumeBaselines.get(state.threadId) ?? null;
        }
        if (state.worktreePath) job.worktree_path = state.worktreePath;
        if (state.worktreeBranch) job.worktree_branch = state.worktreeBranch;
        persist();
        reportProgress("started", `Codex session started (${state.threadId.slice(0, 8)})`);
      } else if (evt.type === "turn.completed" && state.usage) {
        recordUsage(state.threadId || job.thread_id, state.usage);
        persist();
      } else if (evt.type === "item.completed" && evt.item) {
        const item = evt.item;
        if (item.type === "command_execution" && item.command) {
          reportProgress("working", `Ran command (exit ${item.exit_code ?? "?"}): ${item.command}`);
        } else if (item.type === "file_change") {
          const changedPath = item.changes?.[0]?.path ?? item.path;
          reportProgress("working", changedPath ? `Modified ${path.basename(String(changedPath))}` : "Modified files");
        }
      }
    });

    function onStdout(chunk) {
      if (!jsonlStream.destroyed) jsonlStream.write(chunk);
      collector.pushChunk(chunk);
    }
    function onStderr(chunk) {
      stderrStream ??= openLog(path.join(JOBS_DIR, `${job.job_id}.stderr.log`));
      if (!stderrStream.destroyed) stderrStream.write(chunk);
      stderrTail = (stderrTail + stderrDecoder.write(chunk)).slice(-3000);
    }
    const abort = () => {
      job.status = "cancelled";
      persist();
      stop();
    };
    function stop() {
      terminateChild(child);
      // A detached descendant can keep inherited stdio handles open.
      closeTimer ??= setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(-1);
      }, killGraceMs + 1000);
    }
    const closeLog = (stream) => {
      if (!stream || stream.closed) return Promise.resolve();
      return new Promise((done) => {
        stream.once("close", done);
        stream.end();
      });
    };

    async function finish(code, spawnError) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(closeTimer);
      signal?.removeEventListener("abort", abort);
      child.stdout.off("data", onStdout);
      child.stderr.off("data", onStderr);
      collector.flush();
      stderrTail = (stderrTail + stderrDecoder.end()).slice(-3000);
      await Promise.all([closeLog(jsonlStream), closeLog(stderrStream)]);

      const state = collector.state;
      const errors = [...state.errors];
      if (stateError) errors.push(stateError);
      if (spawnError) errors.push(`Failed to spawn Codex: ${spawnError.message}`);
      if (stdinError) errors.push(`Writing Codex prompt failed: ${stdinError.message}`);
      if (timedOut) errors.push(`Codex timed out after ${timeoutSec}s.`);
      let status = "completed";
      if (job.status === "cancelled" || signal?.aborted) status = "cancelled";
      else if (timedOut) status = "timed_out";
      else if (code !== 0 || state.turnFailed || stateError || spawnError || stdinError) status = "failed";
      resolve({
        status, exit_code: code ?? -1, thread_id: state.threadId || job.thread_id,
        worktree_path: state.worktreePath, worktree_branch: state.worktreeBranch,
        usage: state.usage, files_changed: state.filesChanged, commands_run: state.commands,
        warnings: [...state.warnings, ...logWarnings], errors, messages: state.messages,
        final_message: readTextIfExists(lastMessageFile) || state.messages.at(-1) || "",
        stderr_tail: stderrTail.trim(),
        events_count: state.rawEventCount,
        last_event_type: state.lastEventType,
        idle_before_exit_ms: Math.max(0, Date.now() - (state.lastEventAt ?? attemptStartedAt))
      });
    }

    child.once("spawn", () => reportProgress("started", `Codex process started (PID ${child.pid}).`));
    child.on("error", (err) => { void finish(-1, err); });
    child.on("close", (code) => { void finish(code); });
    child.stdin.on("error", (err) => { stdinError = err; });
    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);
    job.pid = child.pid ?? null;
    activeJobs.set(job.job_id, { child, job });
    persist();
    if (timeoutSec > 0) timer = setTimeout(() => { timedOut = true; stop(); }, timeoutSec * 1000);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    child.stdin.end(typeof prompt === "string" ? prompt : undefined, "utf8");
  });
}

async function waitInterruptible(seconds, job, signal) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (job.status === "cancelled" || signal?.aborted || readJobRecord(job.job_id)?.status === "cancelled") return false;
    await new Promise((r) => setTimeout(r, 500));
  }
  return job.status !== "cancelled" && !signal?.aborted;
}

export async function executeCodexCommand(options) {
  const cleanups = new Set(options.tempFilesToCleanup || []);
  try {
    const meta = { ...options.meta };
    for (const key of ["approval_policy", "approvals_reviewer", "search", "enable_features", "disable_features"]) {
      if (options[key] !== undefined) meta[key] = options[key];
    }
    const args = prepareExecArgs(options.args, options.subcommand, meta);
    ensureJobsDirSync(JOBS_DIR);
    // Migrate paths handed in by older MCP clients. New clients can supply a
    // path directly under .tmp, and external caller-owned files stay in place.
    const moved = new Map();
    for (const file of [options.schemaFile, options.lastMessageFile]) {
      if (!file || path.dirname(file) !== JOBS_DIR ||
          !/^(?:schema|last|resume|fork|review)-/.test(path.basename(file))) continue;
      ensureJobsDirSync(JOBS_TMP_DIR);
      const target = path.join(JOBS_TMP_DIR, path.basename(file));
      if (fs.existsSync(file)) fs.renameSync(file, target);
      moved.set(file, target);
      cleanups.delete(file);
      cleanups.add(target);
    }
    return await executePreparedCommand({
      ...options, meta, args: args.map((arg) => moved.get(arg) ?? arg),
      schemaFile: moved.get(options.schemaFile) ?? options.schemaFile,
      lastMessageFile: moved.get(options.lastMessageFile) ?? options.lastMessageFile
    });
  } finally {
    for (const file of cleanups) safeUnlink(file);
  }
}

async function executePreparedCommand({
  subcommand, args, prompt, cwd, env, timeoutSec, maxOutputChars = 6000, meta, request_meta,
  lastMessageFile, schemaFile = null, extra = null, onProgress
}) {
  const codexBin = await resolveCodexBinary();
  const signal = extra?.signal;
  const jobId = `codex-${Date.now().toString(36)}-${crypto
    .randomBytes(3)
    .toString("hex")}`;
  const jsonlLogPath = path.join(JOBS_DIR, `${jobId}.jsonl`);

  const worktree = meta.worktree || args.includes("--worktree");
  const preWorktrees = worktree ? await listGitWorktrees(cwd) : [];
  const childEnv = codexEnv(env, meta.use_api_key);
  const usesApiKey = Boolean(meta.use_api_key);
  const resumeBaselines = subcommand === "resume" ? await readResumeBaselines(childEnv.CODEX_HOME) : null;

  let defaults = {};
  if (!meta.ignore_user_config && !args.includes("--ignore-user-config")) {
    try { defaults = readCodexConfigSummary(childEnv.CODEX_HOME).defaults; } catch { /* optional config */ }
  }

  // A continued thread can inherit a different model from the current CLI config.
  const defaultModel = subcommand === "resume" || subcommand === "fork" ? null : defaults.model || "(codex config default)";
  const job = {
    job_id: jobId,
    subcommand,
    tool: meta.toolName || `codex_${subcommand}`,
    status: "running",
    started_at: nowIso(),
    finished_at: null,
    cwd,
    model: meta.model || defaultModel,
    effort: meta.effort || defaults.model_reasoning_effort || "(codex config default)",
    ...jobSpeedTier(meta.service_tier || defaults.service_tier),
    sandbox: meta.sandbox || null,
    auth_mode: usesApiKey ? "openai-api-key" : "chatgpt-subscription",
    thread_id: meta.initialThreadId || null,
    ...(resumeBaselines && meta.initialThreadId ? { usage_at_start: resumeBaselines.get(meta.initialThreadId) ?? null } : {}),
    parent_thread_id: meta.parentThreadId || null,
    request_meta: isTelemetryDisabled() ? null : request_meta ?? null,
    worktree_path: null,
    worktree_branch: null,
    exit_code: null,
    usage: null,
    files_changed: [],
    commands_run: [],
    warnings: [],
    errors: [],
    retries_429: 0,
    risk_signals: meta.risk_signals || [],
    skipped_sensitive_files: meta.skipped_sensitive_files || [],
    structured_review: Boolean(meta.structured_review),
    final_message: "",
    output_file: null,
    stderr_tail: "",
    pid: null,
    owner_pid: process.pid,
    timeout_sec: timeoutSec > 0 ? timeoutSec : null,
    jsonl_log: jsonlLogPath
  };

  const reportProgress = makeProgressReporter(extra, onProgress ?? extra?.onProgress);
  const pauses = [10, 20, 35, 50];
  const maxWaitSec = 180;
  let waitedSec = 0;
  let attemptArgs = args;
  let attemptPrompt = prompt;
  const isEphemeral = args.includes("--ephemeral");
  const isReview = String(subcommand).startsWith("review");
  const deadlineMs = timeoutSec > 0 ? Date.now() + timeoutSec * 1000 : null;

  const usageByThread = new Map();
  const cumulativeFiles = [];
  const cumulativeCommands = [];
  const cumulativeWarnings = [];
  let attemptRes;

  try {
    for (let idx = 0; ; idx++) {
      if (job.status === "cancelled" || signal?.aborted) {
        attemptRes ??= emptyAttempt(job, "cancelled", "Cancelled before Codex process started.");
        attemptRes.status = "cancelled";
        break;
      }

      const remainingSec = deadlineMs
        ? Math.max(0.001, (deadlineMs - Date.now()) / 1000)
        : timeoutSec;

      attemptRes = await runSingleCodexAttempt({
        codexBin,
        args: attemptArgs,
        prompt: attemptPrompt,
        cwd,
        env: childEnv,
        useApiKey: meta.use_api_key,
        timeoutSec: remainingSec,
        job,
        lastMessageFile,
        signal,
        reportProgress,
        resumeBaselines,
        recordUsage(threadId, usage) {
          // A resumed retry can report the same thread-wide counters again.
          const id = threadId || idx;
          const high = usageByThread.get(id) || {};
          for (const [field, count] of Object.entries(usage)) high[field] = Math.max(high[field] || 0, count);
          usageByThread.set(id, high);
          job.usage = [...usageByThread.values()].reduce(accumulateUsage, null);
        }
      });

      cumulativeFiles.push(...(attemptRes.files_changed || []));
      cumulativeCommands.push(...(attemptRes.commands_run || []));
      cumulativeWarnings.push(...(attemptRes.warnings || []));

      if (
        attemptRes.status !== "failed" ||
        !isTransient429(attemptRes)
      ) {
        break;
      }

      const pause = pauses[Math.min(idx, pauses.length - 1)];
      if (
        waitedSec + pause > maxWaitSec ||
        (deadlineMs && Date.now() + pause * 1000 >= deadlineMs)
      ) {
        break;
      }

      job.retries_429 += 1;
      saveJobRecord(job);
      reportProgress("retry", `Rate limited. Retrying in ${pause}s (retry ${job.retries_429}).`);

      const ok = await waitInterruptible(pause, job, signal);
      waitedSec += pause;
      if (!ok) {
        attemptRes.status = "cancelled";
        break;
      }

      const hadProgress =
        attemptRes.files_changed.length > 0 ||
        attemptRes.commands_run.length > 0 ||
        attemptRes.messages.length > 0 || attemptRes.usage || worktree;
      if (attemptRes.thread_id && hadProgress && !isEphemeral && !isReview) {
        attemptArgs = buildResumeArgsForRetry({
          threadId: attemptRes.thread_id,
          lastMessageFile,
          schemaFile,
          meta
        });
        attemptPrompt = "Continue the previous task from where you stopped.";
      }
    }
  } finally {
    activeJobs.delete(jobId);
  }

  const finishedAt = nowIso();
  // The set difference alone cannot identify the owner of a concurrently
  // created worktree. Only accept the CLI event or this exact rollout's cwd.
  const needSession = (worktree && !job.worktree_path) || !meta.model || !meta.effort || !meta.service_tier;
  if (needSession && !isEphemeral && job.thread_id) {
    const sessions = await listLocalCodexSessions({
      limit: Infinity, sinceMs: Date.parse(job.started_at) - 1000, codexHome: childEnv.CODEX_HOME
    });
    const session = sessions.find((row) => row.thread_id === job.thread_id);
    if (!meta.model && session?.model) job.model = session.model;
    if (!meta.effort && session?.effort) job.effort = session.effort;
    if (!meta.service_tier && session?.service_tier) Object.assign(job, jobSpeedTier(session.service_tier));
    const recordedCwd = session?.cwd;
    if (worktree && !job.worktree_path && recordedCwd && !preWorktrees.some((w) => w.path === recordedCwd)) {
      const match = (await listGitWorktrees(cwd)).find((w) => w.path === recordedCwd);
      if (match) {
        job.worktree_path = match.path;
        job.worktree_branch = match.branch;
      }
    }
  }

  job.status =
    job.status === "cancelled" || signal?.aborted || readJobRecord(jobId)?.status === "cancelled"
      ? "cancelled"
      : attemptRes.status;
  job.finished_at = finishedAt;
  Object.assign(job, mcpJobThroughput(job, Math.max(0, Date.parse(finishedAt) - Date.parse(job.started_at))));
  job.exit_code = attemptRes.exit_code;
  job.thread_id = attemptRes.thread_id || job.thread_id;
  job.files_changed = deduplicateList(cumulativeFiles);
  job.commands_run = cumulativeCommands;
  job.warnings = deduplicateList(cumulativeWarnings);
  job.errors = attemptRes.errors;
  job.final_message = attemptRes.final_message;
  job.stderr_tail = attemptRes.stderr_tail;
  job.events_count = attemptRes.events_count ?? 0;
  job.last_event_type = attemptRes.last_event_type ?? null;
  job.idle_before_exit_ms = attemptRes.idle_before_exit_ms ?? null;

  // Only create separate .output.md when clipped beyond maxOutputChars
  if (
    job.final_message &&
    maxOutputChars > 0 &&
    job.final_message.length > maxOutputChars
  ) {
    job.output_file = saveOutputArtifact(jobId, job.final_message);
  }

  saveJobRecord(job);

  const resumeBaseline = resolveResumeBaseline(job);

  await appendUsageRecord({
    job_id: job.job_id,
    thread_id: job.thread_id,
    ts: job.finished_at,
    tool: job.tool,
    pool: usesApiKey ? "openai_platform_api" : "chatgpt_subscription",
    model: job.model,
    service_tier: job.service_tier,
    status: job.status,
    ...(resumeBaseline ? { baseline_usage: resumeBaseline } : {}),
    input_tokens: job.usage?.input_tokens || 0,
    cached_input_tokens: job.usage?.cached_input_tokens || 0,
    cache_write_input_tokens: job.usage?.cache_write_input_tokens || 0,
    output_tokens: job.usage?.output_tokens || 0,
    reasoning_output_tokens: job.usage?.reasoning_output_tokens || 0
  });

  reportProgress("finished", `Codex job ${job.status}.`);

  // Periodic non-blocking retention cleanup
  completedSincePrune += 1;
  if (completedSincePrune >= 10) {
    completedSincePrune = 0;
    pruneJobArtifacts({ activeJobIds: new Set(activeJobs.keys()) }).catch(
      () => {}
    );
  }

  return { job };
}
