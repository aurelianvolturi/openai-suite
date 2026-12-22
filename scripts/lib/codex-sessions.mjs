import { createHash } from "node:crypto";
import fs, { constants as fsFlags, createReadStream } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";
import zlib from "node:zlib";

import { atomicWriteFileSync } from "./config.mjs";
import { jobSpeedTier, jobThroughput, SESSIONS_INDEX_PATH } from "./constants.mjs";
import { estimateTokenCostUsd } from "./pricing.mjs";

export const HAS_ZSTD = typeof zlib.createZstdDecompress === "function";

const caches = new Map();
const scanDiagnosticsByRoot = new Map();
const DAY_MS = 86_400_000;
const LIVE_MS = 90_000;
const MAX_DATE_MS = 8.64e15;
const INDEX_SCHEMA_VERSION = 2;
const MAX_INDEX_BYTES = 32 * 1024 * 1024;
const MAX_CACHED_SNAPSHOTS = 10_000;
const MAX_DECOMPRESSED_ROLLOUT_BYTES = 512 * 1024 * 1024;
const MAX_JSONL_LINE_BYTES = 16 * 1024 * 1024;
const MAX_ZSTD_CONCURRENCY = 4;
const READ_FLAGS = fsFlags.O_RDONLY | (fsFlags.O_NOFOLLOW || 0) | (fsFlags.O_NONBLOCK || 0);
const DATE_PARTS = [/^\d{4}$/, /^(?:0[1-9]|1[0-2])$/, /^(?:0[1-9]|[12]\d|3[01])$/];
const ROLLOUT_FILE_RE = /^rollout-.+\.jsonl(?:\.zst)?$/;
const TOKEN_FIELDS = [
  "input_tokens", "cached_input_tokens", "cache_write_input_tokens",
  "output_tokens", "reasoning_output_tokens", "total_tokens"
];
const CONFIDENCE_RANK = Object.freeze({ unknown: 0, estimated: 1, override: 2, exact: 3 });

let diskIndexState = { key: null, data: { version: INDEX_SCHEMA_VERSION, roots: {} } };
let activeZstdReaders = 0;
const zstdWaiters = [];

function withZstdSlot(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      activeZstdReaders += 1;
      Promise.resolve().then(fn).then(
        (val) => { release(); resolve(val); },
        (err) => { release(); reject(err); }
      );
    };
    const release = () => {
      activeZstdReaders -= 1;
      const next = zstdWaiters.shift();
      if (next) next();
    };
    if (activeZstdReaders < MAX_ZSTD_CONCURRENCY) run();
    else zstdWaiters.push(run);
  });
}

function isZstdFile(file) {
  return typeof file === "string" && file.endsWith(".zst");
}

function validMs(value) {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS ? value : null;
}

function count(value, fallback = 0) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(n))) : fallback;
}

function timestamp(value) {
  const ms = typeof value === "number"
    ? new Date(value < 1e11 ? value * 1000 : value).getTime()
    : typeof value === "string" ? Date.parse(value) : NaN;
  return validMs(ms);
}

function usageCounts(raw = {}) {
  const usage = Object.fromEntries(TOKEN_FIELDS.map((k) => [k, count(raw[k])]));
  usage.total_tokens = count(raw.total_tokens, usage.input_tokens + usage.output_tokens);
  return usage;
}

function statSignature(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs];
}

function statMatches(stat, sig) {
  return Array.isArray(sig) && sig.length === 5 &&
    stat.dev === sig[0] && stat.ino === sig[1] && stat.size === sig[2] &&
    stat.mtimeMs === sig[3] && stat.ctimeMs === sig[4];
}

function emptyRolloutState() {
  return {
    meta: null,
    snapshots: [],
    model: null,
    effort: null,
    service_tier: null,
    serviceTierSet: false,
    hasCompletedItems: false,
    lifecycle: null,
    lifecycleMs: null,
    lastEventMs: null,
    turnUnnamedDurationMs: 0,
    turnDurationsById: Object.create(null),
    turnStartsById: Object.create(null),
    turnEndsById: Object.create(null),
    completedTurnsCount: 0,
    turnStartMs: null,
    missingUnnamedTurnDuration: false,
    rate_limits: null
  };
}

function noteEventTime(state, ms) {
  if (ms !== null && (state.lastEventMs === null || ms > state.lastEventMs)) {
    state.lastEventMs = ms;
  }
}

function hydrateCachedState(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !raw.meta?.thread_id) return null;
  if (typeof raw.meta.thread_id !== "string" || !raw.meta.thread_id) return null;
  const byId = Object.create(null);
  if (raw.turnDurationsById && typeof raw.turnDurationsById === "object" && !Array.isArray(raw.turnDurationsById)) {
    for (const [k, v] of Object.entries(raw.turnDurationsById)) {
      byId[k] = typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
    }
  }
  const startsById = Object.create(null);
  if (raw.turnStartsById && typeof raw.turnStartsById === "object" && !Array.isArray(raw.turnStartsById)) {
    for (const [k, v] of Object.entries(raw.turnStartsById)) {
      const ms = validMs(v);
      if (ms !== null) startsById[k] = ms;
    }
  }
  const endsById = Object.create(null);
  if (raw.turnEndsById && typeof raw.turnEndsById === "object" && !Array.isArray(raw.turnEndsById)) {
    for (const [k, v] of Object.entries(raw.turnEndsById)) {
      const ms = validMs(v);
      if (ms !== null) endsById[k] = ms;
    }
  }
  if (Array.isArray(raw.snapshots) && raw.snapshots.length > MAX_CACHED_SNAPSHOTS) return null;
  const snapshots = Array.isArray(raw.snapshots)
    ? raw.snapshots.filter((s) => s && typeof s === "object" && s.usage).map((s) => ({
      ms: validMs(s.ms),
      model: typeof s.model === "string" ? s.model : null,
      service_tier: typeof s.service_tier === "string" ? s.service_tier : null,
      usage: usageCounts(s.usage)
    }))
    : [];
  return {
    meta: {
      thread_id: raw.meta.thread_id,
      session_id: typeof raw.meta.session_id === "string" && raw.meta.session_id ? raw.meta.session_id : raw.meta.thread_id,
      parent_thread_id: typeof raw.meta.parent_thread_id === "string" ? raw.meta.parent_thread_id : null,
      cwd: typeof raw.meta.cwd === "string" ? raw.meta.cwd : null,
      startedMs: validMs(raw.meta.startedMs),
      endedMs: validMs(raw.meta.endedMs),
      historyStart: count(raw.meta.historyStart)
    },
    snapshots,
    model: typeof raw.model === "string" ? raw.model : null,
    effort: typeof raw.effort === "string" ? raw.effort : null,
    service_tier: typeof raw.service_tier === "string" ? raw.service_tier : null,
    serviceTierSet: Boolean(raw.serviceTierSet),
    hasCompletedItems: Boolean(raw.hasCompletedItems),
    lifecycle: typeof raw.lifecycle === "string" ? raw.lifecycle : null,
    lifecycleMs: validMs(raw.lifecycleMs),
    lastEventMs: validMs(raw.lastEventMs),
    turnUnnamedDurationMs: count(raw.turnUnnamedDurationMs),
    turnDurationsById: byId,
    turnStartsById: startsById,
    turnEndsById: endsById,
    completedTurnsCount: count(raw.completedTurnsCount),
    turnStartMs: validMs(raw.turnStartMs),
    missingUnnamedTurnDuration: Boolean(raw.missingUnnamedTurnDuration),
    rate_limits: raw.rate_limits ?? null
  };
}

