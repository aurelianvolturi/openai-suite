import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import {
  JOB_RETENTION_DAYS,
  JOBS_DIR,
  MAX_JOBS_RETAINED,
  PLUGIN_DATA_DIR,
  USAGE_LEDGER_PATH,
  VALID_JOB_ID_RE
} from "./constants.mjs";
import { ensurePrivateDir } from "./config.mjs";

export function nowIso() {
  return new Date().toISOString();
}

export function isValidJobId(jobId) {
  return typeof jobId === "string" && VALID_JOB_ID_RE.test(jobId);
}

export function assertValidJobId(jobId) {
  if (!isValidJobId(jobId)) {
    throw new Error(`Invalid job_id format: ${String(jobId)}`);
  }
  return jobId;
}

export function ensureJobsDirSync(dirPath = JOBS_DIR) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // ignore on platforms without POSIX chmod
  }
}

export function atomicWriteFileSync(filePath, content) {
  const dir = path.dirname(filePath);
  ensureJobsDirSync(dir);
  const tmpPath = path.join(
    dir,
    `.tmp-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`
  );
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export function saveJobRecord(job, jobsDir = JOBS_DIR) {
  assertValidJobId(job.job_id);
  const file = path.join(jobsDir, `${job.job_id}.json`);
  atomicWriteFileSync(file, JSON.stringify(job, null, 2));
}

export function saveOutputArtifact(prefixOrJobId, text, jobsDir = JOBS_DIR) {
  if (!text) return null;
  const safeName = String(prefixOrJobId).replace(/[^a-zA-Z0-9_-]/g, "_");
  try {
    ensureJobsDirSync(jobsDir);
    const file = path.join(jobsDir, `${safeName}.output.md`);
    atomicWriteFileSync(file, text);
    return file;
  } catch {
    return null;
  }
}

export function readJobRecord(jobId, jobsDir = JOBS_DIR) {
  if (!isValidJobId(jobId)) return null;
  const file = path.join(jobsDir, `${jobId}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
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

export async function reconcileStaleJobs(activeJobIds = new Set(), jobsDir = JOBS_DIR) {
  await ensurePrivateDir(jobsDir);
  let files;
  try {
    files = (await fsp.readdir(jobsDir)).filter((f) => f.endsWith(".json"));
  } catch {
    return 0;
  }

  let reconciled = 0;
  for (const file of files) {
    const full = path.join(jobsDir, file);
    try {
      const rec = JSON.parse(await fsp.readFile(full, "utf8"));
      if (
        rec &&
        rec.status === "running" &&
        !activeJobIds.has(rec.job_id) &&
        !isProcessAlive(rec.pid)
      ) {
        rec.status = "interrupted";
        rec.finished_at = rec.finished_at || nowIso();
        rec.errors = [
          ...(Array.isArray(rec.errors) ? rec.errors : []),
          "Process exited unexpectedly or MCP server restarted before completion."
        ];
        saveJobRecord(rec, jobsDir);
        reconciled += 1;
      }
    } catch {
      // skip corrupt record
    }
  }
  return reconciled;
}

export async function listJobRecords(limit = 20, jobsDir = JOBS_DIR) {
  await ensurePrivateDir(jobsDir);
  let entries;
  try {
    entries = (await fsp.readdir(jobsDir)).filter(
      (f) => f.endsWith(".json") && !f.startsWith(".tmp-")
    );
  } catch {
    return [];
  }

  // Sort by mtime desc first so we don't parse hundreds of stale files
  const withStats = await Promise.all(
    entries.map(async (name) => {
      const full = path.join(jobsDir, name);
      try {
        const st = await fsp.stat(full);
        return { name, full, mtimeMs: st.mtimeMs };
      } catch {
        return null;
      }
    })
  );

  const sorted = withStats
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, Math.max(limit * 2, 40));

  const records = [];
  for (const item of sorted) {
    try {
      const rec = JSON.parse(await fsp.readFile(item.full, "utf8"));
      records.push(rec);
    } catch {
      // skip corrupt record
    }
  }
  records.sort((a, b) =>
    String(b.started_at || "").localeCompare(String(a.started_at || ""))
  );
  return records.slice(0, limit);
}

export async function pruneJobArtifacts({
  jobsDir = JOBS_DIR,
  maxJobs = MAX_JOBS_RETAINED,
  retentionDays = JOB_RETENTION_DAYS,
  activeJobIds = new Set()
} = {}) {
  await ensurePrivateDir(jobsDir);
  let allFiles;
  try {
    allFiles = await fsp.readdir(jobsDir);
  } catch {
    return { removed_jobs: 0, removed_files: 0 };
  }

  const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const jsonFiles = allFiles.filter(
    (f) => f.endsWith(".json") && !f.startsWith(".tmp-")
  );
  const jobMeta = [];
  for (const f of jsonFiles) {
    const jobId = f.slice(0, -5);
    const full = path.join(jobsDir, f);
    try {
      const st = await fsp.stat(full);
      jobMeta.push({ jobId, mtimeMs: st.mtimeMs });
    } catch {
      // ignore
    }
  }
  jobMeta.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const idsToRemove = new Set();
  for (let i = 0; i < jobMeta.length; i++) {
    const item = jobMeta[i];
    if (activeJobIds.has(item.jobId)) continue;
    if (i >= maxJobs || item.mtimeMs < cutoffMs) {
      idsToRemove.add(item.jobId);
    }
  }

  let removedFiles = 0;
  for (const jobId of idsToRemove) {
    for (const suffix of [".json", ".jsonl", ".stderr.log", ".output.md"]) {
      const target = path.join(jobsDir, `${jobId}${suffix}`);
      try {
        await fsp.unlink(target);
        removedFiles += 1;
      } catch {
        // file may not exist
      }
    }
  }

  // Clean up orphan temp/review output files older than retentionDays
  for (const f of allFiles) {
    if (
      f.startsWith(".tmp-") ||
      f.startsWith("review-twopass-") ||
      f.startsWith("resp-")
    ) {
      const target = path.join(jobsDir, f);
      try {
        const st = await fsp.stat(target);
        if (st.mtimeMs < cutoffMs) {
          await fsp.unlink(target);
          removedFiles += 1;
        }
      } catch {
        // ignore
      }
    }
  }

  return { removed_jobs: idsToRemove.size, removed_files: removedFiles };
}

export async function appendUsageRecord(entry, ledgerPath = USAGE_LEDGER_PATH) {
  try {
    await ensurePrivateDir(path.dirname(ledgerPath || PLUGIN_DATA_DIR));
    const record = {
      ts: nowIso(),
      ...entry
    };
    await fsp.appendFile(ledgerPath, `${JSON.stringify(record)}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
  } catch {
    // non-fatal telemetry write
  }
}

export async function summarizeUsage({
  period = "30d",
  ledgerPath = USAGE_LEDGER_PATH
} = {}) {
  const now = Date.now();
  let sinceMs = 0;
  if (period === "today") {
    const d = new Date();
    d.setUTCHours(0, 0, 0, 0);
    sinceMs = d.getTime();
  } else if (period === "7d") {
    sinceMs = now - 7 * 24 * 60 * 60 * 1000;
  } else if (period === "30d") {
    sinceMs = now - 30 * 24 * 60 * 60 * 1000;
  }

  const summary = {
    period,
    total_calls: 0,
    pools: {
      chatgpt_subscription: {
        calls: 0,
        input_tokens: 0,
        cached_input_tokens: 0,
        cache_write_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        by_tier: {},
        by_model: {}
      },
      openai_platform_api: {
        calls: 0,
        input_tokens: 0,
        cached_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        images_generated: 0,
        audio_calls: 0,
        by_tier: {},
        by_model: {}
      }
    },
    by_tool: {}
  };

  let raw;
  try {
    raw = await fsp.readFile(ledgerPath, "utf8");
  } catch {
    return summary;
  }

  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    const tsMs = Date.parse(rec.ts || "");
    if (sinceMs > 0 && Number.isFinite(tsMs) && tsMs < sinceMs) continue;

    summary.total_calls += 1;
    const poolKey =
      rec.pool === "openai_platform_api"
        ? "openai_platform_api"
        : "chatgpt_subscription";
    const pool = summary.pools[poolKey];
    pool.calls += 1;
    pool.input_tokens += Number(rec.input_tokens || 0);
    pool.cached_input_tokens += Number(rec.cached_input_tokens || 0);
    if (poolKey === "chatgpt_subscription") {
      pool.cache_write_input_tokens += Number(
        rec.cache_write_input_tokens || 0
      );
    } else {
      pool.images_generated += Number(rec.images_generated || 0);
      if (rec.tool && String(rec.tool).startsWith("openai_audio_")) {
        pool.audio_calls += 1;
      }
    }
    pool.output_tokens += Number(rec.output_tokens || 0);
    pool.reasoning_output_tokens += Number(rec.reasoning_output_tokens || 0);

    const tier = rec.service_tier || "default";
    pool.by_tier[tier] = (pool.by_tier[tier] || 0) + 1;

    const model = rec.model || "unknown";
    pool.by_model[model] = (pool.by_model[model] || 0) + 1;

    const tool = rec.tool || "unknown";
    summary.by_tool[tool] = (summary.by_tool[tool] || 0) + 1;
  }

  return summary;
}
