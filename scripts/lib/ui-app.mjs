import fs from "node:fs";
import fsp from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import {
  JOBS_DIR,
  PLUGIN_DATA_DIR,
  UI_APP_URI,
  UI_MIME_TYPE
} from "./constants.mjs";
import {
  getOpenAiApiKey,
  getOpenAiBaseUrl,
  getResolvedFamilyModels,
  readCodexConfigSummary,
  resolveCodexBinary,
  runQuickCommand
} from "./config.mjs";
import { activeJobs, terminateChild } from "./codex-runner.mjs";
import {
  isValidJobId,
  listJobRecords,
  nowIso,
  pruneJobArtifacts,
  readJobRecord,
  saveJobRecord,
  summarizeUsage
} from "./jobs-store.mjs";
import * as jobsStore from "./jobs-store.mjs";
import { mimeTypeForPath } from "./openai-api.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_UI_HTML_PATH = path.resolve(__dirname, "../../ui/dist/app.html");
export const INLINE_UI_META = { ui: { resourceUri: UI_APP_URI } };
const APP_ONLY_META = { ui: { visibility: ["app"] } };

const ALLOWED_IMAGE_EXTS = new Set([
  ".png",
  ".webp",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg"
]);

const recentAssets = new Map();
const PREVIEW_LIMIT = 4_500_000; // Keep the base64 response around 6 MB.

export function registerImageAsset(asset) {
  if (typeof asset?.path !== "string" || !asset.path) return null;
  const resolved = path.resolve(asset.path);
  const assetId = asset.asset_id || asset.id ||
    createHash("sha256").update(resolved).digest("hex").slice(0, 24);
  recentAssets.delete(assetId);
  recentAssets.set(assetId, { ...asset, asset_id: assetId, path: resolved });
  if (recentAssets.size > 100) {
    recentAssets.delete(recentAssets.keys().next().value);
  }
  return assetId;
}

export function registerGeneratedAssets(savedFiles) {
  for (const item of savedFiles || []) {
    registerImageAsset(item);
  }
}

async function listRecentAssets() {
  const saved = await jobsStore.listAssetManifest?.(30) ?? [];
  const storedPaths = new Set(saved.map((asset) => asset.path));
  const unsaved = [...recentAssets.values()].reverse().filter((asset) => !storedPaths.has(asset.path));
  return [...saved, ...unsaved].slice(0, 30);
}

function jobStatus(job) {
  const liveJob = activeJobs.get(job.job_id)?.job;
  if (job.status === "cancelled" || liveJob?.status === "cancelled") {
    return "cancelled";
  }
  return liveJob ? "running" : job.status;
}

function listActiveJobIds() {
  return new Set(
    [...activeJobs].filter(([, { job }]) => job.status !== "cancelled").map(([id]) => id)
  );
}

async function getJobsPage({ limit, offset, includeLocalSessions }) {
  if (typeof jobsStore.listUnifiedCodexJobs === "function") {
    return jobsStore.listUnifiedCodexJobs({
      limit, offset, includeLocalSessions, activeJobIds: listActiveJobIds()
    });
  }
  const jobs = await listJobRecords(Number.MAX_SAFE_INTEGER);
  const byId = new Map(jobs.map((job) => [job.job_id, job]));
  for (const [id, { job }] of activeJobs) byId.set(id, job);
  const records = [...byId.values()].sort((a, b) =>
    Number(jobStatus(b) === "running") - Number(jobStatus(a) === "running") ||
    String(b.started_at || "").localeCompare(String(a.started_at || ""))
  );
  return {
    jobs: records.slice(offset, offset + limit),
    total_count: records.length,
    running_count: records.filter((job) => jobStatus(job) === "running").length,
    mcp_count: records.length,
    local_cli_count: 0
  };
}

function appError(message) {
  return { isError: true, content: [{ type: "text", text: message }] };
}

async function findUnifiedJob(jobId) {
  if (typeof jobsStore.listUnifiedCodexJobs !== "function") return null;
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const page = await getJobsPage({ limit, offset, includeLocalSessions: true });
    const job = page.jobs.find((item) => item.job_id === jobId ||
      (item.source === "codex-cli" && item.thread_id === jobId));
    if (job) return job;
    if (!page.jobs.length || offset + page.jobs.length >= page.total_count) return null;
  }
}

