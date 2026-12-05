import { createHash } from "node:crypto";
import { constants as fsFlags, createReadStream } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { jobSpeedTier, jobThroughput } from "./constants.mjs";
import { estimateTokenCostUsd } from "./pricing.mjs";

const caches = new Map();
const DAY_MS = 86_400_000;
const LIVE_MS = 90_000;
const READ_FLAGS = fsFlags.O_RDONLY | (fsFlags.O_NOFOLLOW || 0) | (fsFlags.O_NONBLOCK || 0);
const DATE_PARTS = [/^\d{4}$/, /^(?:0[1-9]|1[0-2])$/, /^(?:0[1-9]|[12]\d|3[01])$/];
const TOKEN_FIELDS = [
  "input_tokens", "cached_input_tokens", "cache_write_input_tokens",
  "output_tokens", "reasoning_output_tokens", "total_tokens"
];

function count(value, fallback = 0) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(n))) : fallback;
}

function timestamp(value) {
  const ms = typeof value === "number"
    ? new Date(value < 1e11 ? value * 1000 : value).getTime()
    : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function usageCounts(raw = {}) {
  const usage = Object.fromEntries(TOKEN_FIELDS.map((k) => [k, count(raw[k])]));
  usage.total_tokens = count(raw.total_tokens, usage.input_tokens + usage.output_tokens);
  return usage;
}

async function findRollouts(dir, paths, depth = 0) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (depth < DATE_PARTS.length) {
      if (entry.isDirectory() && DATE_PARTS[depth].test(entry.name)) {
        await findRollouts(path.join(dir, entry.name), paths, depth + 1);
      }
    } else if (entry.isFile() && /^rollout-.+\.jsonl$/.test(entry.name)) {
      paths.push(path.join(dir, entry.name));
    }
  }
}

function applySettings(state, settings) {
  const collaboration = settings.collaboration_mode ?? (settings.type === "collaboration_mode" ? settings : null);
  const levels = [settings, collaboration?.settings, collaboration].filter((s) => s && typeof s === "object");
  const model = levels.find((s) => typeof s.model === "string")?.model;
  const effort = levels.map((s) => s.reasoning_effort ?? s.effort).find((value) => typeof value === "string");
  if (model) state.model = model;
  if (effort) state.effort = effort;
  let resetTier = false;
  for (const s of levels) {
    if (typeof s.service_tier === "string" && s.service_tier.trim()) {
      state.service_tier = s.service_tier;
      return;
    }
    if (Object.hasOwn(s, "service_tier")) resetTier = true;
    for (const tier of ["ultrafast", "fast"]) {
      const flag = tier + "_mode";
      if (s[flag] === true || s.features?.[flag] === true ||
          (Array.isArray(s.features) && s.features.includes(flag))) {
        state.service_tier = tier;
        return;
      }
      if ((s[flag] === false || s.features?.[flag] === false) && jobSpeedTier(state.service_tier).service_tier === tier) {
        resetTier = true;
      }
    }
  }
  const mode = typeof collaboration === "string" ? collaboration : collaboration?.mode;
  if (jobSpeedTier(mode).speed_tier_label) state.service_tier = mode;
  else if (resetTier) state.service_tier = null;
}

function trackTurn(state, payload, eventTime) {
  const turnId = typeof payload.turn_id === "string" && payload.turn_id;
  if (turnId && state.finishedTurns.has(turnId)) return;
  state.lifecycle = payload.type;
  if (payload.type === "task_started") {
    state.turnStartMs = timestamp(payload.started_at) ?? eventTime;
    state.lifecycleMs = state.turnStartMs;
    return;
  }
  const end = timestamp(payload.completed_at ?? payload.aborted_at ?? payload.ended_at) ?? eventTime;
  const start = state.turnStartMs ?? timestamp(payload.started_at);
  const exact = payload.duration_ms;
  const elapsed = Number.isFinite(exact) && exact >= 0 ? exact :
    start !== null && end !== null ? Math.max(0, end - start) : null;
  if (turnId) state.finishedTurns.add(turnId);
  if (elapsed !== null) state.turnDurationMs = (state.turnDurationMs ?? 0) + elapsed;
  else state.missingTurnDuration = true;
  state.turnStartMs = null;
  state.lifecycleMs = end;
}

function completedLogItem(event) {
  const payload = event?.type === "event_msg" ? event.payload : event;
  return (payload?.type === "item_completed" || payload?.type === "item.completed") &&
    typeof payload.item?.type === "string";
}

