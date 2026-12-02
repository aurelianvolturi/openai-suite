import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import {
  isSensitiveRelativePath,
  UI_APP_URI,
  UI_MIME_TYPE
} from "../scripts/lib/constants.mjs";
import {
  buildConfigArgs,
  invalidateCodexBinaryCache,
  parseConfiguredMcpServerNames,
  resolvePathFrom
} from "../scripts/lib/config.mjs";
import {
  accumulateUsage,
  buildResumeArgsForRetry,
  createJsonlCollector,
  executeCodexCommand,
  formatCodexSummary,
  isTransient429
} from "../scripts/lib/codex-runner.mjs";
import {
  collectGitReviewContext,
  detectDiffRiskSignals,
  listGitWorktrees,
  validateGitRef
} from "../scripts/lib/git-context.mjs";
import {
  appendUsageRecord,
  isValidJobId,
  pruneJobArtifacts,
  readJobRecord,
  reconcileStaleJobs,
  saveJobRecord,
  summarizeUsage
} from "../scripts/lib/jobs-store.mjs";
import {
  extractResponsesOutput,
  fetchWithRetry,
  resolveImageFormatAndPaths
} from "../scripts/lib/openai-api.mjs";
import {
  deduplicateFindings,
  mergeTwoPassReviews,
  parseStructuredReview
} from "../scripts/lib/review.mjs";
import { evaluateGuard } from "../hooks/pre-tool-guard.mjs";
import { createServer } from "../scripts/mcp-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