function serializeStateForIndex(state) {
  return {
    meta: state.meta,
    snapshots: state.snapshots,
    model: state.model,
    effort: state.effort,
    service_tier: state.service_tier,
    serviceTierSet: state.serviceTierSet,
    hasCompletedItems: state.hasCompletedItems,
    lifecycle: state.lifecycle,
    lifecycleMs: state.lifecycleMs,
    lastEventMs: state.lastEventMs,
    turnUnnamedDurationMs: state.turnUnnamedDurationMs,
    turnDurationsById: { ...state.turnDurationsById },
    turnStartsById: { ...state.turnStartsById },
    turnEndsById: { ...state.turnEndsById },
    completedTurnsCount: state.completedTurnsCount,
    turnStartMs: state.turnStartMs,
    missingUnnamedTurnDuration: state.missingUnnamedTurnDuration,
    rate_limits: state.rate_limits
  };
}

function resetDiskIndex(key = null) {
  diskIndexState = { key, data: { version: INDEX_SCHEMA_VERSION, roots: {} } };
  return diskIndexState.data;
}

function loadDiskIndex() {
  try {
    const dir = fs.lstatSync(path.dirname(SESSIONS_INDEX_PATH), { throwIfNoEntry: false });
    if (!dir?.isDirectory()) return resetDiskIndex();
    if (process.platform !== "win32") {
      if (process.getuid && dir.uid !== process.getuid()) return resetDiskIndex();
      const privateDir = (dir.mode & 0o077) === 0;
      if (!privateDir && (dir.mode & 0o022) !== 0) return resetDiskIndex();
    }
    const stat = fs.lstatSync(SESSIONS_INDEX_PATH, { throwIfNoEntry: false });
    if (!stat?.isFile()) return resetDiskIndex();
    const key = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join("/");
    if (diskIndexState.key === key) return diskIndexState.data;
    const fd = fs.openSync(SESSIONS_INDEX_PATH, READ_FLAGS);
    let parsed;
    try {
      const fstat = fs.fstatSync(fd);
      if (!fstat.isFile() || fstat.size <= 0 || fstat.size > MAX_INDEX_BYTES) return resetDiskIndex();
      if (process.platform !== "win32") {
        if (process.getuid && fstat.uid !== process.getuid()) return resetDiskIndex();
        if ((fstat.mode & 0o022) !== 0) return resetDiskIndex();
      }
      parsed = JSON.parse(fs.readFileSync(fd, "utf8"));
    } finally {
      fs.closeSync(fd);
    }
    if (parsed?.version === INDEX_SCHEMA_VERSION && parsed.roots && typeof parsed.roots === "object" && !Array.isArray(parsed.roots)) {
      diskIndexState = { key, data: { version: INDEX_SCHEMA_VERSION, roots: parsed.roots } };
      return diskIndexState.data;
    }
    return resetDiskIndex();
  } catch {
    return resetDiskIndex();
  }
}

