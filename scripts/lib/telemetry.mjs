import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

export const TELEMETRY_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_EVENTS_BYTES = 512 * 1024;

const MAX_LINE_BYTES = 32 * 1024;
const RECENT_TAIL_BYTES = 128 * 1024;
const RETRY_WINDOW_MS = 5 * 60 * 1000;
const LOCK_WAIT_MS = 500;
const LOCK_OWNER = /^owner-(\d+)-[0-9a-f-]{36}$/;
const CONTROL_TOKEN = /^[a-zA-Z0-9_.:/@-]{1,80}$/;
const { O_RDONLY, O_WRONLY, O_RDWR, O_CREAT, O_EXCL, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
// Keep these in sync with the plugin's MCP input schemas. The guard can load
// this module without loading the MCP SDK or Zod.
const CONTROL_ENUMS = {
  sandbox: ["read-only", "workspace-write", "danger-full-access"],
  service_tier: ["auto", "default", "priority", "fast", "ultrafast", "flex"],
  effort: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
  reasoning_effort: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  approval_policy: ["on-request", "never"],
  approvals_reviewer: ["user", "auto_review", "guardian_subagent"],
  scope: ["uncommitted", "base", "commit", "files"],
  mode: ["standard", "adversarial", "design", "two-pass"],
  pass1_mode: ["standard", "adversarial"],
  output_format: ["png", "webp", "jpeg", "gif", "svg"],
  quality: ["auto", "low", "medium", "high", "xhigh", "max"],
  input_fidelity: ["low", "high"],
  response_format: ["json", "text", "srt", "verbose_json", "vtt", "diarized_json", "mp3", "opus", "aac", "flac", "wav", "pcm"],
  action: ["list", "remove"],
  period: ["today", "7d", "30d", "all"],
  truncation: ["auto", "disabled"],
  background: ["auto", "transparent", "opaque"]
};
const STRING_CONTROLS = ["model", "pass2_model", "size", "voice", "language"];
const NUMBER_CONTROLS = ["timeout_sec", "max_output_chars", "max_output_tokens", "speed"];
const BOOLEAN_CONTROLS = [
  "lightweight", "ignore_user_config", "ephemeral", "worktree", "use_api_key", "trust", "search",
  "structured", "store", "stream", "background", "async_background", "diagnose", "last", "all",
  "resume", "include_jobs", "include_local_sessions", "overwrite"
];
const FILE_KEYS = ["files", "image_paths", "file_paths", "add_dirs"];
const KNOWN_REQUEST_KEYS = new Set([
  "cwd", "prompt", "input", "instructions", "message", "focus", "output_schema_json",
  "thread_id", "job_id", "response_id", "previous_response_id",
  "output_path", "mask_path", "audio_path", "worktree_path", "images", "profile",
  "base", "commit", "uncommitted", "skip_git_repo_check", "enable_features", "disable_features",
  "web_search", "code_interpreter", "moderation", "output_compression", "n", "return_preview",
  "wait_seconds", "filter", "toolSummary", "languages",
  ...Object.keys(CONTROL_ENUMS), ...STRING_CONTROLS, ...NUMBER_CONTROLS, ...BOOLEAN_CONTROLS, ...FILE_KEYS
]);
const APPROVAL_TOOLS = new Set(["codex_run", "codex_resume", "codex_fork"]);
const CODEX_EXECUTION_TOOLS = new Set([...APPROVAL_TOOLS, "codex_review"]);
const OK_STATUSES = new Set(["ok", "completed", "allow"]);
const MISSING_API_KEY = /\b(?:(?:missing|configure)\s+(?:an? )?(?:OpenAI )?API key|requires\s+(?:an? (?:OpenAI )?API key|OPENAI_API_KEY)|API key (?:is )?(?:missing|not (?:configured|found|set|provided))|OPENAI_API_KEY (?:is )?(?:missing|not set))\b/i;

export function resolveEventsLogPath(pluginDataDir) {
  const dataDir = pluginDataDir || process.env.PLUGIN_DATA ||
    path.join(os.tmpdir(), "antigravity-openai-suite-data-" + (process.getuid?.() ?? os.userInfo().username ?? "user"));
  return path.join(dataDir, "events.jsonl");
}

export function isTelemetryDisabled(env = process.env) {
  return /^(?:1|true)$/i.test(String(env.OPENAI_SUITE_DISABLE_TELEMETRY ?? "").trim());
}

function redactSecrets(text) {
  return String(text ?? "")
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, "[REDACTED]")
    .replace(/(\bAuthorization["']?[ \t]*:[ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]+)/gi, "$1[REDACTED]")
    .replace(/(\b(?:OPENAI_API_KEY|OPENAI_SUITE_API_KEY|CODEX_API_KEY)["']?\s*[=:]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|(?:Basic|Bearer)[ \t]+[^\s"',;}{]+|[^\s"',;}{]+)/gi, "$1[REDACTED]")
    .replace(/(\bBearer\s+)[^\s"',;}{]+/gi, "$1[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]+/gi, "[REDACTED]");
}

export function redactTelemetryText(text, maxLen = 400) {
  const limit = Number.isFinite(maxLen) ? Math.max(0, Math.floor(maxLen)) : 400;
  return redactSecrets(text).replace(/\s+/g, " ").trim().slice(0, limit);
}

function safeParams(input, effective = false) {
  const params = {};
  const requested = key => Object.hasOwn(input, key) ? input[key] : undefined;
  const cwd = requested("cwd");
  if (typeof cwd === "string" && cwd.trim() && !cwd.includes("\0")) params.cwd = redactSecrets(cwd).slice(0, 4096);
  for (const [key, choices] of Object.entries(CONTROL_ENUMS)) {
    const value = requested(key);
    if (typeof value !== "string") continue;
    params[key] = choices.includes(value) ? value
      : effective && key === "service_tier" ? normalizedTier(value) ?? "<invalid>" : "<invalid>";
  }
  for (const key of STRING_CONTROLS) {
    const value = requested(key);
    if (typeof value === "string") {
      params[key] = CONTROL_TOKEN.test(value) || (effective && value === "[REDACTED]") ? redactSecrets(value) : "<invalid>";
    }
  }
  for (const key of NUMBER_CONTROLS) if (Number.isFinite(requested(key))) params[key] = input[key];
  for (const key of BOOLEAN_CONTROLS) if (typeof requested(key) === "boolean") params[key] = input[key];
  return params;
}

function safeKeys(keys, rejected = 0) {
  const safe = keys.filter(key => typeof key === "string" && KNOWN_REQUEST_KEYS.has(key));
  const count = rejected + keys.length - safe.length;
  return { explicit_keys: [...new Set(safe)].sort(), ...(count > 0 ? { unknown_keys_count: count } : {}) };
}

export function extractRequestMeta(_toolName, rawParams) {
  const input = rawParams && typeof rawParams === "object" && !Array.isArray(rawParams) ? rawParams : {};
  const keys = safeKeys(Object.keys(input).filter(key => input[key] !== undefined));
  const params = safeParams(input);
  if (typeof input.prompt === "string") params.prompt_chars = input.prompt.length;
  else if (typeof input.input === "string") params.prompt_chars = input.input.length;
  else if (Array.isArray(input.input)) {
    try { params.prompt_chars = JSON.stringify(input.input).length; } catch { /* malformed input */ }
  }
  const fileLists = FILE_KEYS.map(key => input[key]).filter(Array.isArray);
  if (fileLists.length) params.files_count = fileLists.reduce((count, files) => count + files.length, 0);
  return { ...keys, params };
}

function isTieredExecution(row, threadId) {
  return row?.event === "tool_call" && row.thread_id === threadId &&
    CODEX_EXECUTION_TOOLS.has(row.tool) && Boolean(normalizedTier(row.params?.service_tier));
}

function normalizedTier(value) {
  if (typeof value !== "string") return null;
  switch (value.trim().toLowerCase()) {
    case "standard":
    case "default": return "default";
    case "priority":
    case "fast": return "fast";
    case "ultra_fast":
    case "ultra-fast":
    case "ultrafast": return "ultrafast";
    case "flex": return "flex";
    default: return null;
  }
}

function tierRank(tier) {
  switch (tier) {
    case "flex": return 0;
    case "default": return 1;
    case "fast": return 2;
    case "ultrafast": return 3;
    default: return null;
  }
}

export function detectTelemetrySignals(record, recentEvents = []) {
  const { event, tool, thread_id } = record;
  const params = record.params ?? {};
  const outcome = record.outcome ?? {};
  const signals = [];
  if (APPROVAL_TOOLS.has(tool) &&
      (params.approval_policy === "on-request" || params.approvals_reviewer === "user")) {
    signals.push("non_interactive_approval_request");
  }
  const diagnostic = [outcome.error, record.summary_hint].filter(Boolean).join(" ");
  if (params.sandbox === "read-only") {
    if (outcome.status === "timed_out") signals.push("read_only_timeout");
    if (/\bread[- ]only (?:file ?system|sandbox)\b|\b(?:writ(?:e|ing)[\w -]{0,40}(?:block(?:ed)?|denied)|blocked[\w -]{0,25} writ(?:e|ing))\b|\b(?:permission denied|EACCES|EPERM)\b.{0,80}\b(?:writ(?:e|ing)|mkdir|rename|unlink|touch)\b|\b(?:writ(?:e|ing)|mkdir|rename|unlink|touch)\b.{0,80}\b(?:permission denied|EACCES|EPERM)\b/i.test(diagnostic)) {
      signals.push("read_only_write_blocked");
    }
  }
  const tier = normalizedTier(params.service_tier);
  if (tool === "codex_resume" && thread_id && tier) {
    const prior = recentEvents.findLast(row => isTieredExecution(row, thread_id));
    const priorTier = normalizedTier(prior?.params?.service_tier);
    if (priorTier && priorTier !== tier) signals.push("resume_tier_changed");
  }
  const rank = tierRank(tier);
  if (CODEX_EXECUTION_TOOLS.has(tool) && params.cwd && rank != null && rank >= 2) {
    const now = Date.parse(record.ts);
    if (Number.isFinite(now) && recentEvents.some(prior => {
      const elapsed = now - Date.parse(prior?.ts);
      const priorRank = tierRank(normalizedTier(prior?.params?.service_tier) ?? "default");
      return elapsed >= 0 && elapsed <= RETRY_WINDOW_MS &&
        CODEX_EXECUTION_TOOLS.has(prior?.tool) && prior.params?.cwd === params.cwd &&
        prior.outcome?.status === "timed_out" && priorRank != null && priorRank < rank;
    })) signals.push("tier_escalated_after_timeout");
  }
  if (tool === "codex_run" && params.cwd && params.prompt_chars > 0) {
    const now = Date.parse(record.ts);
    if (recentEvents.some(prior => {
      const elapsed = now - Date.parse(prior?.ts);
      return elapsed >= 0 && elapsed <= RETRY_WINDOW_MS &&
        prior.tool === "codex_run" && prior.params?.cwd === params.cwd && prior.outcome?.status === "timed_out" &&
        prior.params.prompt_chars >= 1000 && params.prompt_chars < prior.params.prompt_chars * 0.3;
    })) signals.push("retry_after_timeout_truncated");
  }
  if (event === "validation_error") signals.push("schema_validation_reject");
  if (event === "guard_decision") {
    if (record.malformed_payload === true || outcome.malformed_payload === true ||
        /\bmalformed\b/i.test(outcome.reason ?? record.reason ?? diagnostic)) signals.push("guard_malformed_payload");
    if (outcome.status === "ask" || outcome.status === "force_ask") signals.push("guard_confirmation_required");
  }
  if (outcome.retries_429 > 0 || outcome.error_code === 429 ||
      /\b429\b.{0,80}\b(?:rate[-_ ]limit|too many requests)|\b(?:rate[-_ ]limit|too many requests).{0,80}\b429\b|\b(?:HTTP|status(?: code)?|error(?: code)?)\s*[:=]?\s*429\b/i.test(diagnostic)) {
    signals.push("rate_limited_429");
  }
  if (outcome.error_code === 401 || outcome.error_code === 403 || outcome.error_code === "missing_api_key" ||
      MISSING_API_KEY.test(diagnostic)) {
    signals.push("api_auth_error");
  }
  return signals.sort();
}

function privateDirectory(dir, create = false) {
  const resolved = path.resolve(dir);
  const { root } = path.parse(resolved);
  if (create && resolved === root) throw new Error("Expected a private telemetry directory");
  let current = root;
  for (const segment of resolved.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat && create) {
      try { fs.mkdirSync(current, { mode: 0o700 }); } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      stat = fs.lstatSync(current);
    }
    if (stat?.isDirectory()) continue;
    // macOS ships these aliases for system temp directories.
    if (process.platform === "darwin" && current !== resolved && ["/tmp", "/var"].includes(current) &&
        stat?.isSymbolicLink() && fs.realpathSync(current) === "/private" + current) continue;
    throw new Error("Expected a telemetry directory");
  }
  if (process.platform === "win32") return;
  const fd = fs.openSync(dir, O_RDONLY | fs.constants.O_DIRECTORY | O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (stat.uid !== process.getuid()) throw new Error("Telemetry directory has another owner");
    if ((stat.mode & 0o022) !== 0) throw new Error("Telemetry directory is writable by other users");
  } finally {
    fs.closeSync(fd);
  }
}

function journalStat(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Expected a regular telemetry file");
  return stat;
}

function openJournal(file, flags, writing = false) {
  // lstat also rejects symlinks on platforms without O_NOFOLLOW.
  journalStat(file);
  const fd = fs.openSync(file, flags | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Expected a regular telemetry file");
    if (process.platform === "win32" && !sameFile(stat, journalStat(file))) {
      throw new Error("Telemetry file changed while opening");
    }
    if (writing && process.platform !== "win32") {
      if (stat.uid !== process.getuid()) throw new Error("Telemetry file has another owner");
      if ((stat.mode & 0o7777) !== 0o600) fs.fchmodSync(fd, 0o600);
    }
    return { fd, stat };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function sameFile(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino;
}

function previousPath(file) {
  const ext = path.extname(file);
  return path.join(path.dirname(file), path.basename(file, ext) + ".1" + ext);
}

let sleepBuf;
function sleepSync(ms) {
  sleepBuf ??= new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(sleepBuf, 0, 0, ms);
}

function renameSyncSafe(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (process.platform !== "win32" || attempt >= 8 ||
          !["EPERM", "EBUSY", "EACCES"].includes(error.code)) {
        throw error;
      }
      sleepSync(15);
    }
  }
}

function removeOwner(dir, owner) {
  try { fs.unlinkSync(path.join(dir, owner)); } catch { /* the marker may already be gone */ }
  // Another writer may already have published a new, nonempty lock directory.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.rmdirSync(dir);
      return;
    } catch (error) {
      if (process.platform !== "win32" || attempt > 0 || !["EBUSY", "EPERM"].includes(error.code)) return;
      sleepSync(5);
    }
  }
}

function recoverLock(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) throw new Error("Expected a telemetry lock directory");
  let entries;
  try { entries = fs.readdirSync(dir); } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (!entries.length) {
    try { fs.rmdirSync(dir); } catch { /* a writer may have acquired the lock */ }
    return;
  }
  if (entries.length !== 1) return;
  const [owner] = entries;
  const pid = Number(LOCK_OWNER.exec(owner)?.[1]);
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") removeOwner(dir, owner);
  }
}

