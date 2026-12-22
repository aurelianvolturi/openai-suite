import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  ASSETS_MANIFEST_PATH,
  JOB_RETENTION_DAYS,
  JOBS_DIR,
  JOBS_TMP_DIR,
  jobSpeedTier,
  jobThroughput,
  MAX_JOBS_RETAINED,
  MAX_REVIEWS_RETAINED,
  REVIEWS_MANIFEST_PATH,
  USAGE_LEDGER_PATH,
  VALID_JOB_ID_RE
} from "./constants.mjs";
import { atomicWriteFileSync, ensurePrivateDir, ensurePrivateDirSync } from "./config.mjs";
import {
  clipRawTail, findLocalSessionLog, getLocalSessionUsageSummary, listLocalCodexSessions, parseJobLogEntries, readLogTailWindow
} from "./codex-sessions.mjs";
import { estimateTokenCostUsd } from "./pricing.mjs";

const TOKEN_FIELDS = [
  "input_tokens", "cached_input_tokens", "cache_write_input_tokens",
  "output_tokens", "reasoning_output_tokens"
];
const DAY_MS = 86_400_000;
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const newCounts = () => Object.create(null);

function quantity(value) {
  if (typeof value !== "number" && typeof value !== "string") return 0;
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, n)) : 0;
}

function pageSize(value) {
  return value === Infinity ? Infinity : Math.floor(quantity(value));
}

function timestamp(value) {
  if (typeof value === "number") return new Date(value).getTime();
  return typeof value === "string" ? Date.parse(value) : NaN;
}

export function nowIso() {
  return new Date().toISOString();
}

export function isValidJobId(jobId) {
  return typeof jobId === "string" && VALID_JOB_ID_RE.test(jobId);
}

export function assertValidJobId(jobId) {
  if (!isValidJobId(jobId)) throw new Error(`Invalid job_id format: ${String(jobId)}`);
  return jobId;
}

export function ensureJobsDirSync(dirPath = JOBS_DIR) {
  ensurePrivateDirSync(dirPath);
  if (dirPath === JOBS_DIR) ensurePrivateDirSync(JOBS_TMP_DIR);
}

export { atomicWriteFileSync };

function mcpDurationMs(job, status) {
  if (status !== "running" && Number.isFinite(job.duration_ms) && job.duration_ms >= 0) return job.duration_ms;
  const end = status === "running" ? Date.now() : timestamp(job.finished_at ?? job.updated_at);
  const elapsed = end - timestamp(job.started_at);
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null;
}

function usageSnapshot(usage) {
  const out = {};
  for (const key of TOKEN_FIELDS) out[key] = quantity(usage?.[key]);
  out.total_tokens = quantity(usage?.total_tokens ?? (out.input_tokens + out.output_tokens));
  return out;
}

// Capture all token counters before spawning a resume. With --last the CLI only
// identifies the selected thread after it starts.
export async function readResumeBaselines(codexHome) {
  const [sessions, ledger] = await Promise.all([
    listLocalCodexSessions({ codexHome, limit: Infinity }), readOptional(USAGE_LEDGER_PATH).catch(() => "")
  ]);
  const byThread = new Map();
  function observe(threadId, usage) {
    const previous = byThread.get(threadId);
    const current = usageSnapshot(usage);
    const merged = {};
    for (const key of [...TOKEN_FIELDS, "total_tokens"]) {
      merged[key] = Math.max(previous?.[key] ?? 0, current[key]);
    }
    byThread.set(threadId, merged);
  }
  for (const { rec } of parseLedger(ledger)) {
    if (rec?.thread_id && rec.cumulative_usage) observe(rec.thread_id, rec.cumulative_usage);
  }
  for (const session of sessions) observe(session.thread_id, session.usage);
  return byThread;
}

export function resolveResumeBaseline(job) {
  if (job?.subcommand !== "resume" || !isRecord(job.usage_at_start)) return null;
  const before = job.usage_at_start;
  if (Object.hasOwn(before, "input_tokens")) {
    return Object.fromEntries(TOKEN_FIELDS.map((key) => [key, quantity(before[key])]));
  }
  // Legacy v2.1 job records only captured output_tokens and total_tokens.
  // Derive consistent baseline counters from incrementalJobUsage rather than
  // fabricating zero input tokens.
  if (!isRecord(job.usage)) return null;
  const current = usageSnapshot(job.usage);
  const delta = incrementalJobUsage(job);
  if (!delta) return null;
  return Object.fromEntries(TOKEN_FIELDS.map((key) => [key, Math.max(0, current[key] - quantity(delta[key]))]));
}

export function incrementalJobUsage(job) {
  if (!job?.usage) return null;
  if (job.subcommand !== "resume") return job.usage;
  const before = job.usage_at_start;
  if (!isRecord(before)) return job.usage;
  const current = usageSnapshot(job.usage);
  const hasFullBaseline = Object.hasOwn(before, "input_tokens");
  if (hasFullBaseline) {
    const delta = {};
    for (const key of [...TOKEN_FIELDS, "total_tokens"]) {
      delta[key] = Math.max(0, current[key] - quantity(before[key]));
    }
    return delta;
  }
  // Legacy v2.1 job records only captured output_tokens and total_tokens.
  const deltaOutput = Math.max(0, current.output_tokens - quantity(before.output_tokens));
  const deltaTotal = Math.max(0, current.total_tokens - quantity(before.total_tokens));
  const deltaInput = Math.min(current.input_tokens, Math.max(0, deltaTotal - deltaOutput));
  const deltaCached = Math.min(current.cached_input_tokens, deltaInput);
  const deltaCacheWrite = Math.min(current.cache_write_input_tokens, Math.max(0, deltaInput - deltaCached));
  return {
    ...current,
    input_tokens: deltaInput,
    cached_input_tokens: deltaCached,
    cache_write_input_tokens: deltaCacheWrite,
    output_tokens: deltaOutput,
    reasoning_output_tokens: Math.min(current.reasoning_output_tokens, deltaOutput),
    total_tokens: deltaTotal
  };
}