async function readImagePreview(asset) {
  if (!asset?.path) return appError("Image asset not found.");
  const filename = path.resolve(asset.path);
  if (!ALLOWED_IMAGE_EXTS.has(path.extname(filename).toLowerCase())) {
    return appError("Unsupported image file extension.");
  }
  let handle;
  try {
    const before = await fsp.lstat(filename);
    if (!before.isFile()) return appError("Image preview requires a regular file.");
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) |
      (fs.constants.O_NONBLOCK ?? 0);
    handle = await fsp.open(filename, flags);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) {
      return appError("Image file changed while opening.");
    }
    if (stat.size > PREVIEW_LIMIT) return appError("Image exceeds the inline preview size limit.");
    const buffer = Buffer.alloc(stat.size + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const read = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
      if (!read.bytesRead) break;
      bytes += read.bytesRead;
    }
    if (bytes > stat.size) return appError("Image file changed while reading.");
    const mime = mimeTypeForPath(filename);
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        path: filename,
        mime,
        bytes,
        data_url: `data:${mime};base64,${buffer.subarray(0, bytes).toString("base64")}`
      }
    };
  } catch (error) {
    if (error.code === "ENOENT") return appError("Image file not found on disk.");
    return appError("Unable to read the image preview safely.");
  } finally {
    await handle?.close();
  }
}

export function getUiHtmlPath() {
  return process.env.OPENAI_SUITE_UI_HTML || DEFAULT_UI_HTML_PATH;
}