function saveDiskIndex(root, cache) {
  try {
    const data = loadDiskIndex();
    const nextRoots = {};
    for (const [otherRoot, entries] of Object.entries(data.roots || {})) {
      if (otherRoot === root) continue;
      if (entries && typeof entries === "object" && fs.existsSync(otherRoot)) {
        nextRoots[otherRoot] = entries;
      }
    }
    const rootEntries = {};
    const candidates = [];
    for (const [file, entry] of cache.entries()) {
      if (entry.forTail) continue;
      if (entry.failedReason) {
        candidates.push({ file, mtimeMs: entry.stat.mtimeMs || 0, rec: { stat: statSignature(entry.stat), failed: entry.failedReason } });
      } else if (entry.resolved?.state?.meta?.thread_id) {
        if (entry.resolved.state.snapshots.length > MAX_CACHED_SNAPSHOTS) continue;
        candidates.push({
          file,
          mtimeMs: entry.stat.mtimeMs || 0,
          rec: {
            stat: statSignature(entry.stat),
            state: serializeStateForIndex(entry.resolved.state)
          }
        });
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
    for (const item of candidates) rootEntries[item.file] = item.rec;
    if (Object.keys(rootEntries).length > 0) {
      nextRoots[root] = rootEntries;
    }
    let nextPayload = { version: INDEX_SCHEMA_VERSION, roots: nextRoots };
    let serialized = JSON.stringify(nextPayload);
    // Enforce the loader's MAX_INDEX_BYTES budget by evicting oldest entries first.
    if (Buffer.byteLength(serialized, "utf8") > MAX_INDEX_BYTES) {
      for (const other of Object.keys(nextRoots)) {
        if (other === root) continue;
        delete nextRoots[other];
        serialized = JSON.stringify(nextPayload);
        if (Buffer.byteLength(serialized, "utf8") <= MAX_INDEX_BYTES) break;
      }
      while (Buffer.byteLength(serialized, "utf8") > MAX_INDEX_BYTES && candidates.length > 0) {
        const oldest = candidates.pop();
        delete rootEntries[oldest.file];
        if (Object.keys(rootEntries).length === 0) delete nextRoots[root];
        serialized = JSON.stringify(nextPayload);
      }
      if (Buffer.byteLength(serialized, "utf8") > MAX_INDEX_BYTES) return;
    }
    atomicWriteFileSync(SESSIONS_INDEX_PATH, serialized);
    const stat = fs.lstatSync(SESSIONS_INDEX_PATH, { throwIfNoEntry: false });
    diskIndexState = {
      key: stat ? [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join("/") : null,
      data: nextPayload
    };
  } catch {
    // Persistence is best-effort; read-only PLUGIN_DATA must not block session scans.
  }
}

export function clearSessionsMemoryCache() {
  caches.clear();
  scanDiagnosticsByRoot.clear();
  resetDiskIndex();
}

export function getSkippedCompressedSessionsCount(codexHome) {
  const root = path.resolve(codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
  return scanDiagnosticsByRoot.get(root)?.skippedCompressed || 0;
}

export function getSessionScanDiagnostics(codexHome) {
  const root = path.resolve(codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
  return scanDiagnosticsByRoot.get(root) || { skippedCompressed: 0, corruptCount: 0 };
}

async function findRollouts(dir, paths, stats, depth = 0) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (depth === 0) {
      stats.rootReadable = err?.code === "ENOENT";
    }
    return;
  }
  if (depth === 0) stats.rootReadable = true;
  for (const entry of entries) {
    if (depth < DATE_PARTS.length) {
      if (entry.isDirectory() && DATE_PARTS[depth].test(entry.name)) {
        await findRollouts(path.join(dir, entry.name), paths, stats, depth + 1);
      }
    } else if (entry.isFile() && ROLLOUT_FILE_RE.test(entry.name)) {
      if (!HAS_ZSTD && entry.name.endsWith(".zst")) {
        stats.skippedCompressed += 1;
        continue;
      }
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
      state.serviceTierSet = true;
      return;
    }
    if (Object.hasOwn(s, "service_tier")) resetTier = true;
    for (const tier of ["ultrafast", "fast"]) {
      const flag = tier + "_mode";
      if (s[flag] === true || s.features?.[flag] === true ||
          (Array.isArray(s.features) && s.features.includes(flag))) {
        state.service_tier = tier;
        state.serviceTierSet = true;
        return;
      }
      if ((s[flag] === false || s.features?.[flag] === false) && jobSpeedTier(state.service_tier).service_tier === tier) {
        resetTier = true;
      }
    }
  }
  const mode = typeof collaboration === "string" ? collaboration : collaboration?.mode;
  if (jobSpeedTier(mode).speed_tier_label) {
    state.service_tier = mode;
    state.serviceTierSet = true;
  } else if (resetTier) {
    state.service_tier = null;
    state.serviceTierSet = true;
  }
}

function trackTurn(state, payload, eventTime) {
  const turnId = typeof payload.turn_id === "string" && payload.turn_id;
  if (turnId && Object.hasOwn(state.turnDurationsById, turnId) && state.turnDurationsById[turnId] !== null) return;
  state.lifecycle = payload.type;
  if (payload.type === "task_started") {
    state.turnStartMs = timestamp(payload.started_at) ?? eventTime;
    if (turnId && state.turnStartMs !== null) state.turnStartsById[turnId] = state.turnStartMs;
    state.lifecycleMs = state.turnStartMs;
    noteEventTime(state, state.lifecycleMs);
    return;
  }
  const end = timestamp(payload.completed_at ?? payload.aborted_at ?? payload.ended_at) ?? eventTime;
  const start = (turnId ? state.turnStartsById[turnId] : null) ?? state.turnStartMs ?? timestamp(payload.started_at);
  const exact = payload.duration_ms;
  const elapsed = Number.isFinite(exact) && exact >= 0 ? exact :
    start !== null && end !== null ? Math.max(0, end - start) : null;
  if (turnId) {
    const alreadySeen = Object.hasOwn(state.turnDurationsById, turnId);
    state.turnDurationsById[turnId] = elapsed;
    if (end !== null) state.turnEndsById[turnId] = end;
    if (!alreadySeen) state.completedTurnsCount += 1;
  } else {
    if (elapsed !== null) state.turnUnnamedDurationMs += elapsed;
    else state.missingUnnamedTurnDuration = true;
    state.completedTurnsCount += 1;
  }
  state.turnStartMs = null;
  state.lifecycleMs = end;
  noteEventTime(state, end);
}

function sameUsage(a, b) {
  if (!a || !b) return false;
  return TOKEN_FIELDS.every((k) => a[k] === b[k]);
}

function pushSnapshot(snapshots, next) {
  const prev = snapshots.at(-1);
  // Deduplicate exact-duplicate consecutive readings without discarding valid
  // timestamps needed for arbitrary rolling period cutoffs.
  if (prev && sameUsage(prev.usage, next.usage) && prev.model === next.model && prev.service_tier === next.service_tier) {
    if (prev.ms === null && next.ms !== null) {
      snapshots[snapshots.length - 1] = next;
      return;
    }
    if (next.ms === null || prev.ms === next.ms) return;
  }
  snapshots.push(next);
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
  const evtMs = timestamp(evt.timestamp);
  noteEventTime(state, evtMs);

  if (evt.type === "session_meta") {
    if (state.meta) return; // Fork rollouts can embed additional, ancestral session headers.
    const id = typeof p.id === "string" && p.id ? p.id : p.session_id;
    if (typeof id !== "string" || !id) return;
    const startedMs = timestamp(p.started_at) ?? timestamp(p.timestamp) ?? evtMs;
    const endedMs = timestamp(p.ended_at);
    noteEventTime(state, startedMs);
    noteEventTime(state, endedMs);
    state.meta = {
      thread_id: id,
      session_id: typeof p.session_id === "string" && p.session_id ? p.session_id : id,
      parent_thread_id: p.parent_thread_id || p.forked_from_id || null,
      cwd: typeof p.cwd === "string" ? p.cwd : null,
      startedMs,
      endedMs,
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
        const tier = state.serviceTierSet ? (jobSpeedTier(state.service_tier).service_tier || "default") : null;
        pushSnapshot(state.snapshots, {
          ms: evtMs,
          model: state.model,
          service_tier: tier,
          usage: usageCounts(raw)
        });
      }
      if (p.info && Object.hasOwn(p.info, "rate_limits")) state.rate_limits = p.info.rate_limits;
      else if (Object.hasOwn(p, "rate_limits")) state.rate_limits = p.rate_limits;
    } else if (["task_started", "task_complete", "turn_aborted"].includes(p.type)) {
      trackTurn(state, p, evtMs);
    }
  }
}

function createBoundedLineSplitter(onLine, shouldStop) {
  let partial = [];
  let partialBytes = 0;
  let skippingOversizedLine = false;
  let stopped = false;

  const emitLine = (line) => {
    if (!skippingOversizedLine && line) {
      onLine(line);
      if (shouldStop()) stopped = true;
    }
    partial.length = 0;
    partialBytes = 0;
    skippingOversizedLine = false;
  };

  return {
    get stopped() { return stopped; },
    push(chunk) {
      let start = 0;
      for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
        if (!skippingOversizedLine) {
          const segment = chunk.slice(start, end);
          const segBytes = Buffer.byteLength(segment, "utf8");
          if (partialBytes + segBytes > MAX_JSONL_LINE_BYTES) {
            // This oversized line's terminating newline is at `end`; reset cleanly for the next line.
            partial.length = 0;
            partialBytes = 0;
            skippingOversizedLine = false;
          } else if (partial.length) {
            partial.push(segment);
            emitLine(partial.join(""));
          } else {
            emitLine(segment);
          }
        } else {
          skippingOversizedLine = false;
        }
        if (stopped) return;
        start = end + 1;
      }
      if (start < chunk.length && !skippingOversizedLine) {
        const tail = chunk.slice(start);
        const tailBytes = Buffer.byteLength(tail, "utf8");
        if (partialBytes + tailBytes > MAX_JSONL_LINE_BYTES) {
          skippingOversizedLine = true;
          partial.length = 0;
          partialBytes = 0;
        } else {
          partial.push(tail);
          partialBytes += tailBytes;
        }
      }
    },
    flush(tail = "") {
      if (stopped) return;
      if (tail) this.push(tail);
      if (!stopped && !skippingOversizedLine && partial.length) {
        emitLine(partial.join(""));
      }
    }
  };
}

function readZstdLines(file, stat, onLine, shouldStop) {
  return withZstdSlot(() => new Promise((resolve) => {
    let settled = false;
    let decompressedBytes = 0;
    const decoder = new StringDecoder("utf8");
    const splitter = createBoundedLineSplitter(onLine, shouldStop);
    const raw = createReadStream(file, { flags: READ_FLAGS, end: stat.size - 1 });
    const zstd = zlib.createZstdDecompress();
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      raw.unpipe(zstd);
      raw.destroy();
      zstd.destroy();
      resolve(outcome);
    };
    // Distinguish transient filesystem/FD read errors from deterministic archive corruption.
    raw.on("error", () => finish({ ok: false, reason: null }));
    zstd.on("error", () => finish({ ok: false, reason: "corrupt" }));
    zstd.on("data", (buf) => {
      if (settled) return;
      try {
        decompressedBytes += buf.length;
        if (decompressedBytes > MAX_DECOMPRESSED_ROLLOUT_BYTES) {
          finish({ ok: false, reason: "oversized" });
          return;
        }
        splitter.push(decoder.write(buf));
        if (splitter.stopped) finish({ ok: true });
      } catch {
        finish({ ok: false, reason: "corrupt" });
      }
    });
    zstd.on("end", () => {
      if (settled) return;
      try {
        splitter.flush(decoder.end());
        finish({ ok: true });
      } catch {
        finish({ ok: false, reason: "corrupt" });
      }
    });
    raw.pipe(zstd);
  }));
}