export function mcpJobThroughput(job, durationMs) {
  if (job.subcommand !== "resume") return jobThroughput(job.usage, durationMs);
  if (!isRecord(job.usage_at_start)) return jobThroughput(null, durationMs);
  const delta = incrementalJobUsage(job);
  return jobThroughput(delta, durationMs);
}

export function saveJobRecord(job, jobsDir = JOBS_DIR) {
  assertValidJobId(job.job_id);
  const record = job.finished_at ? { ...job, duration_ms: mcpDurationMs(job, job.status) } : job;
  atomicWriteFileSync(path.join(jobsDir, `${job.job_id}.json`), JSON.stringify(record, null, 2));
}

export function saveOutputArtifact(prefixOrJobId, text, jobsDir = JOBS_DIR) {
  if (!text) return null;
  const safeName = String(prefixOrJobId).replace(/[^a-zA-Z0-9_-]/g, "_");
  const dir = /^(?:schema|last|resume|fork|review)-/.test(safeName) ? path.join(jobsDir, ".tmp") : jobsDir;
  try {
    const file = path.join(dir, `${safeName}.output.md`);
    atomicWriteFileSync(file, text);
    return file;
  } catch {
    return null;
  }
}

export function readJobRecord(jobId, jobsDir = JOBS_DIR) {
  if (!isValidJobId(jobId)) return null;
  const file = path.join(jobsDir, `${jobId}.json`);
  try {
    ensurePrivateDirSync(jobsDir);
    if (!fs.lstatSync(file).isFile()) return null;
    const job = JSON.parse(fs.readFileSync(file, "utf8"));
    return isRecord(job) && job.job_id === jobId ? job : null;
  } catch {
    return null;
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function jobProcessAlive(job) {
  // The runner owns the job during 429 backoff, between child processes.
  return isProcessAlive(job.pid) || isProcessAlive(job.owner_pid);
}

async function scanJobRecords(jobsDir) {
  await ensurePrivateDir(jobsDir);
  let entries;
  try {
    entries = await fsp.readdir(jobsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const result = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith("codex-") || !entry.name.endsWith(".json")) continue;
    const id = entry.name.slice(0, -5);
    if (!isValidJobId(id)) continue;
    const file = path.join(jobsDir, entry.name);
    try {
      const job = JSON.parse(await fsp.readFile(file, "utf8"));
      if (isRecord(job) && job.job_id === id) result.push(job);
    } catch {
      // Ignore incomplete or concurrently removed records.
    }
  }
  return result;
}

export async function reconcileStaleJobs(activeJobIds = new Set(), jobsDir = JOBS_DIR) {
  let reconciled = 0;
  for (const job of await scanJobRecords(jobsDir)) {
    if (job.status !== "running" || activeJobIds.has(job.job_id) || jobProcessAlive(job)) continue;
    // The writer may have published its terminal record during the directory scan.
    const current = readJobRecord(job.job_id, jobsDir);
    if (current?.status !== "running" || jobProcessAlive(current)) continue;
    current.status = "interrupted";
    current.finished_at ||= nowIso();
    current.errors = [...(Array.isArray(current.errors) ? current.errors : []),
      "Process exited unexpectedly or MCP server restarted before completion."];
    saveJobRecord(current, jobsDir);
    reconciled++;
  }
  return reconciled;
}

export async function listJobRecords(limit = 20, jobsDir = JOBS_DIR) {
  const jobs = await scanJobRecords(jobsDir);
  jobs.sort((a, b) => String(b.started_at || "").localeCompare(String(a.started_at || "")));
  return jobs.slice(0, pageSize(limit));
}

export async function pruneJobArtifacts({
  jobsDir = JOBS_DIR,
  maxJobs = MAX_JOBS_RETAINED,
  retentionDays = JOB_RETENTION_DAYS,
  activeJobIds = new Set()
} = {}) {
  const cutoffMs = Date.now() - retentionDays * DAY_MS;
  const records = [];
  for (const job of await scanJobRecords(jobsDir)) {
    try {
      const stat = await fsp.lstat(path.join(jobsDir, `${job.job_id}.json`));
      if (stat.isFile()) records.push({ job, mtimeMs: stat.mtimeMs });
    } catch {
      // Another pruning process removed this record.
    }
  }
  records.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let removedJobs = 0;
  let removedFiles = 0;
  for (const [index, { job, mtimeMs }] of records.entries()) {
    if (index < maxJobs && mtimeMs >= cutoffMs) continue;
    if (activeJobIds.has(job.job_id) || (job.status === "running" && jobProcessAlive(job))) continue;
    for (const suffix of [".json", ".jsonl", ".stderr.log", ".output.md"]) {
      try {
        await fsp.unlink(path.join(jobsDir, `${job.job_id}${suffix}`));
        removedFiles++;
        if (suffix === ".json") removedJobs++;
      } catch {
        // Artifacts are optional.
      }
    }
  }

  for (const dir of [jobsDir, path.join(jobsDir, ".tmp")]) {
    let entries;
    try {
      if (!(await fsp.lstat(dir)).isDirectory()) continue;
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const { name } of entries.filter((entry) => entry.isFile())) {
      const legacyOutput = /^(?:resp[-_]|review-twopass-).+\.output\.md$/.test(name);
      const temporary = dir !== jobsDir && /^(?:schema|last|resume|fork|review)-/.test(name);
      if (!name.startsWith(".tmp-") && !legacyOutput && !temporary) continue;
      const file = path.join(dir, name);
      try {
        if ((await fsp.lstat(file)).mtimeMs < cutoffMs) {
          await fsp.unlink(file);
          removedFiles++;
        }
      } catch {
        // Already removed.
      }
    }
  }
  return { removed_jobs: removedJobs, removed_files: removedFiles };
}

// Publish a nonempty lock directory by rename. Only its unique owner marker can
// release it. Concurrent recoveries cannot unlink a successor's owner marker.
async function withStoreLock(file, operation) {
  await ensurePrivateDir(path.dirname(file));
  const lock = `${file}.lock`;
  const owner = `${process.pid}-${crypto.randomUUID()}`;
  const staging = `${lock}-${owner}`;
  await fsp.mkdir(staging, { mode: 0o700 });
  let acquired = false;
  try {
    await fsp.writeFile(path.join(staging, owner), "", { flag: "wx", mode: 0o600 });
    const deadline = Date.now() + 30_000;
    while (!acquired) {
      try {
        await fsp.rename(staging, lock);
        acquired = true;
      } catch (err) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(err.code)) throw err;
        let markers;
        try {
          markers = await fsp.readdir(lock);
        } catch (readError) {
          if (readError.code === "ENOENT") continue;
          throw readError;
        }
        const marker = markers.length === 1 && /^(\d+)-[\da-f-]+$/.exec(markers[0]);
        const abandoned = marker && !isProcessAlive(Number(marker[1]));
        if (abandoned) await fsp.rm(path.join(lock, markers[0]), { force: true });
        if (!markers.length || abandoned) await fsp.rmdir(lock).catch(() => {});
        if (Date.now() >= deadline) throw new Error(`Timed out acquiring ${path.basename(lock)}`);
        await sleep(20 + Math.random() * 40);
      }
    }
    return await operation();
  } finally {
    if (acquired) {
      await fsp.unlink(path.join(lock, owner));
      // A waiting process can replace the empty lock during this interval.
      await fsp.rmdir(lock).catch((err) => {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(err.code)) throw err;
      });
    } else {
      await fsp.rm(staging, { recursive: true, force: true });
    }
  }
}

