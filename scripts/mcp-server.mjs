#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import {
  API_EFFORT_ENUM,
  API_TIER_ENUM,
  APPROVAL_POLICY_ENUM,
  APPROVALS_REVIEWER_ENUM,
  CODEX_TIER_ENUM,
  EFFORT_ENUM,
  IMAGE_BACKGROUND_ENUM,
  IMAGE_FIDELITY_ENUM,
  IMAGE_FORMAT_ENUM,
  IMAGE_MODERATION_ENUM,
  IMAGE_QUALITY_ENUM,
  ISO_639_1_RE,
  JOBS_DIR,
  JOBS_TMP_DIR,
  jobSpeedTier,
  jobThroughput,
  MAX_TIMEOUT_SEC,
  REVIEW_OUTPUT_SCHEMA,
  SANDBOX_ENUM,
  SERVER_NAME,
  SERVER_VERSION,
  USAGE_LEDGER_PATH,
  VALID_THREAD_ID_RE
} from "./lib/constants.mjs";
import {
  buildConfigArgs,
  ensureApiCodexEnv,
  isApiServerDisabled,
  normalizeModel,
  redactApiSecrets,
  resolveCodexBinary,
  resolveCodexFamilyModel,
  resolvePathFrom,
  validateCodexModelOptions,
  writeApiKeyStatusReport
} from "./lib/config.mjs";
import {
  accumulateUsage,
  activeJobs,
  cleanupActiveJobs,
  clipOutputText,
  executeCodexCommand,
  formatCodexSummary,
  listCodexWorktrees,
  removeCodexWorktree,
  runCodexQueue,
  terminateChild
} from "./lib/codex-runner.mjs";
import { collectGitReviewContext } from "./lib/git-context.mjs";
import { listLocalCodexSessions } from "./lib/codex-sessions.mjs";
import {
  atomicWriteFileSync,
  backfillUsageFromLegacyJobs,
  describeMcpJobDetail,
  ensureJobsDirSync,
  isValidJobId,
  listUnifiedCodexJobs,
  nowIso,
  readJobRecord,
  reconcileStaleJobs,
  saveJobRecord,
  saveOutputArtifact,
  saveReviewManifestEntry,
  summarizeUsage
} from "./lib/jobs-store.mjs";
import {
  cancelOpenAIResponse,
  compactOpenAIResponse,
  getOpenAIResponse,
  handleOpenAiAudioSpeech,
  handleOpenAiAudioTranscribe,
  handleOpenAiImageEdit,
  handleOpenAiImageGenerate,
  handleOpenAiListModels,
  handleOpenAiResponses
} from "./lib/openai-api.mjs";
import { formatUsd } from "./lib/pricing.mjs";
import { extractRequestMeta, isTelemetryDisabled, recordTelemetryEvent, redactTelemetryText } from "./lib/telemetry.mjs";
import {
  buildReviewPrompt,
  formatStructuredReview,
  mergeTwoPassReviews,
  parseStructuredReview
} from "./lib/review.mjs";
import {
  APP_ONLY_META,
  buildDashboardSnapshot,
  buildFriendlyDoctorReport,
  INLINE_UI_META,
  openLocalFileInOs,
  readCodexHealth,
  registerImageAsset,
  registerUiAppResourcesAndTools
} from "./lib/ui-app.mjs";

const usageWindow = {
  period: z.enum(["today", "7d", "30d", "all"]).optional(),
  include_local_sessions: z.boolean().optional().describe("Include local CLI sessions (default true).")
};
const readOnlyLocal = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };

function toolError(message) {
  return { isError: true, content: [{ type: "text", text: message }] };
}

function rejectToolInput(extra, message, diagnostic = message) {
  if (extra?.suiteTelemetry) extra.suiteTelemetry.validationError = diagnostic;
  return toolError(message);
}

function noteToolError(extra, error_code, error) {
  const trace = extra?.suiteTelemetry;
  if (trace) Object.assign(trace, { error_code, error });
}

function telemetryError(message, rawParams, maxLen) {
  if (typeof message !== "string") return undefined;
  let text = message;
  const pending = ["prompt", "input", "instructions", "message", "focus", "output_schema_json", "api_key"]
    .map(key => rawParams?.[key]);
  // Error paths can echo input (including strings inside a Responses input array).
  while (pending.length) {
    const value = pending.pop();
    if (value && typeof value === "object") {
      for (const field of Object.values(value)) pending.push(field);
    } else if (typeof value === "string" && value) {
      for (const literal of new Set([value, JSON.stringify(value).slice(1, -1), value.replace(/\s+/g, " ").trim()])) {
        if (literal) text = text.replaceAll(literal, "[REDACTED]");
      }
    }
  }
  for (const key of ["OPENAI_API_KEY", "OPENAI_SUITE_API_KEY", "CODEX_API_KEY"]) {
    text = redactApiSecrets(text, process.env[key]);
  }
  return redactTelemetryText(text, maxLen);
}

function journalToolResult(source, tool, raw, trace, start, result, failure, aborted) {
  try {
    const data = result?.structuredContent ?? {};
    const job = trace.jobs.find(row => row.status === "timed_out") ??
      trace.jobs.find(row => row.status === "cancelled") ??
      trace.jobs.find(row => row.status === "failed") ?? trace.jobs[0];
    const singleJob = trace.jobs.length === 1 ? job : undefined;
    const replyError = result?.isError && result.content?.find(block => block.type === "text")?.text;
    const detail = typeof replyError === "string" ? replyError.replace(/^MCP error -32602: /, "") : "";
    if (detail === `Tool ${tool} not found` || detail === `Tool ${tool} disabled`) return;
    const schemaReject = /^(?:Input validation error: )?Invalid arguments for tool /.test(detail);
    const validation = trace.validationError ?? (schemaReject ? "MCP input schema rejected the arguments." : undefined);
    const success = !result?.isError && !failure;
    const reported = trace.status ?? job?.status ?? data.status;
    const status = aborted ? "cancelled" : validation ? "failed" :
      reported && (reported !== "completed" || success) ? reported : success ? "completed" : "failed";
    const jobError = status !== "completed" && job?.job_id ? job.errors?.join(" | ") : undefined;
    let error = validation ?? (jobError || trace.error);
    if (!error && status !== "completed" && status !== "ok") {
      error = job
        ? (job.status === "completed" ? "Codex returned invalid or empty output." : "Codex exited without a structured error.")
        : data.error?.message || replyError || failure?.message;
    }
    const retryCount = trace.jobs.length
      ? trace.jobs.reduce((count, row) => count + (row.retries_429 ?? 0), 0) : trace.retries_429;
    const params = { ...trace.requestMeta.params };
    for (const key of ["model", "service_tier", "sandbox", "cwd"]) {
      const effective = data[key] ?? job?.[key];
      if (effective != null) params[key] = effective;
    }
    if (trace.jobs.length > 1) params.sandbox = "read-only";
    const errorCode = trace.error_code ?? data.error?.code;
    recordTelemetryEvent({
      source,
      event: validation && !aborted ? "validation_error" : "tool_call",
      tool,
      job_id: data.job_id ?? singleJob?.job_id ?? (raw?.job_id && isValidJobId(raw.job_id) ? raw.job_id : undefined),
      thread_id: data.thread_id ?? singleJob?.thread_id ?? (VALID_THREAD_ID_RE.test(raw?.thread_id ?? "") ? raw.thread_id : undefined),
      parent_thread_id: data.parent_thread_id ?? singleJob?.parent_thread_id,
      response_id: data.response_id ?? (tool.startsWith("openai_responses") ? data.id ?? raw?.response_id : undefined),
      explicit_keys: trace.requestMeta.explicit_keys,
      unknown_keys_count: trace.requestMeta.unknown_keys_count,
      params,
      outcome: {
        status, duration_ms: data.duration_ms ?? job?.duration_ms ?? Date.now() - start,
        exit_code: job?.exit_code ?? trace.exit_code, retries_429: retryCount,
        error_code: typeof errorCode === "string" && /^\d{3}$/.test(errorCode) ? Number(errorCode) : errorCode,
        error: telemetryError(error, raw)
      },
      summary_hint: telemetryError(job?.stderr_tail, raw, 3000)
    });
  } catch { /* telemetry must not affect the MCP result */ }
}

