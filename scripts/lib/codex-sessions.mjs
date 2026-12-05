import { constants as fsFlags, createReadStream } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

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

function processLine(line, state) {
  // Avoid parsing tool output, prompts and embedded media in the common case.
  if (!/"(?:session_meta|turn_context|token_count|task_started|task_complete|turn_aborted)"/.test(line)) return;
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
      startedMs: timestamp(p.timestamp) ?? timestamp(evt.timestamp),
      historyStart: count(p.subagent_history_start_ordinal)
    };
    return;
  }
  if (Number.isInteger(evt.ordinal) && evt.ordinal < (state.meta?.historyStart || 0)) return;

  if (evt.type === "turn_context") {
    for (const key of ["model", "effort", "service_tier"]) {
      if (typeof p[key] === "string") state[key] = p[key];
    }
  } else if (evt.type === "event_msg") {
    if (p.type === "token_count") {
      const raw = p.info?.total_token_usage;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        state.snapshots.push({ ms: timestamp(evt.timestamp), usage: usageCounts(raw) });
      }
      if (p.info && Object.hasOwn(p.info, "rate_limits")) state.rate_limits = p.info.rate_limits;
      else if (Object.hasOwn(p, "rate_limits")) state.rate_limits = p.rate_limits;
    } else if (["task_started", "task_complete", "turn_aborted"].includes(p.type)) {
      state.lifecycle = p.type;
      state.lifecycleMs = timestamp(evt.timestamp);
    }
  }
}

async function readRollout(file, stat) {
  const state = {
    meta: null, snapshots: [], model: null, effort: null, service_tier: null,
    lifecycle: null, lifecycleMs: null, rate_limits: null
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
    service_tier: state.service_tier,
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