async function readOptional(file) {
  try {
    return await fsp.readFile(file, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return "";
  }
}

function parseLedger(raw) {
  const lines = raw.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line) => {
    try {
      const rec = JSON.parse(line);
      if (isRecord(rec)) return { line, rec };
    } catch {
      // Keep damaged lines intact if a migration rewrites the ledger.
    }
    return { line, rec: null };
  });
}

function rowForEntry(entry) {
  const rec = { ...entry };
  if (!Object.hasOwn(rec, "ts")) rec.ts = nowIso();
  rec.job_id = typeof rec.job_id === "string" ? rec.job_id : null;
  rec.thread_id = typeof rec.thread_id === "string" ? rec.thread_id : null;
  for (const key of TOKEN_FIELDS) rec[key] = quantity(rec[key]);
  for (const key of ["images_generated", "audio_seconds", "tts_characters"]) {
    if (key in rec) rec[key] = quantity(rec[key]);
  }
  return { rec, dirty: true };
}

function priceRecord(rec) {
  const { estimated_usd, cache_savings_usd, priced, pricing_confidence } = estimateTokenCostUsd(rec);
  rec.estimated_usd = estimated_usd;
  rec.cache_savings_usd = cache_savings_usd;
  rec.priced = priced;
  rec.pricing_confidence = pricing_confidence;
}

function priceThreadRows(rows, affectedThreads) {
  const threads = new Map();
  for (const row of rows) {
    if (!affectedThreads.has(row.rec?.thread_id)) continue;
    const id = row.rec.thread_id;
    if (!threads.has(id)) threads.set(id, []);
    threads.get(id).push(row);
  }
  for (const thread of threads.values()) {
    // Completions can be backfilled or reported by another MCP process out of order.
    thread.sort((a, b) => (timestamp(a.rec.ts) || 0) - (timestamp(b.rec.ts) || 0));
    const high = Object.create(null);
    for (const row of thread) {
      const rec = row.rec;
      // Seed high-water mark from any pre-MCP CLI baseline recorded at resume start.
      if (isRecord(rec.baseline_usage)) {
        for (const key of TOKEN_FIELDS) {
          high[key] = Math.max(high[key] || 0, quantity(rec.baseline_usage[key]));
        }
      }
      const raw = rec.cumulative_usage || rec;
      const cumulative = {};
      let changed = !rec.cumulative_usage;
      for (const key of TOKEN_FIELDS) {
        const previous = high[key] || 0;
        cumulative[key] = quantity(raw[key]);
        const delta = Math.max(0, cumulative[key] - previous);
        if (rec[key] !== delta) changed = true;
        rec[key] = delta;
        high[key] = Math.max(previous, cumulative[key]);
      }
      if (changed || row.dirty) {
        rec.cumulative_usage = cumulative;
        priceRecord(rec);
        row.dirty = true;
      }
    }
  }
}