function processLine(line, state) {
  // Avoid parsing tool output, prompts and embedded media in the common case.
  const checkFormat = !state.hasCompletedItems && /"item[._]completed"/.test(line);
  if (!checkFormat && !/"(?:session_meta|turn_context|thread_settings_applied|collaboration_mode|fast_mode|ultrafast_mode|token_count|task_started|task_complete|turn_aborted)"/.test(line)) return;
  let evt;
  try {
    evt = JSON.parse(line);
  } catch {
    return; // A live writer can leave the final line incomplete.
  }
  if (checkFormat && completedLogItem(evt)) state.hasCompletedItems = true;
  const p = evt?.payload;
  if (!p || typeof p !== "object" || Array.isArray(p)) return;

  if (evt.type === "session_meta") {
    if (state.meta) return; // Fork rollouts can embed additional, ancestral session headers.
    const id = typeof p.id === "string" && p.id ? p.id : p.session_id;
    if (typeof id !== "string" || !id) return;
    state.meta = {
      thread_id: id,
      session_id: typeof p.session_id === "string" && p.session_id ? p.session_id : id,
      parent_thread_id: p.parent_thread_id || p.forked_from_id || null,
      cwd: typeof p.cwd === "string" ? p.cwd : null,
      startedMs: timestamp(p.started_at) ?? timestamp(p.timestamp) ?? timestamp(evt.timestamp),
      endedMs: timestamp(p.ended_at),
      historyStart: count(p.subagent_history_start_ordinal)
    };
    applySettings(state, p.thread_settings ?? p);
    return;
  }
  if (Number.isInteger(evt.ordinal) && evt.ordinal < (state.meta?.historyStart || 0)) return;

  if (evt.type === "turn_context" || evt.type === "thread_settings_applied") {
    applySettings(state, p.thread_settings ?? p);
  } else if (evt.type === "event_msg") {
    if (p.type === "thread_settings_applied" || p.thread_settings || p.collaboration_mode || p.type === "collaboration_mode" ||
        p.features || p.fast_mode != null || p.ultrafast_mode != null) {
      applySettings(state, p.thread_settings ?? p);
    }
    if (p.type === "token_count") {
      const raw = p.info?.total_token_usage;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        state.snapshots.push({ ms: timestamp(evt.timestamp), usage: usageCounts(raw) });
      }
      if (p.info && Object.hasOwn(p.info, "rate_limits")) state.rate_limits = p.info.rate_limits;
      else if (Object.hasOwn(p, "rate_limits")) state.rate_limits = p.rate_limits;
    } else if (["task_started", "task_complete", "turn_aborted"].includes(p.type)) {
      trackTurn(state, p, timestamp(evt.timestamp));
    }
  }
}

async function readRollout(file, stat, forTail) {
  const state = {
    meta: null, snapshots: [], model: null, effort: null, service_tier: null, hasCompletedItems: false,
    lifecycle: null, lifecycleMs: null, turnDurationMs: null, turnStartMs: null,
    missingTurnDuration: false, finishedTurns: new Set(), rate_limits: null
  };
  const row = { file, mtimeMs: stat.mtimeMs, state };
  try {
    const stream = createReadStream(file, { flags: READ_FLAGS, encoding: "utf8", end: stat.size - 1 });
    const partial = [];
    for await (const chunk of stream) {
      let start = 0;
      for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
        const segment = chunk.slice(start, end);
        if (partial.length) {
          partial.push(segment);
          processLine(partial.join(""), state);
          partial.length = 0;
        } else {
          processLine(segment, state);
        }
        // Tail lookup only needs the session header and format. The usage
        // reader must continue through the remaining turns and token counts.
        if (forTail && state.meta && state.hasCompletedItems) return row;
        start = end + 1;
      }
      if (start < chunk.length) partial.push(chunk.slice(start));
    }
    if (partial.length) processLine(partial.join(""), state);
  } catch {
    return null;
  }
  return row;
}

async function parseRollout(file, stat, cache, forTail = false) {
  const cached = cache.get(file);
  if (cached && (!cached.forTail || forTail) && stat.mtimeMs === cached.stat.mtimeMs && stat.size === cached.stat.size &&
      stat.dev === cached.stat.dev && stat.ino === cached.stat.ino && stat.ctimeMs === cached.stat.ctimeMs) return cached.parsed;
  // The dashboard requests its job list and usage summary concurrently.
  const entry = { stat, forTail, parsed: readRollout(file, stat, forTail) };
  cache.set(file, entry);
  const result = await entry.parsed;
  if (!result && cache.get(file) === entry) cache.delete(file);
  return result;
}