async function readRollout(file, stat, forTail) {
  if (!stat.size) return { row: null, failedReason: null };
  const state = emptyRolloutState();
  const row = { file, mtimeMs: stat.mtimeMs, state };
  const shouldStop = () => Boolean(forTail && state.meta && state.hasCompletedItems);
  if (isZstdFile(file)) {
    if (!HAS_ZSTD) return { row: null, failedReason: null };
    const outcome = await readZstdLines(file, stat, (line) => processLine(line, state), shouldStop);
    return outcome.ok ? { row, failedReason: null } : { row: null, failedReason: outcome.reason ?? null };
  }
  try {
    const stream = createReadStream(file, { flags: READ_FLAGS, encoding: "utf8", end: stat.size - 1 });
    const splitter = createBoundedLineSplitter((line) => processLine(line, state), shouldStop);
    for await (const chunk of stream) {
      splitter.push(chunk);
      if (splitter.stopped) return { row, failedReason: null };
    }
    splitter.flush();
  } catch {
    // Plaintext I/O errors (EMFILE, EACCES, ENOENT) are transient and should retry later.
    return { row: null, failedReason: null };
  }
  return { row, failedReason: null };
}

function hydrateRootCache(root) {
  let cache = caches.get(root);
  if (cache) return cache;
  cache = new Map();
  const disk = loadDiskIndex();
  const saved = disk.roots?.[root];
  if (saved && typeof saved === "object" && !Array.isArray(saved)) {
    for (const [file, rec] of Object.entries(saved)) {
      if (!Array.isArray(rec?.stat) || rec.stat.length !== 5) continue;
      const statObj = {
        dev: rec.stat[0],
        ino: rec.stat[1],
        size: rec.stat[2],
        mtimeMs: rec.stat[3],
        ctimeMs: rec.stat[4]
      };
      if (typeof rec.failed === "string") {
        cache.set(file, { stat: statObj, forTail: false, failedReason: rec.failed, parsed: Promise.resolve(null), resolved: null });
        continue;
      }
      const state = hydrateCachedState(rec.state);
      if (!state) continue;
      const row = { file, mtimeMs: statObj.mtimeMs, state };
      cache.set(file, { stat: statObj, forTail: false, failedReason: null, parsed: Promise.resolve(row), resolved: row });
    }
  }
  caches.set(root, cache);
  return cache;
}

async function parseRollout(file, stat, cache, forTail = false, dirtyFlag = null) {
  const cached = cache.get(file);
  if (cached && (!cached.forTail || forTail) && statMatches(stat, statSignature(cached.stat))) {
    return cached.parsed;
  }
  // The dashboard requests its job list and usage summary concurrently.
  const entry = {
    stat,
    forTail,
    failedReason: null,
    resolved: null,
    parsed: null
  };
  entry.parsed = readRollout(file, stat, forTail).then(({ row, failedReason }) => {
    if (!row) {
      if (failedReason && !forTail) {
        entry.failedReason = failedReason;
        if (dirtyFlag) dirtyFlag.dirty = true;
      } else if (cache.get(file) === entry) {
        cache.delete(file);
        if (dirtyFlag) dirtyFlag.dirty = true;
      }
      return null;
    }
    entry.resolved = row;
    if (!forTail && dirtyFlag) dirtyFlag.dirty = true;
    return row;
  });
  cache.set(file, entry);
  return entry.parsed;
}

function fileMatchesThreadId(file, threadId) {
  if (!threadId) return false;
  const base = path.basename(file);
  const idx = base.indexOf(threadId);
  if (idx === -1) return false;
  const before = idx > 0 ? base[idx - 1] : "-";
  const after = base[idx + threadId.length] || ".";
  return (before === "-" || before === "_") && (after === "." || after === "_");
}

function normalizeSnapshotsMonotonic(rawSnapshots, initialModel, initialTier) {
  const normalized = [];
  const high = usageCounts();
  let activeModel = initialModel || null;
  let activeTier = initialTier || "default";
  for (const snap of rawSnapshots) {
    if (snap.model) activeModel = snap.model;
    if (snap.service_tier) activeTier = snap.service_tier;
    const mono = {};
    for (const key of TOKEN_FIELDS) {
      const val = count(snap.usage?.[key]);
      high[key] = Math.max(high[key], val);
      mono[key] = high[key];
    }
    mono.total_tokens = Math.max(mono.total_tokens, mono.input_tokens + mono.output_tokens);
    high.total_tokens = Math.max(high.total_tokens, mono.total_tokens);
    pushSnapshot(normalized, {
      ms: snap.ms,
      model: activeModel,
      service_tier: activeTier,
      usage: mono
    });
  }
  return normalized;
}