function toolForJob(job) {
  if (typeof job.tool === "string" && job.tool) return job.tool;
  if (job.subcommand === "resume" || job.subcommand === "fork") return `codex_${job.subcommand}`;
  if (String(job.subcommand).startsWith("review")) return "codex_review";
  return "codex_run";
}

function entryForJob(job) {
  const baseline = resolveResumeBaseline(job);
  return {
    ...job.usage,
    ...(baseline ? { baseline_usage: baseline } : {}),
    ts: job.finished_at || job.started_at || null,
    job_id: job.job_id, thread_id: job.thread_id || null,
    tool: toolForJob(job), model: job.model, service_tier: job.service_tier,
    status: job.status,
    pool: /api[-_]key/i.test(job.auth_mode) ? "openai_platform_api" : "chatgpt_subscription"
  };
}

// v2.0 recorded the same counters but omitted both IDs. Match a single unused
// row from the completion window before inserting another charge for that job.
function matchLegacyRow(rows, entry) {
  const finished = timestamp(entry.ts);
  if (!Number.isFinite(finished)) return null;
  let match = null;
  let nearest = 5_000;
  for (const row of rows) {
    const rec = row.rec;
    if (!rec || rec.job_id || rec.thread_id || rec.model !== entry.model ||
        rec.pool !== entry.pool || rec.tool !== entry.tool || rec.status !== entry.status ||
        rec.service_tier !== entry.service_tier) continue;
    if (TOKEN_FIELDS.some((key) => quantity(rec[key]) !== quantity(entry[key]))) continue;
    const distance = Math.abs(timestamp(rec.ts) - finished);
    if (distance <= nearest) {
      nearest = distance;
      match = row;
    }
  }
  return match;
}

async function storeEntries(entries, ledgerPath, migrate = false) {
  if (!entries.length) return 0;
  return withStoreLock(ledgerPath, async () => {
    const raw = await readOptional(ledgerPath);
    const rows = parseLedger(raw);
    const oldLength = rows.length;
    const knownJobs = new Map(rows.filter(({ rec }) => rec?.job_id).map((row) => [row.rec.job_id, row]));
    const affectedThreads = new Set();
    let added = 0;
    for (const entry of entries) {
      const existing = knownJobs.get(entry.job_id);
      if (existing) {
        // Some earlier ledgers recorded the job ID but omitted the thread or
        // its cumulative counters. The job still establishes the resume baseline.
        if (migrate && entry.thread_id && !existing.rec.cumulative_usage) {
          existing.rec.thread_id ||= entry.thread_id;
          for (const key of ["pool", "model", "service_tier", "tool", "status"]) {
            existing.rec[key] ??= entry[key];
          }
          existing.rec.cumulative_usage = Object.fromEntries(TOKEN_FIELDS.map((key) =>
            [key, quantity(entry[key] ?? existing.rec[key])]));
          existing.dirty = true;
          affectedThreads.add(existing.rec.thread_id);
        }
        continue;
      }
      let row = migrate && matchLegacyRow(rows, entry);
      if (row) {
        row.rec.job_id = entry.job_id;
        row.rec.thread_id = entry.thread_id;
        row.dirty = true;
      } else {
        row = rowForEntry(entry);
        rows.push(row);
        added++;
      }
      if (entry.job_id) knownJobs.set(entry.job_id, row);
      if (entry.thread_id) affectedThreads.add(entry.thread_id);
      else priceRecord(row.rec);
    }
    priceThreadRows(rows, affectedThreads);
    if (rows.slice(0, oldLength).some((row) => row.dirty)) {
      const data = rows.map((row) => row.dirty ? JSON.stringify(row.rec) : row.line).join("\n");
      atomicWriteFileSync(ledgerPath, data + "\n");
    } else if (added) {
      const separator = raw && !raw.endsWith("\n") ? "\n" : "";
      const data = rows.slice(oldLength).map(({ rec }) => JSON.stringify(rec)).join("\n");
      await fsp.appendFile(ledgerPath, separator + data + "\n", { encoding: "utf8", mode: 0o600 });
    }
    return added;
  });
}

export async function appendUsageRecord(entry, ledgerPath = USAGE_LEDGER_PATH) {
  if (!isRecord(entry)) return;
  try {
    await storeEntries([entry], ledgerPath);
  } catch {
    // Usage telemetry does not invalidate a successful job. Backfill can recover it.
  }
}

export async function backfillUsageFromLegacyJobs({
  ledgerPath = USAGE_LEDGER_PATH,
  jobsDir = path.join(path.dirname(ledgerPath), "jobs")
} = {}) {
  const entries = (await scanJobRecords(jobsDir))
    // Cancellation is persisted immediately, before the child closes and its
    // final counters are available. Let the live runner publish those counters.
    .filter((job) => job.status !== "running" && !(job.exit_code === null && jobProcessAlive(job)))
    .map(entryForJob)
    .sort((a, b) => (timestamp(a.ts) || 0) - (timestamp(b.ts) || 0));
  return storeEntries(entries, ledgerPath, true);
}

function liveStatus(job, activeJobIds) {
  if (job.status === "cancelled") return "cancelled";
  if (activeJobIds.has(job.job_id)) return "running";
  if (job.status === "running" && !jobProcessAlive(job)) return "interrupted";
  return job.status;
}