async function scan({ limit, sinceMs, codexHome, jobId }) {
  const root = path.resolve(codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
  if (!limit) return [];
  const paths = [];
  await findRollouts(root, paths);
  const cache = caches.get(root) ?? new Map();
  if (!paths.length) {
    caches.delete(root);
    return [];
  }
  caches.set(root, cache);
  const present = new Set(paths);
  for (const file of cache.keys()) if (!present.has(file)) cache.delete(file);

  const files = [];
  for (let i = 0; i < paths.length; i += 32) {
    await Promise.all(paths.slice(i, i + 32).map(async (file) => {
      try {
        const stat = await lstat(file);
        if (stat.isFile() && stat.size && stat.mtimeMs >= sinceMs) files.push({ file, stat });
      } catch {
        // A rollout can be archived during discovery.
      }
    }));
  }
  files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.file.localeCompare(b.file));
  const sessions = new Map();
  for (let i = 0; i < files.length && sessions.size < limit;) {
    const batch = files.slice(i, i + Math.min(8, limit - sessions.size));
    const rows = await Promise.all(batch.map(({ file, stat }) => parseRollout(file, stat, cache, jobId !== undefined)));
    for (const row of rows) {
      const id = row?.state.meta?.thread_id;
      if (id && (jobId === undefined || id === jobId || `local-${id}` === jobId) && !sessions.has(id)) sessions.set(id, row);
    }
    i += batch.length;
  }
  return [...sessions.values()];
}

export async function findLocalSessionLog(jobId, codexHome) {
  const [row] = await scan({ limit: 1, sinceMs: 0, codexHome, jobId });
  if (!row) return null;
  const { meta, hasCompletedItems } = row.state;
  return { job_id: `local-${meta.thread_id}`, file: row.file, cwd: meta.cwd, hasCompletedItems };
}

function sessionJob(row, sinceMs = 0, ledgerTotals) {
  const { file, state, mtimeMs } = row;
  const meta = state.meta;
  const usage = { ...(state.snapshots.at(-1)?.usage ?? usageCounts()) };
  const before = sinceMs ? state.snapshots.findLast((s) => (s.ms ?? mtimeMs) < sinceMs)?.usage : null;
  if (before || ledgerTotals) {
    // Both the earlier snapshot and the ledger can cover the same tokens.
    for (const key of TOKEN_FIELDS) {
      const covered = Math.max(ledgerTotals?.[key] ?? 0, before?.[key] ?? 0);
      usage[key] = Math.max(0, usage[key] - covered);
    }
  }
  if (ledgerTotals?.calls) {
    usage.total_tokens = usage.input_tokens + usage.output_tokens;
    if (!TOKEN_FIELDS.some((key) => usage[key] > 0)) return null;
  }
  const cost = estimateTokenCostUsd({ model: state.model, ...usage });
  let status = "idle";
  if (state.lifecycle === "task_started") status = Date.now() - mtimeMs <= LIVE_MS ? "running" : "interrupted";
  if (state.lifecycle === "task_complete") status = "completed";
  if (state.lifecycle === "turn_aborted") status = "cancelled";
  const terminal = status === "completed" || status === "cancelled";
  const lastActivity = meta.endedMs ?? mtimeMs;
  const end = status === "running" ? Date.now() : terminal ? state.lifecycleMs ?? lastActivity : lastActivity;
  const pendingMs = state.turnStartMs === null ? 0 : Math.max(0, end - state.turnStartMs);
  let durationMs = null;
  if (state.lifecycle) {
    if (!state.missingTurnDuration && (state.lifecycle !== "task_started" || state.turnStartMs !== null)) {
      durationMs = Math.trunc((state.turnDurationMs ?? 0) + pendingMs);
    }
  } else if (meta.startedMs !== null) {
    durationMs = Math.trunc(end - meta.startedMs);
  }
  return {
    job_id: `local-${meta.thread_id}`,
    session_id: meta.session_id,
    thread_id: meta.thread_id,
    parent_thread_id: meta.parent_thread_id,
    source: "codex-cli",
    subcommand: "codex-cli",
    auth_mode: "chatgpt-subscription",
    cwd: meta.cwd,
    model: state.model,
    effort: state.effort,
    ...jobSpeedTier(state.service_tier),
    ...jobThroughput(usage, durationMs),
    status,
    started_at: new Date(meta.startedMs ?? mtimeMs).toISOString(),
    active_turn_started_at: status === "running" && state.lifecycleMs != null
      ? new Date(state.lifecycleMs).toISOString() : null,
    updated_at: new Date(mtimeMs).toISOString(),
    finished_at: terminal ? new Date(state.lifecycleMs ?? mtimeMs).toISOString() : null,
    usage,
    rate_limits: structuredClone(state.rate_limits),
    rollout_path: file,
    estimated_api_usd: cost.estimated_usd,
    cache_savings_usd: cost.cache_savings_usd
  };
}