function segmentOrderMs(seg) {
  return seg.state.lastEventMs ?? seg.state.lifecycleMs ?? seg.state.meta.startedMs ?? seg.mtimeMs;
}

function mergeSessionSegments(segments) {
  if (segments.length === 1) {
    const single = segments[0];
    // Start from default/unset settings so later tier/model switches never
    // retroactively reprice earlier snapshots.
    const normSnaps = normalizeSnapshotsMonotonic(single.state.snapshots, null, "default");
    return {
      ...single,
      state: { ...single.state, snapshots: normSnaps }
    };
  }
  const sorted = [...segments].sort((a, b) =>
    segmentOrderMs(a) - segmentOrderMs(b) ||
    (a.state.meta.startedMs ?? a.mtimeMs) - (b.state.meta.startedMs ?? b.mtimeMs) ||
    a.mtimeMs - b.mtimeMs ||
    a.file.localeCompare(b.file)
  );
  const earliest = sorted[0];
  const newest = sorted.at(-1);
  let startedMs = null;
  for (const seg of sorted) {
    const s = seg.state.meta.startedMs;
    if (s !== null && (startedMs === null || s < startedMs)) startedMs = s;
  }
  const merged = emptyRolloutState();
  merged.meta = {
    thread_id: earliest.state.meta.thread_id,
    session_id: earliest.state.meta.session_id,
    parent_thread_id: sorted.find((s) => s.state.meta.parent_thread_id)?.state.meta.parent_thread_id ?? null,
    cwd: [...sorted].reverse().find((s) => s.state.meta.cwd)?.state.meta.cwd ?? null,
    startedMs,
    endedMs: newest.state.meta.endedMs,
    historyStart: earliest.state.meta.historyStart
  };
  let unnamedTurns = 0;
  for (const seg of sorted) {
    const st = seg.state;
    merged.turnUnnamedDurationMs += st.turnUnnamedDurationMs || 0;
    if (st.missingUnnamedTurnDuration) merged.missingUnnamedTurnDuration = true;
    if (st.hasCompletedItems) merged.hasCompletedItems = true;
    noteEventTime(merged, st.lastEventMs);
    for (const [tid, ms] of Object.entries(st.turnStartsById || {})) {
      if (!Object.hasOwn(merged.turnStartsById, tid)) merged.turnStartsById[tid] = ms;
    }
    for (const [tid, ms] of Object.entries(st.turnEndsById || {})) {
      merged.turnEndsById[tid] = ms;
    }
    const idEntries = Object.entries(st.turnDurationsById || {});
    unnamedTurns += Math.max(0, (st.completedTurnsCount || 0) - idEntries.length);
    for (const [tid, dur] of idEntries) {
      if (!Object.hasOwn(merged.turnDurationsById, tid)) {
        merged.turnDurationsById[tid] = dur;
      } else if (merged.turnDurationsById[tid] === null && dur !== null) {
        merged.turnDurationsById[tid] = dur;
      }
    }
  }
  // Reconcile turns whose task_started occurred in an earlier segment and task_complete in a later segment.
  for (const [tid, dur] of Object.entries(merged.turnDurationsById)) {
    if (dur === null && Object.hasOwn(merged.turnStartsById, tid) && Object.hasOwn(merged.turnEndsById, tid)) {
      merged.turnDurationsById[tid] = Math.max(0, merged.turnEndsById[tid] - merged.turnStartsById[tid]);
    }
  }
  merged.completedTurnsCount = unnamedTurns + Object.keys(merged.turnDurationsById).length;

  // Carry forward inherited model & service_tier across segment boundaries and
  // preserve each undated snapshot's original segment timestamp.
  const allSnapshots = [];
  let carriedModel = null;
  let carriedTier = "default";
  for (let segIdx = 0; segIdx < sorted.length; segIdx++) {
    const seg = sorted[segIdx];
    const segFallbackMs = seg.state.lastEventMs ?? seg.mtimeMs;
    const segSnaps = seg.state.snapshots;
    for (let snapIdx = 0; snapIdx < segSnaps.length; snapIdx++) {
      const snap = segSnaps[snapIdx];
      const effModel = snap.model || carriedModel;
      const effTier = snap.service_tier || carriedTier;
      const effMs = snap.ms ?? segFallbackMs;
      if (effModel) carriedModel = effModel;
      if (snap.service_tier) carriedTier = snap.service_tier;
      allSnapshots.push({
        snap: { ...snap, ms: effMs, model: effModel, service_tier: effTier },
        sortMs: effMs,
        segIdx,
        snapIdx
      });
    }
    if (seg.state.model) carriedModel = seg.state.model;
    if (seg.state.serviceTierSet) carriedTier = jobSpeedTier(seg.state.service_tier).service_tier || "default";
  }
  allSnapshots.sort((a, b) => a.sortMs - b.sortMs || a.segIdx - b.segIdx || a.snapIdx - b.snapIdx);
  merged.snapshots = normalizeSnapshotsMonotonic(
    allSnapshots.map((item) => item.snap),
    null,
    "default"
  );

  const reversed = [...sorted].reverse();
  merged.model = reversed.find((s) => s.state.model)?.state.model ?? null;
  merged.effort = reversed.find((s) => s.state.effort)?.state.effort ?? null;
  const tierSeg = reversed.find((s) => s.state.serviceTierSet || s.state.service_tier != null);
  merged.service_tier = tierSeg ? tierSeg.state.service_tier : null;
  merged.serviceTierSet = Boolean(tierSeg);
  const lifeSeg = reversed.find((s) => s.state.lifecycle);
  if (lifeSeg) {
    merged.lifecycle = lifeSeg.state.lifecycle;
    merged.lifecycleMs = lifeSeg.state.lifecycleMs;
    merged.turnStartMs = lifeSeg.state.turnStartMs;
  }
  merged.rate_limits = reversed.find((s) => s.state.rate_limits != null)?.state.rate_limits ?? null;

  return {
    file: newest.file,
    mtimeMs: newest.mtimeMs,
    segment_files: sorted.map((s) => s.file),
    state: merged
  };
}