function byActivity(a, b) {
  const running = Number(b.status === "running") - Number(a.status === "running");
  if (running) return running;
  const time = (job) => timestamp(job.updated_at || job.finished_at || job.started_at) || 0;
  return time(b) - time(a);
}

export function describeMcpJob(job, activeJobIds = new Set(), localSession) {
  const status = liveStatus(job, activeJobIds);
  // exec emits turn.completed at the end. Its own rollout can report usage earlier.
  const liveTurn = status === "running" && localSession?.status === "running" &&
    job.thread_id === localSession.thread_id && timestamp(localSession.active_turn_started_at) >= timestamp(job.started_at);
  const rawUsage = job.usage ?? (liveTurn ? localSession.usage : null);
  const jobWithUsage = { ...job, usage: rawUsage };
  const costUsage = incrementalJobUsage(jobWithUsage);
  const tierMeta = jobSpeedTier(liveTurn ? localSession.service_tier ?? job.service_tier : job.service_tier);
  const costs = estimateTokenCostUsd({
    ...costUsage,
    model: job.model,
    service_tier: tierMeta.service_tier || "default"
  });
  return {
    ...job,
    usage: rawUsage,
    ...(job.subcommand === "resume" && isRecord(job.usage_at_start) ? { incremental_usage: costUsage } : {}),
    source: "mcp",
    status,
    ...tierMeta,
    ...mcpJobThroughput(jobWithUsage, mcpDurationMs(job, status)),
    estimated_api_usd: costs.estimated_usd,
    cache_savings_usd: costs.cache_savings_usd,
    pricing_confidence: costs.pricing_confidence
  };
}

export async function describeMcpJobDetail(job, activeJobIds) {
  const local = job.thread_id && liveStatus(job, activeJobIds) === "running"
    ? (await listLocalCodexSessions({ limit: Infinity })).find(row => row.thread_id === job.thread_id) : null;
  return { ...describeMcpJob(job, activeJobIds, local), request_meta: job.request_meta ?? null };
}

export async function listUnifiedCodexJobs({
  limit = 30, offset = 0, includeLocalSessions = true, activeJobIds = new Set(), codexHome
} = {}) {
  const [records, local] = await Promise.all([
    listJobRecords(Infinity),
    includeLocalSessions ? listLocalCodexSessions({ limit: Infinity, codexHome }) : []
  ]);
  const localByThread = new Map(local.map(job => [job.thread_id, job]));
  const mcp = records.map(job => describeMcpJob(job, activeJobIds, localByThread.get(job.thread_id)));
  const indexByThread = new Map();
  const jobs = [];
  // Keep the MCP job and its log unless a subsequent local turn is now active.
  for (const job of [...mcp.sort(byActivity), ...local]) {
    if (job.thread_id && indexByThread.has(job.thread_id)) {
      const index = indexByThread.get(job.thread_id);
      const previous = jobs[index];
      if (job.source === "codex-cli" && job.status === "running" &&
          previous.status !== "running" && previous.status !== "cancelled" &&
          timestamp(job.active_turn_started_at) > timestamp(previous.finished_at)) {
        jobs[index] = job;
      }
      continue;
    }
    if (job.thread_id) indexByThread.set(job.thread_id, jobs.length);
    jobs.push(job);
  }
  jobs.sort(byActivity);
  const start = pageSize(offset);
  const mcpCount = jobs.filter((job) => job.source === "mcp").length;
  return {
    jobs: jobs.slice(start, start + pageSize(limit)), total_count: jobs.length,
    running_count: jobs.filter((job) => job.status === "running").length,
    mcp_count: mcpCount, local_cli_count: jobs.length - mcpCount
  };
}

function periodStart(period) {
  if (period === "today") return new Date().setUTCHours(0, 0, 0, 0);
  if (period === "7d") return Date.now() - 7 * DAY_MS;
  if (period === "30d") return Date.now() - 30 * DAY_MS;
  return null;
}

function emptyPool() {
  return { calls: 0, input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0,
    output_tokens: 0, reasoning_output_tokens: 0, cache_savings_usd: 0,
    by_tier: newCounts(), by_model: newCounts() };
}