async function makeTmpDir(prefix = "openai-suite-test-") {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe("constants & sensitive path filtering", () => {
  it("flags secrets and allows regular source files", () => {
    assert.equal(isSensitiveRelativePath(".env"), true);
    assert.equal(isSensitiveRelativePath("config/.env.production"), true);
    assert.equal(isSensitiveRelativePath("certs/private.pem"), true);
    assert.equal(isSensitiveRelativePath("keys/api.key"), true);
    assert.equal(isSensitiveRelativePath("secrets/credentials.json"), true);
    assert.equal(isSensitiveRelativePath(".ssh/id_ed25519"), true);
    assert.equal(isSensitiveRelativePath("src/auth/login.ts"), false);
    assert.equal(isSensitiveRelativePath("package.json"), false);
  });
});

describe("config & CLI argument builder", () => {
  it("parses table, dotted, quoted, and inline MCP server names from TOML", () => {
    const toml = `
[mcp_servers.node_repl]
command = "node"
[mcp_servers.node_repl.env]
FOO = "1"
[mcp_servers."my.custom-server"]
command = "srv"
[mcp_servers.'single_quoted']
command = "sq"
mcp_servers = { inline_one = { command = "a" }, "inline-two" = { command = "b" } }
`;
    const names = parseConfiguredMcpServerNames(toml);
    assert.deepEqual(
      new Set(names),
      new Set(["node_repl", "my.custom-server", "single_quoted", "inline_one", "inline-two"])
    );
  });

  it("does not silently downgrade model when lightweight=true and supports ignore_user_config", () => {
    const args1 = buildConfigArgs({ lightweight: true });
    assert.equal(args1.includes("-m"), false);
    assert.ok(args1.includes("--disable"));
    assert.ok(args1.includes("plugins"));
    assert.ok(args1.includes("apps"));

    const args2 = buildConfigArgs({
      model: "gpt-6.2-astra",
      effort: "high",
      service_tier: "fast",
      lightweight: true,
      ignore_user_config: true
    });
    assert.ok(args2.includes("--ignore-user-config"));
    assert.ok(args2.includes("--ignore-rules"));
    assert.ok(args2.includes("--enable"));
    assert.ok(args2.includes("fast_mode"));
    assert.equal(args2[args2.indexOf("-m") + 1], "gpt-6.2-astra");
  });

  it("resolves relative paths against baseDir", () => {
    assert.equal(
      resolvePathFrom("/workspace/repo", "assets/icon.png"),
      path.resolve("/workspace/repo", "assets/icon.png")
    );
    assert.equal(
      resolvePathFrom("/workspace/repo", "/abs/file.png"),
      "/abs/file.png"
    );
  });
});

describe("jobs-store & usage ledger", () => {
  it("validates job IDs against path traversal", () => {
    assert.equal(isValidJobId("codex-abc123-def456"), true);
    assert.equal(isValidJobId("../etc/passwd"), false);
    assert.equal(isValidJobId("foo/bar"), false);
    assert.equal(isValidJobId(""), false);
  });

  it("writes job records atomically, reconciles dead running jobs, and prunes old ones", async () => {
    const dir = await makeTmpDir();
    try {
      const deadJob = {
        job_id: "codex-dead-1",
        status: "running",
        pid: 9999999,
        started_at: new Date(Date.now() - 20 * 86400 * 1000).toISOString(),
        errors: []
      };
      saveJobRecord(deadJob, dir);
      const readBack = readJobRecord("codex-dead-1", dir);
      assert.equal(readBack.status, "running");

      const reconciled = await reconcileStaleJobs(new Set(), dir);
      assert.equal(reconciled, 1);
      const updated = readJobRecord("codex-dead-1", dir);
      assert.equal(updated.status, "interrupted");

      // Make file old and verify pruning respects retentionDays & activeJobIds
      const oldTime = new Date(Date.now() - 20 * 86400 * 1000);
      await fsp.utimes(path.join(dir, "codex-dead-1.json"), oldTime, oldTime);

      const keepJob = {
        job_id: "codex-live-2",
        status: "completed",
        started_at: new Date().toISOString()
      };
      saveJobRecord(keepJob, dir);

      const pruned = await pruneJobArtifacts({
        jobsDir: dir,
        maxJobs: 10,
        retentionDays: 14,
        activeJobIds: new Set()
      });
      assert.equal(pruned.removed_jobs, 1);
      assert.equal(readJobRecord("codex-dead-1", dir), null);
      assert.ok(readJobRecord("codex-live-2", dir));
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("records and summarizes usage across both pools", async () => {
    const dir = await makeTmpDir();
    const ledger = path.join(dir, "usage.jsonl");
    try {
      await appendUsageRecord(
        {
          tool: "codex_run",
          pool: "chatgpt_subscription",
          model: "gpt-6.2-sol",
          service_tier: "default",
          input_tokens: 1000,
          cached_input_tokens: 400,
          cache_write_input_tokens: 50,
          output_tokens: 200,
          reasoning_output_tokens: 80
        },
        ledger
      );
      await appendUsageRecord(
        {
          tool: "openai_image_generate",
          pool: "openai_platform_api",
          model: "gpt-image-2.6-sunburst",
          service_tier: "api",
          input_tokens: 120,
          output_tokens: 0,
          images_generated: 2
        },
        ledger
      );
      const summary = await summarizeUsage({ period: "today", ledgerPath: ledger });
      assert.equal(summary.total_calls, 2);
      assert.equal(summary.pools.chatgpt_subscription.calls, 1);
      assert.equal(summary.pools.chatgpt_subscription.input_tokens, 1000);
      assert.equal(summary.pools.chatgpt_subscription.cache_write_input_tokens, 50);
      assert.equal(summary.pools.openai_platform_api.images_generated, 2);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("git-context async collector, Unicode paths & secret exclusion", () => {
  it("detects risk signals and blocks leading-dash git refs", () => {
    const signals = detectDiffRiskSignals("const jwt = sign(password); DROP TABLE users;");
    assert.ok(signals.includes("auth/secrets"));
    assert.ok(signals.includes("sql/migrations"));
    assert.throws(() => validateGitRef("--output=/tmp/pwn", "base"), /cannot start with '-'/);
    assert.equal(validateGitRef("main", "base"), "main");
  });

  it("collects Unicode untracked files, skips .env secrets, and notes >20 overflow", async () => {
    const repo = await makeTmpDir("openai-suite-git-");
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
      await fsp.writeFile(path.join(repo, "init.txt"), "hello\n");
      execFileSync("git", ["add", "init.txt"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

      // Add Unicode filename with space + secret .env + 21 extra files
      await fsp.writeFile(path.join(repo, "00_привет файл.txt"), "unicode content\n");
      await fsp.writeFile(path.join(repo, ".env"), "SUPER_SECRET_TOKEN=sk-secret-12345\n");
      for (let i = 1; i <= 21; i++) {
        await fsp.writeFile(path.join(repo, `file_${String(i).padStart(2, "0")}.txt`), `body ${i}\n`);
      }

      const ctx = await collectGitReviewContext(repo, {});
      assert.equal(ctx.ok, true);
      assert.equal(ctx.hasChanges, true);
      assert.ok(ctx.skippedSensitiveFiles.includes(".env"));
      assert.equal(ctx.context.includes("SUPER_SECRET_TOKEN"), false);
      assert.ok(ctx.context.includes("unicode content"));
      assert.ok(ctx.context.includes("more untracked file(s) omitted"));

      const worktrees = await listGitWorktrees(repo);
      assert.equal(worktrees.length, 1);
    } finally {
      await fsp.rm(repo, { recursive: true, force: true });
    }
  });
});

describe("codex-runner JSONL accumulation, retry preservation & abort cancellation", () => {
  it("accumulates multi-turn usage and preserves flags on 429 retry resume", () => {
    const events = [];
    const collector = createJsonlCollector((evt) => events.push(evt.type));
    collector.pushChunk(
      Buffer.from(
        [
          JSON.stringify({ type: "thread.started", thread_id: "thr-1", worktree_path: "/tmp/wt1", worktree_branch: "codex/wt1" }),
          JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 50, cache_write_input_tokens: 10, output_tokens: 20, reasoning_output_tokens: 5 } }),
          JSON.stringify({ type: "item.completed", item: { type: "file_change", changes: [{ kind: "update", path: "a.js" }, { kind: "update", path: "a.js" }] } }),
          JSON.stringify({ type: "turn.completed", usage: { input_tokens: 200, cached_input_tokens: 100, cache_write_input_tokens: 0, output_tokens: 40, reasoning_output_tokens: 10 } }),
          ""
        ].join("\n")
      )
    );
    collector.flush();

    assert.equal(collector.state.threadId, "thr-1");
    assert.equal(collector.state.worktreePath, "/tmp/wt1");
    assert.equal(collector.state.usage.input_tokens, 300);
    assert.equal(collector.state.usage.cached_input_tokens, 150);
    assert.equal(collector.state.usage.cache_write_input_tokens, 10);
    assert.equal(collector.state.usage.output_tokens, 60);
    assert.equal(events.length, 4);

    // Verify retry resume preserves schema, sandbox, addDirs, ignore_user_config
    const fakeSchema = path.join(os.tmpdir(), `fake-schema-${Date.now()}.json`);
    fs.writeFileSync(fakeSchema, "{}");
    try {
      const retryArgs = buildResumeArgsForRetry({
        threadId: "thr-1",
        lastMessageFile: "/tmp/last.txt",
        schemaFile: fakeSchema,
        meta: {
          rawModel: "gpt-6.2-sol",
          rawEffort: "high",
          rawServiceTier: "default",
          lightweight: true,
          ignore_user_config: true,
          sandbox: "workspace-write",
          addDirs: ["/extra/dir"]
        }
      });
      assert.ok(retryArgs.includes("--output-schema"));
      assert.ok(retryArgs.includes(fakeSchema));
      assert.ok(retryArgs.includes('sandbox_mode="workspace-write"'));
      assert.ok(retryArgs.some((a) => a.includes("writable_roots=")));
      assert.ok(retryArgs.includes("--ignore-user-config"));
    } finally {
      fs.unlinkSync(fakeSchema);
    }

    const summary = formatCodexSummary({
      status: "completed",
      job_id: "codex-1",
      thread_id: "thr-1",
      parent_thread_id: "thr-0",
      auth_mode: "chatgpt-subscription",
      worktree_path: "/tmp/wt1",
      worktree_branch: "codex/wt1",
      usage: collector.state.usage,
      files_changed: ["update:a.js", "update:a.js", "update:b.js"],
      final_message: "Done."
    });
    assert.ok(summary.includes("Forked From Thread: thr-0"));
    assert.ok(summary.includes("Worktree: /tmp/wt1 (branch: codex/wt1)"));
    assert.ok(summary.includes("cache_write=10"));
    assert.ok(summary.includes("Files Touched: update:a.js, update:b.js"));

    assert.equal(isTransient429({ errors: ["HTTP 429 Too Many Requests"] }), true);
    assert.equal(isTransient429({ errors: ["429 insufficient_quota billing"] }), false);
  });

  it("cancels running Codex subprocess immediately when extra.signal aborts and emits progress", async () => {
    const tmpDir = await makeTmpDir("openai-suite-mock-");
    const mockBin = path.join(tmpDir, "mock-codex.mjs");
    await fsp.writeFile(
      mockBin,
      `#!/usr/bin/env node
console.log(JSON.stringify({ type: "thread.started", thread_id: "mock-thr-abort" }));
setTimeout(() => process.exit(0), 15000);
`,
      { mode: 0o755 }
    );

    const prevCodexBin = process.env.CODEX_BIN;
    process.env.CODEX_BIN = mockBin;
    invalidateCodexBinaryCache();

    const ac = new AbortController();
    const progressEvents = [];
    const extra = {
      signal: ac.signal,
      _meta: { progressToken: "tok-1" },
      sendNotification: async (n) => {
        progressEvents.push(n);
        ac.abort();
      }
    };

    try {
      const start = Date.now();
      const { job } = await executeCodexCommand({
        subcommand: "exec",
        args: [],
        prompt: "hi",
        cwd: tmpDir,
        env: process.env,
        timeoutSec: 30,
        meta: { toolName: "codex_run", model: "mock" },
        lastMessageFile: path.join(tmpDir, "last.txt"),
        extra
      });
      const elapsed = Date.now() - start;
      assert.equal(job.status, "cancelled");
      assert.ok(elapsed < 4000, `Expected quick cancellation, took ${elapsed}ms`);
      assert.ok(progressEvents.length >= 1);
      assert.equal(progressEvents[0].method, "notifications/progress");
    } finally {
      if (prevCodexBin === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = prevCodexBin;
      invalidateCodexBinaryCache();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("review parsing, deduplication & two-pass merge", () => {
  it("parses fenced JSON, deduplicates findings across passes, and sums combined tokens", () => {
    const fenced = "```json\n" + JSON.stringify({
      verdict: "NEEDS_CHANGES",
      summary: "Found bug",
      findings: [{ severity: "P0", file: "src/auth.js", line: 42, title: "Missing JWT signature check", detail: "Detailed bug", fix: "Verify HMAC" }],
      next_steps: ["Add tests"]
    }) + "\n```";
    const parsed = parseStructuredReview(fenced);
    assert.equal(parsed.verdict, "NEEDS_CHANGES");

    const deduped = deduplicateFindings([
      { severity: "P1", file: "./src/auth.js", line: 42, title: "Missing JWT signature check", detail: "short", fix: "Verify", pass: "bugs" },
      { severity: "P0", file: "src/auth.js", line: 44, title: "JWT signature check missing", detail: "longer detailed explanation", fix: "Verify HMAC properly", pass: "design" }
    ]);
    assert.equal(deduped.length, 1);
    assert.equal(deduped[0].severity, "P0");
    assert.equal(deduped[0].pass, "bugs+design");

    const merged = mergeTwoPassReviews({
      j1: {
        job_id: "j1",
        status: "completed",
        thread_id: "t1",
        model: "gpt-6.1-terra",
        retries_429: 1,
        usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 100, reasoning_output_tokens: 10 },
        final_message: fenced
      },
      j2: {
        job_id: "j2",
        status: "completed",
        thread_id: "t2",
        model: "gpt-6.2-sol",
        retries_429: 0,
        usage: { input_tokens: 400, cached_input_tokens: 100, output_tokens: 80, reasoning_output_tokens: 20 },
        final_message: JSON.stringify({
          verdict: "APPROVE",
          summary: "Clean boundaries",
          findings: [{ severity: "P1", file: "src/auth.js", line: 43, title: "JWT signature check missing", detail: "dup", fix: "Verify", }],
          next_steps: ["Add tests", "Refactor helper"]
        })
      },
      cwd: "/repo",
      effort: "high",
      serviceTier: "fast"
    });
    assert.equal(merged.isError, false);
    assert.ok(merged.text.includes("Combined Tokens: input=900"));
    assert.ok(merged.text.includes("429 Retries (total): 1"));
    assert.equal(merged.structuredContent.findings.length, 1);
    assert.equal(merged.structuredContent.findings[0].pass, "bugs+design");
    assert.equal(merged.structuredContent.verdict, "NEEDS_CHANGES");
  });

  it("handles partial two-pass success cleanly", () => {
    const merged = mergeTwoPassReviews({
      j1: {
        job_id: "j1",
        status: "completed",
        thread_id: "t1",
        model: "gpt-6.1-terra",
        final_message: JSON.stringify({
          verdict: "APPROVE",
          summary: "Looks good",
          findings: [],
          next_steps: []
        })
      },
      j2: {
        job_id: "j2",
        status: "failed",
        errors: ["timeout"],
        final_message: ""
      },
      cwd: "/repo",
      effort: "high",
      serviceTier: "fast"
    });
    assert.equal(merged.isError, false);
    assert.equal(merged.structuredContent.partial, true);
    assert.ok(merged.text.includes("FAILED: timeout"));
  });
});

describe("openai-api helpers", () => {
  it("validates image format mismatches and infers extensions against cwd", () => {
    const inferred = resolveImageFormatAndPaths("out/logo.webp", 2, undefined, "/proj");
    assert.equal(inferred.outputFormat, "webp");
    assert.deepEqual(inferred.paths, ["/proj/out/logo-1.webp", "/proj/out/logo-2.webp"]);

    assert.throws(
      () => resolveImageFormatAndPaths("out/logo.png", 1, "webp", "/proj"),
      /Format mismatch/
    );
  });

  it("extracts Responses text, deduplicated url_citation sources, and code_interpreter logs", () => {
    const out = extractResponsesOutput({
      output: [
        {
          type: "code_interpreter_call",
          outputs: [{ type: "logs", logs: "42\n" }]
        },
        {
          type: "message",
          content: [
            {
              type: "output_text",
              text: "Answer is 42.",
              annotations: [
                { type: "url_citation", title: "Example", url: "https://example.com" },
                { type: "url_citation", title: "Example Dup", url: "https://example.com" }
              ]
            }
          ]
        }
      ]
    });
    assert.equal(out.citations.length, 1);
    assert.ok(out.text.includes("42"));
    assert.ok(out.text.includes("### Sources"));
    assert.ok(out.text.includes("https://example.com"));
  });

  it("aborts fetchWithRetry immediately on pre-aborted signal", async () => {
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => fetchWithRetry("https://127.0.0.1:1/never", { signal: ac.signal }),
      (err) => err?.name === "AbortError"
    );
  });
});

describe("PreToolUse safety guardrail hook", () => {
  it("allows safe Codex calls and prompts on risky/expensive flags", () => {
    assert.equal(
      evaluateGuard({
        toolCall: {
          name: "mcp_openai-suite_bridge_codex_run",
          args: { sandbox: "workspace-write", service_tier: "default" }
        }
      }).decision,
      "allow"
    );

    const risky = evaluateGuard({
      toolCall: {
        name: "mcp_openai-suite_bridge_codex_run",
        args: {
          sandbox: "danger-full-access",
          service_tier: "ultrafast",
          use_api_key: true,
          trust: true
        }
      }
    });
    assert.equal(risky.decision, "ask");
    assert.ok(risky.reason.includes("danger-full-access"));
    assert.ok(risky.reason.includes("ultrafast"));
    assert.ok(risky.reason.includes("OPENAI_API_KEY"));
    assert.ok(risky.reason.includes("config.toml"));
  });
});

describe("MCP Server end-to-end protocol & UI resource verification", () => {
  it("registers all tools, annotations, MCP App resource, and enforces validations", async () => {
    const server = createServer();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport)
    ]);

    try {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));

      // Verify key tools exist
      for (const expected of [
        "openai_suite_dashboard",
        "codex_status",
        "codex_run",
        "codex_resume",
        "codex_fork",
        "codex_review",
        "codex_job_status",
        "codex_job_cancel",
        "openai_usage",
        "openai_responses",
        "openai_image_generate",
        "openai_image_edit",
        "openai_audio_transcribe",
        "openai_audio_speech",
        "openai_list_models",
        "app_get_dashboard_state",
        "app_get_job_detail",
        "app_cancel_job",
        "app_prune_jobs",
        "app_get_image_preview"
      ]) {
        assert.ok(byName.has(expected), `Missing tool: ${expected}`);
      }

      // Verify deprecated `background` param removed from Codex tools
      for (const name of ["codex_run", "codex_resume", "codex_fork", "codex_review"]) {
        const props = byName.get(name).inputSchema?.properties || {};
        assert.equal("background" in props, false, `${name} should not expose deprecated background param`);
      }

      // Verify MCP App metadata & entrypoints
      const dash = byName.get("openai_suite_dashboard");
      assert.equal(dash._meta?.ui?.resourceUri, UI_APP_URI);
      assert.equal(dash._meta?.["com.google.antigravity/ui"]?.entrypoints?.length, 2);
      assert.equal(dash.annotations?.readOnlyHint, true);

      // Verify app-only visibility
      assert.deepEqual(byName.get("app_get_dashboard_state")._meta?.ui?.visibility, ["app"]);

      // Verify MCP App UI resource
      const { resources } = await client.listResources();
      const uiRes = resources.find((r) => r.uri === UI_APP_URI);
      assert.ok(uiRes);
      assert.equal(uiRes.mimeType, UI_MIME_TYPE);

      const readUi = await client.readResource({ uri: UI_APP_URI });
      assert.equal(readUi.contents[0].mimeType, UI_MIME_TYPE);
      assert.ok(readUi.contents[0].text.includes("<!doctype html>"));
      assert.ok(readUi.contents[0].text.includes("OpenAI &amp; Codex Suite"));

      // Verify codex_review rejects conflicting scope flags
      const conflictRes = await client.callTool({
        name: "codex_review",
        arguments: { uncommitted: true, base: "main" }
      });
      assert.equal(conflictRes.isError, true);
      assert.ok(conflictRes.content[0].text.includes("Conflicting review scopes"));

      // Verify codex_job_status rejects path traversal
      const travRes = await client.callTool({
        name: "codex_job_status",
        arguments: { job_id: "../secret" }
      });
      assert.equal(travRes.isError, true);
      assert.ok(travRes.content[0].text.includes("Invalid job_id"));

      // Verify openai_suite_dashboard works with empty `{}` (entrypoint contract)
      const dashRes = await client.callTool({
        name: "openai_suite_dashboard",
        arguments: {}
      });
      assert.equal(dashRes.isError, undefined);
      assert.equal(dashRes.structuredContent?.view, "dashboard");

      // Verify zero Pro 200 lock-in across manifest & schemas
      for (const t of tools) {
        assert.equal(
          /Pro 200/i.test(t.description || ""),
          false,
          `Tool ${t.name} description should not hardcode Pro 200`
        );
      }
      const pluginJson = await fsp.readFile(path.join(PLUGIN_ROOT, "plugin.json"), "utf8");
      const mcpConfig = await fsp.readFile(path.join(PLUGIN_ROOT, "mcp_config.json"), "utf8");
      assert.equal(/Pro 200/i.test(pluginJson), false);
      assert.equal(/Pro 200/i.test(mcpConfig), false);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