function instrumentToolCalls(server, mode) {
  const protocol = server.server;
  const register = protocol.setRequestHandler;
  // Decorate the SDK's tools/call handler at registration. Its input validation
  // and result formatting still run on the original request.
  protocol.setRequestHandler = function (schema, handler) {
    if (schema !== CallToolRequestSchema) return register.call(this, schema, handler);
    delete this.setRequestHandler;
    return register.call(this, schema, async (request, extra) => {
      const { name: tool, arguments: raw } = request.params;
      if (!/^(?:codex_|openai_)/.test(tool) || isTelemetryDisabled()) return handler(request, extra);
      const source = mode === "codex" ? "mcp_codex" : mode === "api" ? "mcp_api" :
        tool.startsWith("codex_") ? "mcp_codex" : "mcp_api";
      let requestMeta;
      try { requestMeta = extractRequestMeta(tool, raw); } catch { /* best effort */ }
      if (!requestMeta) return handler(request, extra);
      const trace = { requestMeta, jobs: [] };
      const start = Date.now();
      let result;
      let failure;
      try {
        result = await handler(request, { ...extra, suiteTelemetry: trace });
        return result;
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        journalToolResult(source, tool, raw, trace, start, result, failure, extra.signal?.aborted);
      }
    });
  };
}

function oneLine(value, limit = 100) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > limit ? text.slice(0, limit - 1) + "…" : text;
}

function jobLine(job) {
  return [job.job_id, job.status, job.subcommand, job.model, job.speed_tier_label,
    job.output_tokens_per_sec != null && `${job.output_tokens_per_sec} tok/s`]
    .filter(Boolean).map(value => oneLine(value, 64)).join(" | ");
}

function statusText(snapshot, includeJobs) {
  const { usage_summary: usage, resolved_family_models: models } = snapshot;
  const cli = oneLine(snapshot.codex_version) || (snapshot.codex_installed ? "installed" : "unavailable");
  const auth = oneLine(snapshot.codex_auth_status) || (snapshot.codex_authenticated ? "authenticated" : "unavailable");
  const lines = [
    `Codex: ${cli} | ${auth}`,
    `Models: ${Object.entries(models).map(([k, v]) => `${k}=${oneLine(v, 60)}`).join(", ")}`,
    `API key: ${snapshot.openai_api_disabled ? "API disabled" : snapshot.openai_api_key_configured ? "configured" : "not configured"}`,
    `Usage (${usage.period}): ${usage.total_calls} calls, ${usage.totals.total_tokens} tokens, est. API-equivalent ${formatUsd(usage.totals.total_api_equivalent_usd)}`,
    `Jobs: ${snapshot.active_job_count} active${includeJobs ? ` / ${snapshot.total_jobs_count} total` : " (history omitted)"}`
  ];
  lines.push(...snapshot.recent_jobs.slice(0, 5).map(jobLine));
  return lines.join("\n");
}

async function finishReview(snapshot) {
  const review = { ...snapshot, review_id: snapshot.job_id ?? crypto.randomUUID(), created_at: nowIso() };
  try {
    await saveReviewManifestEntry(review);
  } catch {
    review.warnings = [...review.warnings, "Could not save this review to dashboard history."];
  }
  return review;
}