function withJournalLock(file, write) {
  const dir = path.join(path.dirname(file), "events.write.lock");
  const owner = `owner-${process.pid}-${randomUUID()}`;
  const staging = dir + "." + owner;
  fs.mkdirSync(staging, { mode: 0o700 });
  let acquired = false;
  try {
    fs.writeFileSync(path.join(staging, owner), "", { flag: "wx", mode: 0o600 });
    const deadline = performance.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        // The marker makes a published directory nonempty, so rename cannot
        // replace it on POSIX. The lock is published with its owner already set.
        fs.renameSync(staging, dir);
        acquired = true;
        break;
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
      }
      recoverLock(dir);
      const remaining = deadline - performance.now();
      if (remaining <= 0) return false;
      sleepSync(Math.min(5, remaining));
    }
    return write();
  } finally {
    removeOwner(acquired ? dir : staging, owner);
  }
}

function writeAllSync(fd, line, position = null) {
  let offset = 0;
  while (offset < line.length) {
    const written = position == null
      ? fs.writeSync(fd, line, offset, line.length - offset)
      : fs.writeSync(fd, line, offset, line.length - offset, position + offset);
    if (written === 0) throw new Error("Telemetry append made no progress");
    offset += written;
  }
}

function repairTailSync(fd, size) {
  if (!(size > 0)) return 0;
  const last = Buffer.allocUnsafe(1);
  if (fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] === 10) return size;
  let end = size;
  let validSize = 0;
  while (end > 0) {
    const pos = Math.max(0, end - 16 * 1024);
    const chunk = Buffer.allocUnsafe(end - pos);
    const read = fs.readSync(fd, chunk, 0, chunk.length, pos);
    if (read !== chunk.length) break;
    const nl = chunk.lastIndexOf(10);
    if (nl !== -1) {
      validSize = pos + nl + 1;
      break;
    }
    end = pos;
  }
  fs.ftruncateSync(fd, validSize);
  return validSize;
}

