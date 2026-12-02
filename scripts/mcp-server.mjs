#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import {
  API_EFFORT_ENUM,
  API_TIER_ENUM,
  CODEX_TIER_ENUM,
  EFFORT_ENUM,
  IMAGE_BACKGROUND_ENUM,
  IMAGE_FIDELITY_ENUM,
  IMAGE_FORMAT_ENUM,
  IMAGE_MODERATION_ENUM,
  IMAGE_QUALITY_ENUM,
  JOBS_DIR,
  MAX_TIMEOUT_SEC,
  REVIEW_OUTPUT_SCHEMA,
  SANDBOX_ENUM,
  SERVER_NAME,
  SERVER_VERSION,
  UI_APP_URI
} from "./lib/constants.mjs";
import {
  buildConfigArgs,
  ensureApiCodexEnv,
  normalizeModel,
  resolveCodexBinary,
  resolveCodexFamilyModel,
  resolvePathFrom
} from "./lib/config.mjs";
import {
  activeJobs,
  executeCodexCommand,
  formatCodexSummary,
  registerProcessShutdownHandlers,
  terminateChild
} from "./lib/codex-runner.mjs";
import { collectGitReviewContext } from "./lib/git-context.mjs";
import {
  ensureJobsDirSync,
  isValidJobId,
  listJobRecords,
  nowIso,
  pruneJobArtifacts,
  readJobRecord,
  reconcileStaleJobs,
  saveJobRecord,
  summarizeUsage
} from "./lib/jobs-store.mjs";
import {
  handleOpenAiAudioSpeech,
  handleOpenAiAudioTranscribe,
  handleOpenAiImageEdit,
  handleOpenAiImageGenerate,
  handleOpenAiListModels,
  handleOpenAiResponses
} from "./lib/openai-api.mjs";
import {
  buildReviewPrompt,
  formatStructuredReview,
  mergeTwoPassReviews,
  parseStructuredReview
} from "./lib/review.mjs";
import {
  buildDashboardSnapshot,
  registerGeneratedAssets,
  registerUiAppResourcesAndTools
} from "./lib/ui-app.mjs";

const INLINE_UI_META = { ui: { resourceUri: UI_APP_URI } };