function addToSummary(summary, modelsByPool, rec, flags) {
  const api = rec.pool === "openai_platform_api";
  const poolName = api ? "openai_platform_api" : "chatgpt_subscription";
  const pool = summary.pools[poolName];
  const tool = typeof rec.tool === "string" && rec.tool || "unknown";
  const buckets = Array.isArray(rec.usage_by_bucket) && rec.usage_by_bucket.length > 0
    ? rec.usage_by_bucket.map((b) => ({
      ...b.usage,
      model: b.model || rec.model,
      service_tier: b.service_tier || rec.service_tier,
      estimated_usd: b.estimated_api_usd,
      cache_savings_usd: b.cache_savings_usd,
      priced: b.priced,
      pricing_confidence: b.pricing_confidence
    }))
    : [rec];

  summary.total_calls++;
  pool.calls++;
  summary.by_tool[tool] = (summary.by_tool[tool] || 0) + 1;
  if (api) {
    pool.images_generated += quantity(rec.images_generated);
    if (tool.startsWith("openai_audio_")) pool.audio_calls++;
  } else if (rec.source === "codex-cli") {
    pool.local_cli_calls++;
  } else {
    pool.mcp_calls++;
  }

  const seenModels = new Set();
  const seenTiers = new Set();
  const modelCosts = modelsByPool[poolName];
  const costField = api ? "estimated_usd" : "estimated_api_usd";

  for (const item of buckets) {
    const model = typeof item.model === "string" && item.model || "unknown";
    const tier = typeof item.service_tier === "string" && item.service_tier || "default";
    const hasStoredUsd = item.estimated_usd != null;
    const hasStoredSavings = item.cache_savings_usd != null;
    const estimate = !hasStoredUsd || !hasStoredSavings ? estimateTokenCostUsd(item) : null;
    const usd = quantity(hasStoredUsd ? item.estimated_usd : estimate.estimated_usd);
    const savings = quantity(hasStoredSavings ? item.cache_savings_usd : estimate.cache_savings_usd);
    // Do not label pre-v2 stored dollar amounts as current "exact" pricing.
    const confidence = hasStoredUsd
      ? (item.pricing_confidence ?? (item.priced === false ? "unknown" : "estimated"))
      : (estimate.pricing_confidence ?? "unknown");
    if (flags) {
      if (confidence === "unknown" || item.priced === false) flags.hasUnpriced = true;
      else if (confidence === "estimated") flags.hasEstimated = true;
    }

    for (const field of TOKEN_FIELDS) pool[field] += quantity(item[field]);
    if (api) pool.estimated_usd += usd;
    else pool.estimated_api_usd += usd;
    pool.cache_savings_usd += savings;

    if (!seenTiers.has(tier)) {
      seenTiers.add(tier);
      pool.by_tier[tier] = (pool.by_tier[tier] || 0) + 1;
    }
    if (!modelCosts.has(model)) {
      modelCosts.set(model, { model, pool: poolName, calls: 0, total_tokens: 0,
        input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, [costField]: 0, cache_savings_usd: 0 });
    }
    const costs = modelCosts.get(model);
    if (!seenModels.has(model)) {
      seenModels.add(model);
      pool.by_model[model] = (pool.by_model[model] || 0) + 1;
      costs.calls++;
    }
    for (const key of ["input_tokens", "cached_input_tokens", "output_tokens"]) costs[key] += quantity(item[key]);
    costs.total_tokens = costs.input_tokens + costs.output_tokens;
    costs[costField] += usd;
    costs.cache_savings_usd += savings;
  }
}

export async function summarizeUsage({
  period = "30d", ledgerPath = USAGE_LEDGER_PATH, codexHome,
  // An isolated ledger (v2.0 callers/tests) defaults to just its own data.
  includeLocalSessions = ledgerPath === USAGE_LEDGER_PATH || codexHome !== undefined
} = {}) {
  await backfillUsageFromLegacyJobs({ ledgerPath });
  const subscription = { ...emptyPool(), estimated_api_usd: 0, mcp_calls: 0, local_cli_calls: 0 };
  const platform = { ...emptyPool(), estimated_usd: 0, images_generated: 0, audio_calls: 0 };
  const summary = { period, total_calls: 0,
    pools: { chatgpt_subscription: subscription, openai_platform_api: platform },
    by_tool: newCounts(), by_model_costs: [], totals: {},
    skipped_compressed_sessions_count: 0, corrupt_sessions_count: 0 };
  const modelsByPool = { chatgpt_subscription: new Map(), openai_platform_api: new Map() };
  const ledgerTotalsByThread = new Map();
  const flags = { hasUnpriced: false, hasEstimated: false };
  const sinceMs = periodStart(period);
  for (const { rec } of parseLedger(await readOptional(ledgerPath))) {
    if (!rec) continue;
    const inPeriod = sinceMs === null || timestamp(rec.ts) >= sinceMs;
    if (includeLocalSessions && typeof rec.thread_id === "string" && rec.thread_id) {
      let totals = ledgerTotalsByThread.get(rec.thread_id);
      if (!totals) {
        totals = { calls: 0, in_period: {}, ranges: [] };
        ledgerTotalsByThread.set(rec.thread_id, totals);
      }
      totals.calls++;
      const rangeStart = {};
      const rangeEnd = {};
      for (const key of TOKEN_FIELDS) {
        const qty = quantity(rec[key]);
        totals[key] = (totals[key] ?? 0) + qty;
        if (inPeriod) totals.in_period[key] = (totals.in_period[key] ?? 0) + qty;
        const endVal = isRecord(rec.cumulative_usage) ? quantity(rec.cumulative_usage[key]) : totals[key];
        rangeEnd[key] = endVal;
        rangeStart[key] = Math.max(0, endVal - qty);
      }
      const totalDelta = quantity(rec.input_tokens) + quantity(rec.output_tokens);
      const totalEnd = isRecord(rec.cumulative_usage)
        ? quantity(rec.cumulative_usage.input_tokens) + quantity(rec.cumulative_usage.output_tokens)
        : (totals.input_tokens ?? 0) + (totals.output_tokens ?? 0);
      rangeEnd.total_tokens = totalEnd;
      rangeStart.total_tokens = Math.max(0, totalEnd - totalDelta);
      const baseline = isRecord(rec.baseline_usage)
        ? {
          ...Object.fromEntries(TOKEN_FIELDS.map((key) => [key, quantity(rec.baseline_usage[key])])),
          total_tokens: quantity(rec.baseline_usage.input_tokens) + quantity(rec.baseline_usage.output_tokens)
        }
        : null;
      totals.ranges.push({ start: rangeStart, end: rangeEnd, in_period: inPeriod, baseline });
    }
    if (inPeriod) addToSummary(summary, modelsByPool, rec, flags);
  }
  if (includeLocalSessions) {
    const local = await getLocalSessionUsageSummary({ period, sinceMs, ledgerTotalsByThread, codexHome });
    summary.skipped_compressed_sessions_count = local.skipped_compressed_sessions_count || 0;
    summary.corrupt_sessions_count = local.corrupt_sessions_count || 0;
    for (const job of local.sessions) {
      addToSummary(summary, modelsByPool, {
        ...job.usage,
        model: job.model,
        service_tier: job.service_tier,
        source: "codex-cli",
        tool: "codex-cli",
        estimated_usd: job.estimated_api_usd,
        cache_savings_usd: job.cache_savings_usd,
        priced: job.priced,
        pricing_confidence: job.pricing_confidence,
        usage_by_bucket: job.usage_by_bucket
      }, flags);
    }
  }
  summary.by_model_costs = [...modelsByPool.chatgpt_subscription.values(), ...modelsByPool.openai_platform_api.values()];
  summary.by_model_costs.sort((a, b) => (b.estimated_api_usd ?? b.estimated_usd) - (a.estimated_api_usd ?? a.estimated_usd));
  const totals = summary.totals;
  for (const key of TOKEN_FIELDS) totals[key] = subscription[key] + platform[key];
  totals.total_tokens = totals.input_tokens + totals.output_tokens;
  totals.subscription_api_equivalent_usd = subscription.estimated_api_usd;
  totals.platform_api_usd = platform.estimated_usd;
  totals.total_api_equivalent_usd = subscription.estimated_api_usd + platform.estimated_usd;
  totals.total_cache_savings_usd = subscription.cache_savings_usd + platform.cache_savings_usd;
  totals.cache_hit_ratio = totals.input_tokens ? Math.min(1, totals.cached_input_tokens / totals.input_tokens) : 0;
  totals.has_unpriced_usage = flags.hasUnpriced;
  totals.has_estimated_usage = flags.hasEstimated;
  return summary;
}

