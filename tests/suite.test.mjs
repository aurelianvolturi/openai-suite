import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url));
const TEST_ROOT = await fsp.mkdtemp(path.join(os.tmpdir(), "openai-suite-test-"));
after(() => fsp.rm(TEST_ROOT, { recursive: true, force: true }));

const TEST_PLUGIN_DATA = path.join(TEST_ROOT, "plugin-data");
const TEST_CODEX_HOME = path.join(TEST_ROOT, ".codex");
const CODEX_FIXTURE = path.join(TEST_ROOT, "codex-fixture.mjs");
const CODEX_BIN = process.platform === "win32" ? path.join(TEST_ROOT, "codex.cmd") : CODEX_FIXTURE;

await Promise.all([
  fsp.mkdir(TEST_PLUGIN_DATA),
  fsp.mkdir(TEST_CODEX_HOME),
  fsp.mkdir(path.join(TEST_ROOT, "git-template")),
  fsp.writeFile(CODEX_FIXTURE, `#!/usr/bin/env node
import { writeSync } from "node:fs";

const args = process.argv.slice(2);
if (args.length === 0) {
  writeSync(1, JSON.stringify({ type: "thread.started", thread_id: "mock-thr-abort" }) + "\\n");
  setTimeout(() => process.exit(0), 15000);
} else if (args.join(" ") === "--version") {
  writeSync(1, "codex-fixture 0.174.0\\n");
} else if (args.join(" ") === "login status") {
  writeSync(1, "Logged in with test subscription\\n");
} else if (args.includes("exec")) {
  const text = JSON.stringify({
    args,
    cwd: process.cwd(),
    hasOpenAiApiKey: Boolean(process.env.OPENAI_API_KEY),
    hasOpenAiSuiteApiKey: Boolean(process.env.OPENAI_SUITE_API_KEY),
    hasCodexApiKey: Boolean(process.env.CODEX_API_KEY)
  });
  writeSync(1, JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }) + "\\n");
} else {
  writeSync(2, "Unexpected Codex fixture arguments: " + JSON.stringify(args) + "\\n");
  process.exitCode = 1;
}
`, { mode: 0o755 })
]);
if (process.platform === "win32") {
  await fsp.writeFile(CODEX_BIN, '@echo off\r\n"%~dp0\\codex-fixture.mjs" %*\r\n');
}