export async function listLocalCodexSessions({ limit = 50, sinceMs = 0, codexHome } = {}) {
  const rows = await scan({
    limit: limit === Infinity ? Infinity : count(limit, 50), sinceMs: count(sinceMs), codexHome
  });
  return rows.map((row) => sessionJob(row));
}

export async function getLocalSessionUsageSummary({
  period = "30d", sinceMs, ledgerTotalsByThread = new Map(), codexHome
} = {}) {
  if (sinceMs === undefined) {
    sinceMs = 0;
    if (period === "today") sinceMs = new Date().setUTCHours(0, 0, 0, 0);
    if (period === "7d" || period === "30d") sinceMs = Date.now() - parseInt(period, 10) * DAY_MS;
  }
  const rows = await scan({ limit: Infinity, sinceMs, codexHome });
  const summary = {
    period, sessions: [], calls: 0, ...usageCounts(),
    estimated_api_usd: 0, cache_savings_usd: 0, by_model: Object.create(null), by_tier: Object.create(null)
  };
  for (const row of rows) {
    const job = sessionJob(row, sinceMs, ledgerTotalsByThread.get(row.state.meta.thread_id));
    if (!job) continue;
    summary.sessions.push(job);
    summary.calls++;
    for (const k of TOKEN_FIELDS) summary[k] += job.usage[k];
    summary.estimated_api_usd += job.estimated_api_usd;
    summary.cache_savings_usd += job.cache_savings_usd;
    const model = job.model || "unknown";
    const tier = job.service_tier || "default";
    summary.by_model[model] = (summary.by_model[model] || 0) + 1;
    summary.by_tier[tier] = (summary.by_tier[tier] || 0) + 1;
  }
  return summary;
}

// A single world_state or command record can exceed 256 KiB. Stop as soon
// as we have the line window, with a hard byte ceiling for very large rows.
const LOG_SCAN_BYTES = 1024 * 1024;
const LOG_SCAN_LINES = 400;

// Input has LF separators and no final line terminator. Keep the end of long
// raw lines, including when that line was already cut by the disk window.
export function clipRawTail(raw, tailLines, maxChars) {
  const lines = raw.split("\n");
  if (!tailLines || !maxChars) return { text: "", truncated: raw.length > 0 };
  const last = lines.slice(-tailLines).join("\n");
  const text = last.slice(-maxChars).replace(/^[\uDC00-\uDFFF]/, "");
  return { text, truncated: lines.length > tailLines || last.length > text.length };
}

export async function readLogTailWindow(file, { tailLines = 80, maxChars = 16000 } = {}) {
  const lines = count(tailLines, 80);
  const chars = count(maxChars, 16000);
  const empty = { text: "", records: "", offset: 0, truncated: false };
  let handle;
  try {
    handle = await open(file, READ_FLAGS);
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size) return empty;
    // Include a lookbehind byte to distinguish an exact line boundary from
    // a partial JSON record. Both views use the same end-of-file snapshot.
    let end = stat.size;
    const start = Math.max(0, end - Math.max(chars * 4 + 8, LOG_SCAN_BYTES + 1));
    const chunks = [];
    let newlines = 0;
    while (end > start && newlines <= Math.max(lines, LOG_SCAN_LINES)) {
      const buf = Buffer.alloc(Math.min(65536, end - start));
      end -= buf.length;
      let n = 0;
      while (n < buf.length) {
        const { bytesRead } = await handle.read(buf, n, buf.length - n, end + n);
        if (!bytesRead) return empty; // File was truncated during the read.
        n += bytesRead;
      }
      for (let i = buf.indexOf(10); i !== -1; i = buf.indexOf(10, i + 1)) newlines++;
      chunks.push(buf);
    }
    const buf = Buffer.concat(chunks.reverse());
    const rawStart = Math.max(0, buf.length - (chars * 4 + 8));
    const raw = clipRawTail(buf.toString("utf8", rawStart).replace(/\r\n/g, "\n").replace(/\n$/, ""), lines, chars);
    let first = Math.max(0, buf.length - LOG_SCAN_BYTES);
    if ((first || end) && buf[first - 1] !== 10) {
      const newline = buf.indexOf(10, first);
      first = newline < 0 ? buf.length : newline + 1;
    }
    // Keep original line endings so byte offsets give id-less events stable
    // identities as the window advances across polls.
    let cursor = buf.length - (buf.at(-1) === 10 ? 2 : 1);
    for (let i = 1; i <= LOG_SCAN_LINES && cursor >= first; i++) {
      const newline = buf.lastIndexOf(10, cursor);
      if (newline < first) break;
      if (i === LOG_SCAN_LINES) first = newline + 1;
      cursor = newline - 1;
    }
    return { text: raw.text, records: buf.toString("utf8", first), offset: end + first,
      truncated: raw.truncated || rawStart > 0 || end + first > 0 };
  } catch {
    return empty;
  } finally {
    await handle?.close();
  }
}

