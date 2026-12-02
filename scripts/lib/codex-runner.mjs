import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { spawn, spawnSync } from "node:child_process";

import { JOBS_DIR } from "./constants.mjs";
import { buildConfigArgs, resolveCodexBinary } from "./config.mjs";
import { listGitWorktrees } from "./git-context.mjs";
import {
  appendUsageRecord,
  ensureJobsDirSync,
  nowIso,
  pruneJobArtifacts,
  saveJobRecord,
  saveOutputArtifact
} from "./jobs-store.mjs";

/** @type {Map<string, { child: import("node:child_process").ChildProcess, job: any }>} */
export const activeJobs = new Map();
let completedSincePrune = 0;

export function terminateChild(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (process.platform === "win32" && child.pid) {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 5000
      });
    } else if (child.pid) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
      const pid = child.pid;
      const timer = setTimeout(() => {
        if (child.exitCode !== null) return;
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }, 3000);
      timer.unref();
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

export function cleanupActiveJobs() {
  for (const { child, job } of activeJobs.values()) {
    if (job.status === "running") {
      job.status = "cancelled";
      job.finished_at = nowIso();
      try {
        saveJobRecord(job);
      } catch {
        // ignore during shutdown
      }
    }
    terminateChild(child);
  }
}

export function registerProcessShutdownHandlers() {
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      cleanupActiveJobs();
      process.exit(0);
    });
  }
  process.on("exit", () => {
    for (const { child } of activeJobs.values()) {
      terminateChild(child);
    }
  });
}

export function spawnCodexProcess(codexBin, args, options = {}) {
  const needsShell =
    process.platform === "win32" && /\.(cmd|bat)$/i.test(codexBin);
  return spawn(codexBin, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    shell: needsShell,
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"]
  });
}