function jobTailResult(job_id, source, text, { entries, summary, truncated }) {
  const tail = { ok: source !== null, job_id, source, text };
  // Existing JS clients enumerate the four raw-tail fields. Expose activity
  // directly on the object and include it whenever the tail travels over MCP.
  return Object.defineProperties(tail, {
    entries: { value: entries }, summary: { value: summary }, truncated: { value: truncated },
    toJSON: { value() { return { ...this, truncated, entries, summary }; } }
  });
}

export async function tailJobLog(jobId, { tailLines = 80, maxChars = 16000, codexHome } = {}) {
  const options = { tailLines: pageSize(tailLines), maxChars: pageSize(maxChars) };
  const job = readJobRecord(jobId);
  const session = !job && typeof jobId === "string" && jobId ? await findLocalSessionLog(jobId, codexHome) : null;
  if (!job && !session) return jobTailResult(jobId, null, "", parseJobLogEntries(""));
  const source = job ? "mcp" : "codex-cli";
  const file = job ? path.join(JOBS_DIR, jobId + ".jsonl") : session.file;
  const [jsonl, stderr] = await Promise.all([
    readLogTailWindow(file, options),
    job && readLogTailWindow(path.join(JOBS_DIR, jobId + ".stderr.log"), options)
  ]);
  const raw = clipRawTail([jsonl.text, stderr?.text].filter(Boolean).join("\n"), options.tailLines, options.maxChars);
  const activity = parseJobLogEntries(jsonl.records, {
    source, maxEntries: options.tailLines, cwd: (job || session).cwd, hasCompletedItems: session?.hasCompletedItems,
    offset: jsonl.offset, stderrText: stderr?.records, stderrOffset: stderr?.offset
  });
  activity.truncated ||= jsonl.truncated || !!stderr?.truncated || raw.truncated;
  return jobTailResult(session?.job_id ?? jobId, source, raw.text, activity);
}

async function readAssetManifest() {
  await ensurePrivateDir(path.dirname(ASSETS_MANIFEST_PATH));
  const raw = await readOptional(ASSETS_MANIFEST_PATH);
  if (!raw) return [];
  const entries = JSON.parse(raw);
  if (!Array.isArray(entries)) throw new Error("Invalid openai-suite asset manifest");
  return entries.filter(isRecord);
}

export async function saveAssetManifestEntry(entry) {
  if (!isRecord(entry)) throw new TypeError("Expected an asset manifest entry");
  // Match the dashboard's registerImageAsset ID across MCP processes and restarts.
  const resolvedPath = typeof entry.path === "string" && entry.path ? path.resolve(entry.path) : null;
  const assetId = entry.asset_id ?? entry.id ?? (resolvedPath ?
    crypto.createHash("sha256").update(resolvedPath).digest("hex").slice(0, 24) : `asset-${crypto.randomUUID()}`);
  if (typeof assetId !== "string" || !assetId.trim()) throw new TypeError("Invalid asset_id");
  return withStoreLock(ASSETS_MANIFEST_PATH, async () => {
    const entries = await readAssetManifest();
    const previous = entries.find((item) => item.asset_id === assetId);
    const saved = { created_at: nowIso(), ...previous, ...entry, asset_id: assetId };
    if (resolvedPath) {
      saved.path = resolvedPath;
      // Pin the parent at registration so a user-selected directory alias can safely move later.
      const parent = await fsp.realpath(path.dirname(resolvedPath)).catch(() => null);
      const canonical = parent && path.join(parent, path.basename(resolvedPath));
      if (canonical) saved.canonical_path = canonical;
      else delete saved.canonical_path;
    }
    atomicWriteFileSync(ASSETS_MANIFEST_PATH, JSON.stringify([saved,
      ...entries.filter((item) => item.asset_id !== assetId)], null, 2));
    return saved;
  });
}