async function scan({ limit, sinceMs, codexHome, jobId }) {
  const root = path.resolve(codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
  if (!limit) return [];
  const paths = [];
  const discoveryStats = { skippedCompressed: 0, rootReadable: false };
  await findRollouts(root, paths, discoveryStats);
  const cache = hydrateRootCache(root);
  const dirtyFlag = { dirty: false };
  if (!paths.length) {
    if (discoveryStats.rootReadable) {
      const hadEntries = cache.size > 0 || Boolean(loadDiskIndex().roots?.[root]);
      cache.clear();
      caches.delete(root);
      if (hadEntries) saveDiskIndex(root, cache);
    }
    scanDiagnosticsByRoot.set(root, { skippedCompressed: discoveryStats.skippedCompressed, corruptCount: 0 });
    return [];
  }
  const present = new Set(paths);
  for (const file of cache.keys()) {
    if (!present.has(file)) {
      cache.delete(file);
      dirtyFlag.dirty = true;
    }
  }

  const allFiles = [];
  for (let i = 0; i < paths.length; i += 32) {
    await Promise.all(paths.slice(i, i + 32).map(async (file) => {
      try {
        const stat = await lstat(file);
        if (stat.isFile() && stat.size) allFiles.push({ file, stat });
      } catch {
        // A rollout can be archived during discovery.
      }
    }));
  }
  allFiles.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.file.localeCompare(b.file));

  // Fast-path for single-session tail lookup: try stat-validated index hits & filename
  // candidates exclusively before parsing any unrelated fallback files.
  if (jobId !== undefined) {
    const rawId = typeof jobId === "string" && jobId.startsWith("local-") ? jobId.slice(6) : jobId;
    const prioritized = [];
    const fallback = [];
    for (const item of allFiles) {
      const cached = cache.get(item.file);
      const indexMatch = cached && !cached.forTail && cached.resolved &&
        statMatches(item.stat, statSignature(cached.stat)) &&
        cached.resolved.state.meta?.thread_id === rawId;
      if (indexMatch || fileMatchesThreadId(item.file, rawId)) prioritized.push(item);
      else fallback.push(item);
    }
    const checkGroup = async (group) => {
      const matches = [];
      for (let i = 0; i < group.length; i += 8) {
        const batch = group.slice(i, i + 8);
        const rows = await Promise.all(batch.map(({ file, stat }) => parseRollout(file, stat, cache, true)));
        for (let j = 0; j < rows.length; j++) {
          const row = rows[j];
          const id = row?.state.meta?.thread_id;
          if (id && (id === jobId || `local-${id}` === jobId)) matches.push({ row, item: batch[j] });
        }
        if (matches.length && group === fallback) break;
      }
      if (!matches.length) return null;
      if (matches.length === 1) return matches[0].row;
      // When multiple segments match, fully parse them so chronology matches warm scans.
      const fullRows = (await Promise.all(
        matches.map(({ item }) => parseRollout(item.file, item.stat, cache, false, dirtyFlag))
      )).filter(Boolean);
      if (dirtyFlag.dirty) saveDiskIndex(root, cache);
      const ranked = fullRows.length ? fullRows : matches.map((m) => m.row);
      ranked.sort((a, b) => segmentOrderMs(b) - segmentOrderMs(a) || b.mtimeMs - a.mtimeMs);
      return ranked[0];
    };
    const fastMatch = await checkGroup(prioritized);
    if (fastMatch) return [fastMatch];
    const slowMatch = await checkGroup(fallback);
    return slowMatch ? [slowMatch] : [];
  }

  const inWindow = sinceMs ? allFiles.filter(({ stat }) => stat.mtimeMs >= sinceMs) : allFiles;
  const olderFiles = sinceMs ? allFiles.filter(({ stat }) => stat.mtimeMs < sinceMs) : [];
  const segmentsByThread = new Map();
  const threadOrder = [];
  const parsedFiles = new Set();

  const recordRow = (row, allowNewThread) => {
    const id = row?.state.meta?.thread_id;
    if (!id) return;
    if (!segmentsByThread.has(id)) {
      if (!allowNewThread) return;
      segmentsByThread.set(id, []);
      threadOrder.push(id);
    }
    segmentsByThread.get(id).push(row);
  };

  for (let i = 0; i < inWindow.length && threadOrder.length < limit;) {
    const batchSize = limit === Infinity ? 16 : Math.min(8, Math.max(1, limit - threadOrder.length));
    const batch = inWindow.slice(i, i + batchSize);
    const rows = await Promise.all(batch.map(({ file, stat }) => {
      parsedFiles.add(file);
      return parseRollout(file, stat, cache, false, dirtyFlag);
    }));
    for (const row of rows) {
      recordRow(row, threadOrder.length < limit);
    }
    i += batch.length;
  }

  // Pull in any remaining segments belonging to the selected threads (including
  // older pre-window segments needed for exact baseline snapshots and started_at).
  const remaining = [...inWindow.filter(({ file }) => !parsedFiles.has(file)), ...olderFiles];
  const selectedIds = new Set(threadOrder);
  if (selectedIds.size > 0 && remaining.length > 0) {
    const companionCandidates = remaining.filter(({ file, stat }) => {
      const cached = cache.get(file);
      if (cached && !cached.forTail && cached.resolved && statMatches(stat, statSignature(cached.stat))) {
        return selectedIds.has(cached.resolved.state.meta?.thread_id);
      }
      for (const id of selectedIds) {
        if (fileMatchesThreadId(file, id)) return true;
      }
      return false;
    });
    for (let i = 0; i < companionCandidates.length; i += 16) {
      const batch = companionCandidates.slice(i, i + 16);
      const rows = await Promise.all(batch.map(({ file, stat }) => parseRollout(file, stat, cache, false, dirtyFlag)));
      for (const row of rows) recordRow(row, false);
    }
  }

  let corruptCount = 0;
  for (const entry of cache.values()) {
    if (entry.failedReason) corruptCount += 1;
  }
  scanDiagnosticsByRoot.set(root, { skippedCompressed: discoveryStats.skippedCompressed, corruptCount });

  if (dirtyFlag.dirty) saveDiskIndex(root, cache);

  return threadOrder.map((id) => mergeSessionSegments(segmentsByThread.get(id)));
}

export async function findLocalSessionLog(jobId, codexHome) {
  const [row] = await scan({ limit: 1, sinceMs: 0, codexHome, jobId });
  if (!row) return null;
  const { meta, hasCompletedItems } = row.state;
  return { job_id: `local-${meta.thread_id}`, file: row.file, cwd: meta.cwd, hasCompletedItems };
}

function worstConfidence(a, b) {
  return (CONFIDENCE_RANK[a] ?? 0) <= (CONFIDENCE_RANK[b] ?? 0) ? a : b;
}