export function createServer() {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION
  });

  // Register MCP App resource, dashboard entrypoint, and app-only helper tools
  registerUiAppResourcesAndTools(server);

  // 1. codex_status
  server.registerTool(
    "codex_status",
    {
      title: "Codex & OpenAI Status",
      description:
        "Check Codex CLI version, ChatGPT login, cached models, resolved family aliases, API key status, usage telemetry, optional codex doctor diagnostics, and recent jobs.",
      inputSchema: {
        include_jobs: z
          .boolean()
          .optional()
          .describe("Include recent Codex jobs (default true)."),
        diagnose: z
          .boolean()
          .optional()
          .describe("Run `codex doctor --json` runtime health checks."),
        period: z
          .enum(["today", "7d", "30d", "all"])
          .optional()
          .describe("Usage summary period (default '30d').")
      },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false
      },
      _meta: INLINE_UI_META
    },
    async ({ include_jobs = true, diagnose = false, period = "30d" } = {}, extra) => {
      const payload = await buildDashboardSnapshot({
        includeJobs: include_jobs,
        diagnose,
        period,
        signal: extra?.signal
      });
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload
      };
    }
  );

  // 2. codex_run
  server.registerTool(
    "codex_run",
    {
      title: "Codex Run",
      description:
        "Run coding, debugging, or research via local Codex CLI (uses your ChatGPT subscription by default).",
      inputSchema: {
        prompt: z.string().min(1),
        cwd: z.string().optional(),
        model: z
          .string()
          .optional()
          .describe("Slug or family alias ('sol','astra','terra','luna')."),
        effort: EFFORT_ENUM.optional(),
        service_tier: CODEX_TIER_ENUM.optional(),
        sandbox: SANDBOX_ENUM.optional().describe("Default 'read-only'."),
        profile: z.string().optional(),
        images: z.array(z.string()).optional(),
        add_dirs: z.array(z.string()).optional(),
        worktree: z
          .boolean()
          .optional()
          .describe("Run in a managed Git worktree; returns worktree path & branch."),
        trust: z
          .boolean()
          .optional()
          .describe("Persist trust for cwd in ~/.codex/config.toml (default false)."),
        lightweight: z
          .boolean()
          .optional()
          .describe("Disable user Codex plugins, apps, MCP servers, and notify."),
        ignore_user_config: z
          .boolean()
          .optional()
          .describe("Pass --ignore-user-config and --ignore-rules for an isolated minimal run."),
        ephemeral: z.boolean().optional(),
        skip_git_repo_check: z.boolean().optional(),
        output_schema_json: z.string().optional(),
        timeout_sec: z
          .number()
          .int()
          .min(15)
          .max(MAX_TIMEOUT_SEC)
          .optional(),
        max_output_chars: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Default 6000; 0=unlimited."),
        use_api_key: z
          .boolean()
          .optional()
          .describe("Bill OPENAI_API_KEY instead of ChatGPT subscription.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (params, extra) => {
      const cwd = params.cwd ? path.resolve(params.cwd) : process.cwd();
      if (!fs.existsSync(cwd)) {
        return {
          isError: true,
          content: [
            { type: "text", text: `Working directory does not exist: ${cwd}` }
          ]
        };
      }

      const codexBin = await resolveCodexBinary();
      let env = process.env;
      if (params.use_api_key) {
        try {
          env = await ensureApiCodexEnv(codexBin);
        } catch (err) {
          return {
            isError: true,
            content: [{ type: "text", text: String(err.message || err) }]
          };
        }
      }

      const normModel = normalizeModel(params.model);
      const sandbox = params.sandbox || "read-only";
      const maxOutputChars = params.max_output_chars ?? 6000;
      const tmpFiles = [];
      ensureJobsDirSync(JOBS_DIR);
      const lastMsgFile = path.join(
        JOBS_DIR,
        `last-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}.txt`
      );
      tmpFiles.push(lastMsgFile);

      const args = [
        "exec",
        "--json",
        "-C",
        cwd,
        "-s",
        sandbox,
        "-o",
        lastMsgFile
      ];
      if (params.trust && !params.ephemeral) {
        args.push("--trust");
      }
      if (params.skip_git_repo_check ?? true) {
        args.push("--skip-git-repo-check");
      }
      if (params.ephemeral) {
        args.push("--ephemeral");
      }
      if (params.worktree) {
        args.push("--worktree");
      }
      if (params.profile) {
        args.push("-p", params.profile);
      }

      const resolvedAddDirs = [];
      if (Array.isArray(params.add_dirs)) {
        for (const d of params.add_dirs) {
          const absDir = resolvePathFrom(cwd, d);
          resolvedAddDirs.push(absDir);
          args.push("--add-dir", absDir);
        }
      }
      if (Array.isArray(params.images)) {
        for (const img of params.images) {
          args.push("-i", resolvePathFrom(cwd, img));
        }
      }

      let schemaPath = null;
      if (params.output_schema_json) {
        try {
          JSON.parse(params.output_schema_json);
        } catch (err) {
          return {
            isError: true,
            content: [
              { type: "text", text: `Invalid output_schema_json: ${err.message}` }
            ]
          };
        }
        schemaPath = path.join(
          JOBS_DIR,
          `schema-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}.json`
        );
        fs.writeFileSync(schemaPath, params.output_schema_json, {
          encoding: "utf8",
          mode: 0o600
        });
        tmpFiles.push(schemaPath);
        args.push("--output-schema", schemaPath);
      }

      args.push(
        ...buildConfigArgs({
          model: normModel,
          effort: params.effort,
          service_tier: params.service_tier,
          lightweight: params.lightweight,
          ignore_user_config: params.ignore_user_config
        }),
        "-"
      );

      const { job } = await executeCodexCommand({
        subcommand: "exec",
        args,
        prompt: params.prompt,
        cwd,
        env,
        timeoutSec: params.timeout_sec ?? 600,
        maxOutputChars,
        meta: {
          toolName: "codex_run",
          model: normModel,
          rawModel: normModel,
          effort: params.effort,
          rawEffort: params.effort,
          service_tier: params.service_tier,
          rawServiceTier: params.service_tier,
          lightweight: Boolean(params.lightweight),
          ignore_user_config: Boolean(params.ignore_user_config),
          trust: Boolean(params.trust),
          ephemeral: Boolean(params.ephemeral),
          worktree: Boolean(params.worktree),
          sandbox,
          addDirs: resolvedAddDirs,
          use_api_key: Boolean(params.use_api_key)
        },
        tempFilesToCleanup: tmpFiles,
        lastMessageFile: lastMsgFile,
        schemaFile: schemaPath,
        extra
      });

      return {
        isError: job.status !== "completed",
        content: [
          {
            type: "text",
            text: formatCodexSummary(job, maxOutputChars)
          }
        ],
        structuredContent: {
          status: job.status,
          job_id: job.job_id,
          thread_id: job.thread_id,
          model: job.model,
          effort: job.effort,
          service_tier: job.service_tier,
          auth_mode: job.auth_mode,
          cwd: job.cwd,
          worktree_path: job.worktree_path,
          worktree_branch: job.worktree_branch,
          usage: job.usage,
          files_changed: job.files_changed,
          commands_count: job.commands_run.length,
          retries_429: job.retries_429,
          output_file: job.output_file
        }
      };
    }
  );

  // 3. codex_resume
  server.registerTool(
    "codex_resume",
    {
      title: "Codex Resume",
      description:
        "Continue an existing Codex thread by thread_id or last=true.",
      inputSchema: {
        prompt: z.string().min(1),
        thread_id: z.string().optional(),
        last: z.boolean().optional().describe("Latest session for cwd."),
        all: z
          .boolean()
          .optional()
          .describe("When last=true, ignore cwd filtering."),
        cwd: z.string().optional(),
        model: z.string().optional(),
        effort: EFFORT_ENUM.optional(),
        service_tier: CODEX_TIER_ENUM.optional(),
        sandbox: SANDBOX_ENUM.optional(),
        images: z.array(z.string()).optional(),
        worktree: z.boolean().optional(),
        lightweight: z.boolean().optional(),
        ignore_user_config: z.boolean().optional(),
        ephemeral: z.boolean().optional(),
        output_schema_json: z.string().optional(),
        timeout_sec: z
          .number()
          .int()
          .min(15)
          .max(MAX_TIMEOUT_SEC)
          .optional(),
        max_output_chars: z.number().int().min(0).optional(),
        use_api_key: z.boolean().optional()
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (params, extra) => {
      if (!params.thread_id && !params.last) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Provide either thread_id or set last=true to resume a Codex session."
            }
          ]
        };
      }
      const cwd = params.cwd ? path.resolve(params.cwd) : process.cwd();
      if (!fs.existsSync(cwd)) {
        return {
          isError: true,
          content: [
            { type: "text", text: `Working directory does not exist: ${cwd}` }
          ]
        };
      }

      const codexBin = await resolveCodexBinary();
      let env = process.env;
      if (params.use_api_key) {
        try {
          env = await ensureApiCodexEnv(codexBin);
        } catch (err) {
          return {
            isError: true,
            content: [{ type: "text", text: String(err.message || err) }]
          };
        }
      }

      ensureJobsDirSync(JOBS_DIR);
      const maxOutputChars = params.max_output_chars ?? 6000;
      const tmpFiles = [];
      const lastMsgFile = path.join(
        JOBS_DIR,
        `resume-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}.txt`
      );
      tmpFiles.push(lastMsgFile);

      let schemaPath = null;
      if (params.output_schema_json) {
        try {
          JSON.parse(params.output_schema_json);
        } catch (err) {
          return {
            isError: true,
            content: [
              { type: "text", text: `Invalid output_schema_json: ${err.message}` }
            ]
          };
        }
        schemaPath = path.join(
          JOBS_DIR,
          `resume-schema-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}.json`
        );
        fs.writeFileSync(schemaPath, params.output_schema_json, {
          encoding: "utf8",
          mode: 0o600
        });
        tmpFiles.push(schemaPath);
      }

      const normModel = normalizeModel(params.model);
      const extraConfigs = [];
      if (params.sandbox) {
        extraConfigs.push(`sandbox_mode="${params.sandbox}"`);
      }

      const args = [
        "exec",
        "resume",
        "--json",
        "--skip-git-repo-check",
        "-o",
        lastMsgFile
      ];
      if (params.ephemeral) args.push("--ephemeral");
      if (params.worktree) args.push("--worktree");
      if (params.all) args.push("--all");
      if (schemaPath) args.push("--output-schema", schemaPath);
      if (Array.isArray(params.images)) {
        for (const img of params.images) {
          args.push("-i", resolvePathFrom(cwd, img));
        }
      }
      args.push(
        ...buildConfigArgs({
          model: normModel,
          effort: params.effort,
          service_tier: params.service_tier,
          lightweight: params.lightweight,
          ignore_user_config: params.ignore_user_config,
          extraConfigs
        })
      );
      if (params.thread_id) {
        args.push(params.thread_id);
      } else {
        args.push("--last");
      }
      args.push("-");

      const { job } = await executeCodexCommand({
        subcommand: "resume",
        args,
        prompt: params.prompt,
        cwd,
        env,
        timeoutSec: params.timeout_sec ?? 600,
        maxOutputChars,
        meta: {
          toolName: "codex_resume",
          model: normModel,
          rawModel: normModel,
          effort: params.effort,
          rawEffort: params.effort,
          service_tier: params.service_tier,
          rawServiceTier: params.service_tier,
          lightweight: Boolean(params.lightweight),
          ignore_user_config: Boolean(params.ignore_user_config),
          ephemeral: Boolean(params.ephemeral),
          worktree: Boolean(params.worktree),
          sandbox: params.sandbox || null,
          initialThreadId: params.thread_id || null,
          use_api_key: Boolean(params.use_api_key)
        },
        tempFilesToCleanup: tmpFiles,
        lastMessageFile: lastMsgFile,
        schemaFile: schemaPath,
        extra
      });

      return {
        isError: job.status !== "completed",
        content: [
          { type: "text", text: formatCodexSummary(job, maxOutputChars) }
        ],
        structuredContent: {
          status: job.status,
          job_id: job.job_id,
          thread_id: job.thread_id,
          model: job.model,
          effort: job.effort,
          service_tier: job.service_tier,
          auth_mode: job.auth_mode,
          cwd: job.cwd,
          worktree_path: job.worktree_path,
          worktree_branch: job.worktree_branch,
          usage: job.usage,
          files_changed: job.files_changed,
          commands_count: job.commands_run.length,
          retries_429: job.retries_429,
          output_file: job.output_file
        }
      };
    }
  );

  // 4. codex_fork
  server.registerTool(
    "codex_fork",
    {
      title: "Codex Fork Thread",
      description:
        "Fork an existing Codex session (thread_id) into a new independent branch preserving warm context/cache — ideal for parallel /swarm fan-out after a scout pass.",
      inputSchema: {
        thread_id: z
          .string()
          .min(1)
          .describe("Source Codex thread_id to fork from."),
        prompt: z.string().min(1).describe("Instructions for the forked branch."),
        cwd: z.string().optional(),
        model: z.string().optional(),
        effort: EFFORT_ENUM.optional(),
        service_tier: CODEX_TIER_ENUM.optional(),
        sandbox: SANDBOX_ENUM.optional(),
        images: z.array(z.string()).optional(),
        worktree: z
          .boolean()
          .optional()
          .describe("Isolate forked session in a new managed Git worktree."),
        lightweight: z.boolean().optional(),
        ignore_user_config: z.boolean().optional(),
        ephemeral: z.boolean().optional(),
        output_schema_json: z.string().optional(),
        timeout_sec: z
          .number()
          .int()
          .min(15)
          .max(MAX_TIMEOUT_SEC)
          .optional(),
        max_output_chars: z.number().int().min(0).optional(),
        use_api_key: z.boolean().optional()
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (params, extra) => {
      const cwd = params.cwd ? path.resolve(params.cwd) : process.cwd();
      if (!fs.existsSync(cwd)) {
        return {
          isError: true,
          content: [
            { type: "text", text: `Working directory does not exist: ${cwd}` }
          ]
        };
      }

      const codexBin = await resolveCodexBinary();
      let env = process.env;
      if (params.use_api_key) {
        try {
          env = await ensureApiCodexEnv(codexBin);
        } catch (err) {
          return {
            isError: true,
            content: [{ type: "text", text: String(err.message || err) }]
          };
        }
      }

      ensureJobsDirSync(JOBS_DIR);
      const maxOutputChars = params.max_output_chars ?? 6000;
      const tmpFiles = [];
      const lastMsgFile = path.join(
        JOBS_DIR,
        `fork-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}.txt`
      );
      tmpFiles.push(lastMsgFile);

      let schemaPath = null;
      if (params.output_schema_json) {
        try {
          JSON.parse(params.output_schema_json);
        } catch (err) {
          return {
            isError: true,
            content: [
              { type: "text", text: `Invalid output_schema_json: ${err.message}` }
            ]
          };
        }
        schemaPath = path.join(
          JOBS_DIR,
          `fork-schema-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}.json`
        );
        fs.writeFileSync(schemaPath, params.output_schema_json, {
          encoding: "utf8",
          mode: 0o600
        });
        tmpFiles.push(schemaPath);
      }

      const normModel = normalizeModel(params.model);
      const extraConfigs = [];
      if (params.sandbox) {
        extraConfigs.push(`sandbox_mode="${params.sandbox}"`);
      }

      const args = [
        "exec",
        "fork",
        "--json",
        "--skip-git-repo-check",
        "-o",
        lastMsgFile
      ];
      if (params.ephemeral) args.push("--ephemeral");
      if (params.worktree) args.push("--worktree");
      if (schemaPath) args.push("--output-schema", schemaPath);
      if (Array.isArray(params.images)) {
        for (const img of params.images) {
          args.push("-i", resolvePathFrom(cwd, img));
        }
      }
      args.push(
        ...buildConfigArgs({
          model: normModel,
          effort: params.effort,
          service_tier: params.service_tier,
          lightweight: params.lightweight,
          ignore_user_config: params.ignore_user_config,
          extraConfigs
        }),
        params.thread_id,
        "-"
      );

      const { job } = await executeCodexCommand({
        subcommand: "fork",
        args,
        prompt: params.prompt,
        cwd,
        env,
        timeoutSec: params.timeout_sec ?? 600,
        maxOutputChars,
        meta: {
          toolName: "codex_fork",
          model: normModel,
          rawModel: normModel,
          effort: params.effort,
          rawEffort: params.effort,
          service_tier: params.service_tier,
          rawServiceTier: params.service_tier,
          lightweight: Boolean(params.lightweight),
          ignore_user_config: Boolean(params.ignore_user_config),
          ephemeral: Boolean(params.ephemeral),
          worktree: Boolean(params.worktree),
          sandbox: params.sandbox || null,
          parentThreadId: params.thread_id,
          use_api_key: Boolean(params.use_api_key)
        },
        tempFilesToCleanup: tmpFiles,
        lastMessageFile: lastMsgFile,
        schemaFile: schemaPath,
        extra
      });

      return {
        isError: job.status !== "completed",
        content: [
          { type: "text", text: formatCodexSummary(job, maxOutputChars) }
        ],
        structuredContent: {
          status: job.status,
          job_id: job.job_id,
          thread_id: job.thread_id,
          parent_thread_id: params.thread_id,
          model: job.model,
          effort: job.effort,
          service_tier: job.service_tier,
          auth_mode: job.auth_mode,
          cwd: job.cwd,
          worktree_path: job.worktree_path,
          worktree_branch: job.worktree_branch,
          usage: job.usage,
          files_changed: job.files_changed,
          commands_count: job.commands_run.length,
          retries_429: job.retries_429,
          output_file: job.output_file
        }
      };
    }
  );

  // 5. codex_review
  server.registerTool(
    "codex_review",
    {
      title: "Codex Code Review",
      description:
        "Read-only code review (standard, adversarial, design, or two-pass) via local Codex CLI with secret filtering, risk detection, structured JSON findings, and interactive review viewer.",
      inputSchema: {
        cwd: z.string().optional(),
        mode: z
          .enum(["standard", "adversarial", "design", "two-pass"])
          .optional(),
        pass1_mode: z
          .enum(["standard", "adversarial"])
          .optional()
          .describe("For two-pass mode: Pass 1 focus ('standard' or 'adversarial')."),
        pass2_model: z
          .string()
          .optional()
          .describe("For two-pass mode: Pass 2 model override (default 'sol')."),
        base: z.string().optional(),
        commit: z.string().optional(),
        uncommitted: z.boolean().optional(),
        files: z.array(z.string()).optional().describe("Scope to file paths."),
        focus: z.string().optional(),
        structured: z
          .boolean()
          .optional()
          .describe("Enforce strict JSON findings schema (default true)."),
        model: z.string().optional(),
        effort: EFFORT_ENUM.optional(),
        service_tier: CODEX_TIER_ENUM.optional(),
        lightweight: z.boolean().optional(),
        ignore_user_config: z.boolean().optional(),
        timeout_sec: z
          .number()
          .int()
          .min(15)
          .max(MAX_TIMEOUT_SEC)
          .optional(),
        max_output_chars: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Default 10000; 0=unlimited."),
        use_api_key: z.boolean().optional()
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
      // Validate mutually exclusive scope flags
      const scopeFlags = [
        params.commit ? "commit" : null,
        params.base ? "base" : null,
        params.uncommitted === true ? "uncommitted" : null
      ].filter(Boolean);
      if (scopeFlags.length > 1) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Conflicting review scopes (${scopeFlags.join(", ")}). Provide at most one of: uncommitted, base, or commit.`
            }
          ]
        };
      }
      if (params.uncommitted === false && !params.base && !params.commit) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "When uncommitted=false, you must specify either base or commit."
            }
          ]
        };
      }

      const cwd = params.cwd ? path.resolve(params.cwd) : process.cwd();
      if (!fs.existsSync(cwd)) {
        return {
          isError: true,
          content: [{ type: "text", text: `Directory does not exist: ${cwd}` }]
        };
      }

      const codexBin = await resolveCodexBinary();
      let env = process.env;
      if (params.use_api_key) {
        try {
          env = await ensureApiCodexEnv(codexBin);
        } catch (err) {
          return {
            isError: true,
            content: [{ type: "text", text: String(err.message || err) }]
          };
        }
      }

      const mode = params.mode || "standard";
      const effort = params.effort || "high";
      const serviceTier = params.service_tier || "fast";
      const lightweight = params.lightweight ?? true;
      const structured = params.structured ?? true;
      const maxOutputChars = params.max_output_chars ?? 10000;

      const gitCtx = await collectGitReviewContext(cwd, {
        base: params.base,
        commit: params.commit,
        files: params.files,
        signal: extra?.signal
      });
      if (!gitCtx.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to collect git review context in ${cwd}: ${gitCtx.reason}`
            }
          ]
        };
      }
      if (!gitCtx.hasChanges) {
        return {
          content: [{ type: "text", text: `No changes to review in ${cwd}.` }],
          structuredContent: {
            view: "code_review",
            mode,
            cwd,
            verdict: "APPROVE",
            summary: `No changes to review in ${cwd}.`,
            findings: [],
            next_steps: [],
            risk_signals: []
          }
        };
      }

      const scopeDesc = params.commit
        ? `commit ${params.commit}`
        : params.base
          ? `branch changes against '${params.base}'`
          : "uncommitted staged, unstaged, and untracked changes";

      ensureJobsDirSync(JOBS_DIR);

      const launchReviewPass = ({ passMode, passModel, passSubcommand }) => {
        const tmpFiles = [];
        const lastMsgFile = path.join(
          JOBS_DIR,
          `review-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}.txt`
        );
        tmpFiles.push(lastMsgFile);

        let schemaPath = null;
        if (structured) {
          schemaPath = path.join(
            JOBS_DIR,
            `review-schema-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}.json`
          );
          fs.writeFileSync(schemaPath, JSON.stringify(REVIEW_OUTPUT_SCHEMA), {
            encoding: "utf8",
            mode: 0o600
          });
          tmpFiles.push(schemaPath);
        }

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

        const args = [
          "exec",
          "--json",
          "-C",
          cwd,
          "-s",
          "read-only",
          "--skip-git-repo-check",
          "-o",
          lastMsgFile
        ];
        if (schemaPath) {
          args.push("--output-schema", schemaPath);
        }
        args.push(
          ...buildConfigArgs({
            model: passModel,
            effort,
            service_tier: serviceTier,
            lightweight,
            ignore_user_config: params.ignore_user_config
          }),
          "-"
        );

        return executeCodexCommand({
          subcommand: passSubcommand,
          args,
          prompt,
          cwd,
          env,
          timeoutSec: params.timeout_sec ?? 600,
          maxOutputChars,
          meta: {
            toolName: "codex_review",
            model: passModel,
            rawModel: passModel,
            effort,
            rawEffort: effort,
            service_tier: serviceTier,
            rawServiceTier: serviceTier,
            lightweight,
            ignore_user_config: Boolean(params.ignore_user_config),
            sandbox: "read-only",
            risk_signals: gitCtx.riskSignals,
            skipped_sensitive_files: gitCtx.skippedSensitiveFiles,
            structured_review: structured,
            use_api_key: Boolean(params.use_api_key)
          },
          tempFilesToCleanup: tmpFiles,
          lastMessageFile: lastMsgFile,
          schemaFile: schemaPath,
          extra
        });
      };

      if (mode === "two-pass") {
        const pass1Mode = params.pass1_mode || "standard";
        const pass1Label = pass1Mode === "adversarial" ? "adversarial" : "bugs";
        const pass1Model =
          normalizeModel(params.model) ??
          resolveCodexFamilyModel(
            pass1Mode === "adversarial" ? "astra" : "terra"
          );
        const pass2Model =
          normalizeModel(params.pass2_model) ?? resolveCodexFamilyModel("sol");

        const [r1, r2] = await Promise.all([
          launchReviewPass({
            passMode: pass1Mode,
            passModel: pass1Model,
            passSubcommand: `review:two-pass:${pass1Label}`
          }),
          launchReviewPass({
            passMode: "design",
            passModel: pass2Model,
            passSubcommand: "review:two-pass:design"
          })
        ]);

        const merged = mergeTwoPassReviews({
          j1: r1.job,
          j2: r2.job,
          pass1Label,
          pass2Label: "design",
          cwd,
          effort,
          serviceTier,
          riskSignals: gitCtx.riskSignals,
          skippedSensitiveFiles: gitCtx.skippedSensitiveFiles,
          structured,
          maxOutputChars
        });

        return {
          isError: merged.isError,
          content: [{ type: "text", text: merged.text }],
          ...(merged.structuredContent
            ? { structuredContent: merged.structuredContent }
            : {})
        };
      }

      const defaultFamily = mode === "design" ? "sol" : "astra";
      const normModel =
        normalizeModel(params.model) ?? resolveCodexFamilyModel(defaultFamily);

      const { job } = await launchReviewPass({
        passMode: mode,
        passModel: normModel,
        passSubcommand: `review:${mode}`
      });

      const parsed = structured ? parseStructuredReview(job.final_message) : null;
      const structuredData = parsed
        ? {
            view: "code_review",
            mode,
            cwd,
            job_id: job.job_id,
            thread_id: job.thread_id,
            model: job.model,
            verdict: parsed.verdict,
            summary: parsed.summary,
            risk_signals: gitCtx.riskSignals,
            skipped_sensitive_files: gitCtx.skippedSensitiveFiles,
            findings: parsed.findings,
            next_steps: parsed.next_steps,
            usage: job.usage,
            jobs: [
              {
                pass: mode,
                job_id: job.job_id,
                thread_id: job.thread_id,
                model: job.model,
                status: job.status
              }
            ]
          }
        : undefined;

      return {
        isError: job.status !== "completed",
        content: [
          {
            type: "text",
            text: formatCodexSummary(job, maxOutputChars, formatStructuredReview)
          }
        ],
        ...(structuredData ? { structuredContent: structuredData } : {})
      };
    }
  );

  // 6. codex_job_status
  server.registerTool(
    "codex_job_status",
    {
      title: "Codex Job Status",
      description: "Inspect a Codex job record by job_id or list recent jobs.",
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
    async ({ job_id, wait_seconds = 0, max_output_chars = 6000 } = {}) => {
      if (!job_id) {
        const jobs = (await listJobRecords(20)).map((j) => ({
          job_id: j.job_id,
          status: activeJobs.has(j.job_id) ? "running" : j.status,
          subcommand: j.subcommand,
          model: j.model,
          service_tier: j.service_tier,
          thread_id: j.thread_id,
          cwd: j.cwd,
          started_at: j.started_at,
          finished_at: j.finished_at
        }));
        return {
          content: [{ type: "text", text: JSON.stringify(jobs, null, 2) }],
          structuredContent: { jobs }
        };
      }

      if (!isValidJobId(job_id)) {
        return {
          isError: true,
          content: [{ type: "text", text: `Invalid job_id format: ${job_id}` }]
        };
      }

      if (wait_seconds > 0) {
        const deadline = Date.now() + wait_seconds * 1000;
        while (activeJobs.has(job_id) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1000));
        }
      }

      const job = readJobRecord(job_id);
      if (!job) {
        return {
          isError: true,
          content: [{ type: "text", text: `Job not found: ${job_id}` }]
        };
      }
      return {
        content: [
          {
            type: "text",
            text: formatCodexSummary(job, max_output_chars, formatStructuredReview)
          }
        ],
        structuredContent: {
          job_id: job.job_id,
          status: activeJobs.has(job.job_id) ? "running" : job.status,
          thread_id: job.thread_id,
          model: job.model,
          usage: job.usage,
          worktree_path: job.worktree_path,
          files_changed: job.files_changed
        }
      };
    }
  );

  // 7. codex_job_cancel
  server.registerTool(
    "codex_job_cancel",
    {
      title: "Cancel Codex Job",
      description: "Cancel a running Codex process tree by job_id.",
      inputSchema: {
        job_id: z.string().min(1).describe("Job ID to cancel.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ job_id }) => {
      if (!isValidJobId(job_id)) {
        return {
          isError: true,
          content: [{ type: "text", text: `Invalid job_id format: ${job_id}` }]
        };
      }
      const entry = activeJobs.get(job_id);
      if (!entry) {
        const existing = readJobRecord(job_id);
        if (!existing) {
          return {
            isError: true,
            content: [{ type: "text", text: `Job not found: ${job_id}` }]
          };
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

  // 8. openai_usage
  server.registerTool(
    "openai_usage",
    {
      title: "Usage Telemetry & Maintenance",
      description:
        "Inspect local usage telemetry split by ChatGPT subscription vs OpenAI Platform API credits, and optionally prune expired job artifacts.",
      inputSchema: {
        period: z
          .enum(["today", "7d", "30d", "all"])
          .optional()
          .describe("Aggregation period (default '30d')."),
        prune_jobs: z
          .boolean()
          .optional()
          .describe("Run retention cleanup on PLUGIN_DATA/jobs."),
        max_jobs: z.number().int().min(5).max(500).optional(),
        retention_days: z.number().int().min(1).max(365).optional()
      },
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ period = "30d", prune_jobs = false, max_jobs, retention_days } = {}) => {
      const usage = await summarizeUsage({ period });
      let pruned = null;
      if (prune_jobs) {
        pruned = await pruneJobArtifacts({
          maxJobs: max_jobs,
          retentionDays: retention_days,
          activeJobIds: new Set(activeJobs.keys())
        });
      }
      const payload = { usage, ...(pruned ? { pruned } : {}) };
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload
      };
    }
  );

  // 9. openai_responses
  server.registerTool(
    "openai_responses",
    {
      title: "OpenAI Responses API",
      description:
        "Call OpenAI Responses API via OPENAI_API_KEY (async background reasoning, structured JSON output, web_search with citations, code_interpreter, vision, PDF/file inputs, previous_response_id).",
      inputSchema: {
        input: z.string().min(1),
        cwd: z
          .string()
          .optional()
          .describe("Base directory for relative image_paths / file_paths."),
        model: z.string().optional().describe("Default 'gpt-6.2-astra'."),
        instructions: z.string().optional(),
        reasoning_effort: API_EFFORT_ENUM.optional(),
        service_tier: API_TIER_ENUM.optional(),
        web_search: z.boolean().optional(),
        code_interpreter: z
          .boolean()
          .optional()
          .describe("Enable sandboxed Python code_interpreter tool."),
        image_paths: z.array(z.string()).optional(),
        file_paths: z
          .array(z.string())
          .optional()
          .describe("Local PDF/document files to attach via input_file."),
        output_schema_json: z
          .string()
          .optional()
          .describe("Strict JSON Schema string for structured response output."),
        previous_response_id: z.string().optional(),
        async_background: z
          .boolean()
          .optional()
          .describe("Use OpenAI async background mode + polling (auto-enabled for xhigh/max)."),
        store: z.boolean().optional(),
        truncation: z.enum(["auto", "disabled"]).optional(),
        timeout_sec: z
          .number()
          .int()
          .min(15)
          .max(MAX_TIMEOUT_SEC)
          .optional(),
        max_output_tokens: z.number().int().min(1).optional(),
        max_output_chars: z.number().int().min(0).optional()
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    (params, extra) => handleOpenAiResponses(params, extra)
  );

  // 10. openai_image_generate
  server.registerTool(
    "openai_image_generate",
    {
      title: "GPT-Image Generate",
      description:
        "Generate images (png/webp/jpeg/gif/svg) via GPT-Image API and save to disk.",
      inputSchema: {
        prompt: z.string().min(1),
        output_path: z.string().min(1),
        cwd: z
          .string()
          .optional()
          .describe("Base directory for relative output_path."),
        model: z
          .string()
          .optional()
          .describe("Default 'gpt-image-2.6-sunburst' (or alias 'sunburst'/'flare')."),
        size: z.string().optional(),
        quality: IMAGE_QUALITY_ENUM.optional(),
        output_format: IMAGE_FORMAT_ENUM.optional(),
        background: IMAGE_BACKGROUND_ENUM.optional(),
        moderation: IMAGE_MODERATION_ENUM.optional(),
        output_compression: z.number().int().min(0).max(100).optional(),
        n: z.number().int().min(1).max(4).optional(),
        return_preview: z
          .boolean()
          .optional()
          .describe("Also return inline MCP image preview block (default false).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      },
      _meta: INLINE_UI_META
    },
    async (params, extra) => {
      const res = await handleOpenAiImageGenerate(params, extra);
      if (res.structuredContent?.saved_files) {
        registerGeneratedAssets(res.structuredContent.saved_files);
      }
      return res;
    }
  );

  // 11. openai_image_edit
  server.registerTool(
    "openai_image_edit",
    {
      title: "GPT-Image Edit",
      description:
        "Edit, inpaint, or composite local images via GPT-Image API.",
      inputSchema: {
        prompt: z.string().min(1),
        image_paths: z.array(z.string()).min(1),
        output_path: z.string().min(1),
        cwd: z
          .string()
          .optional()
          .describe("Base directory for relative paths."),
        mask_path: z.string().optional(),
        model: z.string().optional(),
        size: z.string().optional(),
        quality: IMAGE_QUALITY_ENUM.optional(),
        output_format: IMAGE_FORMAT_ENUM.optional(),
        background: IMAGE_BACKGROUND_ENUM.optional(),
        moderation: IMAGE_MODERATION_ENUM.optional(),
        input_fidelity: IMAGE_FIDELITY_ENUM.optional().describe(
          "Preserve input details ('low' or 'high')."
        ),
        output_compression: z.number().int().min(0).max(100).optional(),
        n: z.number().int().min(1).max(4).optional(),
        return_preview: z
          .boolean()
          .optional()
          .describe("Also return inline MCP image preview block (default false).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      },
      _meta: INLINE_UI_META
    },
    async (params, extra) => {
      const res = await handleOpenAiImageEdit(params, extra);
      if (res.structuredContent?.saved_files) {
        registerGeneratedAssets(res.structuredContent.saved_files);
      }
      return res;
    }
  );

  // 12. openai_audio_transcribe
  server.registerTool(
    "openai_audio_transcribe",
    {
      title: "OpenAI Audio Transcribe",
      description:
        "Transcribe local audio/video files via OpenAI Audio API (gpt-4o-transcribe / whisper-1).",
      inputSchema: {
        audio_path: z.string().min(1),
        cwd: z.string().optional(),
        model: z
          .string()
          .optional()
          .describe("Default 'gpt-4o-transcribe' (or 'gpt-4o-mini-transcribe', 'whisper-1')."),
        language: z.string().optional().describe("ISO-639-1 language hint (e.g. 'en', 'ru')."),
        prompt: z.string().optional(),
        response_format: z
          .enum(["json", "text", "srt", "verbose_json", "vtt"])
          .optional()
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    (params, extra) => handleOpenAiAudioTranscribe(params, extra)
  );

  // 13. openai_audio_speech
  server.registerTool(
    "openai_audio_speech",
    {
      title: "OpenAI Audio Speech (TTS)",
      description:
        "Generate speech audio via OpenAI TTS API (gpt-4o-mini-tts / tts-1-hd) and save to disk.",
      inputSchema: {
        input: z.string().min(1),
        output_path: z.string().min(1),
        cwd: z.string().optional(),
        model: z.string().optional().describe("Default 'gpt-4o-mini-tts'."),
        voice: z
          .string()
          .optional()
          .describe("Voice name (e.g. 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse')."),
        instructions: z
          .string()
          .optional()
          .describe("Style/tone instructions (supported by gpt-4o-mini-tts)."),
        response_format: z
          .enum(["mp3", "opus", "aac", "flac", "wav", "pcm"])
          .optional(),
        speed: z.number().min(0.25).max(4.0).optional()
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    (params, extra) => handleOpenAiAudioSpeech(params, extra)
  );

  // 14. openai_list_models
  server.registerTool(
    "openai_list_models",
    {
      title: "OpenAI List Models",
      description: "List OpenAI Platform API models available via OPENAI_API_KEY.",
      inputSchema: {
        filter: z
          .string()
          .optional()
          .describe("Case-insensitive substring filter.")
      },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    (params, extra) => handleOpenAiListModels(params, extra)
  );

  return server;
}

async function main() {
  registerProcessShutdownHandlers();
  // Reconcile any orphaned "running" jobs from previous crashes/restarts
  await reconcileStaleJobs(new Set(activeJobs.keys())).catch(() => {});
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname);

if (isDirectRun) {
  main().catch((err) => {
    console.error("[openai-suite] Fatal MCP server error:", err);
    process.exit(1);
  });
}