// The test file runs in its own Node worker. Set paths before importing any
// suite modules, since constants capture PLUGIN_DATA at module evaluation.
for (const name of Object.keys(process.env)) {
  if (/^(?:GIT_|OPENAI_SUITE_|(?:OPENAI|CODEX)_API_KEY$|OPENAI_BASE_URL$)/i.test(name)) delete process.env[name];
}
Object.assign(process.env, {
  PLUGIN_DATA: TEST_PLUGIN_DATA,
  CODEX_HOME: TEST_CODEX_HOME,
  CODEX_BIN,
  GIT_CONFIG_GLOBAL: path.join(TEST_ROOT, "no-gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TEMPLATE_DIR: path.join(TEST_ROOT, "git-template"),
  GIT_TERMINAL_PROMPT: "0"
});

const {
  isSensitiveRelativePath,
  PLUGIN_DATA_DIR,
  ASSETS_MANIFEST_PATH,
  JOBS_DIR,
  JOBS_TMP_DIR,
  PRICING_CONFIG_PATH,
  UI_APP_URI,
  UI_MIME_TYPE
} = await import("../scripts/lib/constants.mjs");
const {
  buildConfigArgs,
  getOpenAiApiKey,
  parseConfiguredMcpServerNames,
  resolvePathFrom
} = await import("../scripts/lib/config.mjs");
const {
  buildResumeArgsForRetry,
  createJsonlCollector,
  executeCodexCommand,
  formatCodexSummary,
  isTransient429
} = await import("../scripts/lib/codex-runner.mjs");
const {
  collectGitReviewContext,
  detectDiffRiskSignals,
  listGitWorktrees,
  validateGitRef
} = await import("../scripts/lib/git-context.mjs");
const {
  appendUsageRecord,
  backfillUsageFromLegacyJobs,
  getAssetManifestEntry,
  isValidJobId,
  listAssetManifest,
  listJobRecords,
  listUnifiedCodexJobs,
  pruneJobArtifacts,
  readJobRecord,
  reconcileStaleJobs,
  saveAssetManifestEntry,
  saveJobRecord,
  summarizeUsage,
  tailJobLog
} = await import("../scripts/lib/jobs-store.mjs");
const { estimateTokenCostUsd, formatUsd } = await import("../scripts/lib/pricing.mjs");
const { listLocalCodexSessions } = await import("../scripts/lib/codex-sessions.mjs");
const {
  cancelOpenAIResponse,
  compactOpenAIResponse,
  extractResponsesOutput,
  fetchWithRetry,
  getOpenAIResponse,
  handleOpenAiAudioSpeech,
  handleOpenAiImageGenerate,
  resolveImageFormatAndPaths,
  runOpenAIResponses
} = await import("../scripts/lib/openai-api.mjs");
const {
  deduplicateFindings,
  formatStructuredReview,
  mergeTwoPassReviews,
  parseStructuredReview
} = await import("../scripts/lib/review.mjs");
const { evaluateGuard } = await import("../hooks/pre-tool-guard.mjs");
const { createServer } = await import("../scripts/mcp-server.mjs");

function makeTmpDir(prefix = "fixture-") {
  return fsp.mkdtemp(path.join(TEST_ROOT, prefix));
}

const execFileAsync = promisify(execFile);
const { stdout: stdioProbe } = await execFileAsync(process.execPath, ["-e", 'process.stdout.write("stdio")']);

function nodeEntrypoint(script) {
  const entry = path.join(PLUGIN_ROOT, script);
  // Some Linux sandboxes prevent Node from recognizing libuv's stdio sockets.
  // Bash process substitution supplies OS pipes and exec preserves the exit code.
  if (process.platform === "linux" && stdioProbe !== "stdio") {
    return {
      command: "bash",
      args: ["-c", 'exec "$@" < <(cat) > >(cat) 2> >(cat >&2)', "node-stdio", process.execPath, entry]
    };
  }
  return { command: process.execPath, args: [entry] };
}

function runGit(repo, args) {
  return execFileAsync("git", args, { cwd: repo });
}

function runNodeEntry(script, { input = "", env = process.env } = {}) {
  const { command, args } = nodeEntrypoint(script);
  const result = execFileAsync(command, args, {
    cwd: PLUGIN_ROOT, env, timeout: 10000
  });
  result.child.stdin.end(input);
  return result;
}

describe("constants & sensitive path filtering", () => {
  it("uses an explicit test entrypoint that works without shell glob expansion", async () => {
    const manifest = JSON.parse(await fsp.readFile(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
    assert.equal(manifest.scripts.test, "node --test tests/suite.test.mjs");
  });

  it("uses the temporary plugin data directory captured before imports", () => {
    assert.equal(PLUGIN_DATA_DIR, TEST_PLUGIN_DATA);
  });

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
  it("declares the native API key field and mapping only on the api server", async () => {
    const { mcpServers: { codex, api } } = JSON.parse(
      await fsp.readFile(path.join(PLUGIN_ROOT, "mcp_config.json"), "utf8")
    );
    assert.equal(Object.hasOwn(codex, "env"), false);
    assert.equal(Object.hasOwn(codex, "variables"), false);
    assert.deepEqual(api.env, { OPENAI_SUITE_API_KEY: "${OPENAI_API_KEY}" });
    assert.deepEqual(api.variables.map(({ name }) => name), ["OPENAI_API_KEY"]);
  });

  it("prefers the setup key, then the shell key, then the config file", async (t) => {
    const configPath = path.join(TEST_PLUGIN_DATA, "api-config.json");
    t.after(async () => {
      delete process.env.OPENAI_SUITE_API_KEY;
      delete process.env.OPENAI_API_KEY;
      await fsp.rm(configPath, { force: true });
    });

    await fsp.writeFile(configPath, JSON.stringify({ openai_api_key: "fixture-file-key" }));
    process.env.OPENAI_API_KEY = "fixture-shell-key";
    process.env.OPENAI_SUITE_API_KEY = "fixture-setup-key";
    assert.equal(getOpenAiApiKey(), "fixture-setup-key");

    for (const ignored of ["", "skip", "env", "${OPENAI_API_KEY}", "${OPENAI_SUITE_API_KEY}"]) {
      process.env.OPENAI_SUITE_API_KEY = ignored;
      process.env.OPENAI_API_KEY = "fixture-shell-key";
      assert.equal(getOpenAiApiKey(), "fixture-shell-key", JSON.stringify(ignored));
      process.env.OPENAI_API_KEY = ignored;
      assert.equal(getOpenAiApiKey(), "fixture-file-key", JSON.stringify(ignored));
    }
  });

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
    const absolute = path.resolve(TEST_ROOT, "file.png");
    assert.equal(
      resolvePathFrom("/workspace/repo", "assets/icon.png"),
      path.resolve("/workspace/repo", "assets/icon.png")
    );
    assert.equal(
      resolvePathFrom("/workspace/repo", absolute),
      absolute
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

describe("API-equivalent pricing", () => {
  function assertUsd(actual, expected) {
    assert.ok(Math.abs(actual - expected) < 1e-10, `Expected USD ${expected}, got ${actual}`);
  }

  it("prices uncached, cached, cache-write, and output tokens without counting reasoning twice", () => {
    const cost = estimateTokenCostUsd({
      model: "sol",
      input_tokens: 1_000_000,
      cached_input_tokens: 400_000,
      cache_write_input_tokens: 100_000,
      output_tokens: 250_000,
      reasoning_output_tokens: 200_000
    });

    assert.equal(cost.matched_model, "gpt-6.2-sol");
    assert.equal(cost.pricing_source, "default");
    assertUsd(cost.uncached_input_usd, 1);
    assertUsd(cost.cached_input_usd, 0.04);
    assertUsd(cost.cache_write_usd, 0.25);
    assertUsd(cost.output_usd, 2.5);
    assertUsd(cost.cache_savings_usd, 0.76);
    assertUsd(cost.estimated_usd, 3.79);
    assert.equal(formatUsd(cost.estimated_usd), "$3.79");
    assert.equal(formatUsd(0.0001234), "$0.000123");
  });

  it("estimates image and audio units when output token telemetry is absent", () => {
    const image = {
      model: "gpt-image-2.6-sunburst",
      input_tokens: 100_000,
      cached_input_tokens: 20_000,
      image_quality: "high",
      images_generated: 2
    };
    const imageEstimate = estimateTokenCostUsd(image);
    assertUsd(imageEstimate.media_usd, 0.10536);
    assertUsd(imageEstimate.estimated_usd, 0.53036);

    const imageWithTokens = estimateTokenCostUsd({ ...image, output_tokens: 10_000 });
    assert.equal(imageWithTokens.media_usd, 0);
    assertUsd(imageWithTokens.estimated_usd, 0.725);

    const transcription = estimateTokenCostUsd({ model: "gpt-transcribe", audio_seconds: 90 });
    assertUsd(transcription.estimated_usd, 0.00675);
    const speech = { model: "gpt-4o-mini-tts", audio_seconds: 120, tts_characters: 900 };
    assertUsd(estimateTokenCostUsd(speech).media_usd, 0.03);
    assertUsd(estimateTokenCostUsd({ ...speech, audio_seconds: 0 }).media_usd, 0.015);
    assertUsd(estimateTokenCostUsd({ ...speech, output_tokens: 1_000 }).estimated_usd, 0.012);
  });

  it("merges file and environment overrides while retaining valid default rates", async (t) => {
    const oldOverrides = process.env.OPENAI_SUITE_PRICING_JSON;
    t.after(async () => {
      if (oldOverrides === undefined) delete process.env.OPENAI_SUITE_PRICING_JSON;
      else process.env.OPENAI_SUITE_PRICING_JSON = oldOverrides;
      await fsp.rm(PRICING_CONFIG_PATH, { force: true });
    });

    await fsp.mkdir(path.dirname(PRICING_CONFIG_PATH), { recursive: true, mode: 0o700 });
    await fsp.writeFile(PRICING_CONFIG_PATH, JSON.stringify({
      models: { "gpt-6.2-sol": { output_per_1m: 12 } }
    }));
    const usage = {
      model: "gpt-6.2-sol-2026-12-04",
      input_tokens: 1_000_000,
      cached_input_tokens: 500_000,
      output_tokens: 500_000
    };
    const fileCost = estimateTokenCostUsd(usage);
    assert.equal(fileCost.pricing_source, "pricing.json");
    assertUsd(fileCost.estimated_usd, 7.05);

    process.env.OPENAI_SUITE_PRICING_JSON = JSON.stringify({
      "gpt-6.2-sol": { cached_input_per_1m: "0.2", output_per_1m: "bad" },
      "custom-image": { image_per_unit: { high: "0.15" } }
    });
    const mergedCost = estimateTokenCostUsd(usage);
    assert.equal(mergedCost.pricing_source, "OPENAI_SUITE_PRICING_JSON");
    assertUsd(mergedCost.estimated_usd, 7.1);
    assertUsd(mergedCost.cache_savings_usd, 0.9);
    assertUsd(estimateTokenCostUsd({
      model: "custom-image", image_quality: "high", images_generated: 3
    }).estimated_usd, 0.45);
  });

  it("uses finite zero costs for null, invalid, and unpriced inputs", () => {
    for (const input of [
      null,
      { model: "__proto__", input_tokens: 1_000_000 },
      {
        model: "gpt-6.2-sol",
        input_tokens: "bad",
        cached_input_tokens: null,
        cache_write_input_tokens: -100,
        output_tokens: Infinity,
        reasoning_output_tokens: "NaN",
        audio_seconds: {}
      }
    ]) {
      const cost = estimateTokenCostUsd(input);
      for (const [field, value] of Object.entries(cost)) {
        if (field.endsWith("_usd")) assert.equal(value, 0, field);
      }
    }
    assert.equal(formatUsd(null), "$0.00");
    assert.equal(formatUsd("not a number"), "$0.00");
  });
});

describe("local Codex sessions and unified jobs", () => {
  it("reads live and completed rollouts, deduplicates threads, and tails both log sources", async (t) => {
    const rolloutsDir = path.join(TEST_CODEX_HOME, "sessions", "2026", "12", "04");
    t.after(() => fsp.rm(rolloutsDir, { recursive: true, force: true }));
    await fsp.mkdir(rolloutsDir, { recursive: true });
    const runningId = "wave2b-running-thread";
    const completedId = "wave2b-completed-thread";
    const mcpId = "codex-wave2b-completed";
    const runningPath = path.join(rolloutsDir, `rollout-2026-12-04T10-00-00-${runningId}.jsonl`);
    const completedPath = path.join(rolloutsDir, `rollout-2026-12-04T10-00-01-${completedId}.jsonl`);
    const startedAt = "2026-12-04T10:00:00.000Z";
    const completedAt = "2026-12-04T10:00:33.000Z";
    const mcpFiles = [".json", ".jsonl", ".stderr.log"].map((suffix) => path.join(JOBS_DIR, mcpId + suffix));
    t.after(() => Promise.all(mcpFiles.map((file) => fsp.rm(file, { force: true }))));

    const usage = {
      input_tokens: 1_000,
      cached_input_tokens: 400,
      cache_write_input_tokens: 50,
      output_tokens: 200,
      reasoning_output_tokens: 80,
      total_tokens: 1_200
    };
    const rateLimits = { primary: { used_percent: 8 } };
    const event = (type, payload, timestamp = startedAt) => ({ timestamp, type, payload });
    const header = (id) => event("session_meta", { id, cwd: TEST_ROOT, timestamp: startedAt });
    const turn = event("turn_context", { model: "gpt-6.2-sol", effort: "high", service_tier: "fast" });
    const task = (type, timestamp) => event("event_msg", { type }, timestamp);
    const tokenCount = event("event_msg", {
      type: "token_count",
      info: { total_token_usage: usage },
      rate_limits: rateLimits
    });
    const complete = task("task_complete", completedAt);
    const jsonl = (...rows) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
    await fsp.writeFile(runningPath, jsonl(header(runningId), turn, task("task_started")));
    await fsp.writeFile(completedPath, jsonl(
      header(completedId), turn, task("task_started"), tokenCount, complete
    ));
    const now = new Date();
    const recent = new Date(now.getTime() - 10_000);
    await fsp.utimes(runningPath, recent, recent);
    await fsp.utimes(completedPath, now, now);

    const sessions = await listLocalCodexSessions();
    assert.equal(sessions.length, 2);
    const byThread = new Map(sessions.map((session) => [session.thread_id, session]));
    const running = byThread.get(runningId);
    assert.equal(running.status, "running");
    assert.equal(running.active_turn_started_at, startedAt);
    assert.equal(running.finished_at, null);
    const completed = byThread.get(completedId);
    assert.equal(completed.status, "completed");
    assert.equal(completed.finished_at, completedAt);
    assert.equal(completed.rollout_path, completedPath);
    assert.deepEqual(completed.usage, usage);
    assert.deepEqual(completed.rate_limits, rateLimits);
    assert.ok(completed.estimated_api_usd > 0);

    saveJobRecord({
      job_id: mcpId,
      thread_id: completedId,
      status: "completed",
      started_at: startedAt,
      finished_at: now.toISOString(),
      model: "gpt-6.2-sol",
      usage
    });
    await fsp.writeFile(mcpFiles[1], "thread started\njob completed\n");
    await fsp.writeFile(mcpFiles[2], "final diagnostic\n");

    const unified = await listUnifiedCodexJobs();
    assert.equal(unified.total_count, 2);
    assert.equal(unified.running_count, 1);
    assert.equal(unified.mcp_count, 1);
    assert.equal(unified.local_cli_count, 1);
    assert.deepEqual(unified.jobs.map((job) => [job.thread_id, job.source]), [
      [runningId, "codex-cli"],
      [completedId, "mcp"]
    ]);
    const page = await listUnifiedCodexJobs({ limit: 1, offset: 1 });
    assert.equal(page.total_count, 2);
    assert.deepEqual(page.jobs.map((job) => job.job_id), [mcpId]);

    const localTail = await tailJobLog(completedId, { tailLines: 2 });
    assert.deepEqual(localTail, {
      ok: true,
      job_id: completed.job_id,
      source: "codex-cli",
      text: jsonl(tokenCount, complete).trimEnd()
    });
    assert.deepEqual(await tailJobLog(mcpId, { tailLines: 2 }), {
      ok: true,
      job_id: mcpId,
      source: "mcp",
      text: "job completed\nfinal diagnostic"
    });
    assert.equal((await tailJobLog(running.job_id, { tailLines: 1 })).text,
      JSON.stringify(task("task_started")));
    assert.equal((await tailJobLog("missing-thread")).ok, false);
  });
});

describe("usage migration and durable artifacts", () => {
  it("counts only uncovered local resume tokens and prices the delta", async () => {
    const dir = await makeTmpDir();
    const ledgerPath = path.join(dir, "usage.jsonl");
    const codexHome = path.join(dir, ".codex");
    const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "04");
    await fsp.mkdir(rolloutDir, { recursive: true });

    const model = "gpt-6.2-sol";
    const now = new Date();
    const previous = new Date(now.getTime() - 2 * 86_400_000);
    const earliest = new Date(now.getTime() - 45 * 86_400_000);
    const initial = {
      input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 50,
      output_tokens: 200, reasoning_output_tokens: 80
    };
    const prior = {
      input_tokens: 1500, cached_input_tokens: 600, cache_write_input_tokens: 75,
      output_tokens: 300, reasoning_output_tokens: 120
    };
    const latest = {
      input_tokens: 1800, cached_input_tokens: 680, cache_write_input_tokens: 90,
      output_tokens: 360, reasoning_output_tokens: 144
    };
    const delta = {
      input_tokens: 300, cached_input_tokens: 80, cache_write_input_tokens: 15,
      output_tokens: 60, reasoning_output_tokens: 24
    };
    const event = (type, payload, timestamp = now.toISOString()) => ({ type, payload, timestamp });
    const tokenCount = (usage, at) => event("event_msg", {
      type: "token_count", info: { total_token_usage: usage }
    }, at.toISOString());

    for (const [thread, history, snapshots] of [
      ["resumed", [[earliest, initial], [previous, prior]], [[now, latest]]],
      ["bounded", [[earliest, initial]], [[previous, prior], [now, latest]]],
      ["covered", [[earliest, prior]], [[now, prior]]]
    ]) {
      for (const [index, [when, usage]] of history.entries()) {
        await appendUsageRecord({
          ...usage, ts: when.toISOString(), job_id: `codex-ledger-${thread}-${index}`,
          thread_id: thread, tool: "codex_run", model, pool: "chatgpt_subscription"
        }, ledgerPath);
      }
      const file = path.join(rolloutDir, `rollout-${thread}.jsonl`);
      const rows = [
        event("session_meta", { id: thread, timestamp: earliest.toISOString() }),
        event("turn_context", { model }),
        ...snapshots.map(([when, usage]) => tokenCount(usage, when)),
        event("event_msg", { type: "task_complete" })
      ];
      await fsp.writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
      await fsp.utimes(file, now, now);
    }

    const today = await summarizeUsage({ period: "today", ledgerPath, codexHome });
    assert.equal(today.total_calls, 2);
    assert.equal(today.pools.chatgpt_subscription.local_cli_calls, 2);
    assert.equal(today.pools.chatgpt_subscription.mcp_calls, 0);
    for (const key of Object.keys(delta)) assert.equal(today.totals[key], delta[key] * 2, key);
    const deltaCost = estimateTokenCostUsd({ ...delta, model });
    assert.equal(today.totals.subscription_api_equivalent_usd, deltaCost.estimated_usd * 2);
    assert.equal(today.totals.total_cache_savings_usd, deltaCost.cache_savings_usd * 2);

    const allTime = await summarizeUsage({ period: "all", ledgerPath, codexHome });
    assert.equal(allTime.total_calls, 6);
    assert.equal(allTime.pools.chatgpt_subscription.mcp_calls, 4);
    assert.equal(allTime.pools.chatgpt_subscription.local_cli_calls, 2);
    for (const key of Object.keys(latest)) assert.equal(allTime.totals[key], latest[key] * 2 + prior[key], key);
  });

  it("matches legacy rows and accounts for cumulative resume usage as deltas across backfills", async () => {
    const dir = await makeTmpDir();
    const jobsDir = path.join(dir, "jobs");
    const ledgerPath = path.join(dir, "usage.jsonl");
    const threadId = "wave2b-resumed-thread";
    const initial = {
      input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 5,
      output_tokens: 20, reasoning_output_tokens: 3
    };
    const firstResume = {
      input_tokens: 160, cached_input_tokens: 65, cache_write_input_tokens: 8,
      output_tokens: 35, reasoning_output_tokens: 9
    };
    const finalResume = {
      input_tokens: 200, cached_input_tokens: 80, cache_write_input_tokens: 10,
      output_tokens: 50, reasoning_output_tokens: 12
    };
    const meta = { model: "gpt-6.2-sol", service_tier: "default", status: "completed" };
    const firstRunAt = "2026-12-04T10:00:00.000Z";
    const firstResumeAt = "2026-12-04T10:05:00.000Z";
    const finalResumeAt = "2026-12-04T10:10:00.000Z";
    const pool = "chatgpt_subscription";
    await fsp.writeFile(ledgerPath, JSON.stringify({
      ...meta, ...initial, pool, tool: "codex_run", ts: firstRunAt
    }) + "\n");

    // The later resume can be logged while two older jobs still await migration.
    const loggedResume = {
      ...meta, ...finalResume, pool, tool: "codex_resume", ts: finalResumeAt,
      job_id: "codex-wave2b-logged-resume", thread_id: threadId
    };
    await appendUsageRecord(loggedResume, ledgerPath);
    for (const [suffix, subcommand, ts, usage] of [
      ["legacy-run", "exec", firstRunAt, initial],
      ["legacy-resume", "resume", firstResumeAt, firstResume],
      ["logged-resume", "resume", finalResumeAt, finalResume]
    ]) {
      saveJobRecord({
        ...meta, job_id: `codex-wave2b-${suffix}`, thread_id: threadId, subcommand,
        started_at: ts, finished_at: ts, auth_mode: "chatgpt-subscription", usage
      }, jobsDir);
    }

    assert.equal(await backfillUsageFromLegacyJobs({ ledgerPath }), 1);
    const migrated = await fsp.readFile(ledgerPath, "utf8");
    const rows = new Map(migrated.trimEnd().split("\n").map((line) => {
      const row = JSON.parse(line);
      return [row.job_id, row];
    }));
    assert.equal(rows.size, 3);
    const counters = Object.keys(initial);
    const firstDelta = Object.fromEntries(counters.map((key) => [key, firstResume[key] - initial[key]]));
    const finalDelta = Object.fromEntries(counters.map((key) => [key, finalResume[key] - firstResume[key]]));
    for (const [suffix, cumulative, delta] of [
      ["legacy-run", initial, initial],
      ["legacy-resume", firstResume, firstDelta],
      ["logged-resume", finalResume, finalDelta]
    ]) {
      const row = rows.get(`codex-wave2b-${suffix}`);
      assert.equal(row.thread_id, threadId);
      assert.deepEqual(row.cumulative_usage, cumulative);
      for (const key of counters) assert.equal(row[key], delta[key], `${suffix} ${key}`);
      assert.equal(row.estimated_usd, estimateTokenCostUsd({ ...meta, ...delta }).estimated_usd);
    }

    assert.equal(await backfillUsageFromLegacyJobs({ ledgerPath }), 0);
    await appendUsageRecord(loggedResume, ledgerPath);
    assert.equal(await fsp.readFile(ledgerPath, "utf8"), migrated);
    const summary = await summarizeUsage({ period: "all", ledgerPath });
    assert.equal(summary.total_calls, 3);
    assert.equal(summary.by_tool.codex_run, 1);
    assert.equal(summary.by_tool.codex_resume, 2);
    for (const key of counters) assert.equal(summary.totals[key], finalResume[key], key);
    assert.equal(summary.totals.total_tokens, finalResume.input_tokens + finalResume.output_tokens);
  });

  it("ignores damaged records and safely counts reserved keys in every reporting window", async () => {
    const ledgerPath = path.join(await makeTmpDir(), "usage.jsonl");
    const now = Date.now();
    const daysAgo = (days) => new Date(now - days * 86_400_000).toISOString();
    const api = "openai_platform_api";
    const rows = [
      null,
      {
        ts: daysAgo(0), pool: api, model: "__proto__", service_tier: "toString", tool: "__proto__",
        input_tokens: "invalid", cached_input_tokens: "Infinity", output_tokens: "12",
        images_generated: "NaN", estimated_usd: "bad", cache_savings_usd: "bad"
      },
      {
        ts: daysAgo(0), pool: api, model: "toString", service_tier: "__proto__", tool: "toString",
        input_tokens: "20", output_tokens: "invalid", images_generated: "2", estimated_usd: "0.25"
      },
      { input_tokens: 1_000 },
      { ts: "invalid date", input_tokens: 2_000 },
      { ts: daysAgo(3), input_tokens: 30 },
      { ts: daysAgo(20), input_tokens: 40 },
      { ts: daysAgo(40), input_tokens: 50 }
    ];
    await fsp.writeFile(ledgerPath, ["{not valid JSON", ...rows.map((row) => JSON.stringify(row))].join("\n"));

    for (const [period, calls, input] of [["today", 2, 20], ["7d", 3, 50], ["30d", 4, 90]]) {
      const summary = await summarizeUsage({ period, ledgerPath });
      assert.equal(summary.total_calls, calls, period);
      assert.equal(summary.totals.input_tokens, input, period);
      assert.equal(summary.totals.cached_input_tokens, 0, period);
      assert.equal(summary.totals.output_tokens, 12, period);
      assert.equal(summary.totals.total_tokens, input + 12, period);
      assert.equal(summary.totals.total_cache_savings_usd, 0, period);
      assert.equal(summary.totals.platform_api_usd, 0.25, period);
      assert.equal(summary.pools[api].images_generated, 2, period);
      for (const buckets of [summary.by_tool, summary.pools[api].by_model, summary.pools[api].by_tier]) {
        assert.equal(Object.getPrototypeOf(buckets), null);
        assert.equal(buckets.__proto__, 1);
        assert.equal(buckets.toString, 1);
      }
    }

    const allTime = await summarizeUsage({ period: "all", ledgerPath });
    assert.equal(allTime.total_calls, 7);
    assert.equal(allTime.totals.input_tokens, 3_140);
  });

  it("keeps .tmp schema files out of job listings and prunes old response artifacts", async (t) => {
    const jobId = "codex-wave2b-keep";
    const record = path.join(JOBS_DIR, `${jobId}.json`);
    const schema = path.join(JOBS_TMP_DIR, "schema-wave2b.json");
    const hiddenRecord = path.join(JOBS_TMP_DIR, "codex-wave2b-hidden.json");
    const oldOutput = path.join(JOBS_DIR, "resp_wave2b_old.output.md");
    const newOutput = path.join(JOBS_DIR, "resp_wave2b_new.output.md");
    const files = [record, schema, hiddenRecord, oldOutput, newOutput];
    t.after(() => Promise.all(files.map((file) => fsp.rm(file, { force: true }))));

    saveJobRecord({ job_id: jobId, status: "completed", started_at: new Date().toISOString() });
    await fsp.writeFile(schema, JSON.stringify({ type: "object" }));
    await fsp.writeFile(hiddenRecord, JSON.stringify({ job_id: "codex-wave2b-hidden", status: "completed" }));
    await fsp.writeFile(oldOutput, "old response");
    await fsp.writeFile(newOutput, "new response");
    const stale = new Date(Date.now() - 30 * 86_400_000);
    await fsp.utimes(schema, stale, stale);
    await fsp.utimes(oldOutput, stale, stale);

    assert.deepEqual((await listJobRecords(Infinity)).map((job) => job.job_id), [jobId]);
    assert.deepEqual(await pruneJobArtifacts({ retentionDays: 14, maxJobs: 10 }), {
      removed_jobs: 0, removed_files: 2
    });
    await assert.rejects(fsp.access(schema), { code: "ENOENT" });
    await assert.rejects(fsp.access(oldOutput), { code: "ENOENT" });
    assert.equal(await fsp.readFile(newOutput, "utf8"), "new response");
    assert.deepEqual((await listJobRecords(Infinity)).map((job) => job.job_id), [jobId]);
  });

  it("persists asset metadata to assets.json and updates entries without duplication", async (t) => {
    const dir = await makeTmpDir();
    t.after(() => fsp.rm(ASSETS_MANIFEST_PATH, { force: true }));

    const assetPath = path.join(dir, "fixture.png");
    const initial = await saveAssetManifestEntry({
      path: assetPath, mime: "image/png", operation: "generate"
    });
    assert.match(initial.asset_id, /^[a-f0-9]{24}$/);
    const second = await saveAssetManifestEntry({ asset_id: "wave2b-second", path: path.join(dir, "second.webp") });
    const updated = await saveAssetManifestEntry({ path: assetPath, bytes: 4321 });
    assert.equal(updated.asset_id, initial.asset_id);
    assert.equal(updated.created_at, initial.created_at);
    assert.equal(updated.mime, "image/png");
    assert.equal(updated.operation, "generate");
    assert.equal(updated.bytes, 4321);

    assert.deepEqual(await getAssetManifestEntry(initial.asset_id), updated);
    assert.equal(await getAssetManifestEntry("missing-asset"), null);
    assert.deepEqual(await listAssetManifest(1), [updated]);
    assert.deepEqual(await listAssetManifest(), [updated, second]);
    assert.deepEqual(JSON.parse(await fsp.readFile(ASSETS_MANIFEST_PATH, "utf8")), [updated, second]);
  });
});

async function createReviewRepo(files) {
  const repo = await makeTmpDir("openai-suite-git-");
  await runGit(repo, ["init", "-q"]);
  await runGit(repo, ["config", "user.email", "test@example.com"]);
  await runGit(repo, ["config", "user.name", "Test"]);
  await Promise.all(Object.entries(files).map(([file, body]) =>
    fsp.writeFile(path.join(repo, file), body)
  ));
  await runGit(repo, ["add", "--", ...Object.keys(files)]);
  await runGit(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

describe("git-context, diff review and secret exclusion", () => {
  it("detects each risk on added lines and ignores deleted lines, context, and file headers", () => {
    const cases = [
      ["auth/secrets", "authenticate(request);"],
      ["auth/secrets", "const authorization = checkAccess(request);"],
      ["payments/billing", "const invoice = calculateTotal(order);"],
      ["sql/migrations", "migration.apply();"],
      ["concurrency/locks", "const idempotency = makeRequestKey(request);"],
      ["dangerous-exec", 'spawnSync("echo", ["hello"]);'],
      ["dangerous-exec", "const options = { shell: true };"]
    ];
    const header = [
      "diff --git a/authenticate.js b/authenticate.js",
      "--- a/authenticate.js",
      "+++ b/authenticate.js",
      "@@ -1,2 +1,2 @@"
    ];
    for (const [label, line] of cases) {
      assert.deepEqual(
        detectDiffRiskSignals([...header, "-const previous = 1;", `+${line}`, " render();"].join("\n")),
        [label],
        line
      );
      assert.deepEqual(
        detectDiffRiskSignals([...header, `-${line}`, "+const next = 2;", ` ${line}`].join("\n")),
        [],
        line
      );
    }
    assert.throws(() => validateGitRef("--output=outside.txt", "base"), /cannot start with '-'/);
    assert.equal(validateGitRef("main", "base"), "main");
  });

  it("collects Unicode untracked files, skips .env secrets, and notes >20 overflow", async () => {
    const repo = await createReviewRepo({ "init.txt": "hello\n" });
    await fsp.writeFile(path.join(repo, "00_привет файл.txt"), "unicode content\n");
    await fsp.writeFile(path.join(repo, ".env"), "SUPER_SECRET_TOKEN=sk-secret-12345\n");
    for (let i = 1; i <= 21; i++) {
      await fsp.writeFile(path.join(repo, `file_${String(i).padStart(2, "0")}.txt`), `body ${i}\n`);
    }

    const ctx = await collectGitReviewContext(repo, {});
    assert.equal(ctx.ok, true, ctx.error);
    assert.equal(ctx.hasChanges, true);
    assert.ok(ctx.skippedSensitiveFiles.includes(".env"));
    assert.doesNotMatch(ctx.context, /SUPER_SECRET_TOKEN/);
    assert.match(ctx.context, /unicode content/);
    assert.match(ctx.context, /more untracked file\(s\) omitted/);

    const worktrees = await listGitWorktrees(repo);
    assert.equal(worktrees.length, 1);
  });

  it("omits a changed tracked .env and redacts inline secrets in the retained diff", async () => {
    const repo = await createReviewRepo({
      ".env": "PRIVATE_ENV_MARKER=previous\n",
      "settings.js": "const visible = 'original';\n"
    });
    const secrets = [
      "sk-proj-" + "a".repeat(24),
      "ghp_" + "b".repeat(24),
      "AKIA" + "C".repeat(16)
    ];
    await fsp.writeFile(path.join(repo, ".env"), "PRIVATE_ENV_MARKER=updated\n");
    await runGit(repo, ["add", "--", ".env"]);
    await fsp.writeFile(path.join(repo, "settings.js"), [
      "const visible = 'reviewable change';",
      ...secrets.map((secret, index) => `const value${index} = "${secret}";`),
      "const pem = `-----BEGIN PRIVATE KEY-----",
      "synthetic-private-key-body",
      "-----END PRIVATE KEY-----`;",
      ""
    ].join("\n"));

    const ctx = await collectGitReviewContext(repo);
    assert.equal(ctx.ok, true, ctx.error);
    assert.deepEqual(ctx.skippedSensitiveFiles, [".env"]);
    assert.doesNotMatch(ctx.context, /\.env|PRIVATE_ENV_MARKER/);
    assert.match(ctx.context, /^\+const visible = 'reviewable change';$/m);
    assert.match(ctx.context, /^\+const value0 = "\[REDACTED_SECRET\]";$/m);
    assert.match(ctx.context, /^\+const value1 = "\[REDACTED_SECRET\]";$/m);
    assert.match(ctx.context, /^\+const value2 = "\[REDACTED_SECRET\]";$/m);
    assert.match(ctx.context, /^\+\[REDACTED_SECRET\]\n\+\[REDACTED_SECRET\]\n\+\[REDACTED_SECRET\]$/m);
    for (const secret of secrets) assert.equal(ctx.context.includes(secret), false);
    assert.doesNotMatch(ctx.context, /PRIVATE KEY|synthetic-private-key-body/);
    assert.equal(ctx.redactedSecretsCount, 4);
  });

  it("reads selected unchanged files for static review", async () => {
    const repo = await createReviewRepo({
      "selected.txt": "selected static content\n",
      "other.txt": "original file\n"
    });
    await fsp.writeFile(path.join(repo, "other.txt"), "unrelated tracked change\n");

    const ctx = await collectGitReviewContext(repo, { scope: "files", files: ["selected.txt"] });
    assert.equal(ctx.ok, true, ctx.error);
    assert.equal(ctx.scope, "files");
    assert.equal(ctx.hasChanges, true);
    assert.match(ctx.context, /Files for static review/);
    assert.match(ctx.context, /selected static content/);
    assert.doesNotMatch(ctx.context, /unrelated tracked change|git diff/);
  });

  it("rejects a file symlink that points outside the repo", async (t) => {
    const repo = await createReviewRepo({ "selected.txt": "selected static content\n" });
    const outside = path.join(await makeTmpDir(), "outside.txt");
    await fsp.writeFile(outside, "outside secret sentinel\n");
    try {
      await fsp.symlink(outside, path.join(repo, "notes.txt"), "file");
    } catch (error) {
      if (process.platform !== "win32" || error.code !== "EPERM") throw error;
      t.skip("Windows runner lacks file symlink privileges");
      return;
    }

    const diff = await collectGitReviewContext(repo);
    assert.equal(diff.ok, true, diff.error);
    assert.deepEqual(diff.skippedSymlinks, ["notes.txt"]);
    assert.doesNotMatch(diff.context, /outside secret sentinel/);

    const denied = await collectGitReviewContext(repo, { scope: "files", files: ["notes.txt"] });
    assert.equal(denied.ok, false);
    assert.match(denied.error, /No reviewable files/);
    assert.deepEqual(denied.skippedSymlinks, ["notes.txt"]);
  });

  it("retains complete hunks when an oversized hunk is omitted from the diff", async () => {
    const lines = Array.from({ length: 28 }, (_, index) => `line ${index + 1}`);
    const repo = await createReviewRepo({ "large.txt": lines.join("\n") + "\n" });
    lines[0] = `OMITTED_START ${"x".repeat(81000)} migration OMITTED_END`;
    lines.splice(19, 1, "KEPT_START", "KEPT_END");
    await fsp.writeFile(path.join(repo, "large.txt"), lines.join("\n") + "\n");

    const ctx = await collectGitReviewContext(repo);
    assert.equal(ctx.ok, true, ctx.error);
    assert.equal(ctx.truncated, true);
    assert.deepEqual(ctx.omittedFiles, ["large.txt"]);
    assert.deepEqual(ctx.riskSignals, ["sql/migrations"]);
    assert.doesNotMatch(ctx.context, /OMITTED_START|OMITTED_END/);
    assert.equal(ctx.context.match(/^@@ /gm)?.length, 1);
    assert.match(ctx.context, /^-line 20\n\+KEPT_START\n\+KEPT_END\n line 21$/m);
  });
});

describe("review parsing, deduplication and two-pass merge", () => {
  it("parses fenced JSON, deduplicates findings across passes, and attributes threads", () => {
    const fenced = "```json\n" + JSON.stringify({
      verdict: "NEEDS_CHANGES",
      summary: "Found bug",
      findings: [
        { severity: "P1", file: "src/auth.js", line: 42, title: "Missing JWT signature check", detail: "Detailed bug", fix: "Verify HMAC" },
        { severity: "P2", file: "src/session.js", line: 8, title: "Missing expiry check", detail: "Stale session accepted", fix: "Validate the expiry" }
      ],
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
          verdict: "NEEDS_CHANGES",
          summary: "Found design issue",
          findings: [
            { severity: "P0", file: "src/auth.js", line: 43, title: "JWT signature check missing", detail: "dup", fix: "Verify" },
            { severity: "P1", file: "src/access.js", line: 7, title: "Duplicate authorization logic", detail: "Two copies", fix: "Share a helper" }
          ],
          next_steps: ["Add tests", "Refactor helper"]
        })
      },
      cwd: "/repo",
      effort: "high",
      serviceTier: "fast"
    });
    assert.equal(merged.isError, false);
    assert.match(merged.text, /Combined Tokens: input=900/);
    assert.match(merged.text, /429 Retries \(total\): 1/);
    assert.equal(merged.structuredContent.verdict, "NEEDS_CHANGES");
    assert.deepEqual(
      merged.structuredContent.findings.map(({ file, pass, thread_id }) => ({ file, pass, thread_id })),
      [
        { file: "src/auth.js", pass: "bugs+design", thread_id: "t2" },
        { file: "src/access.js", pass: "design", thread_id: "t2" },
        { file: "src/session.js", pass: "bugs", thread_id: "t1" }
      ]
    );
  });

  it("requires changes when either pass fails even if the successful pass approves", () => {
    const completed = {
      job_id: "complete",
      status: "completed",
      thread_id: "t1",
      final_message: JSON.stringify({
        verdict: "APPROVE",
        summary: "Looks good",
        findings: [],
        next_steps: []
      })
    };
    const failed = { job_id: "failed", status: "failed", errors: ["timeout"] };
    for (const [j1, j2, failedPass] of [
      [completed, failed, "design"],
      [failed, completed, "bugs"]
    ]) {
      const merged = mergeTwoPassReviews({ j1, j2, cwd: "/repo", effort: "high", serviceTier: "fast" });
      assert.equal(merged.isError, false);
      assert.equal(merged.structuredContent.partial, true);
      assert.equal(merged.structuredContent.verdict, "NEEDS_CHANGES");
      assert.deepEqual(merged.structuredContent.failed_passes, [failedPass]);
      assert.match(merged.text, /^## NEEDS_CHANGES$/m);
      assert.match(merged.text, /FAILED: timeout/);
    }
  });

  it("rejects invalid verdicts and treats invalid structured output as a failed pass", () => {
    for (const verdict of ["PASS", "toString", "__proto__"]) {
      assert.equal(parseStructuredReview(JSON.stringify({ verdict })), null);
    }

    const invalid = { status: "completed", final_message: JSON.stringify({ verdict: "PASS" }) };
    const merged = mergeTwoPassReviews({ j1: invalid, j2: invalid });
    assert.equal(merged.isError, true);
    assert.equal(merged.structuredContent.verdict, "BLOCK");
    assert.deepEqual(merged.structuredContent.failed_passes, ["bugs", "design"]);
    assert.match(merged.text, /Invalid structured review output/);
  });

  it("filters null and non-object findings before formatting and merging", () => {
    const finding = { severity: "P2", file: "src/main.js", line: 3, title: "Unused argument" };
    const raw = JSON.stringify({ verdict: "NEEDS_CHANGES", findings: [null, [], false, finding] });
    assert.deepEqual(parseStructuredReview(raw).findings, [finding]);
    assert.match(formatStructuredReview(raw), /Unused argument/);
    assert.equal(deduplicateFindings([null, finding]).length, 1);
  });
});

describe("codex-runner JSONL accumulation, retry preservation & abort cancellation", () => {
  it("accumulates multi-turn usage and preserves flags on 429 retry resume", async () => {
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
    const fakeSchema = path.join(await makeTmpDir(), "schema.json");
    await fsp.writeFile(fakeSchema, "{}");
    const retryArgs = buildResumeArgsForRetry({
      threadId: "thr-1",
      lastMessageFile: path.join(TEST_ROOT, "last.txt"),
      schemaFile: fakeSchema,
      meta: {
        rawModel: "gpt-6.2-sol",
        rawEffort: "high",
        rawServiceTier: "default",
        lightweight: true,
        ignore_user_config: true,
        sandbox: "workspace-write",
        approval_policy: "on-request",
        resumeCwd: TEST_ROOT,
        addDirs: [path.join(TEST_ROOT, "extra")]
      }
    });
    assert.ok(retryArgs.includes("--output-schema"));
    assert.ok(retryArgs.includes(fakeSchema));
    assert.ok(retryArgs.includes('sandbox_mode="workspace-write"'));
    assert.ok(retryArgs.some((a) => a.includes("writable_roots=")));
    assert.ok(retryArgs.includes("--ignore-user-config"));
    const resumeIndex = retryArgs.indexOf("resume");
    const cwdIndex = retryArgs.indexOf("-C");
    assert.ok(cwdIndex > retryArgs.indexOf("exec") && cwdIndex < resumeIndex);
    assert.equal(retryArgs[cwdIndex + 1], TEST_ROOT);
    const approvalIndex = retryArgs.indexOf('approval_policy="on-request"');
    assert.ok(approvalIndex > resumeIndex);
    assert.equal(retryArgs[approvalIndex - 1], "-c");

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
  });
});

describe("openai-api helpers", () => {
  it("validates image format mismatches and infers extensions against cwd", () => {
    const inferred = resolveImageFormatAndPaths("out/logo.webp", 2, undefined, TEST_ROOT);
    assert.equal(inferred.outputFormat, "webp");
    assert.deepEqual(inferred.paths, [
      path.join(TEST_ROOT, "out", "logo-1.webp"),
      path.join(TEST_ROOT, "out", "logo-2.webp")
    ]);

    assert.throws(
      () => resolveImageFormatAndPaths("out/logo.png", 1, "webp", TEST_ROOT),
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

  function mockOpenAi(t, respond) {
    const env = {
      OPENAI_API_KEY: "synthetic-openai-suite-test-key",
      OPENAI_BASE_URL: "https://openai-suite.test/v1"
    };
    for (const [name, value] of Object.entries(env)) {
      const previous = process.env[name];
      process.env[name] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      });
    }
    const requests = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      requests.push({
        url: String(url),
        method: init.method,
        body: typeof init.body === "string" ? JSON.parse(init.body) : init.body
      });
      return respond(init);
    });
    return requests;
  }

  it("preserves store: false with xhigh and max and rejects incompatible background mode", async (t) => {
    const requests = mockOpenAi(t, () => Response.json({
      id: "resp_no_store",
      status: "completed",
      output_text: "Privacy preserved."
    }));

    for (const reasoning_effort of ["xhigh", "max"]) {
      const result = await runOpenAIResponses({ input: "test", reasoning_effort, store: false });
      assert.equal(result.structuredContent?.ok, true, result.content[0].text);
      const request = requests.at(-1);
      assert.equal(request.body.store, false);
      assert.notEqual(request.body.background, true);
      assert.equal(request.body.reasoning.effort, reasoning_effort);
    }

    const invalid = await runOpenAIResponses({ input: "test", background: true, store: false });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /background: true requires store: true/);
    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.equal(request.method, "POST");
      assert.equal(request.url, "https://openai-suite.test/v1/responses");
    }
  });

  for (const [failure, respond, error] of [
    ["network failure", () => { throw new TypeError("mock fetch failed"); }, /mock fetch failed/],
    ["HTTP 503", () => new Response("mock unavailable", { status: 503 }), /HTTP 503.*mock unavailable/]
  ]) {
    it(`does not retry a paid POST after ${failure}`, async (t) => {
      const requests = mockOpenAi(t, respond);
      const result = await runOpenAIResponses({ input: "test" });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, error);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].method, "POST");
    });
  }

  it("does not retry a paid POST when its fetch deadline expires", async (t) => {
    const requests = mockOpenAi(t, ({ signal }) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Mock request did not time out")), 1000);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(signal.reason);
      }, { once: true });
    }));

    await assert.rejects(() => fetchWithRetry(
      "https://openai-suite.test/v1/responses",
      { method: "POST", body: '{"input":"test"}' },
      { timeoutMs: 20, maxAttempts: 2 }
    ), { name: "TimeoutError" });
    assert.equal(requests.length, 1);
  });

  it("reports failed and incomplete synchronous responses and rejects non-JSON HTTP 200", async (t) => {
    const failed = { code: "server_error", message: "mock failure" };
    const incomplete = { reason: "max_output_tokens" };
    const replies = [
      Response.json({ id: "resp_failed", status: "failed", error: failed }),
      Response.json({ id: "resp_incomplete", status: "incomplete", incomplete_details: incomplete }),
      new Response("<html>not a response</html>", { status: 200 })
    ];
    const requests = mockOpenAi(t, () => replies.shift());

    for (const [status, details] of [["failed", failed], ["incomplete", incomplete]]) {
      const result = await runOpenAIResponses({ input: "test", background: false, stream: false });
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.status, status);
      assert.deepEqual(result.structuredContent.error, details);
    }
    const malformed = await runOpenAIResponses({ input: "test" });
    assert.equal(malformed.isError, true);
    assert.match(malformed.content[0].text, /invalid JSON \(HTTP 200\)/);
    assert.equal(requests.length, 3);
  });

  it("assembles streamed text and reports progress across fragmented SSE frames", async (t) => {
    const frames = [
      { type: "response.created", response: { id: "resp_stream", status: "in_progress" } },
      { type: "response.output_text.delta", delta: "Hello, " },
      { type: "response.output_text.delta", delta: "🌍!" },
      { type: "response.completed", response: { id: "resp_stream", status: "completed" } }
    ];
    const bytes = Buffer.from(frames.map((frame) =>
      `event: ${frame.type}\r\ndata: ${JSON.stringify(frame)}\r\n\r\n`
    ).join(""));
    const firstCr = bytes.indexOf("\r");
    const unicode = bytes.indexOf("🌍");
    const chunks = [
      bytes.subarray(0, firstCr + 1),
      bytes.subarray(firstCr + 1, unicode + 1),
      bytes.subarray(unicode + 1)
    ];
    const requests = mockOpenAi(t, () => new Response(new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      }
    }), { headers: { "content-type": "text/event-stream; charset=utf-8" } }));
    const progress = [];

    const result = await runOpenAIResponses({ input: "test" }, {
      onProgress: (event) => progress.push(event)
    });
    assert.equal(result.structuredContent?.ok, true, result.content[0].text);
    assert.equal(result.structuredContent.response_id, "resp_stream");
    assert.equal(result.structuredContent.status, "completed");
    assert.equal(result.structuredContent.output_text, "Hello, 🌍!");
    assert.deepEqual([...new Set(progress.map(({ phase }) => phase))], ["created", "output_text", "completed"]);
    assert.ok(progress.every(({ response_id }) => response_id === "resp_stream"));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.stream, true);
  });

  it("retrieves, cancels, and compacts responses at their lifecycle endpoints", async (t) => {
    const responseId = "resp_example/part";
    const toolCall = { type: "function_call", name: "test", call_id: "call_1", arguments: "{}" };
    const compactedOutput = [{ type: "compaction", encrypted_content: "test-opaque-context" }];
    const replies = [
      { id: responseId, status: "completed", output_text: "Retrieved.", output: [toolCall] },
      { id: responseId, status: "cancelled" },
      { id: "resp_compact", output: compactedOutput, usage: { input_tokens: 200, output_tokens: 50 } }
    ];
    const requests = mockOpenAi(t, () => Response.json(replies.shift()));

    const retrieved = await getOpenAIResponse({ response_id: responseId });
    assert.equal(retrieved.structuredContent?.ok, true, retrieved.content[0].text);
    assert.equal(retrieved.structuredContent.response_id, responseId);
    assert.equal(retrieved.structuredContent.output_text, "Retrieved.");
    assert.deepEqual(retrieved.structuredContent.output, [toolCall]);

    const cancelled = await cancelOpenAIResponse({ response_id: responseId });
    assert.equal(cancelled.isError, undefined, cancelled.content[0].text);
    assert.equal(cancelled.structuredContent.response_id, responseId);
    assert.equal(cancelled.structuredContent.status, "cancelled");

    const compacted = await compactOpenAIResponse({
      model: "astra", input: "Keep context", previous_response_id: responseId
    });
    assert.equal(compacted.isError, undefined, compacted.content[0].text);
    assert.equal(compacted.structuredContent.id, "resp_compact");
    assert.deepEqual(compacted.structuredContent.output, compactedOutput);
    assert.deepEqual(requests, [
      { method: "GET", url: "https://openai-suite.test/v1/responses/resp_example%2Fpart", body: undefined },
      { method: "POST", url: "https://openai-suite.test/v1/responses/resp_example%2Fpart/cancel", body: undefined },
      {
        method: "POST",
        url: "https://openai-suite.test/v1/responses/compact",
        body: { model: "gpt-6.2-astra", input: "Keep context", previous_response_id: responseId }
      }
    ]);
  });

  it("keeps structured response JSON parseable while returning citations separately", async (t) => {
    const schema = {
      type: "object",
      properties: { answer: { type: "integer" } },
      required: ["answer"],
      additionalProperties: false
    };
    const citation = { title: "Test source", url: "https://example.test/answer" };
    const requests = mockOpenAi(t, () => Response.json({
      id: "resp_json",
      status: "completed",
      output: [{
        type: "message",
        content: [{
          type: "output_text",
          text: '{"answer":42}',
          annotations: [{ type: "url_citation", ...citation }]
        }]
      }]
    }));

    const result = await runOpenAIResponses({ input: "test", output_schema_json: JSON.stringify(schema) });
    assert.equal(result.structuredContent?.ok, true, result.content[0].text);
    assert.deepEqual(JSON.parse(result.structuredContent.output_text), { answer: 42 });
    assert.deepEqual(result.structuredContent.citations, [citation]);
    assert.doesNotMatch(result.content[0].text, /### Sources/);
    assert.deepEqual(requests[0].body.text.format, {
      type: "json_schema", name: "structured_response", strict: true, schema
    });
  });

  it("continues from compacted input items and appends local attachments as a user message", async (t) => {
    const history = [{ role: "user", content: [{ type: "input_text", text: "Keep context" }] }];
    const compactedOutput = [...history, { type: "compaction", encrypted_content: "test-opaque-context" }];
    const replies = [
      { id: "resp_compact", output: compactedOutput },
      { id: "resp_continue", status: "completed", output_text: "Continued." },
      { id: "resp_attachments", status: "completed", output_text: "Attachments received." }
    ];
    const requests = mockOpenAi(t, () => Response.json(replies.shift()));
    const cwd = await makeTmpDir("responses-attachments-");
    const image = Buffer.from([137, 80, 78, 71]);
    const file = Buffer.from("Attachment fixture");
    await Promise.all([
      fsp.writeFile(path.join(cwd, "image.png"), image),
      fsp.writeFile(path.join(cwd, "notes.txt"), file)
    ]);

    const server = createServer({ mode: "api" });
    const client = new Client({ name: "responses-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    t.after(async () => {
      await client.close();
      await server.close();
    });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const compacted = await client.callTool({ name: "openai_responses_compact", arguments: { input: history } });
    assert.equal(compacted.isError, undefined, compacted.content[0].text);
    const { output } = compacted.structuredContent;
    assert.deepEqual(output, compactedOutput);
    for (const attachments of [{}, { cwd, image_paths: ["image.png"], file_paths: ["notes.txt"] }]) {
      const continued = await client.callTool({
        name: "openai_responses", arguments: { input: output, ...attachments }
      });
      assert.equal(continued.structuredContent?.ok, true, continued.content[0].text);
    }

    assert.deepEqual(requests.map(({ body }) => body.input), [
      history,
      compactedOutput,
      [...compactedOutput, {
        role: "user",
        content: [
          { type: "input_image", image_url: `data:image/png;base64,${image.toString("base64")}` },
          { type: "input_file", filename: "notes.txt", file_data: `data:text/plain;base64,${file.toString("base64")}` }
        ]
      }]
    ]);
  });

  it("caps aggregate image previews at 512 KiB of base64 while saving every image", async (t) => {
    const cwd = await makeTmpDir();
    t.after(() => fsp.rm(cwd, { recursive: true, force: true }));
    const sizes = [192 * 1024, 192 * 1024, 3];
    const requests = mockOpenAi(t, () => Response.json({
      data: sizes.map((bytes) => ({ b64_json: Buffer.alloc(bytes, 1).toString("base64") }))
    }));

    const result = await handleOpenAiImageGenerate({
      cwd, output_path: "preview.png", prompt: "test", n: 3, return_preview: true
    });
    assert.equal(result.isError, false, result.content[0].text);
    const previews = result.content.filter(({ type }) => type === "image");
    assert.equal(previews.length, 2);
    assert.equal(previews.reduce((total, { data }) => total + data.length, 0), 512 * 1024);
    assert.equal(result.structuredContent.preview_omitted_reason, "exceeded_512kb_cap");
    const files = result.structuredContent.saved_files;
    assert.deepEqual(files.map(({ path: file }) => file), [1, 2, 3].map((n) => path.join(cwd, `preview-${n}.png`)));
    assert.deepEqual(
      await Promise.all(files.map(async ({ path: file }) => (await fsp.stat(file)).size)),
      sizes
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.n, 3);
  });

  it("validates speech length and extension before charging and accepts the boundary length", async (t) => {
    const cwd = await makeTmpDir();
    t.after(() => fsp.rm(cwd, { recursive: true, force: true }));
    const audio = Uint8Array.of(1, 2, 3);
    const requests = mockOpenAi(t, () => new Response(audio, {
      headers: { "content-type": "audio/wav" }
    }));

    for (const input of ["", "a".repeat(4097)]) {
      const result = await handleOpenAiAudioSpeech({ cwd, output_path: "speech.wav", input });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /between 1 and 4096 characters/);
    }
    for (const args of [
      { output_path: "speech.wav", response_format: "mp3" },
      { output_path: "speech.txt" }
    ]) {
      const result = await handleOpenAiAudioSpeech({ cwd, input: "test", ...args });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /Format mismatch/);
    }
    assert.equal(requests.length, 0);
    assert.deepEqual(await fsp.readdir(cwd), []);

    const result = await handleOpenAiAudioSpeech({ cwd, output_path: "speech.wav", input: "a".repeat(4096) });
    assert.equal(result.isError, undefined, result.content[0].text);
    assert.equal(result.structuredContent.output_path, path.join(cwd, "speech.wav"));
    assert.deepEqual(await fsp.readFile(result.structuredContent.output_path), Buffer.from(audio));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.response_format, "wav");
    assert.equal(requests[0].body.input.length, 4096);
  });
});

