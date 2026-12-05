import { constants as fsFlags, createReadStream } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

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

function processLine(line, state) {
  // Avoid parsing tool output, prompts and embedded media in the common case.
  if (!/"(?:session_meta|turn_context|thread_settings_applied|collaboration_mode|fast_mode|ultrafast_mode|token_count|task_started|task_complete|turn_aborted)"/.test(line)) return;
  let evt;
  try {
    evt = JSON.parse(line);
  } catch {
    return; // A live writer can leave the final line incomplete.
  }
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

async function readRollout(file, stat) {
  const state = {
    meta: null, snapshots: [], model: null, effort: null, service_tier: null,
    lifecycle: null, lifecycleMs: null, turnDurationMs: null, turnStartMs: null,
    missingTurnDuration: false, finishedTurns: new Set(), rate_limits: null
  };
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
        start = end + 1;
      }
      if (start < chunk.length) partial.push(chunk.slice(start));
    }
    if (partial.length) processLine(partial.join(""), state);
  } catch {
    return null;
  }
  return { file, mtimeMs: stat.mtimeMs, state };
}

async function parseRollout(file, stat, cache) {
  const cached = cache.get(file);
  if (cached && stat.mtimeMs === cached.stat.mtimeMs && stat.size === cached.stat.size &&
      stat.ino === cached.stat.ino && stat.ctimeMs === cached.stat.ctimeMs) return cached.parsed;
  // The dashboard requests its job list and usage summary concurrently.
  const entry = { stat, parsed: readRollout(file, stat) };
  cache.set(file, entry);
  const result = await entry.parsed;
  if (!result && cache.get(file) === entry) cache.delete(file);
  return result;
}

async function scan({ limit, sinceMs, codexHome }) {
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
    const rows = await Promise.all(batch.map(({ file, stat }) => parseRollout(file, stat, cache)));
    for (const row of rows) {
      const id = row?.state.meta?.thread_id;
      if (id && !sessions.has(id)) sessions.set(id, row);
    }
    i += batch.length;
  }
  return [...sessions.values()];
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

export async function readSessionTail(rolloutPath, { tailLines = 80, maxChars = 16000 } = {}) {
  const lines = count(tailLines, 80);
  const chars = count(maxChars, 16000);
  if (!lines || !chars) return "";
  let handle;
  try {
    handle = await open(rolloutPath, READ_FLAGS);
    const stat = await handle.stat();
    if (!stat.isFile()) return "";
    // Four bytes per character covers UTF-8. Read backwards for small tails of long logs.
    let end = stat.size;
    const start = Math.max(0, end - (chars * 4 + 8));
    const chunks = [];
    let newlines = 0;
    while (end > start && newlines <= lines) {
      const buf = Buffer.alloc(Math.min(16384, end - start));
      end -= buf.length;
      const { bytesRead } = await handle.read(buf, 0, buf.length, end);
      const slice = buf.subarray(0, bytesRead);
      for (const b of slice) if (b === 10) newlines++;
      chunks.push(slice);
    }
    const text = Buffer.concat(chunks.reverse()).toString("utf8").replace(/\r?\n$/, "");
    const tail = text.split(/\r?\n/).slice(-lines).join("\n").slice(-chars);
    return tail.replace(/^[\uDC00-\uDFFF]/, "");
  } catch {
    return "";
  } finally {
    await handle?.close();
  }
}