export function accumulateUsage(base, next) {
  if (!base && !next) return null;
  const a = base || {};
  const b = next || {};
  return {
    input_tokens: Number(a.input_tokens || 0) + Number(b.input_tokens || 0),
    cached_input_tokens:
      Number(a.cached_input_tokens || 0) + Number(b.cached_input_tokens || 0),
    cache_write_input_tokens:
      Number(a.cache_write_input_tokens || 0) +
      Number(b.cache_write_input_tokens || 0),
    output_tokens: Number(a.output_tokens || 0) + Number(b.output_tokens || 0),
    reasoning_output_tokens:
      Number(a.reasoning_output_tokens || 0) +
      Number(b.reasoning_output_tokens || 0)
  };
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
    lastEventType: null
  };

  let buffer = "";

  function processLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let evt;
    try {
      evt = JSON.parse(trimmed);
    } catch {
      return;
    }

    state.rawEventCount += 1;
    state.lastEventType = evt.type ?? null;

    if (evt.type === "thread.started") {
      if (evt.thread_id) state.threadId = evt.thread_id;
      if (evt.worktree_path) state.worktreePath = evt.worktree_path;
      if (evt.worktree_branch) state.worktreeBranch = evt.worktree_branch;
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
        state.warnings.push(item.message);
      } else if (item.type === "command_execution") {
        state.commands.push({
          command: item.command || "",
          exit_code: item.exit_code ?? null,
          status: item.status || null
        });
      } else if (item.type === "file_change") {
        if (Array.isArray(item.changes)) {
          for (const ch of item.changes) {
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
      buffer += chunk.toString("utf8");
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        processLine(line);
      }
    },
    flush() {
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
        message: String(message || "").slice(0, 240)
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
  const combined = [
    ...(result.errors || []),
    result.stderr_tail || ""
  ].join("\n");
  if (!combined) return false;
  if (/usage limit|insufficient_quota|billing|quota exceeded/i.test(combined)) {
    return false;
  }
  return /\b429\b|too many requests/i.test(combined);
}

export function buildResumeArgsForRetry({
  threadId,
  lastMessageFile,
  schemaFile,
  meta
}) {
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

  const args = [
    "exec",
    "resume",
    "--json",
    "--skip-git-repo-check",
    "-o",
    lastMessageFile
  ];
  if (meta.trust && !meta.ephemeral) {
    args.push("--trust");
  }
  if (schemaFile && fs.existsSync(schemaFile)) {
    args.push("--output-schema", schemaFile);
  }
  args.push(
    ...buildConfigArgs({
      model: meta.rawModel,
      effort: meta.rawEffort,
      service_tier: meta.rawServiceTier,
      lightweight: meta.lightweight,
      ignore_user_config: meta.ignore_user_config,
      extraConfigs
    }),
    threadId,
    "-"
  );
  return args;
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

function runSingleCodexAttempt({
  codexBin,
  args,
  prompt,
  cwd,
  env,
  timeoutSec,
  job,
  lastMessageFile,
  signal,
  extra,
  progressCounter
}) {
  return new Promise((resolve) => {
    if (signal?.aborted || job.status === "cancelled") {
      resolve({
        status: "cancelled",
        exit_code: -1,
        thread_id: job.thread_id,
        worktree_path: null,
        worktree_branch: null,
        usage: null,
        files_changed: [],
        commands_run: [],
        warnings: [],
        errors: ["Cancelled before Codex process started."],
        messages: [],
        final_message: "",
        stderr_tail: ""
      });
      return;
    }

    // Clear stale lastMessageFile before every attempt so retries never leak stale text
    safeUnlink(lastMessageFile);

    const collector = createJsonlCollector((evt) => {
      if (evt.type === "thread.started" && evt.thread_id) {
        progressCounter.value += 1;
        emitProgress(
          extra,
          progressCounter.value,
          `Codex session started (${evt.thread_id.slice(0, 8)})`
        );
      } else if (evt.type === "item.completed" && evt.item) {
        const item = evt.item;
        if (item.type === "command_execution" && item.command) {
          progressCounter.value += 1;
          emitProgress(
            extra,
            progressCounter.value,
            `Ran command (exit ${item.exit_code ?? "?"}): ${String(item.command).slice(0, 120)}`
          );
        } else if (item.type === "file_change") {
          progressCounter.value += 1;
          const target = Array.isArray(item.changes)
            ? item.changes.map((c) => path.basename(c.path || "")).join(", ")
            : path.basename(item.path || "");
          emitProgress(
            extra,
            progressCounter.value,
            `Modified files: ${target}`
          );
        }
      }
    });

    const jsonlStream = fs.createWriteStream(job.jsonl_log, {
      flags: "a",
      mode: 0o600
    });
    const stderrLogPath = path.join(JOBS_DIR, `${job.job_id}.stderr.log`);
    let stderrStream = null;
    let stderrChunks = [];

    const child = spawnCodexProcess(codexBin, args, { cwd, env });
    job.pid = child.pid ?? null;
    saveJobRecord(job);
    activeJobs.set(job.job_id, { child, job });

    const onAbort = () => {
      job.status = "cancelled";
      try {
        saveJobRecord(job);
      } catch {
        // ignore
      }
      terminateChild(child);
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (typeof prompt === "string" && prompt.length > 0) {
      child.stdin.write(prompt, "utf8");
    }
    child.stdin.end();

    child.stdout.on("data", (chunk) => {
      jsonlStream.write(chunk);
      collector.pushChunk(chunk);
      if (collector.state.threadId && !job.thread_id) {
        job.thread_id = collector.state.threadId;
        saveJobRecord(job);
      }
    });

    child.stderr.on("data", (chunk) => {
      if (!stderrStream) {
        stderrStream = fs.createWriteStream(stderrLogPath, {
          flags: "a",
          mode: 0o600
        });
      }
      stderrStream.write(chunk);
      const text = chunk.toString("utf8");
      stderrChunks.push(text);
      if (stderrChunks.length > 30) {
        stderrChunks = stderrChunks.slice(-30);
      }
    });

    let settled = false;
    let timer = null;

    const finishAttempt = (status, exitCode, extraError = null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      collector.flush();
      jsonlStream.end();
      if (stderrStream) stderrStream.end();

      const fileMsg = lastMessageFile ? readTextIfExists(lastMessageFile) : "";
      const collectedMsg =
        collector.state.messages.length > 0
          ? collector.state.messages[collector.state.messages.length - 1]
          : "";
      const errs = [...collector.state.errors];
      if (extraError) errs.push(extraError);

      resolve({
        status,
        exit_code: exitCode,
        thread_id: collector.state.threadId || job.thread_id,
        worktree_path: collector.state.worktreePath,
        worktree_branch: collector.state.worktreeBranch,
        usage: collector.state.usage,
        files_changed: collector.state.filesChanged,
        commands_run: collector.state.commands,
        warnings: collector.state.warnings,
        errors: errs,
        messages: collector.state.messages,
        final_message: fileMsg || collectedMsg || "",
        stderr_tail: stderrChunks.join("").slice(-3000).trim()
      });
    };

    if (timeoutSec > 0) {
      timer = setTimeout(() => {
        terminateChild(child);
        finishAttempt(
          "timed_out",
          -1,
          `Codex timed out after ${timeoutSec}s.`
        );
      }, timeoutSec * 1000);
    }

    child.on("error", (err) => {
      finishAttempt("failed", -1, `Failed to spawn codex: ${err.message}`);
    });

    child.on("close", (code) => {
      if (job.status === "cancelled" || signal?.aborted) {
        finishAttempt("cancelled", code ?? -1);
        return;
      }
      const failed = code !== 0 || collector.state.turnFailed;
      finishAttempt(failed ? "failed" : "completed", code ?? 0);
    });
  });
}

async function waitInterruptible(seconds, job, signal) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (job.status === "cancelled" || signal?.aborted) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
  return job.status !== "cancelled" && !signal?.aborted;
}

export async function executeCodexCommand({
  subcommand, // "exec" | "resume" | "fork" | "review:..."
  args,
  prompt,
  cwd,
  env,
  timeoutSec,
  maxOutputChars = 6000,
  meta,
  tempFilesToCleanup = [],
  lastMessageFile,
  schemaFile = null,
  extra = null
}) {
  ensureJobsDirSync(JOBS_DIR);
  const codexBin = await resolveCodexBinary();
  const signal = extra?.signal;
  const jobId = `codex-${Date.now().toString(36)}-${crypto
    .randomBytes(3)
    .toString("hex")}`;
  const jsonlLogPath = path.join(JOBS_DIR, `${jobId}.jsonl`);

  const preWorktrees = meta.worktree ? await listGitWorktrees(cwd) : [];

  const job = {
    job_id: jobId,
    subcommand,
    status: "running",
    started_at: nowIso(),
    finished_at: null,
    cwd,
    model: meta.model || "(codex config default)",
    effort: meta.effort || "(codex config default)",
    service_tier: meta.service_tier || "(codex config default)",
    sandbox: meta.sandbox || null,
    auth_mode: meta.use_api_key ? "openai-api-key" : "chatgpt-subscription",
    thread_id: meta.initialThreadId || null,
    parent_thread_id: meta.parentThreadId || null,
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
    jsonl_log: jsonlLogPath
  };

  saveJobRecord(job);

  const progressCounter = { value: 0 };
  const pauses = [10, 20, 35, 50];
  const maxWaitSec = 180;
  let waitedSec = 0;
  let attemptArgs = args;
  let attemptPrompt = prompt;
  const isEphemeral = args.includes("--ephemeral");
  const isReview = String(subcommand).startsWith("review");
  const deadlineMs = timeoutSec > 0 ? Date.now() + timeoutSec * 1000 : null;

  let cumulativeUsage = null;
  const cumulativeFiles = [];
  const cumulativeCommands = [];
  const cumulativeWarnings = [];
  let attemptRes;

  for (let idx = 0; ; idx++) {
    if (job.status === "cancelled" || signal?.aborted) {
      attemptRes = attemptRes || {
        status: "cancelled",
        exit_code: -1,
        thread_id: job.thread_id,
        worktree_path: null,
        worktree_branch: null,
        usage: null,
        files_changed: [],
        commands_run: [],
        warnings: [],
        errors: [],
        messages: [],
        final_message: "",
        stderr_tail: ""
      };
      break;
    }

    const remainingSec = deadlineMs
      ? Math.max(5, Math.floor((deadlineMs - Date.now()) / 1000))
      : timeoutSec;

    attemptRes = await runSingleCodexAttempt({
      codexBin,
      args: attemptArgs,
      prompt: attemptPrompt,
      cwd,
      env,
      timeoutSec: remainingSec,
      job,
      lastMessageFile,
      signal,
      extra,
      progressCounter
    });

    if (attemptRes.usage) {
      cumulativeUsage = accumulateUsage(cumulativeUsage, attemptRes.usage);
    }
    cumulativeFiles.push(...(attemptRes.files_changed || []));
    cumulativeCommands.push(...(attemptRes.commands_run || []));
    cumulativeWarnings.push(...(attemptRes.warnings || []));

    if (
      attemptRes.status === "completed" ||
      attemptRes.status === "cancelled" ||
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
    progressCounter.value += 1;
    await emitProgress(
      extra,
      progressCounter.value,
      `Hit 429 rate limit; waiting ${pause}s before retry #${job.retries_429}...`
    );

    const ok = await waitInterruptible(pause, job, signal);
    waitedSec += pause;
    if (!ok) {
      attemptRes.status = "cancelled";
      break;
    }

    const hadProgress =
      attemptRes.files_changed.length > 0 ||
      attemptRes.commands_run.length > 0 ||
      attemptRes.messages.length > 0;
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

  activeJobs.delete(jobId);

  // Detect created worktree if requested
  if (meta.worktree) {
    let wtPath = attemptRes.worktree_path;
    let wtBranch = attemptRes.worktree_branch;
    if (!wtPath) {
      const postWorktrees = await listGitWorktrees(cwd);
      const beforeSet = new Set(preWorktrees.map((w) => w.path));
      const added = postWorktrees.find((w) => !beforeSet.has(w.path));
      if (added) {
        wtPath = added.path;
        wtBranch = added.branch;
      }
    }
    job.worktree_path = wtPath || null;
    job.worktree_branch = wtBranch || null;
  }

  job.status =
    job.status === "cancelled" || signal?.aborted
      ? "cancelled"
      : attemptRes.status;
  job.finished_at = nowIso();
  job.exit_code = attemptRes.exit_code;
  job.thread_id = attemptRes.thread_id || job.thread_id;
  job.usage = cumulativeUsage;
  job.files_changed = deduplicateList(cumulativeFiles);
  job.commands_run = cumulativeCommands;
  job.warnings = deduplicateList(cumulativeWarnings);
  job.errors = attemptRes.errors;
  job.final_message = attemptRes.final_message;
  job.stderr_tail = attemptRes.stderr_tail;

  // Only create separate .output.md when clipped beyond maxOutputChars
  if (
    job.final_message &&
    maxOutputChars > 0 &&
    job.final_message.length > maxOutputChars
  ) {
    job.output_file = saveOutputArtifact(jobId, job.final_message);
  }

  saveJobRecord(job);

  await appendUsageRecord({
    tool: meta.toolName || `codex_${subcommand}`,
    pool: meta.use_api_key ? "openai_platform_api" : "chatgpt_subscription",
    model: job.model,
    service_tier: job.service_tier,
    status: job.status,
    input_tokens: job.usage?.input_tokens || 0,
    cached_input_tokens: job.usage?.cached_input_tokens || 0,
    cache_write_input_tokens: job.usage?.cache_write_input_tokens || 0,
    output_tokens: job.usage?.output_tokens || 0,
    reasoning_output_tokens: job.usage?.reasoning_output_tokens || 0
  });

  for (const tmp of tempFilesToCleanup) {
    safeUnlink(tmp);
  }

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