describe("PreToolUse safety guardrail hook", () => {
  const hookScript = "hooks/pre-tool-guard.mjs";
  const highRisk = [
    [{ sandbox: "danger-full-access" }, /danger-full-access/],
    [{ use_api_key: true }, /OPENAI_API_KEY/],
    [{ trust: true }, /config\.toml/]
  ];

  function lazyTool(server, name, args) {
    return {
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: server, ToolName: name, Arguments: args }
      }
    };
  }

  it("registers the hook for both split servers, the legacy bridge, and lazy calls", async () => {
    const config = JSON.parse(await fsp.readFile(path.join(PLUGIN_ROOT, "hooks.json"), "utf8"));
    const guard = config["openai-suite-safety-guard"];
    assert.equal(guard.enabled, true);
    const [registration] = guard.PreToolUse;
    const matcher = new RegExp(registration.matcher);
    for (const name of [
      "mcp_openai-suite_codex_codex_run",
      "mcp_openai-suite_api_openai_responses",
      "mcp_openai-suite_bridge_codex_run",
      "call_mcp_tool"
    ]) {
      assert.match(name, matcher);
    }
    assert.doesNotMatch("mcp_other_codex_run", matcher);
    assert.equal(registration.hooks[0].type, "command");
    assert.equal(registration.hooks[0].command, `node ./${hookScript}`);
  });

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
    assert.equal(risky.decision, "force_ask");
    assert.ok(risky.reason.includes("danger-full-access"));
    assert.ok(risky.reason.includes("ultrafast"));
    assert.ok(risky.reason.includes("OPENAI_API_KEY"));
    assert.ok(risky.reason.includes("config.toml"));
  });

  it("guards lazy calls through each suite server, including JSON-string Arguments", () => {
    const cases = [
      ["openai-suite_codex", "codex_fork", { thread_id: "fixture-thread", service_tier: "ultrafast" }, "ask"],
      ["openai-suite_api", "openai_responses", '{"service_tier":"ultrafast"}', "ask"],
      ["openai-suite_bridge", "codex_fork", '{"sandbox":"danger-full-access"}', "force_ask"]
    ];
    for (const [server, name, args, expected] of cases) {
      const decision = evaluateGuard(lazyTool(server, name, args));
      assert.equal(decision.decision, expected, `${server} ${name}`);
      assert.match(decision.reason, expected === "ask" ? /ultrafast/ : /danger-full-access/);
    }
    assert.equal(evaluateGuard(lazyTool("openai-suite_api", "openai_responses", "{")).decision, "force_ask");
    assert.deepEqual(evaluateGuard(lazyTool("other_api", "openai_responses", cases[1][2])), { decision: "allow" });
  });

  it("fails closed when the hook receives malformed JSON on stdin", async () => {
    const { stdout, stderr } = await runNodeEntry(hookScript, { input: '{"toolCall":' });
    const decision = JSON.parse(stdout);
    assert.equal(decision.decision, "force_ask");
    assert.match(decision.reason, /malformed hook payload JSON/);
    assert.equal(stderr, "");
  });

  for (const [label, envOverrides, config] of [
    ["OPENAI_SUITE_ALLOW_ULTRAFAST=1", { OPENAI_SUITE_ALLOW_ULTRAFAST: "1" }],
    ["OPENAI_SUITE_GUARD_ALLOW=ultrafast", { OPENAI_SUITE_GUARD_ALLOW: "ultrafast" }],
    ["guardrails.json", {}, { allow_ultrafast: true }]
  ]) {
    it(`allows ultrafast through ${label} while still requiring confirmation for high-risk overrides`, async () => {
      const dataDir = await makeTmpDir("guardrails-");
      if (config) await fsp.writeFile(path.join(dataDir, "guardrails.json"), JSON.stringify(config));
      const env = { ...process.env, PLUGIN_DATA: dataDir, ...envOverrides };
      const check = async (server, name, args) => {
        const input = JSON.stringify(lazyTool(server, name, JSON.stringify({ service_tier: "ultrafast", ...args })));
        const { stdout } = await runNodeEntry(hookScript, { env, input });
        return JSON.parse(stdout);
      };

      assert.deepEqual(await check("openai-suite_api", "openai_responses", {}), { decision: "allow" });
      assert.deepEqual(await check("openai-suite_codex", "codex_fork", {}), { decision: "allow" });
      for (const [args, reason] of highRisk) {
        const decision = await check("openai-suite_codex", "codex_run", args);
        assert.equal(decision.decision, "force_ask");
        assert.match(decision.reason, reason);
        assert.doesNotMatch(decision.reason, /ultrafast/);
      }
    });
  }
});