export async function getAssetManifestEntry(assetId) {
  return (await readAssetManifest()).find((entry) => entry.asset_id === assetId) || null;
}

export async function listAssetManifest(limit = 30) {
  return (await readAssetManifest()).slice(0, pageSize(limit));
}

function reviewText(value, max) {
  if (typeof value !== "string") return null;
  return value.length > max ? value.slice(0, max - 1) + "…" : value;
}

function reviewStrings(values, limit, maxLength) {
  return Array.isArray(values) ? values.slice(0, limit).map((s) => reviewText(s, maxLength)).filter(Boolean) : [];
}

function reviewFields(record, limits) {
  return Object.fromEntries(Object.entries(limits).filter(([key]) => Object.hasOwn(record, key))
    .map(([key, max]) => [key, reviewText(record[key], max)]));
}

// Keep only review fields in the dashboard history. Full output stays in the job artifacts.
function compactReview(entry) {
  const passFields = { pass: 32, status: 32, model: 256, job_id: 128, thread_id: 128 };
  const rows = (items, max) => Array.isArray(items) ? items.slice(0, max).filter(isRecord) : [];
  return {
    view: "code_review",
    ...(typeof entry.structured === "boolean" && { structured: entry.structured }),
    ...reviewFields(entry, {
      mode: 32, scope: 32, cwd: 4096, status: 32, verdict: 32, summary: 4096, model: 256,
      job_id: 128, thread_id: 128, service_tier: 32, speed_tier_label: 32, output_file: 4096
    }),
    findings: rows(entry.findings, 100).map((f) => {
      const line = typeof f.line === "string" ? Number(f.line) : f.line;
      return {
        ...reviewFields(f, { severity: 8, file: 1024, title: 256, detail: 1024, fix: 1024, pass: 64, thread_id: 128 }),
        line: Number.isSafeInteger(line) && line > 0 ? line : null,
        ...(Array.isArray(f.passes) && { passes: reviewStrings(f.passes, 2, 32) })
      };
    }),
    jobs: rows(entry.jobs, 2).map((job) => reviewFields(job, passFields)),
    pass_summaries: rows(entry.pass_summaries, 2).map((pass) => reviewFields(pass, { ...passFields, summary: 2048 })),
    risk_signals: reviewStrings(entry.risk_signals, 20, 128),
    skipped_sensitive_files: reviewStrings(entry.skipped_sensitive_files, 100, 1024),
    warnings: reviewStrings(entry.warnings, 20, 512),
    next_steps: reviewStrings(entry.next_steps, 30, 512),
    output_files: reviewStrings(entry.output_files, 2, 4096),
    ...(typeof entry.partial === "boolean" && { partial: entry.partial, failed_passes: reviewStrings(entry.failed_passes, 2, 32) }),
    est_api_usd: Number.isFinite(entry.est_api_usd) ? entry.est_api_usd : null,
    duration_ms: Number.isFinite(entry.duration_ms) ? entry.duration_ms : null,
    output_tokens_per_sec: Number.isFinite(entry.output_tokens_per_sec) ? entry.output_tokens_per_sec : null,
    usage: isRecord(entry.usage) ? Object.fromEntries([...TOKEN_FIELDS, "total_tokens"]
      .filter((key) => key in entry.usage).map((key) => [key, quantity(entry.usage[key])])) : null
  };
}

async function readReviewManifest() {
  await ensurePrivateDir(path.dirname(REVIEWS_MANIFEST_PATH));
  const raw = await readOptional(REVIEWS_MANIFEST_PATH);
  if (!raw) return [];
  try {
    const entries = JSON.parse(raw);
    return Array.isArray(entries) ? entries.filter((row) => isRecord(row) && typeof row.review_id === "string" &&
      Number.isFinite(timestamp(row.created_at))) : [];
  } catch {
    return [];
  }
}

export async function saveReviewManifestEntry(entry) {
  if (!isRecord(entry)) throw new TypeError("Expected a review manifest entry");
  const reviewId = entry.review_id ?? entry.job_id ?? crypto.randomUUID();
  if (typeof reviewId !== "string" || !reviewId.trim() || reviewId.length > 128) throw new TypeError("Invalid review_id");
  return withStoreLock(REVIEWS_MANIFEST_PATH, async () => {
    const entries = await readReviewManifest();
    const previous = entries.find((row) => row.review_id === reviewId);
    const created = timestamp(entry.created_at ?? previous?.created_at);
    const saved = { ...compactReview(entry), review_id: reviewId,
      created_at: Number.isFinite(created) ? new Date(created).toISOString() : nowIso() };
    const newest = [saved, ...entries.filter((row) => row.review_id !== reviewId)]
      .sort((a, b) => timestamp(b.created_at) - timestamp(a.created_at)).slice(0, MAX_REVIEWS_RETAINED);
    atomicWriteFileSync(REVIEWS_MANIFEST_PATH, JSON.stringify(newest));
    return saved;
  });
}

export async function listReviewManifest({ limit = 20 } = {}) {
  return (await readReviewManifest().catch(() => [])).slice(0, Math.min(MAX_REVIEWS_RETAINED, pageSize(limit)));
}