function mergeRanges(ranges) {
  if (!ranges.length) return [];
  const sorted = [...ranges].filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  if (!sorted.length) return [];
  const merged = [sorted[0].slice()];
  for (let i = 1; i < sorted.length; i++) {
    const last = merged.at(-1);
    if (sorted[i][0] <= last[1]) last[1] = Math.max(last[1], sorted[i][1]);
    else merged.push(sorted[i].slice());
  }
  return merged;
}

function uncoveredLength(start, end, coveredRanges) {
  if (end <= start) return 0;
  if (!coveredRanges.length) return end - start;
  let overlap = 0;
  for (const [a, b] of coveredRanges) {
    if (b <= start) continue;
    if (a >= end) break;
    overlap += Math.min(end, b) - Math.max(start, a);
  }
  return Math.max(0, (end - start) - overlap);
}

function buildCoveredRangesByField(ledgerTotals, sinceMs, { hasPrePeriodSnapshot, threadStartedBeforePeriod, firstInPeriodUsage }) {
  const byField = Object.fromEntries(TOKEN_FIELDS.map((k) => [k, []]));
  if (!ledgerTotals) return { byField, boundaryInferred: false };
  let boundaryInferred = false;
  if (Array.isArray(ledgerTotals.ranges) && ledgerTotals.ranges.length > 0) {
    for (const r of ledgerTotals.ranges) {
      for (const key of TOKEN_FIELDS) {
        const s = count(r.start?.[key]);
        const e = count(r.end?.[key]);
        if (e > s) byField[key].push([s, e]);
      }
      // Only infer a pre-period [0, baseline] prefix when a thread predates the
      // reporting period, has no pre-period snapshot on disk, and has no observed
      // in-period snapshot below the baseline (e.g., deleted historical segment).
      if (sinceMs > 0 && !hasPrePeriodSnapshot && threadStartedBeforePeriod && r.in_period && r.baseline) {
        for (const key of TOKEN_FIELDS) {
          const b = count(r.baseline[key]);
          const firstObserved = firstInPeriodUsage ? count(firstInPeriodUsage[key]) : 0;
          if (b > 0 && firstObserved >= b) {
            byField[key].push([0, b]);
            boundaryInferred = true;
          }
        }
      }
    }
  } else {
    // Legacy/direct caller passing flat totals without range arrays.
    for (const key of TOKEN_FIELDS) {
      const total = count(ledgerTotals[key]);
      if (total > 0) byField[key].push([0, total]);
    }
  }
  for (const key of TOKEN_FIELDS) byField[key] = mergeRanges(byField[key]);
  return { byField, boundaryInferred };
}

function sanitizeBucketUsage(u) {
  u.cached_input_tokens = Math.min(u.cached_input_tokens, u.input_tokens);
  u.cache_write_input_tokens = Math.min(u.cache_write_input_tokens, Math.max(0, u.input_tokens - u.cached_input_tokens));
  u.reasoning_output_tokens = Math.min(u.reasoning_output_tokens, u.output_tokens);
  u.total_tokens = Math.max(u.total_tokens, u.input_tokens + u.output_tokens);
  return u;
}

function computeResidualUsageAndBuckets(state, mtimeMs, sinceMs, ledgerTotals, fallbackTier) {
  const snapshots = state.snapshots || [];
  const hasPrePeriodSnapshot = Boolean(sinceMs && snapshots.some((s) => (s.ms ?? mtimeMs) < sinceMs));
  const firstInPeriodSnap = sinceMs ? snapshots.find((s) => (s.ms ?? mtimeMs) >= sinceMs) : snapshots[0];
  const threadStartedBeforePeriod = Boolean(
    sinceMs && (state.meta?.startedMs === null || state.meta?.startedMs < sinceMs)
  );
  const { byField: coveredRanges, boundaryInferred } = buildCoveredRangesByField(
    ledgerTotals,
    sinceMs,
    {
      hasPrePeriodSnapshot,
      threadStartedBeforePeriod,
      firstInPeriodUsage: firstInPeriodSnap?.usage ?? null
    }
  );

  const prev = usageCounts();
  const grouped = new Map();
  const netUsage = usageCounts();

  for (const snap of snapshots) {
    const start = { ...prev };
    const end = {};
    for (const key of TOKEN_FIELDS) {
      const val = count(snap.usage?.[key]);
      end[key] = Math.max(start[key], val);
      prev[key] = end[key];
    }
    if (sinceMs && (snap.ms ?? mtimeMs) < sinceMs) continue;
    const residual = {};
    let hasPositive = false;
    for (const key of TOKEN_FIELDS) {
      const uncov = uncoveredLength(start[key], end[key], coveredRanges[key]);
      residual[key] = uncov;
      if (uncov > 0) hasPositive = true;
    }
    if (!hasPositive) continue;
    sanitizeBucketUsage(residual);
    if (ledgerTotals?.calls) {
      residual.total_tokens = residual.input_tokens + residual.output_tokens;
      if (!TOKEN_FIELDS.some((k) => residual[k] > 0)) continue;
    }
    const model = snap.model || state.model || null;
    const tier = snap.service_tier || fallbackTier || "default";
    const key = `${model || ""}\0${tier}`;
    if (!grouped.has(key)) {
      grouped.set(key, { model, service_tier: tier, usage: usageCounts() });
    }
    const target = grouped.get(key);
    for (const field of TOKEN_FIELDS) {
      target.usage[field] += residual[field];
      netUsage[field] += residual[field];
    }
  }

  if (ledgerTotals?.calls) {
    netUsage.total_tokens = netUsage.input_tokens + netUsage.output_tokens;
  }

  const buckets = [];
  for (const item of grouped.values()) {
    sanitizeBucketUsage(item.usage);
    const cost = estimateTokenCostUsd({
      model: item.model,
      service_tier: item.service_tier,
      ...item.usage
    });
    const confidence = boundaryInferred
      ? worstConfidence(cost.pricing_confidence, "estimated")
      : cost.pricing_confidence;
    buckets.push({
      model: item.model,
      service_tier: item.service_tier,
      usage: item.usage,
      estimated_api_usd: cost.estimated_usd,
      cache_savings_usd: cost.cache_savings_usd,
      priced: cost.priced,
      pricing_confidence: confidence
    });
  }
  return { usage: netUsage, buckets, boundaryInferred };
}

function hasMissingTurnDuration(state) {
  if (state.missingUnnamedTurnDuration) return true;
  for (const value of Object.values(state.turnDurationsById || {})) {
    if (value === null) return true;
  }
  return false;
}

function totalTurnDurationMs(state) {
  let sum = state.turnUnnamedDurationMs || 0;
  for (const value of Object.values(state.turnDurationsById || {})) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) sum += value;
  }
  return sum;
}