describe("MCP Server end-to-end protocol & UI resource verification", () => {
  async function connectStdio(t, entry, env) {
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const transport = new StdioClientTransport({
      ...nodeEntrypoint(path.join("scripts", entry)),
      cwd: PLUGIN_ROOT,
      env: {
        PLUGIN_DATA: env?.PLUGIN_DATA ?? await makeTmpDir("server-data-"),
        CODEX_HOME: TEST_CODEX_HOME,
        CODEX_BIN,
        ...env
      },
      stderr: "pipe"
    });
    let stderr = "";
    transport.stderr.on("data", (chunk) => { stderr += chunk; });
    t.after(async () => {
      await client.close();
      assert.equal(stderr, "");
    });
    await client.connect(transport, { timeout: 10000 });
    return client;
  }

  async function seedGallery(dataDir) {
    const asset = {
      asset_id: "gallery-fixture",
      path: path.join(dataDir, "edited.png"),
      source_image_path: path.join(dataDir, "source.png"),
      prompt: "Fixture prompt from a different project",
      operation: "edit"
    };
    await Promise.all([
      fsp.writeFile(path.join(dataDir, path.basename(ASSETS_MANIFEST_PATH)), JSON.stringify([asset])),
      fsp.writeFile(asset.path, "edited image fixture"),
      fsp.writeFile(asset.source_image_path, "original image fixture")
    ]);
    return asset;
  }

  it("keeps image prompts and source paths in app-only dashboard results", async (t) => {
    const dataDir = await makeTmpDir("status-privacy-");
    const asset = await seedGallery(dataDir);
    const client = await connectStdio(t, "mcp-codex-server.mjs", { PLUGIN_DATA: dataDir });
    for (const name of ["codex_status", "openai_suite_dashboard"]) {
      const result = await client.callTool({ name, arguments: {} });
      assert.equal(result.isError, undefined);
      assert.equal(Object.hasOwn(result.structuredContent, "recent_assets"), false, name);
      const serialized = JSON.stringify(result);
      assert.equal(serialized.includes(asset.prompt), false, name);
      assert.equal(serialized.includes(JSON.stringify(asset.source_image_path)), false, name);
    }

    const dashboard = await client.callTool({ name: "app_refresh_dashboard", arguments: {} });
    assert.equal(dashboard.isError, undefined);
    assert.deepEqual(dashboard.structuredContent.recent_assets, [asset]);
  });

  async function runCodexFixture(client, name, args) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0]?.text);
    const { output_file, auth_mode } = result.structuredContent;
    return { ...JSON.parse(await fsp.readFile(output_file, "utf8")), auth_mode };
  }

  it("strips inherited API key variables when Codex has no API billing opt-in", async (t) => {
    const client = await connectStdio(t, "mcp-codex-server.mjs", {
      OPENAI_API_KEY: "fixture-openai-key",
      OPENAI_SUITE_API_KEY: "fixture-setup-key",
      CODEX_API_KEY: "fixture-codex-key"
    });
    for (const options of [{ use_api_key: false }, {}]) {
      const launch = await runCodexFixture(client, "codex_run", { prompt: "Check auth", ...options });
      assert.equal(launch.hasOpenAiApiKey, false);
      assert.equal(launch.hasOpenAiSuiteApiKey, false);
      assert.equal(launch.hasCodexApiKey, false);
      assert.equal(launch.auth_mode, "chatgpt-subscription");
    }
  });

  it("passes approval policies as exec config overrides for run, resume, fork and review", async (t) => {
    const client = await connectStdio(t, "mcp-codex-server.mjs");
    const repo = await makeTmpDir("approval-review-");
    await runGit(repo, ["init", "-q"]);
    await fsp.writeFile(path.join(repo, "example.js"), "export const example = 1;\n");
    const launchParams = { prompt: "Check approval policy", approval_policy: "on-request" };
    for (const [name, params, action, policy] of [
      ["codex_run", launchParams, "exec", "on-request"],
      ["codex_resume", { ...launchParams, thread_id: "fixture-thread" }, "resume", "on-request"],
      ["codex_fork", { ...launchParams, thread_id: "fixture-thread" }, "fork", "on-request"],
      ["codex_review", { cwd: repo, scope: "files", files: ["example.js"], structured: false }, "exec", "never"]
    ]) {
      const { args } = await runCodexFixture(client, name, params);
      const actionIndex = args.indexOf(action);
      const approvalIndex = args.indexOf(`approval_policy="${policy}"`);
      assert.ok(actionIndex >= 0 && approvalIndex > actionIndex && approvalIndex < args.indexOf("--"), name);
      assert.equal(args[approvalIndex - 1], "-c", name);
      assert.equal(args.includes("-a"), false, name);
    }
  });

  it("passes an explicit resume checkout to the parent exec command before resume", async (t) => {
    const client = await connectStdio(t, "mcp-codex-server.mjs");
    const cwd = await fsp.realpath(await makeTmpDir("resume-checkout-"));
    for (const selector of [{ thread_id: "fixture-thread" }, { last: true }]) {
      const launch = await runCodexFixture(client, "codex_resume", { prompt: "Continue", cwd, ...selector });
      const args = launch.args;
      const [execIndex, cwdIndex, resumeIndex] = ["exec", "-C", "resume"].map((arg) => args.indexOf(arg));
      assert.ok(execIndex >= 0 && cwdIndex > execIndex && cwdIndex < resumeIndex);
      assert.equal(args[cwdIndex + 1], cwd);
      assert.equal(launch.cwd, cwd);
    }
    const implicit = await runCodexFixture(client, "codex_resume", { prompt: "Continue", last: true });
    assert.equal(implicit.args.includes("-C"), false);
  });

  it("starts the Codex entrypoint with dashboard tools, compact status and launch validation", async (t) => {
    const dataDir = await makeTmpDir("codex-server-");
    const jobsDir = path.join(dataDir, "jobs");
    const jobCount = 8;
    for (let i = 0; i < jobCount; i++) {
      saveJobRecord({
        job_id: `codex-status-${i}`,
        thread_id: `fixture-thread-${i}`,
        status: "completed",
        subcommand: "exec",
        model: "gpt-6.2-sol",
        started_at: new Date(Date.now() - i * 1000).toISOString(),
        usage: { input_tokens: 100, cached_input_tokens: 30, output_tokens: 20 },
        final_message: "Long fixture output. ".repeat(600)
      }, jobsDir);
    }

    const client = await connectStdio(t, "mcp-codex-server.mjs", { PLUGIN_DATA: dataDir });
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    for (const name of [
      "codex_run", "codex_resume", "codex_fork", "codex_review", "codex_status", "codex_job_status",
      "openai_suite_dashboard", "openai_usage", "app_refresh_dashboard", "app_tail_job_log", "app_get_image_asset"
    ]) {
      assert.ok(byName.has(name), `Missing Codex server tool: ${name}`);
    }
    assert.deepEqual(tools.filter(({ name }) => /^openai_(responses|image_|audio_|list_models)/.test(name)), []);
    assert.equal("worktree" in byName.get("codex_resume").inputSchema.properties, false);

    const status = await client.callTool({ name: "codex_status", arguments: { period: "all" } });
    assert.equal(status.isError, undefined);
    const [summary] = status.content;
    assert.equal(summary.type, "text");
    assert.ok(summary.text.length < 2000, `Status uses ${summary.text.length} characters`);
    assert.match(summary.text, /Codex: codex-fixture 0\.174\.0/);
    assert.ok(summary.text.includes(`Usage (all): ${jobCount} calls, ${jobCount * 120} tokens`));
    const state = status.structuredContent;
    assert.equal(state.codex_installed, true);
    assert.equal(state.codex_authenticated, true);
    assert.equal(state.codex_binary, CODEX_BIN);
    assert.equal(state.plugin_data_dir, dataDir);
    assert.equal(state.openai_api_key_configured, false);
    assert.equal(state.usage_summary.total_calls, jobCount);
    assert.equal(state.usage_summary.totals.total_tokens, jobCount * 120);
    assert.equal(state.recent_jobs.length, jobCount);
    assert.equal(state.recent_jobs[0].job_id, "codex-status-0");
    assert.equal(state.recent_jobs[0].status, "completed");

    for (const [name, args, error] of [
      ["codex_resume", { thread_id: "--last" }, /Invalid Codex thread_id/],
      ["codex_fork", { thread_id: "--last" }, /Invalid Codex thread_id/],
      ["codex_run", { worktree: true, ephemeral: true }, /worktree cannot be combined with ephemeral/],
      ["codex_fork", { thread_id: "fixture-thread", worktree: true, ephemeral: true }, /worktree cannot be combined with ephemeral/],
      ["codex_resume", { thread_id: "fixture-thread", worktree: true }, /Unrecognized key.*worktree/]
    ]) {
      const result = await client.callTool({ name, arguments: { prompt: "test", ...args } });
      assert.equal(result.isError, true, name);
      assert.match(result.content[0].text, error);
    }
    assert.equal((await fsp.readdir(jobsDir)).filter((name) => name.endsWith(".json")).length, jobCount);
  });

  it("serves the dashboard and gallery from the API entrypoint with app-only read tools", async (t) => {
    const dataDir = await makeTmpDir("api-gallery-");
    const asset = await seedGallery(dataDir);
    const client = await connectStdio(t, "mcp-api-server.mjs", { PLUGIN_DATA: dataDir });
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const modelTools = tools.filter((tool) => !tool._meta?.ui?.visibility ||
      tool._meta.ui.visibility.includes("model"));
    assert.deepEqual(new Set(modelTools.map(({ name }) => name)), new Set([
      "openai_responses", "openai_responses_get", "openai_responses_cancel", "openai_responses_compact",
      "openai_image_generate", "openai_image_edit", "openai_audio_transcribe", "openai_audio_speech",
      "openai_list_models", "openai_usage"
    ]));
    for (const name of ["app_refresh_dashboard", "app_get_image_asset", "app_get_job_detail", "app_tail_job_log"]) {
      const tool = byName.get(name);
      assert.deepEqual(tool?._meta?.ui?.visibility, ["app"], name);
      assert.equal(tool.annotations?.readOnlyHint, true, name);
    }
    assert.equal(byName.has("app_cancel_job"), false);
    assert.equal(byName.has("app_prune_jobs"), false);
    for (const name of ["openai_image_generate", "openai_image_edit"]) {
      assert.equal(byName.get(name)._meta?.ui?.resourceUri, UI_APP_URI);
    }
    const ui = await client.readResource({ uri: UI_APP_URI });
    assert.equal(ui.contents[0].mimeType, UI_MIME_TYPE);

    const dashboard = await client.callTool({ name: "app_refresh_dashboard", arguments: { period: "all" } });
    assert.equal(dashboard.isError, undefined);
    assert.equal(dashboard.structuredContent.view, "dashboard");
    assert.equal(dashboard.structuredContent.can_manage_jobs, false);
    assert.ok(Array.isArray(dashboard.structuredContent.recent_jobs));
    assert.deepEqual(dashboard.structuredContent.recent_assets, [asset]);
    for (const [source, expected] of [[false, asset.path], [true, asset.source_image_path]]) {
      const preview = await client.callTool({
        name: "app_get_image_asset", arguments: { asset_id: asset.asset_id, source }
      });
      assert.equal(preview.isError, undefined);
      assert.equal(preview.structuredContent.path, expected);
      assert.equal(preview.structuredContent.data_url,
        `data:image/png;base64,${(await fsp.readFile(expected)).toString("base64")}`);
    }
  });

  it("keeps image previews usable when an older host lacks the dashboard refresh tool", async () => {
    const [{ runInNewContext }, { transform }, source] = await Promise.all([
      import("node:vm"),
      import("esbuild"),
      fsp.readFile(path.join(PLUGIN_ROOT, "ui", "src", "app.js"), "utf8")
    ]);
    const { code } = await transform(source, { format: "cjs" });
    const image = {
      view: "image_preview",
      saved_files: [{ path: path.join(TEST_ROOT, "preview-fixture.png"), asset_id: "preview-fixture" }]
    };
    const missingTool = "Tool app_refresh_dashboard not found";
    for (const [initial, missingResponse] of [
      [image, async () => { throw Object.assign(new Error(`MCP error -32602: ${missingTool}`), { code: -32602 }); }],
      [{ view: "dashboard", recent_jobs: [] },
        async () => ({ isError: true, content: [{ type: "text", text: missingTool }] })]
    ]) {
      const nodes = new Map();
      const handlers = new Map();
      const calls = [];
      const element = { addEventListener() {}, contains: () => false, querySelectorAll: () => [] };
      const root = {
        ...element,
        addEventListener: (name, handler) => handlers.set(name, handler),
        querySelector(selector) {
          if (!nodes.has(selector)) nodes.set(selector, {
            ...element,
            querySelectorAll(query) {
              return query === "[data-asset-key]" && this.innerHTML?.includes('data-asset-key="asset:preview-fixture"')
                ? [{ dataset: { assetKey: "asset:preview-fixture" } }] : [];
            }
          });
          return nodes.get(selector);
        }
      };
      let bridge;
      class TestApp {
        constructor() { bridge = this; }
        async connect() {}
        getHostCapabilities() { return { serverTools: {} }; }
        getHostContext() { return { toolInfo: { tool: { name: "openai_image_generate" } } }; }
        async callServerTool({ name }) {
          calls.push(name);
          if (name === "app_get_image_asset") {
            return { structuredContent: { data_url: "data:image/png;base64,ZWQ=" } };
          }
          return missingResponse();
        }
      }

      runInNewContext(code, {
        require: (name) => name === "@modelcontextprotocol/ext-apps" ? { App: TestApp } : {},
        document: { ...element, getElementById: () => root },
        window: element,
        HTMLInputElement: class {},
        AbortController,
        clearTimeout,
        setTimeout
      });
      await new Promise(setImmediate);
      bridge.ontoolresult({ structuredContent: initial });
      await new Promise(setImmediate);
      assert.equal(calls.filter((name) => name === "app_refresh_dashboard").length, 1);

      bridge.ontoolresult({ structuredContent: image });
      await new Promise(setImmediate);
      const imagePanel = nodes.get("#panel-image_preview");
      assert.match(imagePanel.innerHTML, /<img data-image-key="asset:preview-fixture" alt="preview-fixture\.png">/);
      assert.doesNotMatch(imagePanel.innerHTML, /Gallery unavailable|app_refresh_dashboard/);

      handlers.get("click")({
        target: { closest: () => ({ dataset: { action: "switch-view", view: "dashboard" } }) }
      });
      await new Promise(setImmediate);
      const dashboardPanel = nodes.get("#panel-dashboard");
      assert.doesNotMatch(dashboardPanel.innerHTML, /Refresh failed|app_refresh_dashboard/);
      assert.doesNotMatch(dashboardPanel.innerHTML, /data-action="refresh"/);
      assert.equal(calls.filter((name) => name === "app_refresh_dashboard").length, 1);
    }
  });

  it("starts API-only mode with zero tools when OPENAI_SUITE_DISABLE_API=1", async (t) => {
    const client = await connectStdio(t, "mcp-api-server.mjs", { OPENAI_SUITE_DISABLE_API: "1" });
    assert.deepEqual((await client.listTools()).tools, []);
  });

  it("starts the combined entrypoint by default and exits cleanly on stdin EOF", async (t) => {
    const client = await connectStdio(t, "mcp-server.mjs");
    const names = new Set((await client.listTools()).tools.map(({ name }) => name));
    for (const name of ["codex_status", "codex_run", "openai_responses", "openai_suite_dashboard"]) {
      assert.ok(names.has(name), `Missing combined server tool: ${name}`);
    }

    const env = { ...process.env, PLUGIN_DATA: await makeTmpDir("eof-server-") };
    const { stdout, stderr } = await runNodeEntry("scripts/mcp-server.mjs", { env });
    assert.equal(stdout, "");
    assert.equal(stderr, "");
  });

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
      const [uiContent] = readUi.contents;
      assert.equal(uiContent.mimeType, UI_MIME_TYPE);
      assert.equal(uiContent.text, await fsp.readFile(path.join(PLUGIN_ROOT, "ui", "dist", "app.html"), "utf8"));
      assert.match(uiContent.text, /<!doctype html>/);
      assert.match(uiContent.text, /OpenAI &amp; Codex Suite/);
      assert.match(uiContent.text, /role="tablist"/);
      assert.match(uiContent.text, /Est\. API-equivalent/);
      assert.match(uiContent.text, /app_tail_job_log/);
      assert.match(uiContent.text, /Include local CLI sessions/);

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