export async function readUiAppHtml() {
  const htmlPath = getUiHtmlPath();
  try {
    return await fsp.readFile(htmlPath, "utf8");
  } catch {
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>OpenAI &amp; Codex Suite</title></head>
<body style="font-family:system-ui,sans-serif;padding:16px">
<h3>OpenAI &amp; Codex Suite UI bundle not built</h3>
<p>Run <code>npm run build:ui</code> inside the plugin directory to build <code>ui/dist/app.html</code>.</p>
</body></html>`;
  }
}

export async function buildDashboardSnapshot({
  includeJobs = true,
  includeAssets = false,
  diagnose = false,
  period = "30d",
  limit = 30,
  offset = 0,
  includeLocalSessions = true,
  signal
} = {}) {
  const codexBin = await resolveCodexBinary();
  const cmdTasks = [
    runQuickCommand(codexBin, ["--version"], { timeout: 5000, signal }),
    runQuickCommand(codexBin, ["login", "status"], { timeout: 5000, signal })
  ];
  if (diagnose) {
    cmdTasks.push(
      runQuickCommand(codexBin, ["doctor", "--json"], {
        timeout: 20000,
        signal
      })
    );
  }

  const [[ver, auth, doctorRes], jobPage, usage, assets] = await Promise.all([
    Promise.all(cmdTasks),
    includeJobs
      ? getJobsPage({ limit, offset, includeLocalSessions })
      : { jobs: [], total_count: 0, running_count: listActiveJobIds().size, mcp_count: 0, local_cli_count: 0 },
    (async () => {
      if (typeof jobsStore.backfillUsageFromLegacyJobs === "function") {
        await jobsStore.backfillUsageFromLegacyJobs();
      }
      return summarizeUsage({ period, includeLocalSessions });
    })(),
    includeAssets ? listRecentAssets() : null
  ]);
  const cfg = readCodexConfigSummary();

  let doctor = undefined;
  if (diagnose && doctorRes) {
    try {
      doctor = JSON.parse(doctorRes.stdout);
    } catch {
      doctor = {
        ok: doctorRes.ok,
        stdout: doctorRes.stdout.slice(0, 4000),
        stderr: doctorRes.stderr.slice(0, 1000)
      };
    }
  }

  const recentJobs = jobPage.jobs.map((j) => ({
    job_id: j.job_id,
    status: jobStatus(j),
    source: j.source || "mcp",
    subcommand: j.subcommand,
    model: j.model,
    effort: j.effort,
    service_tier: j.service_tier,
    auth_mode: j.auth_mode,
    thread_id: j.thread_id,
    parent_thread_id: j.parent_thread_id || null,
    worktree_path: j.worktree_path || null,
    cwd: j.cwd,
    rollout_path: j.rollout_path,
    usage: j.usage || null,
    estimated_api_usd: j.estimated_api_usd ?? null,
    cache_savings_usd: j.cache_savings_usd ?? null,
    files_changed_count: Array.isArray(j.files_changed)
      ? j.files_changed.length
      : j.files_changed_count || 0,
    commands_count: Array.isArray(j.commands_run) ? j.commands_run.length : j.commands_count || 0,
    retries_429: j.retries_429 || 0,
    updated_at: j.updated_at,
    started_at: j.started_at,
    finished_at: j.finished_at
  }));

  return {
    view: "dashboard",
    codex_binary: codexBin,
    codex_installed: Boolean(ver.ok),
    codex_authenticated: Boolean(auth.ok),
    codex_version: (ver.stdout || ver.stderr || "").trim(),
    codex_auth_status: (auth.stdout || auth.stderr || "").trim(),
    codex_defaults: cfg.defaults,
    resolved_family_models: getResolvedFamilyModels(),
    available_codex_models: cfg.models,
    openai_api_key_configured: Boolean(getOpenAiApiKey()),
    openai_base_url: getOpenAiBaseUrl(),
    plugin_data_dir: PLUGIN_DATA_DIR,
    total_jobs_count: jobPage.total_count,
    active_job_count: jobPage.running_count,
    mcp_jobs_count: jobPage.mcp_count,
    local_cli_jobs_count: jobPage.local_cli_count,
    jobs_limit: limit,
    jobs_offset: offset,
    include_local_sessions: includeLocalSessions,
    usage_summary: usage,
    recent_jobs: recentJobs,
    ...(includeAssets ? { recent_assets: assets } : {}),
    ...(doctor !== undefined ? { doctor } : {})
  };
}

export function registerUiAppResourcesAndTools(server, { mode = "codex" } = {}) {
  const canManageJobs = mode !== "api";
  // Serve self-contained MCP App HTML
  server.registerResource(
    "openai-suite-app",
    UI_APP_URI,
    {
      title: "OpenAI & Codex Suite UI",
      description:
        "Interactive dashboard, code review viewer, and visual asset preview for OpenAI & Codex Suite.",
      mimeType: UI_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false
        }
      }
    },
    async (uri) => {
      const html = await readUiAppHtml();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: UI_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false
              }
            }
          }
        ]
      };
    }
  );

  if (canManageJobs) registerDashboardEntrypoint(server);

  const refreshConfig = {
    title: "App: Refresh Dashboard",
    description: "Internal app-only tool to fetch live OpenAI & Codex Suite state.",
    inputSchema: {
      period: z.enum(["today", "7d", "30d", "all"]).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().min(0).optional(),
      include_local_sessions: z.boolean().optional(),
      diagnose: z.boolean().optional()
    },
    annotations: { readOnlyHint: true },
    _meta: APP_ONLY_META
  };
  const refreshDashboard = async ({
    period, diagnose, limit, offset, include_local_sessions: includeLocalSessions
  } = {}, extra) => ({
    content: [{ type: "text", text: "ok" }],
    structuredContent: {
      ...await buildDashboardSnapshot({
        diagnose, period, limit, offset, includeLocalSessions, includeAssets: true, signal: extra?.signal
      }),
      can_manage_jobs: canManageJobs
    }
  });
  server.registerTool("app_refresh_dashboard", refreshConfig, refreshDashboard);
  if (canManageJobs) server.registerTool("app_get_dashboard_state", refreshConfig, refreshDashboard);

  // App-only: inspect full job detail
  server.registerTool(
    "app_get_job_detail",
    {
      title: "App: Get Job Detail",
      description: "Internal app-only tool to inspect full details of a Codex job.",
      inputSchema: {
        job_id: z.string().min(1).max(256)
      },
      annotations: { readOnlyHint: true },
      _meta: APP_ONLY_META
    },
    async ({ job_id }) => {
      const live = activeJobs.get(job_id)?.job;
      const record = live || (isValidJobId(job_id) ? readJobRecord(job_id) : null);
      const unified = await findUnifiedJob(job_id);
      if (!record && !unified) return appError(`Job not found: ${job_id}`);
      const job = { ...record, ...unified };
      const status = jobStatus(job);
      const tail = await jobsStore.tailJobLog?.(job.job_id, { tailLines: 12, maxChars: 2000 });
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          job: {
            ...job,
            status,
            source: job.source || "mcp",
            is_active: status === "running",
            // Cap inline detail message to stay well under 1 MiB trajectory/RPC budget
            final_message:
              typeof job.final_message === "string"
                ? job.final_message.slice(0, 120000)
                : ""
          },
          tail: tail || null
        }
      };
    }
  );

  server.registerTool(
    "app_tail_job_log",
    {
      title: "App: Tail Job Log",
      description: "Internal app-only tool to read the latest lines of a Codex job log.",
      inputSchema: {
        job_id: z.string().min(1).max(256),
        tail_lines: z.number().int().min(1).max(200).optional(),
        max_chars: z.number().int().min(1).max(16000).optional()
      },
      annotations: { readOnlyHint: true },
      _meta: APP_ONLY_META
    },
    async ({ job_id, tail_lines: tailLines, max_chars: maxChars }) => {
      if (typeof jobsStore.tailJobLog !== "function") return appError("Job logs are unavailable.");
      const tail = await jobsStore.tailJobLog(job_id, { tailLines, maxChars });
      return {
        content: [{ type: "text", text: tail.ok ? "ok" : (tail.text || "Job log unavailable.") }],
        structuredContent: tail
      };
    }
  );

  if (canManageJobs) registerJobManagementTools(server);

  server.registerTool(
    "app_get_image_asset",
    {
      title: "App: Get Image Asset",
      description: "Internal app-only tool to load an image from the gallery.",
      inputSchema: {
        asset_id: z.string().min(1).max(256),
        source: z.boolean().optional()
      },
      annotations: { readOnlyHint: true },
      _meta: APP_ONLY_META
    },
    async ({ asset_id, source }) => {
      const asset = recentAssets.get(asset_id) || await jobsStore.getAssetManifestEntry?.(asset_id);
      if (source) {
        const sourcePath = asset?.source_image_path;
        if (!sourcePath || path.resolve(sourcePath) === path.resolve(asset.path)) {
          return appError("No separate source image was recorded for this asset.");
        }
        return readImagePreview({ path: sourcePath });
      }
      return readImagePreview(asset);
    }
  );

  // Keep the path-based preview tool scoped to assets registered in this process.
  server.registerTool(
    "app_get_image_preview",
    {
      title: "App: Image Preview",
      description: "Internal app-only tool to fetch a data URL for a generated image.",
      inputSchema: {
        file_path: z.string().min(1)
      },
      annotations: { readOnlyHint: true },
      _meta: APP_ONLY_META
    },
    async ({ file_path }) => {
      const resolved = path.resolve(file_path);
      const asset = [...recentAssets.values()].find((item) => item.path === resolved);
      if (!asset) return appError("Image preview is restricted to assets registered in this session.");
      return readImagePreview(asset);
    }
  );
}

function registerJobManagementTools(server) {
  // App-only: cancel running job
  server.registerTool(
    "app_cancel_job",
    {
      title: "App: Cancel Job",
      description: "Internal app-only tool to cancel a running Codex job.",
      inputSchema: {
        job_id: z.string().min(1)
      },
      annotations: { idempotentHint: true },
      _meta: APP_ONLY_META
    },
    async ({ job_id }) => {
      if (!isValidJobId(job_id)) {
        return {
          ...appError("Invalid job_id."),
          structuredContent: { cancelled: false, job_id }
        };
      }
      const entry = activeJobs.get(job_id);
      if (!entry || entry.job.status !== "running") {
        return {
          content: [{ type: "text", text: "not_running" }],
          structuredContent: { cancelled: false, job_id }
        };
      }
      const finishedAt = nowIso();
      saveJobRecord({ ...entry.job, status: "cancelled", finished_at: finishedAt });
      entry.job.status = "cancelled";
      entry.job.finished_at = finishedAt;
      terminateChild(entry.child);
      return {
        content: [{ type: "text", text: "cancelled" }],
        structuredContent: { cancelled: true, job_id }
      };
    }
  );

  // App-only: prune old job artifacts
  server.registerTool(
    "app_prune_jobs",
    {
      title: "App: Prune Jobs",
      description: "Internal app-only tool to prune expired job logs.",
      inputSchema: {
        max_jobs: z.number().int().min(5).max(500).optional(),
        retention_days: z.number().int().min(1).max(365).optional()
      },
      annotations: { destructiveHint: true },
      _meta: APP_ONLY_META
    },
    async ({ max_jobs, retention_days } = {}) => {
      const result = await pruneJobArtifacts({
        jobsDir: JOBS_DIR,
        maxJobs: max_jobs,
        retentionDays: retention_days,
        activeJobIds: new Set(activeJobs.keys())
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result
      };
    }
  );

}

function registerDashboardEntrypoint(server) {
  // Entrypoint for Antigravity aux_pane ("+" menu) and global sidebar
  server.registerTool(
    "openai_suite_dashboard",
    {
      title: "OpenAI & Codex Suite",
      description:
        "Open the interactive OpenAI & Codex Suite dashboard showing Codex CLI status, resolved models, ChatGPT subscription vs OpenAI API usage, and recent/active jobs.",
      inputSchema: {
        period: z
          .enum(["today", "7d", "30d", "all"])
          .optional()
          .describe("Usage aggregation window (default '30d').")
      },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false
      },
      _meta: {
        ...INLINE_UI_META,
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "OpenAI & Codex" },
            { type: "global", title: "OpenAI & Codex" }
          ]
        }
      }
    },
    async ({ period = "30d" } = {}, extra) => {
      const snapshot = await buildDashboardSnapshot({ period, signal: extra?.signal });
      const subPool = snapshot.usage_summary.pools.chatgpt_subscription;
      const apiPool = snapshot.usage_summary.pools.openai_platform_api;
      const summary = [
        `Codex CLI: ${snapshot.codex_version || "not found"} (${snapshot.codex_auth_status || "unknown auth"})`,
        `OpenAI API Key: ${snapshot.openai_api_key_configured ? "configured" : "not configured"}`,
        `Active Jobs: ${snapshot.active_job_count} | Recent Jobs: ${snapshot.recent_jobs.length}`,
        `Usage (${period}): Subscription=${subPool.calls} calls (${subPool.input_tokens + subPool.output_tokens} tok), API=${apiPool.calls} calls (${apiPool.images_generated} images)`
      ].join("\n");

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: snapshot
      };
    }
  );
}