function sessionJob(row, sinceMs = 0, ledgerTotals) {
  const { file, state, mtimeMs } = row;
  const meta = state.meta;
  const tierMeta = jobSpeedTier(state.service_tier);
  const { usage, buckets, boundaryInferred } = computeResidualUsageAndBuckets(
    state, mtimeMs, sinceMs, ledgerTotals, tierMeta.service_tier || "default"
  );
  if (ledgerTotals?.calls && !TOKEN_FIELDS.some((key) => usage[key] > 0)) return null;

  let estimatedApiUsd = 0;
  let cacheSavingsUsd = 0;
  let pricingConfidence = null;
  let priced = true;
  if (buckets.length > 0) {
    for (const bucket of buckets) {
      estimatedApiUsd += bucket.estimated_api_usd;
      cacheSavingsUsd += bucket.cache_savings_usd;
      if (!bucket.priced) priced = false;
      pricingConfidence = pricingConfidence === null
        ? bucket.pricing_confidence
        : worstConfidence(pricingConfidence, bucket.pricing_confidence);
    }
  } else {
    const cost = estimateTokenCostUsd({
      model: state.model,
      service_tier: tierMeta.service_tier || "default",
      ...usage
    });
    estimatedApiUsd = cost.estimated_usd;
    cacheSavingsUsd = cost.cache_savings_usd;
    priced = cost.priced;
    pricingConfidence = boundaryInferred
      ? worstConfidence(cost.pricing_confidence, "estimated")
      : cost.pricing_confidence;
  }

  const modelsUsed = [...new Set([
    ...buckets.map((b) => b.model).filter(Boolean),
    ...(state.model ? [state.model] : [])
  ])];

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
    if (!hasMissingTurnDuration(state) && (state.lifecycle !== "task_started" || state.turnStartMs !== null)) {
      durationMs = Math.trunc(totalTurnDurationMs(state) + pendingMs);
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
    models_used: modelsUsed,
    effort: state.effort,
    ...tierMeta,
    ...jobThroughput(usage, durationMs),
    status,
    started_at: new Date(meta.startedMs ?? mtimeMs).toISOString(),
    active_turn_started_at: status === "running" && state.lifecycleMs != null
      ? new Date(state.lifecycleMs).toISOString() : null,
    updated_at: new Date(mtimeMs).toISOString(),
    finished_at: terminal ? new Date(state.lifecycleMs ?? mtimeMs).toISOString() : null,
    usage,
    usage_by_bucket: buckets,
    rate_limits: structuredClone(state.rate_limits),
    rollout_path: file,
    estimated_api_usd: estimatedApiUsd,
    cache_savings_usd: cacheSavingsUsd,
    priced,
    pricing_confidence: pricingConfidence ?? "unknown"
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
  const diag = getSessionScanDiagnostics(codexHome);
  const summary = {
    period, sessions: [], calls: 0, ...usageCounts(),
    estimated_api_usd: 0, cache_savings_usd: 0,
    by_model: Object.create(null), by_tier: Object.create(null),
    skipped_compressed_sessions_count: diag.skippedCompressed,
    corrupt_sessions_count: diag.corruptCount
  };
  for (const row of rows) {
    const job = sessionJob(row, sinceMs, ledgerTotalsByThread.get(row.state.meta.thread_id));
    if (!job) continue;
    summary.sessions.push(job);
    summary.calls++;
    for (const k of TOKEN_FIELDS) summary[k] += job.usage[k];
    summary.estimated_api_usd += job.estimated_api_usd;
    summary.cache_savings_usd += job.cache_savings_usd;
    const seenModels = new Set();
    const seenTiers = new Set();
    const buckets = job.usage_by_bucket?.length
      ? job.usage_by_bucket
      : [{ model: job.model, service_tier: job.service_tier }];
    for (const bucket of buckets) {
      const model = bucket.model || "unknown";
      const tier = bucket.service_tier || "default";
      if (!seenModels.has(model)) {
        seenModels.add(model);
        summary.by_model[model] = (summary.by_model[model] || 0) + 1;
      }
      if (!seenTiers.has(tier)) {
        seenTiers.add(tier);
        summary.by_tier[tier] = (summary.by_tier[tier] || 0) + 1;
      }
    }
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

function buildTailWindowResult(buf, end, lines, chars) {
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
  return {
    text: raw.text,
    records: buf.toString("utf8", first),
    offset: end + first,
    truncated: raw.truncated || rawStart > 0 || end + first > 0
  };
}

async function readZstdTailWindow(file, lines, chars) {
  const empty = { text: "", records: "", offset: 0, truncated: false };
  if (!HAS_ZSTD) return empty;
  let stat;
  try {
    stat = await lstat(file);
    if (!stat.isFile() || !stat.size) return empty;
  } catch {
    return empty;
  }
  const windowBytes = Math.max(chars * 4 + 8, LOG_SCAN_BYTES + 1);
  return withZstdSlot(() => new Promise((resolve) => {
    let settled = false;
    let totalBytes = 0;
    const chunks = [];
    let bufferedBytes = 0;
    const raw = createReadStream(file, { flags: READ_FLAGS, end: stat.size - 1 });
    const zstd = zlib.createZstdDecompress();
    const fail = () => {
      if (settled) return;
      settled = true;
      raw.unpipe(zstd);
      raw.destroy();
      zstd.destroy();
      resolve(empty);
    };
    raw.on("error", fail);
    zstd.on("error", fail);
    zstd.on("data", (buf) => {
      if (settled) return;
      try {
        totalBytes += buf.length;
        if (totalBytes > MAX_DECOMPRESSED_ROLLOUT_BYTES) {
          fail();
          return;
        }
        chunks.push(buf);
        bufferedBytes += buf.length;
        while (chunks.length > 1 && bufferedBytes - chunks[0].length >= windowBytes) {
          bufferedBytes -= chunks.shift().length;
        }
      } catch {
        fail();
      }
    });
    zstd.on("end", () => {
      if (settled) return;
      try {
        settled = true;
        raw.unpipe(zstd);
        raw.destroy();
        zstd.destroy();
        if (!totalBytes) {
          resolve(empty);
          return;
        }
        const joined = Buffer.concat(chunks);
        const trim = Math.max(0, joined.length - windowBytes);
        const buf = trim ? joined.subarray(trim) : joined;
        const end = totalBytes - buf.length;
        resolve(buildTailWindowResult(buf, end, lines, chars));
      } catch {
        resolve(empty);
      }
    });
    raw.pipe(zstd);
  }));
}

export async function readLogTailWindow(file, { tailLines = 80, maxChars = 16000 } = {}) {
  const lines = count(tailLines, 80);
  const chars = count(maxChars, 16000);
  if (isZstdFile(file)) {
    return readZstdTailWindow(file, lines, chars);
  }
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
    return buildTailWindowResult(buf, end, lines, chars);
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