async function launchCodex(subcommand, params, extra, reviewMeta = {}) {
  const resume = subcommand === "resume";
  const fork = subcommand === "fork";
  const review = subcommand.startsWith("review:");
  const toolName = review ? "codex_review" : subcommand === "exec" ? "codex_run" : `codex_${subcommand}`;
  const trace = extra?.suiteTelemetry;
  const invalid = (message, diagnostic = message) => {
    if (trace) trace.validationError = diagnostic;
    return new Error(message);
  };
  if (resume && !params.thread_id && !params.last) {
    throw invalid("Provide thread_id or set last=true.");
  }
  if (params.worktree && (params.ephemeral || params.ignore_user_config)) {
    throw invalid("worktree cannot be combined with ephemeral or ignore_user_config.");
  }

  const cwd = path.resolve(params.cwd || ".");
  let workingDirectory;
  try {
    workingDirectory = fs.statSync(cwd, { throwIfNoEntry: false });
  } catch (error) {
    noteToolError(extra, error.code === "ENOTDIR" ? "not_found" : "io_error", "Could not inspect the working directory.");
    throw error;
  }
  if (!workingDirectory?.isDirectory()) {
    noteToolError(extra, "not_found", "Working directory does not exist.");
    throw new Error(`Working directory does not exist: ${cwd}`);
  }
  if (params.output_schema_json !== undefined) {
    try {
      JSON.parse(params.output_schema_json);
    } catch (error) {
      throw invalid(`Invalid output_schema_json: ${error.message}`, "Invalid output_schema_json.");
    }
  }

  const env = params.use_api_key ? await ensureApiCodexEnv(await resolveCodexBinary()).catch(error => {
    if (error.message.startsWith("use_api_key=true requires OPENAI_API_KEY")) {
      noteToolError(extra, "missing_api_key", "Missing OpenAI API key.");
    }
    throw error;
  }) : process.env;
  let inheritedModel;
  if ((resume || fork) && !params.model && !params.ephemeral) {
    try {
      const sessions = await listLocalCodexSessions({ limit: Infinity, codexHome: env.CODEX_HOME });
      const match = params.thread_id
        ? sessions.find((row) => row.thread_id === params.thread_id)
        : sessions.find((row) => params.all || !row.cwd || path.resolve(row.cwd) === cwd);
      if (match?.model) inheritedModel = match.model;
    } catch { /* rollout model lookup is best-effort */ }
  }
  // An absent model on resume/fork preserves the rollout's recorded model when found locally.
  const model = normalizeModel(params.model) ?? inheritedModel ?? (subcommand === "exec" ? resolveCodexFamilyModel("sol") : undefined);
  const capabilityError = validateCodexModelOptions({
    model,
    effort: params.effort,
    service_tier: params.service_tier,
    codexHome: env.CODEX_HOME
  });
  if (capabilityError) {
    throw invalid(capabilityError);
  }
  const sandbox = params.sandbox ?? (resume || fork ? null : "read-only");
  const addDirs = (params.add_dirs || []).map((dir) => resolvePathFrom(cwd, dir));
  ensureJobsDirSync(JOBS_TMP_DIR);
  const id = crypto.randomUUID();
  const lastMessageFile = path.join(JOBS_TMP_DIR, `last-${id}.txt`);
  // Resume inherits the saved checkout unless exec receives an explicit -C.
  const resumeCwd = resume && params.cwd ? cwd : null;
  const args = ["exec"];
  if (resumeCwd || (!resume && !fork)) args.push("-C", cwd);
  if (resume || fork) args.push(subcommand);
  else args.push("-s", sandbox);
  args.push("--json", "-o", lastMessageFile);
  if (params.skip_git_repo_check ?? true) args.push("--skip-git-repo-check");
  if (params.trust && !params.ephemeral) args.push("--trust");
  if (params.ephemeral) args.push("--ephemeral");
  if (params.worktree) args.push("--worktree");
  if (params.profile) args.push("-p", params.profile);
  if (resume && params.all) args.push("--all");
  for (const dir of addDirs) args.push("--add-dir", dir);
  for (const image of params.images || []) args.push("-i", resolvePathFrom(cwd, image));

  const schemaFile = params.output_schema_json ? path.join(JOBS_TMP_DIR, `schema-${id}.json`) : null;
  if (schemaFile) args.push("--output-schema", schemaFile);
  args.push(...buildConfigArgs({
    ...params, model,
    extraConfigs: (resume || fork) && sandbox ? [`sandbox_mode="${sandbox}"`] : []
  }));
  if (resume && !params.thread_id) args.push("--last");
  args.push("--");
  if (params.thread_id) args.push(params.thread_id);
  args.push("-");

  const tempFiles = [lastMessageFile];
  if (schemaFile) {
    tempFiles.push(schemaFile);
    atomicWriteFileSync(schemaFile, params.output_schema_json);
  }
  // The runner cleans up the temp files and appends usage for every terminal status.
  const { job } = await executeCodexCommand({
    subcommand, args, prompt: params.prompt, cwd, env, extra, schemaFile, lastMessageFile,
    timeoutSec: params.timeout_sec ?? 600,
    maxOutputChars: params.max_output_chars ?? (review ? 6000 : 3500),
    tempFilesToCleanup: tempFiles,
    request_meta: trace?.requestMeta,
    meta: {
      toolName,
      model, effort: params.effort, service_tier: params.service_tier, sandbox, addDirs,
      approval_policy: params.approval_policy, approvals_reviewer: params.approvals_reviewer,
      search: params.search, enable_features: params.enable_features, disable_features: params.disable_features,
      lightweight: params.lightweight, ignore_user_config: params.ignore_user_config,
      trust: params.trust, ephemeral: params.ephemeral, worktree: params.worktree,
      use_api_key: params.use_api_key,
      resumeCwd,
      initialThreadId: resume ? params.thread_id : null,
      parentThreadId: fork ? params.thread_id : null,
      ...reviewMeta
    }
  });
  if (trace) trace.jobs.push(job);

  if (!job.output_file) {
    const output = job.final_message || job.stderr_tail || job.errors.join("\n");
    job.output_file = saveOutputArtifact(job.job_id, output) ?? path.join(JOBS_DIR, `${job.job_id}.json`);
    saveJobRecord(job);
  }

  // The persisted row has already been priced using the delta for this thread.
  // Repricing job.usage here would count earlier turns again on resume.
  let billing;
  try {
    const ledger = await fs.promises.readFile(USAGE_LEDGER_PATH, "utf8");
    const key = `"job_id":"${job.job_id}"`;
    const line = ledger.split("\n").findLast((line) => line.includes(key));
    if (line) billing = JSON.parse(line);
  } catch { /* usage telemetry is best-effort */ }
  return {
    job,
    est_api_usd: billing?.estimated_usd ?? null,
    cache_savings_usd: billing?.cache_savings_usd ?? null
  };
}

async function launchResult(subcommand, params, extra) {
  const { job, est_api_usd, cache_savings_usd } = await launchCodex(subcommand, params, extra);
  const maxChars = params.max_output_chars ?? 3500;
  const text = formatCodexSummary(job, maxChars);
  return {
    isError: job.status !== "completed",
    content: [{ type: "text", text: text.includes(job.output_file) ? text : `${text}\nOutput: ${job.output_file}` }],
    structuredContent: {
      job_id: job.job_id, status: job.status, thread_id: job.thread_id, parent_thread_id: job.parent_thread_id,
      model: job.model, effort: job.effort, service_tier: job.service_tier, sandbox: job.sandbox, auth_mode: job.auth_mode,
      speed_tier_label: job.speed_tier_label, duration_ms: job.duration_ms,
      output_tokens_per_sec: job.output_tokens_per_sec, tokens_per_sec: job.tokens_per_sec,
      cwd: job.cwd, worktree_path: job.worktree_path, worktree_branch: job.worktree_branch,
      usage: job.usage, est_api_usd, cache_savings_usd,
      files_changed: job.files_changed.slice(0, 25), files_changed_count: job.files_changed.length,
      commands_count: job.commands_run.length, retries_429: job.retries_429,
      output_file: job.output_file, jsonl_log: job.jsonl_log,
      summary: job.final_message.slice(0, Math.min(200, maxChars || 200))
    }
  };
}

