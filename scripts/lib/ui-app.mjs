import fs from "node:fs";
import fsp from "node:fs/promises";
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
import { mimeTypeForPath } from "./openai-api.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_UI_HTML_PATH = path.resolve(__dirname, "../../ui/dist/app.html");

const ALLOWED_IMAGE_EXTS = new Set([
  ".png",
  ".webp",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg"
]);

/** Track recently generated/edited image paths so app_get_image_preview stays scoped */
const recentAssetPaths = new Set();

export function registerGeneratedAssets(savedFiles) {
  for (const item of savedFiles || []) {
    if (item?.path) {
      recentAssetPaths.add(path.resolve(item.path));
    }
  }
  while (recentAssetPaths.size > 100) {
    const oldest = recentAssetPaths.values().next().value;
    recentAssetPaths.delete(oldest);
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
  diagnose = false,
  period = "30d",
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

  const [ver, auth, doctorRes] = await Promise.all(cmdTasks);
  const cfg = readCodexConfigSummary();
  const [jobs, usage] = await Promise.all([
    includeJobs ? listJobRecords(20) : Promise.resolve([]),
    summarizeUsage({ period })
  ]);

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

  const recentJobs = jobs.map((j) => ({
    job_id: j.job_id,
    status: activeJobs.has(j.job_id) ? "running" : j.status,
    subcommand: j.subcommand,
    model: j.model,
    effort: j.effort,
    service_tier: j.service_tier,
    auth_mode: j.auth_mode,
    thread_id: j.thread_id,
    parent_thread_id: j.parent_thread_id || null,
    worktree_path: j.worktree_path || null,
    cwd: j.cwd,
    usage: j.usage || null,
    files_changed_count: Array.isArray(j.files_changed)
      ? j.files_changed.length
      : 0,
    commands_count: Array.isArray(j.commands_run) ? j.commands_run.length : 0,
    retries_429: j.retries_429 || 0,
    started_at: j.started_at,
    finished_at: j.finished_at
  }));

  return {
    view: "dashboard",
    codex_binary: codexBin,
    codex_version: (ver.stdout || ver.stderr || "").trim(),
    codex_auth_status: (auth.stdout || auth.stderr || "").trim(),
    codex_defaults: cfg.defaults,
    resolved_family_models: getResolvedFamilyModels(),
    available_codex_models: cfg.models,
    openai_api_key_configured: Boolean(getOpenAiApiKey()),
    openai_base_url: getOpenAiBaseUrl(),
    plugin_data_dir: PLUGIN_DATA_DIR,
    active_job_count: activeJobs.size,
    usage_summary: usage,
    recent_jobs: recentJobs,
    ...(doctor !== undefined ? { doctor } : {})
  };
}

export function registerUiAppResourcesAndTools(server) {
  const APP_ONLY_META = { ui: { visibility: ["app"] } };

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

  // Entrypoint tool for Antigravity aux_pane ("+" menu) and global sidebar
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
        ui: { resourceUri: UI_APP_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "OpenAI & Codex" },
            { type: "global", title: "OpenAI & Codex" }
          ]
        }
      }
    },
    async ({ period = "30d" } = {}, extra) => {
      const snapshot = await buildDashboardSnapshot({
        includeJobs: true,
        period,
        signal: extra?.signal
      });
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

  // App-only: refresh dashboard state
  server.registerTool(
    "app_get_dashboard_state",
    {
      title: "App: Refresh Dashboard",
      description: "Internal app-only tool to fetch live OpenAI & Codex Suite state.",
      inputSchema: {
        period: z.enum(["today", "7d", "30d", "all"]).optional(),
        diagnose: z.boolean().optional()
      },
      annotations: { readOnlyHint: true },
      _meta: APP_ONLY_META
    },
    async ({ period = "30d", diagnose = false } = {}, extra) => {
      const snapshot = await buildDashboardSnapshot({
        includeJobs: true,
        diagnose,
        period,
        signal: extra?.signal
      });
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: snapshot
      };
    }
  );

  // App-only: inspect full job detail
  server.registerTool(
    "app_get_job_detail",
    {
      title: "App: Get Job Detail",
      description: "Internal app-only tool to inspect full details of a Codex job.",
      inputSchema: {
        job_id: z.string().min(1)
      },
      annotations: { readOnlyHint: true },
      _meta: APP_ONLY_META
    },
    async ({ job_id }) => {
      if (!isValidJobId(job_id)) {
        return {
          isError: true,
          content: [{ type: "text", text: "Invalid job_id." }]
        };
      }
      const job = readJobRecord(job_id);
      if (!job) {
        return {
          isError: true,
          content: [{ type: "text", text: `Job not found: ${job_id}` }]
        };
      }
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          job: {
            ...job,
            is_active: activeJobs.has(job_id),
            // Cap inline detail message to stay well under 1 MiB trajectory/RPC budget
            final_message:
              typeof job.final_message === "string"
                ? job.final_message.slice(0, 120000)
                : ""
          }
        }
      };
    }
  );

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
          isError: true,
          content: [{ type: "text", text: "Invalid job_id." }]
        };
      }
      const entry = activeJobs.get(job_id);
      if (!entry) {
        return {
          content: [{ type: "text", text: "not_running" }],
          structuredContent: { cancelled: false, job_id }
        };
      }
      entry.job.status = "cancelled";
      entry.job.finished_at = nowIso();
      saveJobRecord(entry.job);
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

  // App-only: load generated image preview as data URL (keeps CallToolResult tiny)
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
      const ext = path.extname(resolved).toLowerCase();
      if (!ALLOWED_IMAGE_EXTS.has(ext)) {
        return {
          isError: true,
          content: [{ type: "text", text: "Unsupported image file extension." }]
        };
      }
      if (!recentAssetPaths.has(resolved)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Image preview is restricted to assets generated in this session."
            }
          ]
        };
      }
      if (!fs.existsSync(resolved)) {
        return {
          isError: true,
          content: [{ type: "text", text: "Image file not found on disk." }]
        };
      }
      const stat = await fsp.stat(resolved);
      if (stat.size > 6 * 1024 * 1024) {
        return {
          isError: true,
          content: [{ type: "text", text: "Image exceeds 6 MiB inline preview cap." }]
        };
      }
      const buf = await fsp.readFile(resolved);
      const mime = mimeTypeForPath(resolved);
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          path: resolved,
          mime,
          bytes: stat.size,
          data_url: `data:${mime};base64,${buf.toString("base64")}`
        }
      };
    }
  );
}