function rotateWithStagedLine(file, line) {
  const previous = previousPath(file);
  journalStat(previous);
  const staged = path.join(path.dirname(file), `.events.next-${process.pid}-${randomUUID()}.tmp`);
  let stagedFd;
  let stagedCreated = false;
  let rotatedCurrent = false;
  try {
    stagedFd = fs.openSync(staged, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    stagedCreated = true;
    writeAllSync(stagedFd, line);
    fs.closeSync(stagedFd);
    stagedFd = undefined;
    renameSyncSafe(file, previous);
    rotatedCurrent = true;
    renameSyncSafe(staged, file);
    stagedCreated = false;
    return true;
  } catch {
    if (rotatedCurrent) {
      try { renameSyncSafe(previous, file); } catch { /* best effort restore */ }
    }
    return false;
  } finally {
    if (stagedFd !== undefined) {
      try { fs.closeSync(stagedFd); } catch { /* best effort */ }
    }
    if (stagedCreated) {
      try { fs.unlinkSync(staged); } catch { /* best effort */ }
    }
  }
}

function appendEvent(file, line, maxBytes) {
  // Open without O_APPEND under the exclusive journal lock so ftruncateSync
  // succeeds on Windows (where O_APPEND omits FILE_WRITE_DATA).
  const flags = O_RDWR | O_CREAT;
  let open = openJournal(file, flags, true);
  try {
    const size = repairTailSync(open.fd, open.stat.size);
    if (size + line.length > maxBytes) {
      fs.closeSync(open.fd);
      open = null;
      return rotateWithStagedLine(file, line);
    }
    try {
      writeAllSync(open.fd, line, size);
      return true;
    } catch {
      fs.ftruncateSync(open.fd, size);
      return false;
    }
  } finally {
    if (open) fs.closeSync(open.fd);
  }
}

function buildRecord(input) {
  const params = safeParams(input.params ?? {}, true);
  for (const key of ["prompt_chars", "files_count"]) {
    if (Number.isSafeInteger(input.params?.[key]) && input.params[key] >= 0) params[key] = input.params[key];
  }
  const outcome = {};
  for (const key of ["status", "duration_ms", "exit_code", "retries_429", "error_code", "error"]) {
    const value = input.outcome?.[key];
    if (typeof value === "string") outcome[key] = redactTelemetryText(value);
    else if (value === null || Number.isFinite(value)) outcome[key] = value;
  }
  const timestamp = Date.parse(input.ts);
  const record = { v: TELEMETRY_SCHEMA_VERSION, ts: new Date(Number.isFinite(timestamp) ? timestamp : Date.now()).toISOString() };
  for (const key of ["source", "event", "tool", "job_id", "thread_id", "parent_thread_id", "response_id"]) {
    if (typeof input[key] === "string") record[key] = redactTelemetryText(input[key]);
    else if (input[key] === null) record[key] = null;
  }
  const rejected = Number.isSafeInteger(input.unknown_keys_count) && input.unknown_keys_count > 0 ? input.unknown_keys_count : 0;
  return { ...record, ...safeKeys(input.explicit_keys ?? [], rejected), params, outcome };
}

export function recordTelemetryEvent(input, options = {}) {
  try {
    const env = options.env ?? process.env;
    if (isTelemetryDisabled(env)) return null;
    const file = resolveEventsLogPath(options.pluginDataDir || env.PLUGIN_DATA);
    const requested = Number(options.maxBytes ?? env.OPENAI_SUITE_MAX_EVENTS_BYTES);
    const maxBytes = Number.isFinite(requested) && requested > 0
      ? Math.min(16 * 1024 * 1024, Math.max(4096, Math.floor(requested))) : DEFAULT_MAX_EVENTS_BYTES;
    const record = buildRecord(input);
    privateDirectory(path.dirname(file), true);
    const scanBytes = Math.max(RECENT_TAIL_BYTES, maxBytes);
    const written = withJournalLock(file, () => {
      let recent = options.recentEvents;
      if (!recent && record.event === "tool_call") {
        const collected = [];
        const normTier = normalizedTier(record.params.service_tier);
        const needsTimeoutHistory = CODEX_EXECUTION_TOOLS.has(record.tool) && record.params.cwd &&
          ((record.tool === "codex_run" && record.params.prompt_chars > 0) || (tierRank(normTier) ?? 0) >= 2);
        if (needsTimeoutHistory) {
          collected.push(...readEvents({ eventsPath: file, sinceMs: Date.parse(record.ts) - RETRY_WINDOW_MS },
            scanBytes, row => row.event === "tool_call" && CODEX_EXECUTION_TOOLS.has(row.tool) &&
              row.params?.cwd === record.params.cwd && row.outcome?.status === "timed_out"));
        }
        if (record.tool === "codex_resume" && record.thread_id && normTier) {
          collected.push(...readEvents({ eventsPath: file, limit: 1 }, scanBytes,
            row => isTieredExecution(row, record.thread_id)));
        }
        if (collected.length) recent = collected;
      }
      record.signals = detectTelemetrySignals({
        ...record,
        outcome: { ...record.outcome, error: input.outcome?.error, reason: input.outcome?.reason },
        summary_hint: input.summary_hint, reason: input.reason,
        malformed_payload: input.malformed_payload ?? input.outcome?.malformed_payload
      }, recent);
      const line = Buffer.from(JSON.stringify(record) + "\n");
      if (line.length > Math.min(maxBytes, MAX_LINE_BYTES)) return false;
      return appendEvent(file, line, maxBytes);
    });
    return written ? record : null;
  } catch {
    return null;
  }
}

function* readNewest(file, maxBytes, seen, state) {
  let open;
  try {
    open = openJournal(file, O_RDONLY);
    if (seen.some(stat => sameFile(stat, open.stat))) return;
    seen.push(open.stat);
    let end = open.stat.size;
    const start = Math.max(0, end - maxBytes);
    if (start > 0 && state) state.truncated = true;
    let pieces = [];
    let lineBytes = 0;
    while (end > start) {
      const pos = Math.max(start, end - 16 * 1024);
      const chunk = Buffer.allocUnsafe(end - pos);
      const read = fs.readSync(open.fd, chunk, 0, chunk.length, pos);
      if (read !== chunk.length) return;
      let boundary = read;
      for (let i = read - 1; i >= 0; i--) {
        if (chunk[i] !== 10) continue;
        const piece = chunk.subarray(i + 1, boundary);
        if (lineBytes + piece.length <= MAX_LINE_BYTES) {
          const line = Buffer.concat([piece, ...pieces]);
          try { yield JSON.parse(line.toString("utf8")); } catch { /* blank or corrupt line */ }
        }
        pieces = [];
        lineBytes = 0;
        boundary = i;
      }
      lineBytes += boundary;
      if (lineBytes <= MAX_LINE_BYTES) pieces.unshift(chunk.subarray(0, boundary));
      else pieces = [];
      end = pos;
    }
    if (start === 0 && lineBytes > 0 && lineBytes <= MAX_LINE_BYTES) {
      try { yield JSON.parse(Buffer.concat(pieces).toString("utf8")); } catch { /* corrupt line */ }
    }
  } catch {
    // A missing, concurrently rotated, or unreadable generation is optional.
  } finally {
    if (open) {
      try { fs.closeSync(open.fd); } catch { /* best effort */ }
    }
  }
}

function readEvents({ pluginDataDir, eventsPath, limit = 500, sinceMs, source, tool, signal }, maxBytes = Infinity, match = () => true) {
  const file = eventsPath ?? resolveEventsLogPath(pluginDataDir);
  const maxEntries = Math.floor(limit);
  if (!(maxEntries > 0)) return [];
  try { privateDirectory(path.dirname(file)); } catch { return []; }
  const newest = [];
  const seen = [];
  for (const generation of [file, previousPath(file)]) {
    const state = { truncated: false };
    for (const row of readNewest(generation, maxBytes, seen, state)) {
      if (row?.v !== TELEMETRY_SCHEMA_VERSION || typeof row.ts !== "string") continue;
      const timestamp = Date.parse(row.ts);
      if (!Number.isFinite(timestamp) ||
          (sinceMs != null && timestamp < sinceMs) ||
          (source != null && row.source !== source) || (tool != null && row.tool !== tool) ||
          (signal != null && (!Array.isArray(row.signals) || !row.signals.includes(signal))) || !match(row)) continue;
      newest.push(row);
      if (newest.length >= maxEntries) return newest.reverse();
    }
    // Never jump across an unread gap into an older generation.
    if (state.truncated) break;
  }
  return newest.reverse();
}

export function readTelemetryEvents(options = {}) {
  return readEvents(options);
}

export function summarizeTelemetryEvents(events) {
  const byEvent = new Map(), byTool = new Map(), byStatus = new Map(), bySignal = new Map();
  const recentAnomalies = [];
  function count(table, key) {
    if (typeof key === "string") table.set(key, (table.get(key) ?? 0) + 1);
  }
  for (const row of events) {
    const status = row.outcome?.status;
    count(byEvent, row.event);
    count(byTool, row.tool);
    count(byStatus, status);
    if (Array.isArray(row.signals)) {
      for (const signal of row.signals) count(bySignal, signal);
    }
  }
  for (let i = events.length - 1; i >= 0 && recentAnomalies.length < 20; i--) {
    const row = events[i];
    if (row.signals?.length || (row.outcome?.status && !OK_STATUSES.has(row.outcome.status))) {
      recentAnomalies.push(row);
    }
  }
  return {
    schema_version: TELEMETRY_SCHEMA_VERSION, total: events.length,
    by_event: Object.fromEntries(byEvent), by_tool: Object.fromEntries(byTool),
    by_status: Object.fromEntries(byStatus), by_signal: Object.fromEntries(bySignal),
    recent_anomalies: recentAnomalies
  };
}