export async function readSessionTail(file, options) {
  return (await readLogTailWindow(file, options)).text;
}

function logText(value) {
  if (typeof value !== "string") return "";
  return stripVTControlCharacters(value).replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[REDACTED]")
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g, "[REDACTED]")
    .replace(/(\bBearer[ \t]+|\bAuthorization["']?\s*[:=]\s*["']?Basic[ \t]+)[\w.+/=-]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|secret[_-]access[_-]key|private[_-]?key|token|password|secret)["']?\s*[:=]\s*|--(?:api[_-]?key|token|password|secret)\s+)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s&,;}]+)/gi, "$1[REDACTED]")
    .trim();
}

function clipped(text, limit) {
  return text.length <= limit ? text : text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function oneLine(value) {
  return logText(value).replace(/\s+/g, " ");
}

function contentText(value) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map(part => typeof part === "string" ? part : part?.text).filter(s => typeof s === "string").join("\n");
}

function preview(value) {
  if (typeof value === "string" || value == null) return value ?? "";
  // Redact before JSON escaping can obscure quoted shell arguments or
  // turn a multiline private key into a string containing literal escapes.
  return JSON.stringify(value, (key, field) => {
    if (/(?:authorization|api[_-]?key|private[_-]?key|secret[_-]access[_-]key|token|password|secret)$/i.test(key)) {
      return "[REDACTED]";
    }
    return typeof field === "string" ? logText(field) : field;
  });
}

function entry(kind, status, title, summary, detail, meta, summaryLimit = 240) {
  title = oneLine(title);
  summary = oneLine(summary);
  detail = logText(detail);
  meta = oneLine(meta);
  return {
    kind, status, title: clipped(title, 100), summary: clipped(summary, summaryLimit),
    detail: clipped(detail, 1200) || null, meta: clipped(meta, 120) || null,
    previewTruncated: title.length > 100 || summary.length > summaryLimit || detail.length > 1200 || meta.length > 120
  };
}

function messageEntry(kind, title, value, limit) {
  const full = logText(contentText(value));
  if (!full) return null;
  const firstLine = oneLine(full.split("\n", 1)[0]);
  const detail = full !== firstLine || full.length > limit ? full : null;
  return entry(kind, "info", title, firstLine, detail, null, limit);
}