function registerCodexTools(server, { mode = "all" } = {}) {
  server.registerTool("app_run_doctor", {
    title: "Run Codex Doctor",
    description: "Run local Codex diagnostics.",
    inputSchema: {},
    annotations: readOnlyLocal,
    _meta: APP_ONLY_META
  }, async (_params, extra) => {
    const doctor = buildFriendlyDoctorReport(await readCodexHealth({ diagnose: true, mode, signal: extra.signal }));
    return { content: [{ type: "text", text: doctor.headline }], structuredContent: { doctor } };
  });

  server.registerTool("codex_status", {
    title: "Codex & OpenAI Status",
    description: "Check CLI login, models, API key, usage and recent jobs.",
    inputSchema: {
      ...usageWindow,
      include_jobs: z.boolean().optional(),
      diagnose: z.boolean().optional().describe("Run Codex doctor.")
    },
    annotations: readOnlyLocal,
    _meta: INLINE_UI_META
  }, async ({ include_jobs = true, diagnose = false, period = "30d", include_local_sessions = true }, extra) => {
    const payload = await buildDashboardSnapshot({
      includeJobs: include_jobs, includeAssets: false, diagnose, period,
      includeLocalSessions: include_local_sessions, mode, signal: extra.signal
    });
    return { content: [{ type: "text", text: statusText(payload, include_jobs) }], structuredContent: payload };
  });

  const launchSchema = {
    prompt: z.string().min(1),
    cwd: z.string().optional(),
    model: z.string().optional().describe("Slug or sol/astra/terra/luna."),
    effort: EFFORT_ENUM.optional(),
    service_tier: CODEX_TIER_ENUM.optional().describe("Default 'default'. 'fast'/'priority' (2x usage) and 'ultrafast' require confirmation."),
    sandbox: SANDBOX_ENUM.optional(),
    approval_policy: APPROVAL_POLICY_ENUM.optional(),
    approvals_reviewer: APPROVALS_REVIEWER_ENUM.optional(),
    search: z.boolean().optional(),
    enable_features: z.array(z.string()).optional(),
    disable_features: z.array(z.string()).optional(),
    images: z.array(z.string()).optional(),
    lightweight: z.boolean().optional().describe("Disable plugins, apps and MCP servers."),
    ignore_user_config: z.boolean().optional().describe("Skip user config and rules."),
    ephemeral: z.boolean().optional(),
    output_schema_json: z.string().optional(),
    timeout_sec: z.number().int().min(15).max(MAX_TIMEOUT_SEC).optional().describe("Default 600s, max 1800s. Use 600-900s for deep default-tier Astra/high tasks."),
    max_output_chars: z.number().int().min(0).optional().describe("Default 3500. 0 returns all."),
    use_api_key: z.boolean().optional().describe("Bill shell OPENAI_API_KEY or PLUGIN_DATA/api-config.json (isolated from api setup key).")
  };
  const threadId = z.string().regex(VALID_THREAD_ID_RE, "Invalid Codex thread_id.");
  const worktree = z.boolean().optional().describe("Create a managed Git worktree.");

  const launchAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
  server.registerTool("codex_run", {
    title: "Codex Run",
    description: "Start a Codex task. Defaults to read-only on your subscription.",
    inputSchema: {
      ...launchSchema, profile: z.string().optional(), add_dirs: z.array(z.string()).optional(),
      worktree, trust: z.boolean().optional().describe("Persist trust for cwd."),
      skip_git_repo_check: z.boolean().optional()
    },
    annotations: launchAnnotations
  }, (params, extra) => launchResult("exec", params, extra));

  server.registerTool("codex_resume", {
    title: "Codex Resume",
    description: "Continue a Codex thread by ID or last=true.",
    inputSchema: z.strictObject({
      ...launchSchema, thread_id: threadId.optional(), last: z.boolean().optional(),
      all: z.boolean().optional().describe("With last, search all directories.")
    }),
    annotations: launchAnnotations
  }, (params, extra) => launchResult("resume", params, extra));

  server.registerTool("codex_fork", {
    title: "Codex Fork",
    description: "Branch a Codex thread with its context.",
    inputSchema: { ...launchSchema, thread_id: threadId, worktree },
    annotations: launchAnnotations
  }, (params, extra) => launchResult("fork", params, extra));

  server.registerTool(
    "codex_review",
    {
      title: "Codex Code Review",
      description: "Review Git changes or selected files in a read-only sandbox.",
      inputSchema: {
        cwd: z.string().optional(),
        mode: z.enum(["standard", "adversarial", "design", "two-pass"]).optional(),
        pass1_mode: z.enum(["standard", "adversarial"]).optional(),
        pass2_model: z.string().optional(),
        scope: z.enum(["uncommitted", "base", "commit", "files"]).optional(),
        base: z.string().optional(),
        commit: z.string().optional(),
        uncommitted: z.boolean().optional(),
        files: z.array(z.string().min(1)).optional(),
        focus: z.string().optional(),
        structured: z.boolean().optional().describe("JSON findings (default true)."),
        model: z.string().optional(),
        effort: EFFORT_ENUM.optional(),
        service_tier: CODEX_TIER_ENUM.optional().describe("Default 'default'. 'fast'/'priority' (2x usage) and 'ultrafast' require confirmation."),
        lightweight: z.boolean().optional(),
        ignore_user_config: z.boolean().optional(),
        timeout_sec: z.number().int().min(15).max(MAX_TIMEOUT_SEC).optional().describe("Default 600s, max 1800s."),
        max_output_chars: z.number().int().min(0).optional().describe("Default 6000, 0 unlimited."),
        use_api_key: z.boolean().optional().describe("Bill shell OPENAI_API_KEY or PLUGIN_DATA/api-config.json (isolated from api setup key).")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      },
      _meta: INLINE_UI_META
    },
    async (params, extra) => {
      const scopes = new Set([
        params.scope,
        params.base !== undefined && "base",
        params.commit !== undefined && "commit",
        params.uncommitted && "uncommitted"
      ].filter(Boolean));
      if (scopes.size > 1) {
        return rejectToolInput(extra, `Conflicting review scopes: ${[...scopes].join(", ")}.`);
      }
      const [scope = "uncommitted"] = scopes;
      if ((scope === "base" || scope === "commit") && !params[scope]) {
        return rejectToolInput(extra, `Scope '${scope}' requires a ${scope} ref.`);
      }
      if (scope === "uncommitted" && params.uncommitted === false) {
        return rejectToolInput(extra, "When uncommitted=false, select a base, commit, or files scope.");
      }

      const cwd = path.resolve(params.cwd ?? ".");
      const gitCtx = await collectGitReviewContext(cwd, {
        scope,
        base: params.base,
        commit: params.commit,
        files: params.files,
        allowWholeFileFallback: Boolean(params.files?.length),
        signal: extra?.signal
      }).catch(error => {
        noteToolError(extra, "io_error", "Could not collect Git review context.");
        throw error;
      });
      if (!gitCtx.ok) {
        if (/^Invalid (?:base|commit)\b/.test(gitCtx.error)) {
          return rejectToolInput(extra, gitCtx.error, "Invalid Git review ref.");
        }
        if (/^(?:Review file paths must|File review requires)/.test(gitCtx.error)) {
          return rejectToolInput(extra, gitCtx.error, "Invalid Git review file selection.");
        }
        noteToolError(extra, "io_error", "Could not collect Git review context.");
        return toolError(gitCtx.error);
      }

      const mode = params.mode ?? "standard";
      const structured = params.structured ?? true;
      const reviewContext = {
        view: "code_review",
        mode,
        cwd,
        scope: gitCtx.scope,
        risk_signals: gitCtx.riskSignals,
        skipped_sensitive_files: gitCtx.skippedSensitiveFiles,
        skipped_symlinks: gitCtx.skippedSymlinks,
        omitted_files: gitCtx.omittedFiles,
        truncated: gitCtx.truncated,
        redacted_secrets_count: gitCtx.redactedSecretsCount
      };
      if (!gitCtx.hasChanges) {
        const summary = `No changes to review in ${cwd}.`;
        return {
          content: [{ type: "text", text: summary }],
          structuredContent: { ...reviewContext, verdict: "APPROVE", summary, findings: [], next_steps: [] }
        };
      }

      const scopeDesc = {
        files: "static review of selected files",
        commit: `commit ${params.commit}`,
        base: `branch changes against '${params.base}'`,
        uncommitted: "uncommitted staged, unstaged, and untracked changes"
      }[gitCtx.scope];
      const effort = params.effort ?? "high";
      const serviceTier = params.service_tier ?? "default";
      const maxOutputChars = params.max_output_chars ?? 6000;

      function launchReviewPass(passMode, model, subcommand) {
        const prompt = buildReviewPrompt({
          mode: passMode,
          cwd,
          scopeDesc,
          focus: params.focus,
          riskSignals: gitCtx.riskSignals,
          skippedSensitiveFiles: gitCtx.skippedSensitiveFiles,
          context: gitCtx.context,
          structured
        });
        return launchCodex(subcommand, {
          ...params,
          cwd,
          prompt,
          model,
          effort,
          service_tier: serviceTier,
          lightweight: params.lightweight ?? true,
          approval_policy: "never",
          sandbox: "read-only",
          output_schema_json: structured ? JSON.stringify(REVIEW_OUTPUT_SCHEMA) : undefined,
          max_output_chars: maxOutputChars
        }, extra, {
          risk_signals: gitCtx.riskSignals,
          skipped_sensitive_files: gitCtx.skippedSensitiveFiles,
          structured_review: structured
        });
      }

      if (mode === "two-pass") {
        const pass1Mode = params.pass1_mode ?? "standard";
        const pass1Label = pass1Mode === "adversarial" ? "adversarial" : "bugs";
        const pass1Model = normalizeModel(params.model) ??
          resolveCodexFamilyModel(pass1Mode === "adversarial" ? "astra" : "terra");
        const pass2Model = normalizeModel(params.pass2_model) ?? resolveCodexFamilyModel("sol");
        const passes = [
          { label: pass1Label, mode: pass1Mode, model: pass1Model },
          { label: "design", mode: "design", model: pass2Model }
        ];
        const startedAt = Date.now();
        const results = await Promise.all(passes.map(async (pass) => {
          try {
            return await launchReviewPass(pass.mode, pass.model, `review:two-pass:${pass.label}`);
          } catch (error) {
            // Keep the other pass even if this one failed before creating a job.
            return { job: { status: "failed", model: pass.model, errors: [String(error.message ?? error)] } };
          }
        }));
        if (extra?.suiteTelemetry) extra.suiteTelemetry.jobs = results.map(({ job }) => job);
        const durationMs = Math.max(0, Date.now() - startedAt);
        const merged = mergeTwoPassReviews({
          j1: results[0].job,
          j2: results[1].job,
          pass1Label,
          pass2Label: "design",
          cwd,
          effort,
          serviceTier,
          riskSignals: gitCtx.riskSignals,
          skippedSensitiveFiles: gitCtx.skippedSensitiveFiles,
          structured,
          maxOutputChars: 0 // Persist the full merged review before clipping the reply.
        });
        const mergedFile = saveOutputArtifact(`review-twopass-${crypto.randomUUID()}`, merged.text);
        const outputFiles = results.map(({ job }) => job.output_file).filter(Boolean);
        let text = clipOutputText(merged.text, maxOutputChars);
        if (mergedFile) text += `\nFull review: ${mergedFile}`;
        if (outputFiles.length) text += `\nFull pass outputs: ${outputFiles.join(", ")}`;
        const details = merged.structuredContent;
        const jobs = details?.jobs ?? results.map(({ job }, index) => ({
          pass: passes[index].label, job_id: job.job_id ?? null, thread_id: job.thread_id ?? null,
          model: job.model, status: job.status
        }));
        const passSummaries = structured ? details.pass_summaries : jobs.map((job, i) => ({
          ...job, summary: job.status === "completed" ? clipOutputText(results[i].job.final_message?.trim(), 2048) : ""
        }));
        const summary = structured ? details.summary : [details?.summary,
          ...passSummaries.filter((p) => p.summary).map((p) => `${p.pass}: ${p.summary}`)].filter(Boolean).join("\n");
        const usage = details?.usage ?? accumulateUsage(results[0].job.usage, results[1].job.usage);
        const snapshot = {
          ...reviewContext,
          ...details,
          structured,
          verdict: details?.verdict ?? null,
          summary,
          findings: details?.findings ?? [],
          next_steps: details?.next_steps ?? [],
          warnings: [...(details?.warnings ?? []), ...results.flatMap(({ job }) => job.warnings ?? [])],
          pass_summaries: passSummaries,
          jobs,
          job_id: null, thread_id: null, model: jobs[0].model === jobs[1].model ? jobs[0].model : null,
          ...jobSpeedTier(serviceTier),
          ...jobThroughput(usage, durationMs),
          usage,
          output_file: mergedFile,
          output_files: outputFiles,
          est_api_usd: results.some(pass => pass.job.job_id && pass.est_api_usd == null)
            ? null : results.reduce((sum, pass) => sum + (pass.est_api_usd ?? 0), 0)
        };
        return {
          isError: merged.isError,
          content: [{ type: "text", text }],
          structuredContent: merged.isError ? snapshot : await finishReview(snapshot)
        };
      }

      const model = normalizeModel(params.model) ?? resolveCodexFamilyModel(mode === "design" ? "sol" : "astra");
      const { job, est_api_usd } = await launchReviewPass(mode, model, `review:${mode}`);
      const metadata = {
        status: job.status,
        job_id: job.job_id,
        thread_id: job.thread_id,
        model: job.model,
        sandbox: job.sandbox,
        output_file: job.output_file,
        jsonl_log: job.jsonl_log,
        service_tier: job.service_tier, speed_tier_label: job.speed_tier_label, duration_ms: job.duration_ms,
        output_tokens_per_sec: job.output_tokens_per_sec, tokens_per_sec: job.tokens_per_sec,
        usage: job.usage,
        est_api_usd
      };
      const outputPath = job.output_file ? `\nFull output: ${job.output_file}` : "";
      const threadLine = job.thread_id ? `\nCodex Thread ID: ${job.thread_id}` : "";
      const logLine = job.jsonl_log ? `\nJSONL Log: ${job.jsonl_log}` : "";
      if (job.status !== "completed") {
        const detail = job.errors?.join(" | ") || job.stderr_tail || `Exit code ${job.exit_code ?? "unknown"}`;
        const timeoutHint = job.status === "timed_out"
          ? "\nTimeout Hint: Increase timeout_sec (default 600s, max 1800s) or narrow review scope/files; NEVER escalate service_tier without explicit user confirmation."
          : "";
        return {
          ...toolError(`Review ${job.job_id} ${job.status}: ${clipOutputText(detail, maxOutputChars)}${timeoutHint}${threadLine}${outputPath}${logLine}`),
          structuredContent: metadata
        };
      }
      const parsed = structured ? parseStructuredReview(job.final_message) : null;
      if ((structured && !parsed) || !job.final_message?.trim()) {
        return {
          ...toolError(`Review ${job.job_id} returned invalid or empty output.${outputPath}`),
          structuredContent: metadata
        };
      }
      const text = formatCodexSummary(job, maxOutputChars, formatStructuredReview);
      return {
        content: [{ type: "text", text: job.output_file && !text.includes(job.output_file) ? text + outputPath : text }],
        structuredContent: await finishReview({
          ...reviewContext,
          ...metadata,
          structured,
          verdict: parsed?.verdict ?? null,
          summary: parsed?.summary ?? clipOutputText(job.final_message.trim(), 4096),
          findings: (parsed?.findings ?? []).map((finding) => ({ ...finding, thread_id: job.thread_id })),
          next_steps: parsed?.next_steps ?? [],
          warnings: job.warnings,
          pass_summaries: [],
          output_files: job.output_file ? [job.output_file] : [],
          jobs: [{ pass: mode, job_id: job.job_id, thread_id: job.thread_id, model: job.model, status: job.status }]
        })
      };
    }
  );

  server.registerTool(
    "codex_job_status",
    {
      title: "Codex Job Status",
      description: "Inspect a Codex job or list recent jobs.",
      inputSchema: {
        job_id: z.string().optional(),
        wait_seconds: z.number().int().min(0).max(60).optional(),
        max_output_chars: z.number().int().min(0).optional()
      },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ job_id, wait_seconds = 0, max_output_chars = 6000 } = {}, extra) => {
      if (!job_id) {
        const page = await listUnifiedCodexJobs({ limit: 20, activeJobIds: new Set(activeJobs.keys()) });
        const jobs = page.jobs.map((j) => ({
          job_id: j.job_id,
          source: j.source,
          status: j.status,
          subcommand: j.subcommand,
          model: j.model,
          service_tier: j.service_tier,
          speed_tier_label: j.speed_tier_label,
          duration_ms: j.duration_ms,
          output_tokens_per_sec: j.output_tokens_per_sec,
          tokens_per_sec: j.tokens_per_sec,
          thread_id: j.thread_id,
          cwd: j.cwd,
          started_at: j.started_at,
          finished_at: j.finished_at
        }));
        return {
          content: [{ type: "text", text: jobs.map(jobLine).join("\n") || "No recent Codex jobs." }],
          structuredContent: { jobs }
        };
      }

      if (!isValidJobId(job_id) && !VALID_THREAD_ID_RE.test(job_id.replace(/^local-/, ""))) {
        return rejectToolInput(extra, `Invalid job_id format: ${job_id}`, "Invalid job_id format.");
      }

      if (wait_seconds > 0) {
        const deadline = Date.now() + wait_seconds * 1000;
        while (activeJobs.has(job_id) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1000));
        }
      }

      const record = readJobRecord(job_id);
      const job = record ? await describeMcpJobDetail(record, new Set(activeJobs.keys())) :
        (await listLocalCodexSessions({ limit: Infinity })).find((j) => j.job_id === job_id || j.thread_id === job_id);
      if (!job) {
        noteToolError(extra, "not_found", "Job not found.");
        return toolError(`Job not found: ${job_id}`);
      }
      const summaryJob = job.structured_review && job.status !== "completed"
        ? { ...job, final_message: "" } : job;
      return {
        content: [
          {
            type: "text",
            text: formatCodexSummary(summaryJob, max_output_chars, formatStructuredReview)
          }
        ],
        structuredContent: {
          job_id: job.job_id,
          status: job.status,
          source: job.source,
          service_tier: job.service_tier,
          speed_tier_label: job.speed_tier_label,
          duration_ms: job.duration_ms,
          output_tokens_per_sec: job.output_tokens_per_sec,
          tokens_per_sec: job.tokens_per_sec,
          thread_id: job.thread_id,
          model: job.model,
          usage: job.usage,
          worktree_path: job.worktree_path,
          output_file: job.output_file,
          files_changed: job.files_changed
        }
      };
    }
  );

  server.registerTool(
    "codex_job_cancel",
    {
      title: "Cancel Codex Job",
      description: "Cancel a running Codex job.",
      inputSchema: {
        job_id: z.string().min(1)
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ job_id }, extra) => {
      if (!isValidJobId(job_id)) {
        return rejectToolInput(extra, `Invalid job_id format: ${job_id}`, "Invalid job_id format.");
      }
      const entry = activeJobs.get(job_id);
      if (!entry) {
        const existing = readJobRecord(job_id);
        if (!existing) {
          noteToolError(extra, "not_found", "Job not found.");
          return toolError(`Job not found: ${job_id}`);
        }
        return {
          content: [
            {
              type: "text",
              text: `Job ${job_id} is not running (current status: ${existing.status}).`
            }
          ]
        };
      }
      entry.job.status = "cancelled";
      entry.job.finished_at = nowIso();
      saveJobRecord(entry.job);
      terminateChild(entry.child);
      return {
        content: [{ type: "text", text: `Cancelled Codex job ${job_id}.` }]
      };
    }
  );

  server.registerTool("codex_queue", {
    title: "Queue Codex Message",
    description: "Queue a message on a Codex thread.",
    inputSchema: {
      thread_id: threadId,
      message: z.string().min(1),
      resume: z.boolean().optional(),
      cwd: z.string().optional()
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async ({ thread_id, message, resume, cwd }, extra) => {
    const result = await runCodexQueue({ thread_id, message, resume, cwd, signal: extra.signal });
    if (extra.suiteTelemetry) extra.suiteTelemetry.exit_code = result.exitCode;
    if (!result.ok) return toolError(result.stderr.trim() || `Queue failed (exit ${result.exitCode}).`);
    return { content: [{ type: "text", text: result.stdout.trim() || `Queued for ${thread_id}.` }] };
  });

  server.registerTool("codex_worktrees", {
    title: "Codex Worktrees",
    description: "List Git worktrees or remove a linked worktree.",
    inputSchema: {
      action: z.enum(["list", "remove"]),
      cwd: z.string().optional(),
      worktree_path: z.string().optional().describe("Required for removal.")
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
  }, async ({ action, cwd = process.cwd(), worktree_path }, extra) => {
    if (action === "remove") {
      const result = await removeCodexWorktree(cwd, worktree_path).catch(error => {
        if (extra.suiteTelemetry && /^(?:A worktree path is required|Choose a registered linked worktree)/.test(error.message)) {
          extra.suiteTelemetry.validationError = error.message;
        }
        throw error;
      });
      if (extra.suiteTelemetry) extra.suiteTelemetry.exit_code = result.exitCode;
      if (!result.ok) return toolError(result.stderr.trim() || `Removal failed (exit ${result.exitCode}).`);
      return { content: [{ type: "text", text: `Removed ${worktree_path}.` }] };
    }
    const worktrees = await listCodexWorktrees(cwd);
    const text = worktrees.map(w => `${w.path} (${w.branch || "detached"})`).join("\n");
    return { content: [{ type: "text", text: text || "No worktrees found." }], structuredContent: { worktrees } };
  });
}

function usageText(usage) {
  const { chatgpt_subscription: sub, openai_platform_api: api } = usage.pools;
  const lines = [
    `Usage (${usage.period})\n`,
    "Pool | Calls | Tokens | Cached input | Est. API-equivalent USD",
    "--- | ---: | ---: | ---: | ---:"
  ];
  for (const [label, pool, cost] of [
    ["Subscription", sub, sub.estimated_api_usd],
    ["Platform API", api, api.estimated_usd]
  ]) {
    const ratio = pool.input_tokens ? Math.min(1, pool.cached_input_tokens / pool.input_tokens) : 0;
    lines.push(`${label} | ${pool.calls} | ${pool.input_tokens + pool.output_tokens} | ${(ratio * 100).toFixed(1)}% | ${formatUsd(cost)}`);
  }
  lines.push("", `Total: ${usage.totals.total_tokens} tokens, ${formatUsd(usage.totals.total_api_equivalent_usd)}, cache savings ${formatUsd(usage.totals.total_cache_savings_usd)}`);
  const top = usage.by_model_costs.slice(0, 5).map(m => {
    const pool = m.pool === "chatgpt_subscription" ? "sub" : "API";
    return `${oneLine(m.model, 60)} (${pool}, ${formatUsd(m.estimated_api_usd ?? m.estimated_usd)})`;
  });
  if (top.length) lines.push(`Top models by cost: ${top.join(", ")}`);
  return lines.join("\n");
}

function registerUsageTool(server, mode) {
  server.registerTool("openai_usage", {
    title: "OpenAI Usage",
    description: "Show tokens, cache savings and estimated API-equivalent cost by billing pool.",
    inputSchema: z.strictObject(usageWindow),
    annotations: readOnlyLocal
  }, async ({ period = "30d", include_local_sessions = true }) => {
    if (mode !== "codex") writeApiKeyStatusReport({ disabled: isApiServerDisabled() });
    const usage = await summarizeUsage({ period, includeLocalSessions: include_local_sessions });
    return { content: [{ type: "text", text: usageText(usage) }], structuredContent: { usage } };
  });
}

function registerApiTools(server) {
  const timeout = z.number().int().min(15).max(MAX_TIMEOUT_SEC).optional();
  const responseLookup = { response_id: z.string().min(1), timeout_sec: timeout };
  const responseInput = z.union([z.string().min(1), z.array(z.record(z.string(), z.unknown())).min(1)]);

  server.registerTool("openai_responses", {
    title: "OpenAI Responses",
    description: "Generate a response with optional search, Python, files or structured output.",
    inputSchema: {
      input: responseInput,
      cwd: z.string().optional(),
      model: z.string().optional(),
      instructions: z.string().optional(),
      reasoning_effort: API_EFFORT_ENUM.optional(),
      service_tier: API_TIER_ENUM.optional().describe("'fast'/'priority' (2x pricing) and 'ultrafast' require confirmation."),
      web_search: z.boolean().optional(),
      code_interpreter: z.boolean().optional(),
      image_paths: z.array(z.string()).optional(),
      file_paths: z.array(z.string()).optional(),
      output_schema_json: z.string().optional().describe("Serialized JSON Schema."),
      previous_response_id: z.string().optional(),
      stream: z.boolean().optional().describe("Stream foreground progress."),
      background: z.boolean().optional().describe("Poll a stored background response."),
      async_background: z.boolean().optional().describe("Alias for background."),
      store: z.boolean().optional().describe("False prevents storage and background processing."),
      truncation: z.enum(["auto", "disabled"]).optional(),
      timeout_sec: timeout,
      max_output_tokens: z.number().int().min(1).optional(),
      max_output_chars: z.number().int().min(0).optional()
    },
    annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: true }
  }, handleOpenAiResponses);

  server.registerTool("openai_responses_get", {
    title: "Get OpenAI Response",
    description: "Retrieve a stored response by ID.",
    inputSchema: responseLookup,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, getOpenAIResponse);

  server.registerTool("openai_responses_cancel", {
    title: "Cancel OpenAI Response",
    description: "Cancel a background response by ID.",
    inputSchema: responseLookup,
    annotations: { readOnlyHint: false, openWorldHint: true }
  }, cancelOpenAIResponse);

  server.registerTool("openai_responses_compact", {
    title: "Compact OpenAI Response",
    description: "Compact conversation input or a previous response for reuse.",
    inputSchema: {
      model: z.string().optional(),
      input: responseInput.optional(),
      previous_response_id: z.string().optional(),
      instructions: z.string().optional(),
      timeout_sec: timeout
    },
    annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: true }
  }, compactOpenAIResponse);

  const imageOptions = {
    prompt: z.string().min(1),
    output_path: z.string().min(1),
    cwd: z.string().optional(),
    model: z.string().optional(),
    size: z.string().optional(),
    quality: IMAGE_QUALITY_ENUM.optional(),
    output_format: IMAGE_FORMAT_ENUM.optional(),
    background: IMAGE_BACKGROUND_ENUM.optional(),
    moderation: IMAGE_MODERATION_ENUM.optional(),
    output_compression: z.number().int().min(0).max(100).optional(),
    n: z.number().int().min(1).max(4).optional(),
    overwrite: z.boolean().optional().describe("Allow replacing existing output files (default false)."),
    return_preview: z.boolean().optional().describe("Include image bytes in the result.")
  };
  const writesFile = { readOnlyHint: false, idempotentHint: false, openWorldHint: true };
  const withAssetIds = (handler) => async (params, extra) => {
    const result = await handler(params, extra);
    // Keep inline previews available even if the persistent manifest was unwritable.
    for (const asset of result.structuredContent?.saved_files ?? []) {
      asset.asset_id = registerImageAsset(asset);
    }
    return result;
  };

  server.registerTool("openai_image_generate", {
    title: "Generate Image",
    description: "Generate images and save them to disk.",
    inputSchema: imageOptions,
    annotations: writesFile,
    _meta: INLINE_UI_META
  }, withAssetIds(handleOpenAiImageGenerate));

  server.registerTool("openai_image_edit", {
    title: "Edit Image",
    description: "Edit local images with an optional PNG mask.",
    inputSchema: {
      ...imageOptions,
      image_paths: z.array(z.string()).min(1),
      mask_path: z.string().optional(),
      input_fidelity: IMAGE_FIDELITY_ENUM.optional()
    },
    annotations: writesFile,
    _meta: INLINE_UI_META
  }, withAssetIds(handleOpenAiImageEdit));

  const isoLanguageCode = z.string().trim().regex(ISO_639_1_RE, "Expected a 2-letter ISO 639-1 language code (e.g. 'en', 'ru').");
  server.registerTool("openai_audio_transcribe", {
    title: "Transcribe Audio",
    description: "Transcribe a local audio or video file.",
    inputSchema: {
      audio_path: z.string().min(1),
      cwd: z.string().optional(),
      model: z.string().optional(),
      language: isoLanguageCode.optional().describe("Single ISO 639-1 code (translated to languages on gpt-transcribe)."),
      languages: z.array(isoLanguageCode).min(1).optional().describe("ISO 639-1 language hints for gpt-transcribe."),
      prompt: z.string().optional(),
      response_format: z.enum(["json", "text", "srt", "verbose_json", "vtt", "diarized_json"]).optional()
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, handleOpenAiAudioTranscribe);

  server.registerTool("openai_audio_speech", {
    title: "Generate Speech",
    description: "Save synthesized speech to an audio file (defaults to gpt-realtime-2.1-mini for wav/pcm or gpt-audio-mini for mp3/opus/flac).",
    inputSchema: {
      input: z.string().min(1).max(4096),
      output_path: z.string().min(1),
      cwd: z.string().optional(),
      model: z.string().optional(),
      voice: z.string().optional(),
      instructions: z.string().optional(),
      response_format: z.enum(["mp3", "opus", "aac", "flac", "wav", "pcm"]).optional(),
      speed: z.number().min(0.25).max(4).optional(),
      overwrite: z.boolean().optional().describe("Allow replacing an existing output file (default false)."),
      timeout_sec: timeout
    },
    annotations: writesFile
  }, handleOpenAiAudioSpeech);

  server.registerTool("openai_list_models", {
    title: "List OpenAI Models",
    description: "List available API models.",
    inputSchema: { filter: z.string().optional().describe("Case-insensitive substring.") },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, handleOpenAiListModels);
}

export function createServer({ mode = "all" } = {}) {
  if (!["codex", "api", "all"].includes(mode)) throw new Error(`Invalid MCP server mode: ${mode}`);
  const codex = mode !== "api";
  const disabled = isApiServerDisabled();
  const api = mode !== "codex" && !disabled;
  if (mode !== "codex") writeApiKeyStatusReport({ disabled });
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, {
    ...(!codex && !api ? {
      capabilities: { tools: {} },
      instructions: "OpenAI API tools are disabled by OPENAI_SUITE_DISABLE_API."
    } : {})
  });
  if (codex || api) {
    instrumentToolCalls(server, mode);
    registerUiAppResourcesAndTools(server, { mode });
    server.registerTool("app_open_local_file", {
      title: "Open Local File",
      description: "Open a local file or reveal it in its containing folder.",
      inputSchema: { path: z.string().min(1), reveal: z.boolean().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: APP_ONLY_META
    }, async ({ path, reveal }) => {
      try {
        const result = await openLocalFileInOs(path, { reveal });
        return { content: [{ type: "text", text: result.reveal ? "Revealed file." : "Opened file." }], structuredContent: result };
      } catch (error) {
        return { ...toolError(error.message), structuredContent: { ok: false, error: error.message, path } };
      }
    });
    registerUsageTool(server, mode);
  }
  if (codex) registerCodexTools(server, { mode });
  if (api) registerApiTools(server);
  return server;
}

function cleanupStdioJobs() {
  if (process.platform !== "win32") {
    for (const { child } of activeJobs.values()) {
      if (!child?.pid) continue;
      child.once("close", () => {
        try {
          process.kill(-child.pid, 0);
        } catch {
          return; // The entire process group has exited.
        }
        // The group outlived its leader. Keep Node alive for the runner's
        // unreferenced three-second SIGKILL timer after stdin has closed.
        setTimeout(() => {}, 3100);
      });
    }
  }
  cleanupActiveJobs();
}

export async function startServer({ mode = "all" } = {}) {
  const server = createServer({ mode });
  // Reconcile first so interrupted jobs can be included in the initial ledger.
  await reconcileStaleJobs(new Set(activeJobs.keys())).catch(() => {});
  await backfillUsageFromLegacyJobs().catch(() => {});

  const transport = new StdioServerTransport();
  const close = () => { void server.close().catch(error => console.error("[openai-suite] Shutdown failed:", error)); };
  // The SDK chains onclose and aborts in-flight requests when the transport closes.
  transport.onclose = () => {
    process.stdin.off("end", close);
    process.off("SIGINT", close);
    process.off("SIGTERM", close);
    cleanupStdioJobs();
  };
  process.stdin.once("end", close);
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  try {
    await server.connect(transport);
  } catch (error) {
    await transport.close();
    throw error;
  }
  return server;
}

export function isDirectRun(moduleUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  const filename = fileURLToPath(moduleUrl);
  if (path.resolve(entry) === filename) return true;
  try {
    return fs.realpathSync(entry) === filename;
  } catch {
    return false;
  }
}

if (isDirectRun(import.meta.url)) {
  const modeArg = process.argv.slice(2).find(arg => arg.startsWith("--mode="));
  const mode = modeArg?.slice("--mode=".length) ?? process.env.OPENAI_SUITE_MODE ?? "all";
  await startServer({ mode });
}