function commandText(command) {
  if (Array.isArray(command)) {
    if (/(?:^|\/)(?:ba|da|z|k)?sh$/.test(command[0]) && /^-[a-z]*c$/.test(command[1])) return command[2];
    // Keep a credential's argv boundary even when its value contains spaces.
    return command.map((arg, index) => /^--(?:api[_-]?key|token|password|secret)$/i.test(command[index - 1])
      ? "[REDACTED]" : arg).join(" ");
  }
  if (typeof command !== "string") return "";
  const shell = command.trim().match(/^(?:\/[^\s]*\/)?(?:ba|da|z|k)?sh\s+-[a-z]*c\s+([\s\S]+)$/);
  if (!shell) return command;
  const inner = shell[1];
  if (!/^['"]/.test(inner)) return inner;
  // Decode the shell-quoted argument as data. A single argument can be made
  // up of adjoining quoted segments (e.g. shlex's quoting of apostrophes).
  const word = /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])|([^\s"'\\]+)/gy;
  let commandWord = "";
  let part;
  while ((part = word.exec(inner))) {
    commandWord += part[1] ?? part[2]?.replace(/\\(["\\$\x60\n])/g, (_, c) => c === "\n" ? "" : c) ?? part[3] ?? part[4];
    if (word.lastIndex === inner.length || /\s/.test(inner[word.lastIndex])) return commandWord;
  }
  return inner; // Incomplete shell quoting in the log.
}

function durationText(ms) {
  return Number.isFinite(ms) && ms >= 0 ? (ms / 1000).toFixed(1).replace(/\.0$/, "") + "s" : "";
}

function fileEntry(item, cwd, running) {
  const changes = Array.isArray(item.changes) ? item.changes :
    Object.entries(item.changes ?? {}).map(([path, change]) => ({ ...change, path }));
  const files = changes.filter(change => typeof change?.path === "string" && change.path);
  const names = [];
  const list = [];
  const diffs = [];
  const actions = new Map();
  for (const change of files) {
    const file = change.path;
    const relative = typeof cwd === "string" && path.isAbsolute(file) ? path.relative(cwd, file) : file;
    const inside = cwd && !path.isAbsolute(relative) && !/^\.\.(?:[/\\]|$)/.test(relative);
    names.push(inside ? relative : file.split(/[/\\]/).slice(-2).join("/"));
    const action = change.type || change.kind?.type || change.kind;
    const label = typeof action === "string" ? action.toLowerCase() : "change";
    actions.set(label, (actions.get(label) || 0) + 1);
    list.push(label + " " + file);
    if (change.unified_diff) diffs.push(file + "\n" + change.unified_diff);
  }
  const count = files.length + (files.length === 1 ? " file" : " files");
  const meta = Array.from(actions, ([label, n]) => n + " " + label + (n === 1 ? "" : "s")).join(" · ");
  return entry("file", running ? "running" : item.status === "failed" ? "error" : "ok",
    (running ? "Editing " : "Edited ") + count, names.join(", "), [list.join("\n"), ...diffs].join("\n\n"), meta);
}

function itemEntry(item, payload, cwd, running) {
  const type = String(item?.type ?? "").replaceAll("_", "").toLowerCase();
  const status = running ? "running" : item.status === "failed" || item.error ? "error" : "ok";
  switch (type) {
    case "commandexecution": {
      const code = item.exit_code ?? item.exitCode;
      const failed = code == null ? item.status === "failed" : Number(code) !== 0;
      const elapsed = Number.isFinite(payload.completed_at_ms) && Number.isFinite(payload.started_at_ms)
        ? payload.completed_at_ms - payload.started_at_ms : item.duration_ms;
      const meta = [code != null && "exit " + code, durationText(elapsed)].filter(Boolean).join(" · ");
      const output = item.aggregated_output || item.output || [item.stdout, item.stderr].filter(Boolean).join("\n");
      const command = commandText(item.command);
      return entry("command", running ? "running" : failed ? "error" : "ok",
        running ? "Running command" : failed ? "Command failed" : "Ran command",
        logText(command).replace(/\n+/g, " ↵ "), contentText(output), meta);
    }
    case "filechange":
      return fileEntry(item, item.cwd || cwd, running);
    case "agentmessage":
      return messageEntry("message", item.phase === "commentary" ? "Progress note" : "Assistant response", item.text || item.content, 200);
    case "usermessage":
      return messageEntry("session", "Prompt", item.content || item.text, 180);
    case "reasoning":
      return messageEntry("thinking", "Thinking", contentText(item.summary_text).trim() || item.text, 200);
    case "mcptoolcall": {
      const error = item.error || item.result?.Err;
      const detail = [preview(error), preview(item.arguments ?? item.args)].filter(Boolean).join("\n");
      return entry("tool", error ? "error" : status, item.server ? "MCP · " + item.server : "MCP tool",
        item.tool || item.name, detail);
    }
    case "subagentactivity":
      return entry("tool", "info", "Subagent activity",
        [item.kind, item.model, item.reasoning_effort, item.agent_path].filter(Boolean).join(" · "));
    case "extension":
    case "websearch": {
      const web = type === "websearch" || item.kind === "web.search";
      return entry("tool", running ? "running" : type === "extension" ? "info" : status,
        web ? "Web search" : item.kind || "Extension", item.query || item.action?.query ||
        (Array.isArray(item.action?.queries) && item.action.queries.join(", ")) || item.action?.url || item.name || item.kind);
    }
    default:
      return null;
  }
}

// Older rollouts only have response items. Pair calls and outputs by call_id
// and suppress system/developer messages and internal response metadata.
function legacyItem(item, previous) {
  switch (item.type) {
    case "message":
      if (item.role === "user") return itemEntry({ ...item, type: "UserMessage" }, {});
      if (item.role !== "assistant") return null;
      return itemEntry({ ...item, type: "AgentMessage" }, {});
    case "agent_message":
      return itemEntry(item, {});
    case "function_call":
    case "custom_tool_call": {
      let args = item.arguments ?? item.input;
      if (typeof args === "string") {
        try { args = JSON.parse(args); } catch { /* Free-form tool input. */ }
      }
      if (item.name === "exec_command" && args?.cmd) {
        return entry("command", "running", "Running command", commandText(args.cmd));
      }
      return entry("tool", "running", "Tool call", item.name, preview(args));
    }
    case "function_call_output":
    case "custom_tool_call_output": {
      const output = contentText(item.output);
      if (previous?.kind === "command") {
        const exit = output.match(/(?:Process exited with code|Exit code:)\s*(-?\d+)/i)?.[1];
        return itemEntry({ type: "CommandExecution", command: previous.summary, exit_code: exit, output }, {});
      }
      return entry("tool", "ok", "Tool result", previous?.summary || item.name || "Tool output", output);
    }
    default:
      return null;
  }
}

function eventEntry(event, payload, context, previous) {
  const type = payload.type;
  switch (type) {
    case "item.started":
    case "item.completed":
    case "item_completed": {
      if (!payload.item) return null;
      const running = type === "item.started";
      const result = itemEntry(payload.item, payload, context.cwd, running);
      if (running && result) result.status = "running";
      return result;
    }
    case "thread_settings_applied": {
      const settings = payload.thread_settings ?? event.payload?.thread_settings ?? event.payload ?? payload;
      const state = {};
      applySettings(state, settings);
      const policy = settings.approval_policy ?? settings.approval;
      const approval = typeof policy === "string" ? policy : Object.keys(policy ?? {})[0];
      const summary = [state.model, jobSpeedTier(state.service_tier).speed_tier_label,
        state.effort && state.effort + " effort", approval && "approval " + approval].filter(Boolean);
      return entry("session", "info", "Session configured", summary.join(" · "));
    }
    case "thread.started":
      return entry("session", "info", "Session started", payload.thread_id);
    case "turn.started":
    case "task_started":
      context.turnStart = timestamp(payload.started_at) ?? timestamp(event.timestamp);
      return entry("turn", "info", "Turn started", payload.collaboration_mode_kind || payload.collaboration_mode?.mode || "Turn started");
    case "task_complete": {
      const start = timestamp(payload.started_at) ?? context.turnStart;
      const end = timestamp(payload.completed_at) ?? timestamp(event.timestamp);
      const elapsed = durationText(payload.duration_ms ?? (start != null && end != null ? end - start : null));
      const message = payload.last_agent_message;
      return entry("complete", "ok", "Turn completed", [elapsed && "Completed in " + elapsed, message].filter(Boolean).join(" · "), message);
    }
    case "turn.completed": {
      const usage = payload.usage ?? {};
      const compact = n => n >= 1000 ? Number((n / 1000).toFixed(1)) + "k" : String(n);
      const tokens = [Number.isFinite(usage.input_tokens) && compact(usage.input_tokens) + " in",
        Number.isFinite(usage.output_tokens) && compact(usage.output_tokens) + " out"].filter(Boolean);
      return entry("complete", "ok", "Turn completed", tokens.join(" · "));
    }
    case "turn_aborted":
    case "turn.failed":
    case "error": {
      const title = type === "turn_aborted" ? "Turn interrupted" : type === "error" ? "Error" : "Turn failed";
      const reason = payload.message || payload.error?.message || payload.reason || preview(payload.error);
      return entry("error", "error", title, reason || title, preview(payload.error) || reason);
    }
    default:
      return event.type === "response_item" ? legacyItem(payload, previous) : null;
  }
}

function logSummary(entries, activeStep) {
  const summary = { total: entries.length, commands: 0, files: 0, tools: 0, messages: 0, errors: 0, warnings: 0, active_step: activeStep };
  for (const e of entries) {
    if (["command", "file", "tool", "message"].includes(e.kind)) summary[e.kind + "s"]++;
    if (e.status === "error") summary.errors++;
    if (e.status === "warn") summary.warnings++;
  }
  return summary;
}

const APPROVAL_CHATTER = /^(?:WARNING:\s*This thread is configured to ask a human\b|-\s*To (?:review requests|change the thread['’]s saved|disable approval prompts)\b)/i;
const KEY_BOUNDARY = /-----(BEGIN|END) [A-Z ]*PRIVATE KEY-----/g;

export function parseJobLogEntries(rawJsonlText, {
  stderrText = "", source = "codex-cli", maxEntries = 60, cwd, hasCompletedItems = false, offset = 0, stderrOffset = 0
} = {}) {
  const rows = [];
  for (const line of rawJsonlText.split("\n")) {
    try {
      const event = JSON.parse(line);
      if (typeof event?.type === "string") rows.push({ event, offset });
      if (completedLogItem(event)) hasCompletedItems = true;
    } catch { /* Non-JSON log text and a live writer's unfinished last line. */ }
    offset += Buffer.byteLength(line) + 1;
  }
  const byId = new Map();
  const started = new Map();
  const running = new Map();
  const context = { cwd, turnStart: null };
  for (const row of rows) {
    const { event } = row;
    const rollout = event.type === "event_msg";
    const legacy = event.type === "response_item";
    if (legacy && hasCompletedItems) continue;
    if (event.type === "session_meta" || event.type === "turn_context") {
      context.cwd = event.payload?.cwd || context.cwd;
      continue;
    }
    let p = rollout || legacy ? event.payload : event;
    if (typeof p?.type !== "string") continue;
    if (p.thread_settings?.cwd) context.cwd = p.thread_settings.cwd;
    const itemId = legacy ? p.call_id || p.id : p.item?.id;
    let key = Number.isSafeInteger(itemId) ? String(itemId) : null;
    if (typeof itemId === "string" && itemId) {
      key = itemId.length <= 128 && logText(itemId) === itemId ? itemId : createHash("sha256").update(itemId).digest("hex");
    }
    const location = Number.isSafeInteger(event.ordinal) ? event.ordinal : row.offset;
    const id = key != null ? source + ":item:" + key : source + ":" + p.type + ":" + location;
    if (p.type === "item.started" && key != null) started.set(id, p.item);
    const completed = p.type === "item.completed" || p.type === "item_completed";
    if (completed && started.has(id)) {
      p = { ...p, item: { ...started.get(id), ...p.item } };
      started.delete(id);
    }
    const result = eventEntry(event, p, context, byId.get(id));
    if (!result) {
      if (completed && running.delete(id)) byId.delete(id);
      continue;
    }
    if (result.kind === "turn" || result.kind === "complete" || ["turn.failed", "turn_aborted", "error"].includes(p.type)) {
      running.clear();
      started.clear();
    } else if (result.status === "running") {
      running.set(id, [result.title, result.summary].filter(Boolean).join(": "));
    } else {
      running.delete(id);
    }
    const ms = timestamp(event.timestamp ?? p.timestamp ?? p.completed_at ?? p.started_at) ??
      (Number.isFinite(p.completed_at_ms) ? p.completed_at_ms : null);
    const iso = ms != null && Number.isFinite(new Date(ms).getTime()) ? new Date(ms).toISOString() : null;
    // Map.set preserves the position of an item.started record on completion.
    byId.set(id, { id, ...result, timestamp: iso });
  }
  // A PEM block can span several stderr entries or begin outside the tail.
  let inKey = stderrOffset > 0 && stderrText.matchAll(KEY_BOUNDARY).next().value?.[1] === "END";
  for (const line of stderrText.split("\n")) {
    const id = source + ":stderr:" + stderrOffset;
    stderrOffset += Buffer.byteLength(line) + 1;
    let visible = "", start = 0;
    for (const boundary of line.matchAll(KEY_BOUNDARY)) {
      if (!inKey) visible += line.slice(start, boundary.index) + "[REDACTED]";
      inKey = boundary[1] === "BEGIN";
      start = boundary.index + boundary[0].length;
    }
    if (!inKey) visible += line.slice(start);
    const message = logText(visible);
    if (!message || APPROVAL_CHATTER.test(message)) continue;
    const error = /\b(?:error|fatal|failed|failure|panic(?:ked)?)\b/i.test(message);
    const e = entry(error ? "error" : "warning", error ? "error" : "warn", error ? "Error" : "Warning", message,
      message.length > 240 ? message : null);
    byId.set(id, { id, ...e, timestamp: null });
  }
  const limit = Math.min(count(maxEntries, 60), 80);
  const latest = limit ? Array.from(byId.values()).slice(-limit) : [];
  const truncated = latest.length < byId.size || latest.some(e => e.previewTruncated);
  const entries = latest.map(({ previewTruncated, ...fields }) => fields);
  return { entries, summary: logSummary(entries, Array.from(running.values()).at(-1) ?? null), truncated };
}
