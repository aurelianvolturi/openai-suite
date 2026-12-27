import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";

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
  fsp.mkdir(TEST_PLUGIN_DATA, { mode: 0o700 }),
  fsp.mkdir(TEST_CODEX_HOME),
  fsp.mkdir(path.join(TEST_ROOT, "git-template")),
  fsp.writeFile(CODEX_FIXTURE, `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args.length === 0) {
  writeSync(1, JSON.stringify({ type: "thread.started", thread_id: "mock-thr-abort" }) + "\\n");
  setTimeout(() => process.exit(0), 15000);
} else if (args.join(" ") === "--version") {
  writeSync(1, "codex-fixture 0.174.0\\n");
} else if (args.join(" ") === "login status") {
  writeSync(1, "Logged in with test subscription\\n");
} else if (args.join(" ") === "doctor --json" && process.env.FIXTURE_DOCTOR) {
  const { stdout, exitCode } = JSON.parse(readFileSync(process.env.FIXTURE_DOCTOR, "utf8"));
  writeSync(1, stdout);
  process.exitCode = exitCode;
} else if (args.includes("exec")) {
  let prompt;
  if (args.at(-1) === "-") {
    try { prompt = readFileSync(0, "utf8"); } catch {}
  }
  if (process.env.FIXTURE_TURN_GATE) {
    writeSync(1, JSON.stringify({ type: "thread.started", thread_id: "live-mcp-thread" }) + "\\n");
    writeSync(1, JSON.stringify({ type: "turn.completed", usage: {
      input_tokens: 300, cached_input_tokens: 100, output_tokens: 60, reasoning_output_tokens: 40
    } }) + "\\n");
    const deadline = Date.now() + 10000;
    const earliest = Date.now() + Number(process.env.FIXTURE_TURN_MIN_MS || 0);
    while ((!existsSync(process.env.FIXTURE_TURN_GATE) || Date.now() < earliest) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  if (process.env.FIXTURE_THREAD_MODEL) {
    const original = args[args.indexOf("--") + 1];
    const thread = args.includes("fork") ? original + "-fork" : original === "-" ? "fresh-thread" : original;
    const model = args.includes("-m") ? args[args.indexOf("-m") + 1] : process.env.FIXTURE_THREAD_MODEL;
    if (!args.includes("--ephemeral")) {
      writeFileSync(path.join(process.env.FIXTURE_ROLLOUT_DIR, "rollout-" + thread + ".jsonl"), [
        { type: "session_meta", payload: { id: thread } },
        { type: "turn_context", payload: { model } }
      ].map(row => JSON.stringify(row)).join("\\n"));
    }
    writeSync(1, JSON.stringify({ type: "thread.started", thread_id: thread }) + "\\n");
    writeSync(1, JSON.stringify({ type: "turn.completed", usage: { input_tokens: 41, output_tokens: 7 } }) + "\\n");
  }
  const text = process.env.FIXTURE_REVIEW_OUTPUT ? readFileSync(process.env.FIXTURE_REVIEW_OUTPUT, "utf8") : JSON.stringify({
    args,
    cwd: process.cwd(),
    hasOpenAiApiKey: Boolean(process.env.OPENAI_API_KEY),
    hasOpenAiSuiteApiKey: Boolean(process.env.OPENAI_SUITE_API_KEY),
    hasCodexApiKey: Boolean(process.env.CODEX_API_KEY)
  });
  if (process.env.FIXTURE_TELEMETRY_ERROR) {
    writeSync(1, JSON.stringify({ type: "turn.failed",
      error: { message: process.env.FIXTURE_TELEMETRY_ERROR + " " + prompt } }) + "\\n");
    writeSync(2, "Write failed: read-only filesystem. Private stderr detail. " + prompt + "\\n");
    process.exitCode = 17;
  }
  if (process.env.FIXTURE_TIMEOUT_MODEL && args.includes(process.env.FIXTURE_TIMEOUT_MODEL)) {
    await new Promise(resolve => setTimeout(resolve, 60000));
  }
  writeSync(1, JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }) + "\\n");
} else if (args[0] === "queue") {
  writeSync(1, "Queued for fixture thread.\\n");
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
  EFFORT_ENUM,
  isSensitiveRelativePath,
  jobSpeedTier,
  jobThroughput,
  PLUGIN_DATA_DIR,
  ASSETS_MANIFEST_PATH,
  EVENTS_LOG_PATH,
  REVIEWS_MANIFEST_PATH,
  JOBS_DIR,
  JOBS_TMP_DIR,
  PRICING_CONFIG_PATH,
  SESSIONS_INDEX_PATH,
  UI_APP_URI,
  UI_MIME_TYPE
} = await import("../scripts/lib/constants.mjs");
const {
  buildConfigArgs,
  ensureApiCodexEnv,
  getCodexModelCapabilities,
  getLocalOpenAiApiKeyInfo,
  getOpenAiApiKey,
  getOpenAiApiKeyStatus,
  loadGuardrailsConfig,
  normalizeApiModel,
  parseConfiguredMcpServerNames,
  readCodexConfigSummary,
  redactApiSecrets,
  resolvePathFrom,
  runQuickCommand,
  validateCodexModelOptions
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
  describeMcpJob,
  describeMcpJobDetail,
  getAssetManifestEntry,
  incrementalJobUsage,
  isValidJobId,
  listAssetManifest,
  listJobRecords,
  listReviewManifest,
  listUnifiedCodexJobs,
  pruneJobArtifacts,
  readJobRecord,
  readResumeBaselines,
  reconcileStaleJobs,
  saveAssetManifestEntry,
  saveJobRecord,
  saveReviewManifestEntry,
  summarizeUsage,
  tailJobLog
} = await import("../scripts/lib/jobs-store.mjs");
const { estimateTokenCostUsd, formatUsd } = await import("../scripts/lib/pricing.mjs");
const {
  clearSessionsMemoryCache,
  HAS_ZSTD,
  listLocalCodexSessions,
  parseJobLogEntries,
  readLogTailWindow
} = await import("../scripts/lib/codex-sessions.mjs");
const { buildFriendlyDoctorReport, openLocalFileInOs, sameLocalPath } = await import("../scripts/lib/ui-app.mjs");
const {
  cancelOpenAIResponse,
  compactOpenAIResponse,
  encodePcm16ToWav,
  extractResponsesOutput,
  fetchWithRetry,
  getModelLifecycleInfo,
  getOpenAIResponse,
  handleOpenAiAudioSpeech,
  handleOpenAiAudioTranscribe,
  handleOpenAiImageEdit,
  handleOpenAiImageGenerate,
  handleOpenAiListModels,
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
const {
  DEFAULT_MAX_EVENTS_BYTES,
  TELEMETRY_SCHEMA_VERSION,
  detectTelemetrySignals,
  extractRequestMeta,
  isTelemetryDisabled,
  readTelemetryEvents,
  recordTelemetryEvent,
  redactTelemetryText,
  resolveEventsLogPath,
  summarizeTelemetryEvents
} = await import("../scripts/lib/telemetry.mjs");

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

describe("telemetry journal", () => {
  it("extracts the original key names, safe controls, and counts", () => {
    const raw = {
      prompt: "private task", input: "private input", instructions: "private instructions", message: "private message",
      focus: "private focus", output_schema_json: "private schema", api_key: "sk-private-credential",
      model: "sol", cwd: "two  spaces", timeout_sec: 60, search: false, store: false, language: { secret: true },
      files: ["private.md"], image_paths: ["private.png", "private.jpg"], add_dirs: [], file_paths: ["private.json"],
      unrelated: "private extra", worktree: undefined
    };
    const meta = extractRequestMeta("codex_run", raw);
    assert.deepEqual(
      meta.explicit_keys,
      Object.keys(raw).filter(key => !["worktree", "api_key", "unrelated"].includes(key)).sort()
    );
    assert.equal(meta.unknown_keys_count, 2);
    assert.deepEqual(meta.params, {
      cwd: raw.cwd, model: "sol", timeout_sec: 60, search: false, store: false,
      prompt_chars: raw.prompt.length, files_count: 4
    });
    assert.doesNotMatch(JSON.stringify(meta), /private|credential|secret|unrelated|api_key/);
    const input = [{ role: "user", content: "confidential input array" }];
    assert.deepEqual(extractRequestMeta("openai_responses", { input, file_paths: [] }), {
      explicit_keys: ["file_paths", "input"], params: { prompt_chars: JSON.stringify(input).length, files_count: 0 }
    });
    assert.equal(extractRequestMeta("openai_responses", { input: "plain input" }).params.prompt_chars, 11);
    assert.deepEqual(extractRequestMeta("codex_run", {
      model: "Bearer token-hidden", service_tier: "a private tier", sandbox: "a private mode",
      pass2_model: "gpt-6.2-sol", truncation: "disabled", cwd: "invalid\0dir", toolSummary: "private summary",
      ["a".repeat(41)]: true, ["private free form text"]: 0, "sk-key-not-for-logging": true, ghp_secretKeyName: true
    }), {
      explicit_keys: ["cwd", "model", "pass2_model", "sandbox", "service_tier", "toolSummary", "truncation"],
      unknown_keys_count: 4,
      params: { model: "<invalid>", service_tier: "<invalid>", sandbox: "<invalid>", pass2_model: "gpt-6.2-sol",
        truncation: "disabled" }
    });
    assert.equal(extractRequestMeta("codex_run", { model: "sk-key-not-for-logging" }).params.model, "[REDACTED]");
    assert.equal(extractRequestMeta("codex_run", { cwd: "a".repeat(5000) }).params.cwd.length, 4096);
    assert.deepEqual(extractRequestMeta("codex_run"), { explicit_keys: [], params: {} });
  });

  it("redacts credentials, bounds diagnostics, and filters and summarizes valid records", async () => {
    const pluginDataDir = path.join(await makeTmpDir("telemetry-"), "private");
    const eventsPath = resolveEventsLogPath(pluginDataDir);
    assert.equal(resolveEventsLogPath(), EVENTS_LOG_PATH);
    assert.equal(DEFAULT_MAX_EVENTS_BYTES, 512 * 1024);
    const error = "sk-private-key\n Bearer bearer-secret\n OPENAI_API_KEY='env password'\n " +
      "Authorization: Basic header-secret\n-----BEGIN OPENSSH PRIVATE KEY-----\npem-secret\n-----END OPENSSH PRIVATE KEY-----";
    assert.doesNotMatch(redactTelemetryText(error), /private-key|bearer-secret|env password|header-secret|pem-secret|\n/);
    assert.equal(redactTelemetryText("  many  spaces  ", 8), "many spa");

    const first = recordTelemetryEvent({
      ts: "2026-10-12T10:00:00Z", source: "mcp_codex", event: "tool_call", tool: "codex_run", job_id: "job-1",
      thread_id: null, explicit_keys: ["prompt", "model", "prompt"],
      params: { model: "sol", prompt: "private payload", prompt_chars: 15 },
      outcome: { status: "failed", error, exit_code: 3, payload: "private payload" },
      summary_hint: "private transient summary", arbitrary: "private payload"
    }, { pluginDataDir });
    const second = recordTelemetryEvent({
      ts: "2026-10-12T10:00:01Z", source: "mcp_api", event: "validation_error", tool: "openai_responses",
      response_id: null, outcome: { status: "failed", error_code: 401 }
    }, { pluginDataDir });
    assert.equal(first.v, TELEMETRY_SCHEMA_VERSION);
    assert.deepEqual(first.explicit_keys, ["model", "prompt"]);
    assert.equal(first.thread_id, null);
    assert.equal(second.response_id, null);
    const raw = await fsp.readFile(eventsPath, "utf8");
    assert.match(raw, /\[REDACTED\]/);
    assert.doesNotMatch(raw, /private-key|bearer-secret|env password|header-secret|pem-secret|private payload|summary_hint|transient summary/);
    await fsp.appendFile(eventsPath, '\ninvalid JSON\n{"v":1,"ts":"invalid timestamp"}\n');
    assert.deepEqual(readTelemetryEvents({ pluginDataDir }), [first, second]);
    assert.deepEqual(readTelemetryEvents({ eventsPath, limit: 1 }), [second]);
    assert.deepEqual(readTelemetryEvents({ pluginDataDir, source: "mcp_codex", tool: "codex_run" }), [first]);
    assert.deepEqual(readTelemetryEvents({ pluginDataDir, signal: "api_auth_error", sinceMs: Date.parse(second.ts) }), [second]);
    assert.deepEqual(summarizeTelemetryEvents([first, second]), {
      schema_version: 1, total: 2, by_event: { tool_call: 1, validation_error: 1 },
      by_tool: { codex_run: 1, openai_responses: 1 }, by_status: { failed: 2 },
      by_signal: { api_auth_error: 1, schema_validation_reject: 1 }, recent_anomalies: [second, first]
    });
    const completed = { ...first, outcome: { status: "completed" } };
    assert.deepEqual(summarizeTelemetryEvents([completed]).recent_anomalies, []);
    assert.equal(summarizeTelemetryEvents(Array.from({ length: 22 }, () => first)).recent_anomalies.length, 20);
    if (process.platform !== "win32") {
      assert.equal((await fsp.stat(eventsPath)).mode & 0o777, 0o600);
      assert.equal((await fsp.stat(pluginDataDir)).mode & 0o777, 0o700);
    }
  });

  it("rotates without dropping records during the first rollover and evicts the oldest generation", async () => {
    const pluginDataDir = await makeTmpDir("telemetry-rotate-");
    const file = resolveEventsLogPath(pluginDataDir);
    const previous = path.join(pluginDataDir, "events.1.jsonl");
    const options = { pluginDataDir, env: { OPENAI_SUITE_MAX_EVENTS_BYTES: "128" } };
    const events = [];
    function append() {
      const event = recordTelemetryEvent({
        event: "tool_call", job_id: "job-" + events.length,
        outcome: { status: "failed", error: "é".repeat(400) }
      }, options);
      assert.ok(event);
      events.push(event);
    }
    while (events.length < 20 && !await fsp.stat(previous).catch(() => null)) append();
    assert.ok(events.length < 20);
    assert.ok((await fsp.stat(previous)).size < 4096);
    assert.ok((await fsp.stat(previous)).size + Buffer.byteLength(JSON.stringify(events.at(-1)) + "\n") > 4096);
    assert.deepEqual(readTelemetryEvents({ pluginDataDir }), events);
    assert.deepEqual(readTelemetryEvents({ pluginDataDir, limit: 2 }), events.slice(-2));

    const firstGeneration = await fsp.readFile(previous, "utf8");
    while (await fsp.readFile(previous, "utf8") === firstGeneration && events.length < 25) append();
    assert.ok(events.length < 25);
    assert.deepEqual((await fsp.readdir(pluginDataDir)).sort(), ["events.1.jsonl", "events.jsonl"]);
    assert.ok((await fsp.stat(file)).size <= 4096);
    const remaining = readTelemetryEvents({ pluginDataDir });
    assert.ok(remaining.length < events.length);
    assert.deepEqual(remaining, events.slice(-remaining.length));
  });

  it("waits only briefly for live writers and recovers a dead owner's lock", async () => {
    const pluginDataDir = await makeTmpDir("telemetry-locked-");
    const lock = path.join(pluginDataDir, "events.write.lock");
    const ownerSuffix = "-813dc2fa-5cef-464c-87d1-fb40ca78d82a";
    const liveOwner = path.join(lock, "owner-" + process.pid + ownerSuffix);
    const event = { event: "tool_call", outcome: { status: "completed" } };
    await fsp.mkdir(lock, { mode: 0o700 });
    await fsp.writeFile(liveOwner, "");
    const start = Date.now();
    assert.equal(recordTelemetryEvent(event, { pluginDataDir }), null);
    assert.ok(Date.now() - start < 1000);
    assert.deepEqual(await fsp.readdir(lock), [path.basename(liveOwner)]);
    assert.deepEqual(await fsp.readdir(pluginDataDir), [path.basename(lock)]);

    const exited = execFileAsync(process.execPath, ["-e", ""]);
    const deadPid = exited.child.pid;
    await exited;
    await fsp.rename(liveOwner, path.join(lock, "owner-" + deadPid + ownerSuffix));
    const saved = recordTelemetryEvent(event, { pluginDataDir });
    assert.ok(saved);
    assert.deepEqual(await fsp.readdir(pluginDataDir), ["events.jsonl"]);
    assert.deepEqual(readTelemetryEvents({ pluginDataDir }), [saved]);
  });

  it("fails closed when the previous generation blocks rotation", async () => {
    const event = { event: "tool_call", outcome: { status: "failed", error: "é".repeat(400) } };
    for (const blocked of process.platform === "win32" ? ["dir"] : ["dir", "symlink"]) {
      const pluginDataDir = await makeTmpDir("telemetry-blocked-rotation-");
      const options = { pluginDataDir, maxBytes: 4096 };
      const previous = path.join(pluginDataDir, "events.1.jsonl");
      const current = resolveEventsLogPath(pluginDataDir);
      if (blocked === "dir") await fsp.mkdir(previous);
      else await fsp.symlink(current, previous);
      let written = 0;
      while (written < 20 && recordTelemetryEvent(event, options)) written++;
      assert.ok(written > 0 && written < 20);
      const size = (await fsp.stat(current)).size;
      assert.ok(size <= options.maxBytes);
      for (let i = 0; i < 10; i++) assert.equal(recordTelemetryEvent(event, options), null);
      assert.equal((await fsp.stat(current)).size, size);
      assert.equal(readTelemetryEvents({ pluginDataDir }).length, written);
    }
  });

  it("completes short writes and rolls back an append that fails mid-line", async (t) => {
    const fs = (await import("node:fs")).default;
    const pluginDataDir = await makeTmpDir("telemetry-short-write-");
    const event = { event: "tool_call", outcome: { status: "failed", error: "Short write fixture." } };
    const originalWrite = fs.writeSync;
    let calls = 0;
    const write = t.mock.method(fs, "writeSync", (fd, buffer, offset, length, ...rest) => {
      calls++;
      return originalWrite(fd, buffer, offset, Math.min(20, length), ...rest);
    });
    const saved = recordTelemetryEvent(event, { pluginDataDir });
    write.mock.restore();
    assert.ok(saved);
    assert.ok(calls > 1);
    const eventsPath = resolveEventsLogPath(pluginDataDir);
    const before = await fsp.readFile(eventsPath, "utf8");

    const fail = t.mock.method(fs, "writeSync", (fd, buffer, offset, length, ...rest) => {
      if (offset > 0) throw new Error("Injected append failure");
      return originalWrite(fd, buffer, offset, Math.min(10, length), ...rest);
    });
    assert.equal(recordTelemetryEvent(event, { pluginDataDir }), null);
    fail.mock.restore();
    assert.equal(await fsp.readFile(eventsPath, "utf8"), before);
    const next = recordTelemetryEvent(event, { pluginDataDir });
    assert.deepEqual(readTelemetryEvents({ pluginDataDir }), [saved, next]);

    // Repair a torn unterminated tail left by a crashed writer before the next append.
    await fsp.appendFile(eventsPath, '{"v":1,"torn":true');
    const recovered = recordTelemetryEvent({
      event: "tool_call", job_id: "codex-after-torn-tail", outcome: { status: "completed" }
    }, { pluginDataDir });
    assert.ok(recovered);
    assert.deepEqual(readTelemetryEvents({ pluginDataDir }), [saved, next, recovered]);

    // Staged rotation preserves existing previous generation if writing the staged line fails.
    const rotDir = await makeTmpDir("telemetry-staged-rotate-");
    const rotOpts = { pluginDataDir: rotDir, maxBytes: 4096 };
    const pad = "x".repeat(300);
    let seeded = 0;
    while (seeded < 25) {
      assert.ok(recordTelemetryEvent({ event: "tool_call", job_id: `seed-${seeded}`, outcome: { status: "failed", error: pad } }, rotOpts));
      seeded++;
    }
    const prevPath = path.join(rotDir, "events.1.jsonl");
    const prevBefore = await fsp.readFile(prevPath, "utf8");
    const failStage = t.mock.method(fs, "writeSync", () => { throw new Error("Disk full during staging"); });
    assert.equal(recordTelemetryEvent({ event: "tool_call", job_id: "rot-fail", outcome: { status: "failed", error: pad.repeat(4) } }, rotOpts), null);
    failStage.mock.restore();
    assert.equal(await fsp.readFile(prevPath, "utf8"), prevBefore);
  });

  it("serializes concurrent resumes on one thread so only the first tier transition signals resume_tier_changed", async () => {
    const pluginDataDir = await makeTmpDir("telemetry-concurrent-resume-");
    assert.ok(recordTelemetryEvent({
      source: "mcp_codex", event: "tool_call", tool: "codex_run", thread_id: "thr-race-1",
      params: { service_tier: "ultrafast" }, outcome: { status: "completed" }
    }, { pluginDataDir }));
    const worker = path.join(pluginDataDir, "resume-worker.mjs");
    await fsp.writeFile(worker, `
import { recordTelemetryEvent } from ${JSON.stringify(new URL("../scripts/lib/telemetry.mjs", import.meta.url).href)};
recordTelemetryEvent({
  source: "mcp_codex", event: "tool_call", tool: "codex_resume", thread_id: "thr-race-1",
  job_id: process.argv[2], params: { service_tier: "default" }, outcome: { status: "completed" }
}, { pluginDataDir: ${JSON.stringify(pluginDataDir)} });
`);
    await Promise.all([
      execFileAsync(process.execPath, [worker, "res-a"]),
      execFileAsync(process.execPath, [worker, "res-b"])
    ]);
    const resumes = readTelemetryEvents({ pluginDataDir, tool: "codex_resume" });
    assert.equal(resumes.length, 2);
    assert.deepEqual(resumes[0].signals, ["resume_tier_changed"]);
    assert.deepEqual(resumes[1].signals, []);
  });

  it("serializes concurrent process appends and rotation without losing or duplicating events", async () => {
    const pluginDataDir = await makeTmpDir("telemetry-concurrent-");
    const writer = path.join(pluginDataDir, "journal-writer.mjs");
    await fsp.writeFile(writer, `
import assert from "node:assert/strict";
import { recordTelemetryEvent } from ${JSON.stringify(new URL("../scripts/lib/telemetry.mjs", import.meta.url).href)};
for (let i = 0; i < 4; i++) {
  assert.ok(recordTelemetryEvent({
    event: "tool_call", job_id: process.argv[2] + "-" + i,
    outcome: { status: "failed", error: "é".repeat(155) }
  }, { pluginDataDir: ${JSON.stringify(pluginDataDir)}, maxBytes: 4096 }));
}
`);
    await Promise.all(Array.from({ length: 4 }, (_, n) => execFileAsync(process.execPath, [writer, "worker-" + n])));
    const records = readTelemetryEvents({ pluginDataDir });
    assert.equal(records.length, 16);
    assert.deepEqual(records.map(row => row.job_id).sort(),
      Array.from({ length: 16 }, (_, i) => `worker-${Math.floor(i / 4)}-${i % 4}`));
    const generations = (await fsp.readdir(pluginDataDir)).filter(name => name !== "journal-writer.mjs").sort();
    assert.deepEqual(generations, ["events.1.jsonl", "events.jsonl"]);
    for (const file of generations) assert.ok((await fsp.stat(path.join(pluginDataDir, file))).size <= 4096);
  });

  it("keeps safe existing directory modes and rejects writable shared directories on POSIX", {
    skip: process.platform === "win32"
  }, async () => {
    const pluginDataDir = await makeTmpDir("telemetry-permissions-");
    const event = { event: "tool_call", outcome: { status: "completed" } };
    for (const mode of [0o775, 0o757]) {
      await fsp.chmod(pluginDataDir, mode);
      assert.equal(recordTelemetryEvent(event, { pluginDataDir }), null);
      assert.equal((await fsp.stat(pluginDataDir)).mode & 0o777, mode);
      assert.deepEqual(await fsp.readdir(pluginDataDir), []);
    }
    await fsp.chmod(pluginDataDir, 0o755);
    assert.ok(recordTelemetryEvent(event, { pluginDataDir }));
    assert.equal((await fsp.stat(pluginDataDir)).mode & 0o777, 0o755);
    assert.equal((await fsp.stat(resolveEventsLogPath(pluginDataDir))).mode & 0o777, 0o600);
  });

  it("opts out and treats blocked paths as best effort", async () => {
    const pluginDataDir = await makeTmpDir("telemetry-disabled-");
    const event = { event: "tool_call", outcome: { status: "completed" } };
    for (const value of ["1", "TrUe"]) {
      const env = { PLUGIN_DATA: pluginDataDir, OPENAI_SUITE_DISABLE_TELEMETRY: value };
      assert.equal(isTelemetryDisabled(env), true);
      assert.equal(recordTelemetryEvent(event, { env }), null);
    }
    assert.equal(isTelemetryDisabled({ OPENAI_SUITE_DISABLE_TELEMETRY: "0" }), false);
    assert.deepEqual(await fsp.readdir(pluginDataDir), []);
    const blocked = path.join(pluginDataDir, "blocked");
    await fsp.writeFile(blocked, "fixture");
    assert.equal(recordTelemetryEvent(event, { pluginDataDir: path.join(blocked, "child") }), null);
    if (process.platform !== "win32") {
      const envName = "OPENAI_SUITE_DISABLE_TELEMETRY";
      process.env[envName] = "1";
      try {
        assert.equal(recordTelemetryEvent(event, { pluginDataDir }), null);
      } finally {
        delete process.env[envName];
      }
    }
  });

  it("refuses symlinked journals and data directories on POSIX", { skip: process.platform === "win32" }, async () => {
    const pluginDataDir = await makeTmpDir("telemetry-symlink-");
    const targetDir = await makeTmpDir("telemetry-target-");
    const event = { event: "tool_call", outcome: { status: "completed" } };
    const target = recordTelemetryEvent(event, { pluginDataDir: targetDir });
    const targetPath = resolveEventsLogPath(targetDir);
    await fsp.symlink(targetPath, resolveEventsLogPath(pluginDataDir));
    await fsp.symlink(targetPath, path.join(pluginDataDir, "events.1.jsonl"));
    assert.equal(recordTelemetryEvent(event, { pluginDataDir }), null);
    assert.deepEqual(readTelemetryEvents({ pluginDataDir }), []);
    const linkedDir = path.join(pluginDataDir, "linked");
    await fsp.symlink(targetDir, linkedDir, "dir");
    assert.equal(recordTelemetryEvent(event, { pluginDataDir: linkedDir }), null);
    assert.deepEqual(readTelemetryEvents({ pluginDataDir: linkedDir }), []);
    assert.equal(recordTelemetryEvent(event, { pluginDataDir: path.join(linkedDir, "nested") }), null);
    assert.equal(await fsp.stat(path.join(targetDir, "nested")).catch(() => null), null);
    assert.deepEqual(readTelemetryEvents({ pluginDataDir: targetDir }), [target]);
  });

  it("detects sorted signals and checks tier aliases, retry bounds, and guard outcomes", () => {
    const ts = "2026-10-12T10:05:00Z";
    const run = {
      ts, event: "tool_call", tool: "codex_run",
      params: { cwd: "/project", prompt_chars: 299, sandbox: "read-only", approval_policy: "on-request" },
      outcome: { status: "timed_out", error: "HTTP 429: rate limit", retries_429: 2, error_code: 429 },
      summary_hint: "Permission denied while writing the file."
    };
    const timeout = { ...run, ts: "2026-10-12T10:00:00Z", params: { ...run.params, prompt_chars: 1000 } };
    assert.deepEqual(detectTelemetrySignals(run, [timeout]), [
      "non_interactive_approval_request", "rate_limited_429", "read_only_timeout",
      "read_only_write_blocked", "retry_after_timeout_truncated"
    ]);
    for (const prior of [
      { ...timeout, ts: "2026-10-12T09:59:59Z" }, { ...timeout, ts: "2026-10-12T10:06:00Z" },
      { ...timeout, params: { ...timeout.params, cwd: "/elsewhere" } },
      { ...timeout, params: { ...timeout.params, prompt_chars: 999 } }
    ]) {
      assert.ok(!detectTelemetrySignals(run, [prior]).includes("retry_after_timeout_truncated"));
    }
    assert.ok(!detectTelemetrySignals({ ...run, params: { ...run.params, prompt_chars: 300 } }, [timeout])
      .includes("retry_after_timeout_truncated"));
    const resume = { event: "tool_call", tool: "codex_resume", thread_id: "thread-1",
      params: { service_tier: "default", approvals_reviewer: "user" } };
    const prior = { ...resume, params: { service_tier: "ultra-fast" } };
    assert.deepEqual(detectTelemetrySignals(resume, [prior]), ["non_interactive_approval_request", "resume_tier_changed"]);
    assert.deepEqual(detectTelemetrySignals(resume, [prior, { ...prior, params: { service_tier: "standard" } }]),
      ["non_interactive_approval_request"]);
    assert.deepEqual(detectTelemetrySignals(resume, [prior, { ...prior, params: {} },
      { ...prior, tool: "codex_queue", params: { service_tier: "default" } }]),
    ["non_interactive_approval_request", "resume_tier_changed"]);
    assert.deepEqual(detectTelemetrySignals({ event: "validation_error", outcome: { error: "Missing API key" } }),
      ["api_auth_error", "schema_validation_reject"]);
    assert.deepEqual(detectTelemetrySignals({ outcome: { error_code: 403 } }), ["api_auth_error"]);
    assert.deepEqual(detectTelemetrySignals({ outcome: { error: "Request failed: 429 Too Many Requests" } }), ["rate_limited_429"]);
    assert.deepEqual(detectTelemetrySignals({ event: "guard_decision", outcome: { status: "ask" } }),
      ["guard_confirmation_required"]);
    assert.deepEqual(detectTelemetrySignals({ event: "guard_decision", outcome: { status: "force_ask", reason: "malformed payload" } }),
      ["guard_confirmation_required", "guard_malformed_payload"]);
    assert.deepEqual(detectTelemetrySignals({ event: "guard_decision", outcome: { status: "allow" }, malformed_payload: true }),
      ["guard_malformed_payload"]);
    assert.deepEqual(detectTelemetrySignals({ tool: "codex_review", params: { approval_policy: "on-request" } }), []);

    // tier_escalated_after_timeout unit checks
    const timedOutDefault = {
      ts: "2026-12-27T08:40:00Z", event: "tool_call", tool: "codex_run",
      params: { cwd: "/repo", service_tier: "default", prompt_chars: 200 },
      outcome: { status: "timed_out" }
    };
    const fastRetry = {
      ts: "2026-12-27T08:42:00Z", event: "tool_call", tool: "codex_run",
      params: { cwd: "/repo", service_tier: "fast", prompt_chars: 200 },
      outcome: { status: "completed" }
    };
    assert.deepEqual(detectTelemetrySignals(fastRetry, [timedOutDefault]), ["tier_escalated_after_timeout"]);
    assert.deepEqual(detectTelemetrySignals({ ...fastRetry, params: { ...fastRetry.params, service_tier: "priority" } }, [timedOutDefault]),
      ["tier_escalated_after_timeout"]);
    assert.deepEqual(detectTelemetrySignals({ ...fastRetry, params: { ...fastRetry.params, service_tier: "ultrafast" } }, [timedOutDefault]),
      ["tier_escalated_after_timeout"]);
    assert.deepEqual(detectTelemetrySignals({ ...fastRetry, tool: "codex_resume", thread_id: "thr-1" },
      [{ ...timedOutDefault, thread_id: "thr-1" }]), ["resume_tier_changed", "tier_escalated_after_timeout"]);
    assert.deepEqual(detectTelemetrySignals({ ...fastRetry, params: { ...fastRetry.params, service_tier: "default" } }, [timedOutDefault]), []);
    assert.deepEqual(detectTelemetrySignals({ ...fastRetry, ts: "2026-12-27T08:45:01Z" }, [timedOutDefault]), []);
    assert.deepEqual(detectTelemetrySignals({ ...fastRetry, params: { ...fastRetry.params, cwd: "/other" } }, [timedOutDefault]), []);
  });

  it("persists tier_escalated_after_timeout and keeps resume_tier_changed using the latest thread execution", async () => {
    const pluginDataDir = await makeTmpDir("telemetry-escalation-");
    const cwd = "/repo/escalation";
    const baseTs = Date.parse("2026-12-27T09:00:00Z");
    const rec = (offsetSec, data) => recordTelemetryEvent(
      { ts: new Date(baseTs + offsetSec * 1000).toISOString(), event: "tool_call", ...data },
      { pluginDataDir }
    );
    const t0 = rec(0, { tool: "codex_run", thread_id: "thr-a", params: { cwd, service_tier: "default", prompt_chars: 100 }, outcome: { status: "timed_out" } });
    assert.deepEqual(t0.signals, []);
    const sameTier = rec(30, { tool: "codex_run", thread_id: "thr-b", params: { cwd, service_tier: "default", prompt_chars: 100 }, outcome: { status: "completed" } });
    assert.deepEqual(sameTier.signals, []);
    const escalated = rec(60, { tool: "codex_run", thread_id: "thr-c", params: { cwd, service_tier: "fast", prompt_chars: 100 }, outcome: { status: "completed" } });
    assert.deepEqual(escalated.signals, ["tier_escalated_after_timeout"]);
    const otherCwd = rec(90, { tool: "codex_run", thread_id: "thr-d", params: { cwd: "/other", service_tier: "fast", prompt_chars: 100 }, outcome: { status: "completed" } });
    assert.deepEqual(otherCwd.signals, []);
    const escalatedResume = rec(120, { tool: "codex_resume", thread_id: "thr-a", params: { cwd, service_tier: "priority", prompt_chars: 100 }, outcome: { status: "completed" } });
    assert.deepEqual(escalatedResume.signals, ["resume_tier_changed", "tier_escalated_after_timeout"]);
    // Same-tier resume after a prior fast run on thr-c should NOT falsely trigger resume_tier_changed
    const nonChangedResume = rec(150, { tool: "codex_resume", thread_id: "thr-c", params: { cwd, service_tier: "fast", prompt_chars: 100 }, outcome: { status: "completed" } });
    assert.deepEqual(nonChangedResume.signals, ["tier_escalated_after_timeout"]);
    // Beyond 5m window (baseTs + 301s) should not escalate relative to t0
    const late = rec(301, { tool: "codex_run", thread_id: "thr-e", params: { cwd, service_tier: "fast", prompt_chars: 100 }, outcome: { status: "completed" } });
    assert.deepEqual(late.signals, []);
  });
});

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

  it("prefers setup > shell > file, enforces skip/env sentinels, and rejects unsafe config files", async (t) => {
    const configPath = path.join(TEST_PLUGIN_DATA, "api-config.json");
    t.after(async () => {
      delete process.env.OPENAI_SUITE_API_KEY;
      delete process.env.OPENAI_API_KEY;
      await fsp.rm(configPath, { force: true });
      if (process.platform !== "win32") await fsp.chmod(TEST_PLUGIN_DATA, 0o700).catch(() => {});
    });

    await fsp.writeFile(configPath, JSON.stringify({ openai_api_key: "fixture-file-key" }), { mode: 0o600 });
    process.env.OPENAI_API_KEY = "fixture-shell-key";
    process.env.OPENAI_SUITE_API_KEY = "fixture-setup-key";
    assert.deepEqual(getLocalOpenAiApiKeyInfo(), { key: "fixture-setup-key", configured: true, source: "setup" });

    // Unset or unresolved placeholders fall back: shell > file > none.
    for (const unset of ["", "${OPENAI_API_KEY}", "${OPENAI_SUITE_API_KEY}"]) {
      process.env.OPENAI_SUITE_API_KEY = unset;
      process.env.OPENAI_API_KEY = "fixture-shell-key";
      assert.deepEqual(getLocalOpenAiApiKeyInfo(), { key: "fixture-shell-key", configured: true, source: "env" }, unset);
      process.env.OPENAI_API_KEY = unset;
      assert.deepEqual(getLocalOpenAiApiKeyInfo(), { key: "fixture-file-key", configured: true, source: "file" }, unset);
    }

    // Explicit 'skip' / 'none' suppresses both shell and file fallback.
    for (const optOut of ["skip", "SKIP", "none"]) {
      process.env.OPENAI_SUITE_API_KEY = optOut;
      process.env.OPENAI_API_KEY = "fixture-shell-key";
      assert.deepEqual(getLocalOpenAiApiKeyInfo(), { key: null, configured: false, source: "none" }, optOut);
    }

    // Explicit 'env' inherits only shell OPENAI_API_KEY and never silently falls back to api-config.json.
    process.env.OPENAI_SUITE_API_KEY = "env";
    process.env.OPENAI_API_KEY = "fixture-shell-key";
    assert.deepEqual(getLocalOpenAiApiKeyInfo(), { key: "fixture-shell-key", configured: true, source: "env" });
    delete process.env.OPENAI_API_KEY;
    assert.deepEqual(getLocalOpenAiApiKeyInfo(), { key: null, configured: false, source: "none" });

    // In split codex-only mode, status queries never read plaintext api-config.json when api-status.json is absent.
    delete process.env.OPENAI_SUITE_API_KEY;
    assert.equal(getOpenAiApiKey(), "fixture-file-key");
    assert.deepEqual(getOpenAiApiKeyStatus({ mode: "codex" }), {
      configured: false, source: "none", disabled: false, reported_by_api_server: false
    });

    if (process.platform !== "win32") {
      await fsp.chmod(configPath, 0o666);
      assert.equal(getOpenAiApiKey(), null, "World-writable api-config.json must be rejected");
      await fsp.chmod(configPath, 0o600);
      assert.equal(getOpenAiApiKey(), "fixture-file-key");

      const symTarget = path.join(TEST_ROOT, "symlinked-api-config.json");
      await fsp.writeFile(symTarget, JSON.stringify({ openai_api_key: "fixture-symlink-key" }), { mode: 0o600 });
      await fsp.rm(configPath);
      await fsp.symlink(symTarget, configPath);
      assert.equal(getOpenAiApiKey(), null, "Symlinked api-config.json must be rejected");
    }
  });

  it("strips API keys from runQuickCommand by default and redacts secrets in HTTP and login errors", async (t) => {
    const fakeKey = "sk-proj-TestRedactionSecret1234567890";
    t.after(() => {
      delete process.env.OPENAI_API_KEY;
      delete process.env.OPENAI_SUITE_API_KEY;
      delete process.env.CODEX_API_KEY;
    });

    process.env.OPENAI_API_KEY = fakeKey;
    process.env.OPENAI_SUITE_API_KEY = fakeKey;
    process.env.CODEX_API_KEY = fakeKey;
    const probe = await runQuickCommand(process.execPath, [
      "-e",
      "require('node:fs').writeSync(1, JSON.stringify(['OPENAI_API_KEY', 'OPENAI_SUITE_API_KEY', 'CODEX_API_KEY'].map(name => Boolean(process.env[name]))))"
    ]);
    assert.equal(probe.ok, true, probe.stderr);
    assert.deepEqual(JSON.parse(probe.stdout.trim()), [false, false, false]);

    assert.equal(redactApiSecrets(`Incorrect API key provided: ${fakeKey} / Bearer ${fakeKey}`, fakeKey),
      "Incorrect API key provided: [REDACTED_API_KEY] / Bearer [REDACTED]");

    // Option A: missing key reports shell / api-config.json isolation accurately.
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_SUITE_API_KEY;
    await assert.rejects(
      () => ensureApiCodexEnv(CODEX_BIN),
      /OPENAI_API_KEY in your shell environment or openai_api_key in PLUGIN_DATA\/api-config\.json.*isolated/
    );

    // Per-key isolated profile, auth.json validation on reuse, and stderr redaction on login failure.
    const tmp = await makeTmpDir("codex-api-profile-");
    const mockLogin = path.join(tmp, "mock-login.mjs");
    const loginLog = path.join(tmp, "logins.jsonl");
    await fsp.writeFile(mockLogin, `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const key = fs.readFileSync(0, "utf8").trim();
fs.appendFileSync(${JSON.stringify(loginLog)}, JSON.stringify({ keyLen: key.length, home: process.env.CODEX_HOME }) + "\\n");
if (key.includes("fail")) {
  fs.writeSync(2, "login rejected key " + key + "\\n");
  process.exit(1);
}
fs.writeFileSync(path.join(process.env.CODEX_HOME, "auth.json"), JSON.stringify({ OPENAI_API_KEY: key }), { mode: 0o600 });
`, { mode: 0o755 });
    const mockBin = process.platform === "win32" ? path.join(tmp, "mock-login.cmd") : mockLogin;
    if (process.platform === "win32") {
      await fsp.writeFile(mockBin, '@echo off\r\n"%~dp0\\mock-login.mjs" %*\r\n');
    }

    process.env.OPENAI_API_KEY = "sk-proj-GoodProfileKey1111111111";
    const env1 = await ensureApiCodexEnv(mockBin);
    const env2 = await ensureApiCodexEnv(mockBin);
    assert.equal(env1.CODEX_HOME, env2.CODEX_HOME);
    assert.equal((await fsp.readFile(loginLog, "utf8")).trim().split("\n").length, 1);

    // Corrupting auth.json invalidates the cached profile even when .api-key.sha256 still matches.
    await fsp.writeFile(path.join(env1.CODEX_HOME, "auth.json"), "{}", { mode: 0o600 });
    await ensureApiCodexEnv(mockBin);
    assert.equal((await fsp.readFile(loginLog, "utf8")).trim().split("\n").length, 2);

    // Rotating to a failing key uses a distinct profile dir and redacts the secret from stderr.
    const failingKey = "sk-proj-fail-SecretShouldNotLeak999";
    process.env.OPENAI_API_KEY = failingKey;
    await assert.rejects(
      () => ensureApiCodexEnv(mockBin),
      (err) => err.message.includes("[REDACTED_API_KEY]") && !err.message.includes(failingKey)
    );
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

  it("supports persistent effort, priority fast_mode, independent API aliases, and cache capability validation", async () => {
    assert.equal(EFFORT_ENUM.safeParse("persistent").success, true);
    assert.equal(extractRequestMeta("codex_run", { effort: "persistent" }).params.effort, "persistent");
    assert.equal(normalizeApiModel("astra"), "gpt-6.3-astra");

    const prioArgs = buildConfigArgs({ model: "gpt-6.3-astra", effort: "persistent", service_tier: "priority" });
    assert.ok(prioArgs.includes("fast_mode"));
    assert.ok(prioArgs.includes('model_reasoning_effort="persistent"'));

    const cacheHome = await makeTmpDir("models-cache-");
    await fsp.writeFile(path.join(cacheHome, "models_cache.json"), JSON.stringify({
      models: [
        {
          slug: "gpt-6.3-astra",
          priority: 1,
          visibility: "list",
          supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "persistent" }],
          additional_speed_tiers: ["fast"],
          input_modalities: ["text", "image", "audio"]
        },
        {
          slug: "gpt-6.2-sol",
          priority: 3,
          visibility: "list",
          supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
          additional_speed_tiers: ["fast", "ultrafast"]
        }
      ]
    }));
    assert.equal(validateCodexModelOptions({ model: "gpt-6.3-astra", effort: "persistent", service_tier: "fast", codexHome: cacheHome }), null);
    assert.match(
      validateCodexModelOptions({ model: "gpt-6.2-sol", effort: "persistent", codexHome: cacheHome }),
      /does not support effort 'persistent'/
    );
    assert.match(
      validateCodexModelOptions({ model: "gpt-6.3-astra", service_tier: "ultrafast", codexHome: cacheHome }),
      /does not advertise service_tier 'ultrafast'/
    );
    assert.equal(validateCodexModelOptions({ model: "gpt-6.3-astra", service_tier: "default", codexHome: cacheHome }), null);

    // Mixed cache shapes: non-array service_tiers alongside valid additional_speed_tiers and string efforts
    const mixedHome = await makeTmpDir("models-cache-mixed-");
    await fsp.writeFile(path.join(mixedHome, "models_cache.json"), JSON.stringify({
      models: [
        {
          slug: "gpt-6.3-mixed",
          display_name: "GPT-6.3 Mixed",
          visibility: "list",
          supported_reasoning_levels: ["low", { effort: "persistent" }, null],
          additional_speed_tiers: ["fast"],
          service_tiers: { invalid: true },
          input_modalities: ["text", 42, "audio"]
        }
      ]
    }));
    const caps = getCodexModelCapabilities("gpt-6.3-mixed", mixedHome);
    assert.deepEqual(caps.efforts, ["low", "persistent"]);
    assert.deepEqual(caps.speed_tiers, ["fast"]);
    assert.deepEqual(caps.input_modalities, ["text", "audio"]);
    const summary = readCodexConfigSummary(mixedHome);
    assert.equal(summary.models.length, 1);
    assert.deepEqual(summary.models[0].efforts, ["low", "persistent"]);
    assert.deepEqual(summary.models[0].speed_tiers, ["fast"]);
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

    const astra63 = estimateTokenCostUsd({ model: "gpt-6.3-astra", input_tokens: 100_000, output_tokens: 10_000 });
    assert.equal(astra63.matched_model, "gpt-6.3-astra");
    assertUsd(astra63.estimated_usd, 1.2);

    const realtime = estimateTokenCostUsd({
      model: "gpt-realtime-2.1-mini",
      input_tokens: 1_000_000,
      audio_input_tokens: 0,
      output_tokens: 500_000,
      audio_output_tokens: 400_000
    });
    assert.equal(realtime.matched_model, "gpt-realtime-2.1-mini");
    // Text in: 1M * 0.6 = 0.6; Text out: 0.1M * 2.4 = 0.24; Audio out: 0.4M * 20 = 8.0 => 8.84
    assertUsd(realtime.estimated_usd, 8.84);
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

  it("applies service_tier multipliers, GPT-6.3 long-context rates, media-only fixes, and alias overrides", async (t) => {
    const oldOverrides = process.env.OPENAI_SUITE_PRICING_JSON;
    t.after(async () => {
      if (oldOverrides === undefined) delete process.env.OPENAI_SUITE_PRICING_JSON;
      else process.env.OPENAI_SUITE_PRICING_JSON = oldOverrides;
      await fsp.rm(PRICING_CONFIG_PATH, { force: true });
    });

    // Standard vs Fast (2x) vs Flex (0.5x) vs Long-Context (>272k single_call)
    const baseUsage = { model: "gpt-6.3-astra", input_tokens: 100_000, cached_input_tokens: 20_000, output_tokens: 10_000 };
    const std = estimateTokenCostUsd({ ...baseUsage, service_tier: "default" });
    const fast = estimateTokenCostUsd({ ...baseUsage, service_tier: "fast" });
    const prio = estimateTokenCostUsd({ ...baseUsage, service_tier: "priority" });
    const flex = estimateTokenCostUsd({ ...baseUsage, service_tier: "flex" });
    const ultra = estimateTokenCostUsd({ ...baseUsage, service_tier: "ultrafast" });
    assert.equal(std.pricing_confidence, "exact");
    assert.equal(fast.pricing_confidence, "exact");
    assert.equal(ultra.pricing_confidence, "estimated");
    assertUsd(fast.estimated_usd, std.estimated_usd * 2);
    assertUsd(prio.estimated_usd, fast.estimated_usd);
    assertUsd(fast.cache_savings_usd, std.cache_savings_usd * 2);
    assertUsd(flex.estimated_usd, std.estimated_usd * 0.5);

    const longSingle = estimateTokenCostUsd({
      model: "gpt-6.3-astra", input_tokens: 300_000, output_tokens: 10_000, single_call: true
    });
    const longMultiTurn = estimateTokenCostUsd({
      model: "gpt-6.3-astra", input_tokens: 300_000, output_tokens: 10_000
    });
    // Single call >272k: 0.3M * $16 + 0.01M * $60 = $4.80 + $0.60 = $5.40
    assertUsd(longSingle.estimated_usd, 5.4);
    // Aggregated multi-turn: 0.3M * $8 + 0.01M * $40 = $2.40 + $0.40 = $2.80
    assertUsd(longMultiTurn.estimated_usd, 2.8);

    // Media-only models: non-zero output_tokens must NOT suppress per-minute billing;
    // missing audio_seconds must return priced: false and pricing_confidence: "unknown".
    const transcribeWithOut = estimateTokenCostUsd({ model: "gpt-transcribe", output_tokens: 120, audio_seconds: 60 });
    assert.equal(transcribeWithOut.priced, true);
    assert.equal(transcribeWithOut.pricing_confidence, "exact");
    assertUsd(transcribeWithOut.estimated_usd, 0.0045);

    const transcribeMissingDur = estimateTokenCostUsd({ model: "gpt-transcribe", output_tokens: 120 });
    assert.equal(transcribeMissingDur.priced, false);
    assert.equal(transcribeMissingDur.pricing_confidence, "unknown");
    assert.equal(transcribeMissingDur.estimated_usd, 0);

    // Alias override "astra" applies to canonical "gpt-6.3-astra", while explicit slug wins in same source
    process.env.OPENAI_SUITE_PRICING_JSON = JSON.stringify({
      tier_multipliers: { fast: 1.5 },
      models: {
        astra: { output_per_1m: 50 }
      }
    });
    const aliasOverridden = estimateTokenCostUsd({ model: "gpt-6.3-astra", output_tokens: 1_000_000, service_tier: "fast" });
    assert.equal(aliasOverridden.pricing_confidence, "override");
    assertUsd(aliasOverridden.estimated_usd, 75);

    process.env.OPENAI_SUITE_PRICING_JSON = JSON.stringify({
      tier_multipliers: { default: 1.25 },
      models: {
        "gpt-6.3-astra": { cached_input_per_1m: 0.25 },
        astra: { output_per_1m: 50 }
      }
    });
    // Explicit canonical slug overrides alias even on dated alias lookups; partial
    // override retains built-in long_context rates on non-overridden fields and
    // honors default tier multiplier override.
    const defaultMult = estimateTokenCostUsd({ model: "gpt-6.2-sol", output_tokens: 1_000_000 });
    assert.equal(defaultMult.pricing_confidence, "override");
    assertUsd(defaultMult.estimated_usd, 12.5);
    assertUsd(
      estimateTokenCostUsd({ model: "astra-2026-12-01", input_tokens: 1_000_000, cached_input_tokens: 1_000_000, service_tier: "api" }).estimated_usd,
      0.25
    );
    const partialLong = estimateTokenCostUsd({
      model: "gpt-6.3-astra", input_tokens: 300_000, cached_input_tokens: 100_000, output_tokens: 10_000,
      service_tier: "api", single_call: true
    });
    // Uncached 0.2M * $16 (long-context default) + cached 0.1M * $0.25 (override) + out 0.01M * $50 (alias override)
    assertUsd(partialLong.estimated_usd, 3.2 + 0.025 + 0.5);
  });
});

const throughputUsage = { input_tokens: 300, cached_input_tokens: 100, output_tokens: 60, reasoning_output_tokens: 40 };
const tierCases = [
  ["priority", "fast", "Fast"], ["fast", "fast", "Fast"], ["ultrafast", "ultrafast", "UltraFast"],
  ["flex", "flex", "Flex"], ["default", "default", null], [null, null, null]
];

describe("job throughput and speed tiers", () => {
  it("counts reasoning and cached tokens only within their parent counters", () => {
    assert.deepEqual(jobThroughput(throughputUsage, 2000), {
      duration_ms: 2000, output_tokens_per_sec: 30, tokens_per_sec: 180
    });
    assert.equal(jobThroughput({ ...throughputUsage, total_tokens: "370" }, 2000).tokens_per_sec, 185);
    assert.equal(jobThroughput(throughputUsage, 250).output_tokens_per_sec, 240);
    assert.equal(jobThroughput({ output_tokens: 1 }, 100000).output_tokens_per_sec, 0.01);
    for (const ms of [null, NaN, -10, Infinity, 0, 249]) {
      assert.deepEqual(jobThroughput(throughputUsage, ms), {
        duration_ms: Number.isFinite(ms) && ms >= 0 ? ms : null, output_tokens_per_sec: null, tokens_per_sec: null
      });
    }
    for (const value of [0, -5, NaN, Infinity, "unknown", Number.MAX_VALUE]) {
      assert.equal(jobThroughput({ output_tokens: value }, 250).output_tokens_per_sec, null);
    }
    assert.deepEqual(jobThroughput({ reasoning_tokens: 40 }, 1000), {
      duration_ms: 1000, output_tokens_per_sec: null, tokens_per_sec: null
    });
  });

  it("sums measured turn durations across idle gaps and adds only the current live turn", async (t) => {
    const codexHome = await makeTmpDir("speed-rollouts-");
    const dir = path.join(codexHome, "sessions", "2026", "11", "04");
    await fsp.mkdir(dir, { recursive: true });
    const now = Date.now();
    let clock = now;
    t.mock.method(Date, "now", () => clock);
    const iso = (offset) => new Date(now + offset).toISOString();
    const event = (offset, type, fields) => ({
      timestamp: iso(offset), type: "event_msg", payload: { type, ...fields }
    });
    for (const [raw] of tierCases) {
      const id = "speed-" + raw;
      const rows = [
        { type: "session_meta", timestamp: iso(-800000), payload: { id } },
        event(-700000, "task_started"),
        event(-690000, "task_complete", { duration_ms: 1500, turn_id: "first" }),
        event(-690000, "task_complete", { duration_ms: 1500, turn_id: "first" }),
        event(-500000, "task_started"),
        event(-450000, "task_complete", { duration_ms: 0 }),
        event(-1000, "task_started"),
        { type: "turn_context", payload: { service_tier: "fast" } },
        event(-900, "thread_settings_applied", { thread_settings: { service_tier: raw } }),
        event(-500, "token_count", { info: { total_token_usage: throughputUsage } })
      ];
      if (raw !== "priority") rows.push(event(-100, "task_complete", { duration_ms: 500 }));
      await fsp.writeFile(path.join(dir, "rollout-" + id + ".jsonl"), rows.map(row => JSON.stringify(row)).join("\n"));
    }
    await fsp.writeFile(path.join(dir, "rollout-partial.jsonl"), [
      { type: "session_meta", timestamp: iso(-800000), payload: { id: "partial-timing" } },
      event(-700000, "task_complete", { duration_ms: 1000 }),
      event(-2000, "token_count", { info: { total_token_usage: throughputUsage } }),
      event(-1000, "task_complete")
    ].map(row => JSON.stringify(row)).join("\n"));
    for (const jobs of [await listLocalCodexSessions({ codexHome }),
      (await listUnifiedCodexJobs({ codexHome, limit: Infinity })).jobs]) {
      const partial = jobs.find(row => row.thread_id === "partial-timing");
      assert.equal(partial.duration_ms, null);
      assert.equal(partial.output_tokens_per_sec, null);
      for (const [raw, tier, label] of tierCases) {
        const job = jobs.find(row => row.thread_id === "speed-" + raw);
        assert.deepEqual(jobSpeedTier(raw), { service_tier: tier, speed_tier_label: label });
        assert.equal(job.service_tier, tier);
        assert.equal(job.speed_tier_label, label);
        assert.equal(job.source, "codex-cli");
        const running = raw === "priority";
        assert.equal(job.status, running ? "running" : "completed");
        assert.equal(job.duration_ms, running ? 2500 : 2000);
        assert.equal(job.output_tokens_per_sec, running ? 24 : 30);
        assert.equal(job.tokens_per_sec, running ? 144 : 180);
      }
    }
    clock += 1500;
    const running = (await listLocalCodexSessions({ codexHome })).find(row => row.status === "running");
    assert.equal(running.duration_ms, 4000);
    assert.equal(running.output_tokens_per_sec, 15);
  });

  it("normalizes persisted MCP tiers and calculates live speed without persisting a stale rate", async (t) => {
    const now = Date.now();
    t.mock.method(Date, "now", () => now);
    const activeJobIds = new Set();
    for (const [raw] of tierCases) {
      const id = "codex-speed-" + raw;
      const running = raw === "priority";
      if (running) activeJobIds.add(id);
      saveJobRecord({ job_id: id, service_tier: raw, status: running ? "running" : "completed",
        started_at: new Date(now - 2000).toISOString(), finished_at: running ? null : new Date(now).toISOString(),
        duration_ms: running ? 99999 : 4000, usage: throughputUsage });
      t.after(() => fsp.rm(path.join(JOBS_DIR, id + ".json"), { force: true }));
    }
    const { jobs } = await listUnifiedCodexJobs({ includeLocalSessions: false, activeJobIds, limit: Infinity });
    for (const [raw, tier, label] of tierCases) {
      const job = jobs.find(row => row.job_id === "codex-speed-" + raw);
      assert.equal(job.source, "mcp");
      assert.equal(job.service_tier, tier);
      assert.equal(job.speed_tier_label, label);
      assert.equal(job.duration_ms, raw === "priority" ? 2000 : 4000);
      assert.equal(job.output_tokens_per_sec, raw === "priority" ? 30 : 15);
    }
    for (const start of ["invalid", undefined, new Date(now + 1000).toISOString()]) {
      const job = describeMcpJob({ status: "completed", started_at: start,
        finished_at: new Date(now).toISOString(), duration_ms: -1, usage: throughputUsage });
      assert.equal(job.duration_ms, null);
      assert.equal(job.output_tokens_per_sec, null);
    }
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

  it("indexes .jsonl.zst sessions, merges segmented rollouts, caches in sessions-index.json, and tracks per-interval buckets", {
    skip: !HAS_ZSTD
  }, async (t) => {
    const codexHome = await makeTmpDir("zstd-sessions-");
    const day1Dir = path.join(codexHome, "sessions", "2026", "12", "01");
    const day2Dir = path.join(codexHome, "sessions", "2026", "12", "22");
    await Promise.all([fsp.mkdir(day1Dir, { recursive: true }), fsp.mkdir(day2Dir, { recursive: true })]);

    const threadId = "01a26604-bd9f-7651-88de-518ed53430d1";
    const now = new Date();
    const tenDaysAgo = new Date(now.getTime() - 10 * 86_400_000);
    const fiveMinAgo = new Date(now.getTime() - 300_000);
    const oneMinAgo = new Date(now.getTime() - 60_000);
    const jsonl = (...rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

    // Segment 1 (10 days ago, gpt-6.2-sol, default): 1000 in / 200 out, 1 turn (1500ms)
    const seg1Path = path.join(day1Dir, `rollout-2026-12-01T10-00-00-${threadId}.jsonl.zst`);
    const seg1Raw = jsonl(
      { timestamp: tenDaysAgo.toISOString(), type: "session_meta", payload: { id: threadId, cwd: TEST_ROOT, timestamp: tenDaysAgo.toISOString() } },
      { timestamp: tenDaysAgo.toISOString(), type: "turn_context", payload: { model: "gpt-6.2-sol", service_tier: "default", effort: "high" } },
      { timestamp: tenDaysAgo.toISOString(), type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
      { timestamp: tenDaysAgo.toISOString(), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 200, total_tokens: 1200 } } } },
      { timestamp: tenDaysAgo.toISOString(), type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1", duration_ms: 1500 } }
    );
    await fsp.writeFile(seg1Path, zlib.zstdCompressSync(Buffer.from(seg1Raw)));
    await fsp.utimes(seg1Path, tenDaysAgo, tenDaysAgo);

    // Segment 2 (today, switched to gpt-6.3-astra fast): +500 in / +100 out (cum 1500/300), duplicate turn-1 + new turn-2 (2500ms)
    const seg2Path = path.join(day2Dir, `rollout-2026-12-22T10-00-00-${threadId}_seg2.jsonl.zst`);
    const seg2Raw = jsonl(
      { timestamp: fiveMinAgo.toISOString(), type: "session_meta", payload: { id: threadId, cwd: TEST_ROOT, timestamp: fiveMinAgo.toISOString() } },
      { timestamp: fiveMinAgo.toISOString(), type: "turn_context", payload: { model: "gpt-6.3-astra", service_tier: "fast", effort: "persistent" } },
      { timestamp: fiveMinAgo.toISOString(), type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1", duration_ms: 1500 } },
      { timestamp: fiveMinAgo.toISOString(), type: "event_msg", payload: { type: "task_started", turn_id: "turn-2" } },
      { timestamp: oneMinAgo.toISOString(), type: "event_msg", payload: { type: "item_completed", item: { id: "msg-zst", type: "AgentMessage", text: "Compressed hello!" } } },
      { timestamp: oneMinAgo.toISOString(), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1500, cached_input_tokens: 300, output_tokens: 300, total_tokens: 1800 } } } },
      { timestamp: oneMinAgo.toISOString(), type: "event_msg", payload: { type: "task_complete", turn_id: "turn-2", duration_ms: 2500 } }
    );
    await fsp.writeFile(seg2Path, zlib.zstdCompressSync(Buffer.from(seg2Raw)));
    await fsp.utimes(seg2Path, now, now);

    // Corrupt .jsonl.zst must be skipped without throwing
    const corruptPath = path.join(day2Dir, "rollout-2026-12-22T09-00-00-corrupt-thread.jsonl.zst");
    await fsp.writeFile(corruptPath, Buffer.from("not-valid-zstd-bytes"));

    const sessions = await listLocalCodexSessions({ codexHome, limit: 50 });
    assert.equal(sessions.length, 1);
    const merged = sessions[0];
    assert.equal(merged.thread_id, threadId);
    assert.equal(merged.started_at, tenDaysAgo.toISOString());
    assert.equal(merged.rollout_path, seg2Path);
    assert.equal(merged.duration_ms, 4000); // 1500 + 2500 without double-counting turn-1
    assert.equal(merged.model, "gpt-6.3-astra");
    assert.equal(merged.service_tier, "fast");
    assert.deepEqual(merged.models_used.sort(), ["gpt-6.2-sol", "gpt-6.3-astra"]);
    assert.equal(merged.usage.input_tokens, 1500);
    assert.equal(merged.usage.output_tokens, 300);
    assert.equal(merged.usage_by_bucket.length, 2);

    const solCost = estimateTokenCostUsd({ model: "gpt-6.2-sol", service_tier: "default", input_tokens: 1000, cached_input_tokens: 200, output_tokens: 200 });
    const astraCost = estimateTokenCostUsd({ model: "gpt-6.3-astra", service_tier: "fast", input_tokens: 500, cached_input_tokens: 100, output_tokens: 100 });
    assert.ok(Math.abs(merged.estimated_api_usd - (solCost.estimated_usd + astraCost.estimated_usd)) < 1e-12);

    // Tail works directly on .jsonl.zst (including >1 MiB compressed log streaming ring buffer)
    const tail = await tailJobLog(threadId, { codexHome });
    assert.equal(tail.ok, true);
    assert.equal(tail.source, "codex-cli");
    assert.ok(tail.entries.some((e) => e.summary === "Compressed hello!"));

    const bigZst = path.join(day2Dir, "big-tail.jsonl.zst");
    const bigPayload = jsonl({ type: "event_msg", payload: { type: "world_state", blob: "x".repeat(1200 * 1024) } }) +
      jsonl({ type: "event_msg", payload: { type: "item_completed", item: { id: "end-1", type: "AgentMessage", text: "Tail end" } } });
    await fsp.writeFile(bigZst, zlib.zstdCompressSync(Buffer.from(bigPayload)));
    const bigWindow = await readLogTailWindow(bigZst, { tailLines: 20, maxChars: 2000 });
    assert.equal(bigWindow.truncated, true);
    assert.ok(bigWindow.offset > 0);
    assert.match(bigWindow.records, /Tail end/);

    // Persistent sessions-index.json survives cold memory without corrupting results
    const indexStat = await fsp.stat(SESSIONS_INDEX_PATH);
    assert.ok(indexStat.size > 0);
    if (process.platform !== "win32") assert.equal(indexStat.mode & 0o777, 0o600);
    clearSessionsMemoryCache();
    const warmSessions = await listLocalCodexSessions({ codexHome, limit: 50 });
    assert.equal(warmSessions.length, 1);
    assert.equal(warmSessions[0].duration_ms, 4000);
    assert.equal(warmSessions[0].usage_by_bucket.length, 2);

    // summarizeUsage today only counts Segment 2 (+500 in / +100 out on gpt-6.3-astra fast),
    // while "all" attributes both models without inflating local_cli_calls.
    const ledgerPath = path.join(codexHome, "empty-usage.jsonl");
    const todaySum = await summarizeUsage({ period: "today", ledgerPath, codexHome });
    assert.equal(todaySum.pools.chatgpt_subscription.local_cli_calls, 1);
    assert.equal(todaySum.totals.input_tokens, 500);
    assert.equal(todaySum.totals.output_tokens, 100);
    assert.ok(Math.abs(todaySum.totals.subscription_api_equivalent_usd - astraCost.estimated_usd) < 1e-12);

    const allSum = await summarizeUsage({ period: "all", ledgerPath, codexHome });
    assert.equal(allSum.pools.chatgpt_subscription.local_cli_calls, 1);
    assert.equal(allSum.totals.input_tokens, 1500);
    assert.equal(allSum.totals.output_tokens, 300);
    assert.deepEqual(allSum.by_model_costs.map((m) => m.model).sort(), ["gpt-6.2-sol", "gpt-6.3-astra"]);
  });

  it("accounts for first MCP resume of a CLI-originated thread incrementally without shifting history into today", async () => {
    const dir = await makeTmpDir("cli-resume-baseline-");
    const ledgerPath = path.join(dir, "usage.jsonl");
    const codexHome = path.join(dir, ".codex");
    const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "01");
    await fsp.mkdir(rolloutDir, { recursive: true });

    const threadId = "cli-origin-thread-1";
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
    const now = new Date();
    const cliInitial = {
      input_tokens: 100_000, cached_input_tokens: 40_000, cache_write_input_tokens: 0,
      output_tokens: 20_000, reasoning_output_tokens: 5_000, total_tokens: 120_000
    };
    const afterMcpResume = {
      input_tokens: 120_000, cached_input_tokens: 50_000, cache_write_input_tokens: 0,
      output_tokens: 25_000, reasoning_output_tokens: 6_000, total_tokens: 145_000
    };
    const expectedDelta = {
      input_tokens: 20_000, cached_input_tokens: 10_000, cache_write_input_tokens: 0,
      output_tokens: 5_000, reasoning_output_tokens: 1_000, total_tokens: 25_000
    };

    const rolloutFile = path.join(rolloutDir, `rollout-2026-12-01T10-00-00-${threadId}.jsonl`);
    await fsp.writeFile(rolloutFile, [
      { timestamp: tenDaysAgo.toISOString(), type: "session_meta", payload: { id: threadId, cwd: TEST_ROOT } },
      { timestamp: tenDaysAgo.toISOString(), type: "turn_context", payload: { model: "gpt-6.2-sol", service_tier: "default" } },
      { timestamp: tenDaysAgo.toISOString(), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: cliInitial } } },
      { timestamp: tenDaysAgo.toISOString(), type: "event_msg", payload: { type: "task_complete", duration_ms: 5000 } }
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    await fsp.utimes(rolloutFile, tenDaysAgo, tenDaysAgo);

    // Capture full 5-field baseline before MCP resume runs
    const baselines = await readResumeBaselines(codexHome);
    const baseline = baselines.get(threadId);
    assert.deepEqual(baseline, cliInitial);

    // Simulate MCP resume completing today and updating rollout with cumulative tokens
    await fsp.appendFile(rolloutFile, [
      { timestamp: now.toISOString(), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: afterMcpResume } } },
      { timestamp: now.toISOString(), type: "event_msg", payload: { type: "task_complete", duration_ms: 2000 } }
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    await fsp.utimes(rolloutFile, now, now);

    const resumeJob = {
      job_id: "codex-resume-cli-1",
      subcommand: "resume",
      thread_id: threadId,
      model: "gpt-6.2-sol",
      service_tier: "fast",
      status: "completed",
      started_at: new Date(now.getTime() - 2000).toISOString(),
      finished_at: now.toISOString(),
      duration_ms: 2000,
      usage_at_start: baseline,
      usage: afterMcpResume
    };
    assert.deepEqual(incrementalJobUsage(resumeJob), expectedDelta);
    const described = describeMcpJob(resumeJob);
    assert.deepEqual(described.usage, afterMcpResume);
    assert.deepEqual(described.incremental_usage, expectedDelta);
    const expectedMcpCost = estimateTokenCostUsd({ ...expectedDelta, model: "gpt-6.2-sol", service_tier: "fast" });
    assert.ok(Math.abs(described.estimated_api_usd - expectedMcpCost.estimated_usd) < 1e-12);

    await appendUsageRecord({
      job_id: resumeJob.job_id,
      thread_id: threadId,
      ts: now.toISOString(),
      tool: "codex_resume",
      pool: "chatgpt_subscription",
      model: "gpt-6.2-sol",
      service_tier: "fast",
      status: "completed",
      baseline_usage: baseline,
      ...afterMcpResume
    }, ledgerPath);

    // Today window must show ONLY the incremental 20k/5k MCP tokens (0 local CLI double-count!)
    const today = await summarizeUsage({ period: "today", ledgerPath, codexHome });
    assert.equal(today.pools.chatgpt_subscription.mcp_calls, 1);
    assert.equal(today.pools.chatgpt_subscription.local_cli_calls, 0);
    assert.equal(today.totals.input_tokens, expectedDelta.input_tokens);
    assert.equal(today.totals.output_tokens, expectedDelta.output_tokens);
    assert.ok(Math.abs(today.totals.subscription_api_equivalent_usd - expectedMcpCost.estimated_usd) < 1e-12);

    // All-time window must show CLI 100k/20k + MCP 20k/5k = 120k/25k total (no double-count!)
    const all = await summarizeUsage({ period: "all", ledgerPath, codexHome });
    assert.equal(all.pools.chatgpt_subscription.mcp_calls, 1);
    assert.equal(all.pools.chatgpt_subscription.local_cli_calls, 1);
    assert.equal(all.totals.input_tokens, afterMcpResume.input_tokens);
    assert.equal(all.totals.output_tokens, afterMcpResume.output_tokens);
  });

  it("handles cumulative-range model switches, rolling cutoffs, monotonic segments, missing history, legacy v2.1 backfills, and empty-dir pruning", {
    skip: !HAS_ZSTD
  }, async () => {
    const dir = await makeTmpDir("v220-edge-cases-");
    const codexHome = path.join(dir, ".codex");
    const ledgerPath = path.join(dir, "usage.jsonl");
    const jobsDir = path.join(dir, "jobs");
    const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "22");
    await fsp.mkdir(rolloutDir, { recursive: true });
    const jsonl = (...rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

    // 1. CLI (0..1000 on gpt-6.2-sol default) -> MCP resume (1000..1200 on gpt-6.3-astra fast):
    // Ledger range [1000,1200] must subtract from gpt-6.3-astra fast, NOT from gpt-6.2-sol default!
    const switchThread = "switch-cli-to-mcp-thread";
    const now = Date.now();
    const t0 = new Date(now - 2 * 86_400_000).toISOString();
    const t1 = new Date(now - 10_000).toISOString();
    const switchFile = path.join(rolloutDir, `rollout-2026-12-22T10-00-00-${switchThread}.jsonl.zst`);
    await fsp.writeFile(switchFile, zlib.zstdCompressSync(Buffer.from(jsonl(
      { timestamp: t0, type: "session_meta", payload: { id: switchThread, cwd: TEST_ROOT } },
      { timestamp: t0, type: "turn_context", payload: { model: "gpt-6.2-sol", service_tier: "default" } },
      { timestamp: t0, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1000, output_tokens: 200 } } } },
      { timestamp: t1, type: "turn_context", payload: { model: "gpt-6.3-astra", service_tier: "fast" } },
      { timestamp: t1, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1200, output_tokens: 250 } } } },
      { timestamp: t1, type: "event_msg", payload: { type: "task_complete", turn_id: "t-switch", duration_ms: 1000 } }
    ))));
    await appendUsageRecord({
      job_id: "codex-switch-mcp-1",
      thread_id: switchThread,
      ts: t1,
      tool: "codex_resume",
      pool: "chatgpt_subscription",
      model: "gpt-6.3-astra",
      service_tier: "fast",
      status: "completed",
      baseline_usage: { input_tokens: 1000, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 0 },
      input_tokens: 1200,
      output_tokens: 250
    }, ledgerPath);

    const switchAll = await summarizeUsage({ period: "all", ledgerPath, codexHome });
    const byModel = Object.fromEntries(switchAll.by_model_costs.map((m) => [m.model, m]));
    assert.equal(byModel["gpt-6.2-sol"].input_tokens, 1000);
    assert.equal(byModel["gpt-6.2-sol"].output_tokens, 200);
    assert.equal(byModel["gpt-6.3-astra"].input_tokens, 200);
    assert.equal(byModel["gpt-6.3-astra"].output_tokens, 50);

    // 2. Rolling cutoff inside a single hour (10:05=100, 10:25=160, 10:50=200; cutoff 10:30 => 40, not 100)
    // plus overlapping segment regression (stale 80 after 200) and repaired duplicate turn duration + mtime inversion
    const rollHome = path.join(dir, "roll-home");
    const rollDir = path.join(rollHome, "sessions", "2026", "12", "15");
    await fsp.mkdir(rollDir, { recursive: true });
    const rollThread = "rolling-mono-thread";
    const cutoffMs = now - 7 * 86_400_000;
    const before1 = new Date(cutoffMs - 25 * 60_000).toISOString();
    const before2 = new Date(cutoffMs - 5 * 60_000).toISOString();
    const after1 = new Date(cutoffMs + 20 * 60_000).toISOString();
    const segA = path.join(rollDir, `rollout-2026-12-15T10-00-00-${rollThread}.jsonl.zst`);
    const segB = path.join(rollDir, `rollout-2026-12-15T10-30-00-${rollThread}_seg2.jsonl.zst`);
    await fsp.writeFile(segA, zlib.zstdCompressSync(Buffer.from(jsonl(
      { timestamp: before1, type: "session_meta", payload: { id: rollThread, cwd: TEST_ROOT, timestamp: before1 } },
      { timestamp: before1, type: "turn_context", payload: { model: "gpt-6.2-sol", service_tier: "fast" } },
      { timestamp: before1, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, output_tokens: 10 } } } },
      { timestamp: before2, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 160, output_tokens: 16 } } } },
      { timestamp: before2, type: "event_msg", payload: { type: "task_complete", turn_id: "rep-1" } }
    ))));
    // Continuation segment omits unchanged settings (inherits sol/fast), repairs rep-1 duration,
    // and includes a stale regressing snapshot (80) after 200!
    await fsp.writeFile(segB, zlib.zstdCompressSync(Buffer.from(jsonl(
      { timestamp: before1, type: "session_meta", payload: { id: rollThread, cwd: TEST_ROOT, timestamp: before1 } },
      { timestamp: after1, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 200, output_tokens: 20 } } } },
      { timestamp: after1, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 80, output_tokens: 5 } } } },
      { timestamp: after1, type: "event_msg", payload: { type: "task_complete", turn_id: "rep-1", duration_ms: 2000 } }
    ))));
    // Invert mtimes so segA looks newer on filesystem, proving event chronology wins!
    await fsp.utimes(segB, new Date(now - 60_000), new Date(now - 60_000));
    await fsp.utimes(segA, new Date(now), new Date(now));

    const [mergedRoll] = await listLocalCodexSessions({ codexHome: rollHome, limit: 10 });
    assert.equal(mergedRoll.usage.input_tokens, 200);
    assert.equal(mergedRoll.duration_ms, 2000); // repaired from null!
    assert.equal(mergedRoll.service_tier, "fast");
    assert.equal(mergedRoll.rollout_path, segB);

    const rollSummary = await summarizeUsage({ period: "7d", ledgerPath: path.join(dir, "empty-roll.jsonl"), codexHome: rollHome });
    assert.equal(rollSummary.totals.input_tokens, 40);
    assert.equal(rollSummary.totals.output_tokens, 4);

    // 3. Missing historical segment on an old thread + in-period MCP resume must NOT leak [0..baseline] into today,
    // while a same-day CLI-originated thread resumed via MCP MUST preserve its earlier same-day CLI usage!
    const missingHistHome = path.join(dir, "missing-hist-home");
    const mhDir = path.join(missingHistHome, "sessions", "2026", "12", "22");
    await fsp.mkdir(mhDir, { recursive: true });
    const mhThread = "missing-hist-thread";
    const sameDayThread = "same-day-cli-then-mcp";
    const mhLedger = path.join(dir, "mh-usage.jsonl");
    await fsp.writeFile(path.join(mhDir, `rollout-2026-12-22T12-00-00-${mhThread}.jsonl`), jsonl(
      { timestamp: t0, type: "session_meta", payload: { id: mhThread, cwd: TEST_ROOT, timestamp: t0 } },
      { timestamp: t1, type: "turn_context", payload: { model: "gpt-6.2-sol", service_tier: "default" } },
      { timestamp: t1, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 120, output_tokens: 25 } } } }
    ));
    await fsp.writeFile(path.join(mhDir, `rollout-2026-12-22T12-05-00-${sameDayThread}.jsonl`), jsonl(
      { timestamp: t1, type: "session_meta", payload: { id: sameDayThread, cwd: TEST_ROOT, timestamp: t1 } },
      { timestamp: t1, type: "turn_context", payload: { model: "gpt-6.2-sol" } },
      { timestamp: t1, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, output_tokens: 20 } } } },
      { timestamp: t1, type: "turn_context", payload: { model: "gpt-6.2-sol", service_tier: "fast" } },
      { timestamp: t1, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 150, output_tokens: 30 } } } }
    ));
    await appendUsageRecord({
      job_id: "codex-mh-1",
      thread_id: mhThread,
      ts: t1,
      tool: "codex_resume",
      pool: "chatgpt_subscription",
      model: "gpt-6.2-sol",
      service_tier: "default",
      status: "completed",
      baseline_usage: { input_tokens: 100, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 0 },
      input_tokens: 120,
      output_tokens: 25
    }, mhLedger);
    await appendUsageRecord({
      job_id: "codex-sameday-1",
      thread_id: sameDayThread,
      ts: t1,
      tool: "codex_resume",
      pool: "chatgpt_subscription",
      model: "gpt-6.2-sol",
      service_tier: "fast",
      status: "completed",
      baseline_usage: { input_tokens: 100, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 0 },
      input_tokens: 150,
      output_tokens: 30
    }, mhLedger);
    const mhToday = await summarizeUsage({ period: "today", ledgerPath: mhLedger, codexHome: missingHistHome });
    // mhThread: 20/5 MCP only; sameDayThread: 100/20 CLI (default) + 50/10 MCP (fast) => total 170/35!
    assert.equal(mhToday.totals.input_tokens, 170);
    assert.equal(mhToday.totals.output_tokens, 35);
    assert.equal(mhToday.pools.chatgpt_subscription.local_cli_calls, 1);
    // Verify single-segment tier switch did NOT retroactively reprice sameDayThread's earlier default tokens as fast
    const sameDaySession = (await listLocalCodexSessions({ codexHome: missingHistHome })).find((s) => s.thread_id === sameDayThread);
    const sameDayByTier = Object.fromEntries(sameDaySession.usage_by_bucket.map((b) => [b.service_tier, b.usage.input_tokens]));
    assert.equal(sameDayByTier.default, 100);
    assert.equal(sameDayByTier.fast, 50);

    // 4. Legacy v2.1 job record (2-field usage_at_start) backfills consistent incremental delta
    // and enforces cached + cache_write <= input_tokens invariant
    const legacyLedger = path.join(dir, "legacy-v21.jsonl");
    const legacyV21Job = {
      job_id: "codex-legacy-v21-res",
      thread_id: "legacy-v21-thread",
      subcommand: "resume",
      model: "gpt-6.2-sol",
      service_tier: "default",
      status: "completed",
      auth_mode: "chatgpt-subscription",
      started_at: t1,
      finished_at: t1,
      usage_at_start: { output_tokens: 20, total_tokens: 100 },
      usage: { input_tokens: 90, cached_input_tokens: 50, cache_write_input_tokens: 40, output_tokens: 30, reasoning_output_tokens: 0, total_tokens: 120 }
    };
    const legacyInc = incrementalJobUsage(legacyV21Job);
    assert.equal(legacyInc.input_tokens, 10);
    assert.ok(legacyInc.cached_input_tokens + legacyInc.cache_write_input_tokens <= legacyInc.input_tokens);
    saveJobRecord(legacyV21Job, jobsDir);
    assert.equal(await backfillUsageFromLegacyJobs({ ledgerPath: legacyLedger, jobsDir }), 1);
    const backfilledRow = JSON.parse((await fsp.readFile(legacyLedger, "utf8")).trim());
    assert.equal(backfilledRow.input_tokens, 10);
    assert.equal(backfilledRow.output_tokens, 10);

    // 5. Oversized (>16 MiB) JSONL line does NOT drop the following valid record;
    // split turn across segments pairs task_started (seg1) with task_complete (seg2)
    const splitHome = path.join(dir, "split-home");
    const splitDir = path.join(splitHome, "sessions", "2026", "12", "22");
    await fsp.mkdir(splitDir, { recursive: true });
    const splitThread = "split-turn-and-bigline";
    const sStart = new Date(now - 5000).toISOString();
    const sEnd = new Date(now - 1000).toISOString();
    const hugeLine = `{"type":"event_msg","payload":{"type":"world_state","blob":"${"z".repeat(16 * 1024 * 1024 + 64)}"}}\n`;
    await fsp.writeFile(
      path.join(splitDir, `rollout-2026-12-22T09-00-00-${splitThread}.jsonl`),
      hugeLine + jsonl(
        { timestamp: sStart, type: "session_meta", payload: { id: splitThread, cwd: TEST_ROOT, timestamp: sStart } },
        { timestamp: sStart, type: "event_msg", payload: { type: "task_started", turn_id: "cross-seg-turn" } },
        { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 50, output_tokens: 5 } } } },
        { timestamp: sStart, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 50, output_tokens: 5 } } } }
      )
    );
    await fsp.writeFile(
      path.join(splitDir, `rollout-2026-12-22T09-01-00-${splitThread}_seg2.jsonl`),
      jsonl(
        { timestamp: sStart, type: "session_meta", payload: { id: splitThread, cwd: TEST_ROOT, timestamp: sStart } },
        { timestamp: sEnd, type: "event_msg", payload: { type: "task_complete", turn_id: "cross-seg-turn" } }
      )
    );
    const [splitSession] = await listLocalCodexSessions({ codexHome: splitHome });
    assert.equal(splitSession.thread_id, splitThread);
    assert.equal(splitSession.usage.input_tokens, 50);
    assert.equal(splitSession.duration_ms, 4000);

    // 6. Deleting the last rollout in a sessions root prunes its metadata from sessions-index.json
    const pruneHome = path.join(dir, "prune-home");
    const pruneDir = path.join(pruneHome, "sessions", "2026", "12", "22");
    await fsp.mkdir(pruneDir, { recursive: true });
    const loneFile = path.join(pruneDir, "rollout-2026-12-22T01-00-00-lone-thread.jsonl");
    await fsp.writeFile(loneFile, jsonl({ type: "session_meta", payload: { id: "lone-thread", cwd: TEST_ROOT } }));
    assert.equal((await listLocalCodexSessions({ codexHome: pruneHome })).length, 1);
    assert.ok(JSON.parse(await fsp.readFile(SESSIONS_INDEX_PATH, "utf8")).roots[path.join(pruneHome, "sessions")]);
    await fsp.unlink(loneFile);
    assert.equal((await listLocalCodexSessions({ codexHome: pruneHome })).length, 0);
    assert.equal(JSON.parse(await fsp.readFile(SESSIONS_INDEX_PATH, "utf8")).roots[path.join(pruneHome, "sessions")], undefined);
  });
});

function jsonLog(...events) {
  return events.map(event => JSON.stringify(event) + "\n").join("");
}

function rolloutEvent(type, fields = {}) {
  return { type: "event_msg", payload: { type, ...fields } };
}

function rolloutItem(type, fields) {
  return rolloutEvent("item_completed", { item: { type, ...fields } });
}

async function localLogFixture() {
  const codexHome = await makeTmpDir("log-home-");
  const dir = path.join(codexHome, "sessions", "2026", "12", "04");
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, "rollout-fixture.jsonl");
  const header = { type: "session_meta", payload: { id: "log-thread", cwd: TEST_ROOT } };
  await fsp.writeFile(file, jsonLog(header));
  return { codexHome, file, tail: options => tailJobLog("local-log-thread", { codexHome, ...options }) };
}

function mcpLogFixture(t, id, jobsDir = JOBS_DIR) {
  saveJobRecord({ job_id: id, status: "completed", cwd: TEST_ROOT }, jobsDir);
  const base = path.join(jobsDir, id);
  t.after(() => Promise.all([".json", ".jsonl", ".stderr.log"].map(s => fsp.rm(base + s, { force: true }))));
  return { file: base + ".jsonl", stderr: base + ".stderr.log" };
}

describe("Live Log Tail parsing and storage", () => {
  it("renders local rollout actions, shell arguments, exit codes, diffs and lifecycle events in order", async () => {
    const { file, tail } = await localLogFixture();
    const changed = path.join(TEST_ROOT, "src", "app.js");
    const start = "2026-12-04T10:00:00.000Z";
    await fsp.appendFile(file, jsonLog(
      rolloutEvent("thread_settings_applied", { thread_settings: {
        model: "fixture-model", service_tier: "priority", reasoning_effort: "high", approval_policy: "on-request"
      } }),
      { ...rolloutEvent("task_started", { collaboration_mode_kind: "plan" }), timestamp: start },
      rolloutItem("CommandExecution", { command: ["/bin/bash", "-lc", "echo 'two words'"], exit_code: 0, stdout: "two words" }),
      rolloutItem("CommandExecution", { command: "/bin/sh -c 'echo '\"'\"'no'\"'\"''", exit_code: 2, stderr: "bad input" }),
      rolloutItem("FileChange", { changes: { [changed]: { type: "update", unified_diff: "-old\n+new" } } }),
      rolloutItem("AgentMessage", { phase: "commentary", content: [{ text: "Progress\nMore detail" }] }),
      rolloutItem("McpToolCall", { server: "docs", tool: "lookup", arguments: { page: 7 } }),
      rolloutItem("SubAgentActivity", { kind: "finished", model: "worker", agent_path: "/helper" }),
      rolloutItem("Extension", { kind: "web.search", action: { queries: ["first query", "second query"] } }),
      rolloutItem("Reasoning", { summary_text: [{ text: "Consider alternatives" }] }),
      rolloutItem("Reasoning", { summary_text: [{ text: " \t" }] }),
      rolloutEvent("world_state"), rolloutEvent("token_usage_record"), rolloutEvent("token_count"),
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ text: "duplicate echo" }] } },
      { ...rolloutEvent("task_complete", { last_agent_message: "Done" }), timestamp: "2026-12-04T10:00:02.500Z" },
      rolloutEvent("turn_aborted", { reason: "interrupted by user" })
    ));
    const result = await tail();
    assert.equal(result.source, "codex-cli");
    assert.equal(result.truncated, false);
    const entries = result.entries;
    assert.deepEqual(entries.map(e => e.title), ["Session configured", "Turn started", "Ran command", "Command failed",
      "Edited 1 file", "Progress note", "MCP · docs", "Subagent activity", "Web search", "Thinking", "Turn completed", "Turn interrupted"]);
    assert.deepEqual(entries.map(e => e.summary), ["fixture-model · Fast · high effort · approval on-request", "plan",
      "echo 'two words'", "echo 'no'", path.join("src", "app.js"), "Progress", "lookup", "finished · worker · /helper",
      "first query, second query", "Consider alternatives", "Completed in 2.5s · Done", "interrupted by user"]);
    assert.deepEqual(entries.slice(2, 4).map(e => [e.status, e.meta, e.detail]),
      [["ok", "exit 0", "two words"], ["error", "exit 2", "bad input"]]);
    assert.equal(entries[1].timestamp, start);
    assert.equal(entries[4].meta, "1 update");
    assert.ok(entries[4].detail.includes(changed + "\n-old\n+new"));
    assert.equal(entries[5].detail, "Progress\nMore detail");
    assert.deepEqual(JSON.parse(entries[6].detail), { page: 7 });
    assert.deepEqual(result.summary, { total: 12, commands: 2, files: 1, tools: 3, messages: 1,
      errors: 2, warnings: 0, active_step: null });
  });

  it("redacts structured previews and the active step before clipping or escaping nested tool arguments", () => {
    const token = "sk-fixtureOnly1234567890";
    const secret = "private fixture phrase";
    const raw = jsonLog(
      rolloutItem("McpToolCall", { id: token, server: token, tool: "lookup", arguments: {
        headers: { Authorization: "Basic YWxwaGE6YmV0YQ==" }, nested: { password: ["hidden-one", "hidden-two"] },
        cmd: 'run PASSWORD="' + secret + '"', public: "visible argument"
      } }),
      rolloutItem("AgentMessage", { text: "Result\n-----BEGIN PRIVATE KEY-----\nkey-body\n-----END PRIVATE KEY-----" }),
      rolloutItem("CommandExecution", { command: ["fixture", "--password", secret], exit_code: 0 }),
      { type: "item.started", item: { type: "command_execution", id: "active", command: 'check --api-key "' + secret + '"' } }
    );
    const parsed = parseJobLogEntries(raw);
    const structured = JSON.stringify(parsed);
    for (const hidden of [token, "YWxwaGE6YmV0YQ==", "hidden-one", "hidden-two", "private", "phrase", "key-body"]) {
      assert.ok(!structured.includes(hidden), hidden);
    }
    assert.match(parsed.entries[0].detail, /visible argument/);
    assert.match(parsed.entries[1].detail, /Result\n\[REDACTED\]/);
    assert.equal(parsed.entries[2].summary, "fixture --password [REDACTED]");
    assert.equal(parsed.summary.active_step, "Running command: check --api-key [REDACTED]");
  });

  it("pairs legacy response calls with outputs, ignores internal messages and tolerates corrupt or unfinished JSONL", () => {
    const response = (type, fields) => ({ type: "response_item", payload: { type, ...fields } });
    const start = jsonLog(response("function_call", { call_id: "call_1", name: "exec_command",
      arguments: JSON.stringify({ cmd: "list files" }) }));
    const legacy = start + "broken JSON\nnull\n" + jsonLog(
      rolloutEvent("item_completed"), // A malformed wrapper is not evidence of a modern rollout.
      response("message", { role: "developer", content: [{ text: "internal" }] }),
      response("message", { role: "assistant", content: [{ text: "Older answer" }] }),
      response("function_call_output", { call_id: "call_1", output: "Exit code: 3\nlegacy output" }),
      response("custom_tool_call", { call_id: "call_2", name: "fixture", input: "free form" }),
      response("custom_tool_call_output", { call_id: "call_2", output: "tool output" })
    ) + '{"type":"unfinished"';
    const { entries, summary } = parseJobLogEntries(legacy);
    assert.deepEqual(entries.map(e => [e.kind, e.summary]), [
      ["command", "list files"], ["message", "Older answer"], ["tool", "fixture"]
    ]);
    assert.equal(entries[0].id, parseJobLogEntries(start).entries[0].id);
    assert.equal(entries[0].meta, "exit 3");
    assert.equal(entries[0].status, "error");
    assert.match(entries[0].detail, /legacy output/);
    assert.equal(entries[2].detail, "tool output");
    assert.equal(summary.active_step, null);
  });

  it("hides multiline stderr credentials across windows while keeping later warning IDs stable", () => {
    const header = "warning: 🪶 -----BEGIN RSA PRIVATE KEY-----\n";
    const body = "private-fixture-line\nanother-private-line\n-----END RSA PRIVATE KEY-----\n";
    const warning = "warning: visible diagnostic";
    for (const [prefix, offset] of [[header, 0], ["", Buffer.byteLength(header)]]) {
      const { entries, summary } = parseJobLogEntries("", {
        source: "mcp", stderrText: prefix + body + warning, stderrOffset: offset
      });
      assert.deepEqual(entries.map(e => e.summary), prefix ? ["warning: 🪶 [REDACTED]", warning] : [warning]);
      assert.equal(entries.at(-1).id, "mcp:stderr:" + Buffer.byteLength(header + body));
      assert.doesNotMatch(JSON.stringify({ entries, summary }), /private-fixture|another-private/);
    }
  });

  it("bounds entry count and Unicode previews and clears a live item with an empty completion", () => {
    const old = Array.from({ length: 81 }, (_, i) => rolloutItem("AgentMessage", { text: "message " + i }));
    const long = rolloutItem("AgentMessage", { text: "a".repeat(198) + "🪶" + "b".repeat(999) + "🪶tail" });
    const result = parseJobLogEntries(jsonLog(...old, long), { maxEntries: 200 });
    assert.equal(result.entries.length, 80);
    assert.equal(result.entries[0].summary, "message 2");
    const last = result.entries.at(-1);
    assert.equal(last.summary, "a".repeat(198) + "…");
    assert.equal(last.detail, "a".repeat(198) + "🪶" + "b".repeat(999) + "…");
    assert.equal(result.summary.messages, 80);
    assert.equal(result.truncated, true);
    assert.equal(parseJobLogEntries(jsonLog(long)).truncated, true);
    const start = { type: "item.started", item: { id: "thinking", type: "Reasoning", text: "Considering" } };
    const done = { type: "item.completed", item: { id: "thinking", text: "" } };
    assert.equal(parseJobLogEntries(jsonLog(start)).summary.active_step, "Thinking: Considering");
    const cleared = parseJobLogEntries(jsonLog(start, done));
    assert.equal(cleared.summary.active_step, null);
    assert.deepEqual(cleared.entries, []);
  });

  it("tails across a partial UTF-8 record over 1 MiB and retains stable byte-offset IDs on append", async () => {
    const { file, tail } = await localLogFixture();
    const limit = 1024 * 1024;
    const latest = jsonLog(
      { type: "response_item", payload: { type: "message", role: "assistant", content: ["old echo"] } },
      rolloutEvent("task_started", { collaboration_mode_kind: "plan 🪶" })
    ).replaceAll("\n", "\r\n");
    // The byte window starts at the second byte of the emoji inside world_state.
    const suffix = '"}}\r\n' + latest;
    const padding = "a".repeat(limit - 3 - Buffer.byteLength(suffix));
    await fsp.appendFile(file, jsonLog(rolloutItem("AgentMessage", { text: "Outside the window" })) +
      '{"type":"event_msg","payload":{"type":"world_state","blob":"🪶' + padding + suffix);
    const first = await tail();
    assert.equal(first.truncated, true);
    assert.deepEqual(first.entries.map(e => e.summary), ["plan 🪶"]);
    assert.ok(first.text.endsWith(latest.trimEnd().replaceAll("\r\n", "\n")));
    assert.ok(!first.text.includes("\uFFFD"));
    await fsp.appendFile(file, 'not JSON: 🪶end\n');
    const next = await tail({ maxChars: 4 });
    assert.equal(next.text, "end"); // The character limit splits a surrogate pair.
    assert.deepEqual(next.entries, first.entries);
    assert.equal(next.truncated, true);
  });

  it("keeps usage scans complete after a tail lookup and rechecks the thread after an in-place rewrite", async () => {
    const { codexHome, file, tail } = await localLogFixture();
    await fsp.appendFile(file, jsonLog(rolloutItem("AgentMessage", { text: "original" }),
      rolloutEvent("token_count", { info: { total_token_usage: { total_tokens: 101 } } }),
      rolloutEvent("task_complete")));
    assert.equal((await tail()).entries[0].summary, "original");
    const [session] = await listLocalCodexSessions({ codexHome });
    assert.equal(session.status, "completed");
    assert.equal(session.usage.total_tokens, 101);
    // writeFile truncates and rewrites the same inode. A larger size alone
    // cannot distinguish this replacement from an append.
    await fsp.writeFile(file, jsonLog(
      { type: "session_meta", payload: { id: "replacement" } },
      rolloutEvent("world_state", { text: "x".repeat(4096) }),
      { type: "response_item", payload: { type: "message", role: "assistant", content: ["replacement only"] } }
    ));
    assert.equal((await tail()).ok, false);
    const replacement = await tailJobLog("replacement", { codexHome });
    assert.equal(replacement.job_id, "local-replacement");
    assert.deepEqual(replacement.entries.map(e => e.summary), ["replacement only"]);
  });

  it("uses the lookbehind byte to distinguish a complete record from a parseable fragment at exactly 1 MiB", async () => {
    const event = jsonLog(rolloutItem("AgentMessage", { text: "At the boundary" }));
    const filler = jsonLog(rolloutEvent("world_state", { text: "" }));
    const padding = "x".repeat(1024 * 1024 - Buffer.byteLength(event + filler));
    for (const prefix of ["", "broken record before cutoff "]) {
      const { file, tail } = await localLogFixture();
      await fsp.appendFile(file, prefix + event + jsonLog(rolloutEvent("world_state", { text: padding })));
      const result = await tail({ maxChars: 10 });
      assert.equal(result.truncated, true);
      assert.deepEqual(result.entries.map(e => e.summary), prefix ? [] : ["At the boundary"]);
      assert.equal(result.text.length, 10);
    }
  });

  it("upgrades concurrent MCP items in place, clears completed live steps and classifies stderr", async t => {
    const id = "mcp-live-tail";
    const { file, stderr } = mcpLogFixture(t, id);
    const start = (id, command) => ({ type: "item.started", item: { id, type: "command_execution", command } });
    const finish = (id, fields) => ({ type: "item.completed", item: { id, ...fields } });
    await fsp.writeFile(file, jsonLog({ type: "turn.started" }, start("A", "first"), start("B", "second")));
    const current = await tailJobLog(id);
    const ids = current.entries.map(e => e.id);
    assert.equal(current.summary.active_step, "Running command: second");
    await fsp.appendFile(file, jsonLog(finish("B", { exit_code: 1, aggregated_output: "failed B" })));
    const partial = await tailJobLog(id, { tailLines: 1 });
    assert.deepEqual(partial.entries.map(e => [e.id, e.summary, e.detail]), [[ids[2], "second", "failed B"]]);
    assert.equal(partial.summary.active_step, "Running command: first");
    await fsp.appendFile(file, jsonLog(finish("A", { exit_code: 0 })));
    const done = await tailJobLog(id);
    assert.deepEqual(done.entries.map(e => e.id), ids);
    assert.deepEqual(done.entries.map(e => e.status), ["info", "ok", "error"]);
    assert.equal(done.summary.active_step, null);
    await fsp.appendFile(file, jsonLog(
      finish("files", { type: "file_change", changes: [{ path: "one", kind: "add" }, { path: "two", kind: "update" }] }),
      { type: "turn.completed", usage: { input_tokens: 1200, output_tokens: 40 } },
      { type: "turn.started" }, start("C", "last"), { type: "turn.failed", error: { message: "provider unavailable" } }
    ));
    await fsp.writeFile(stderr, "WARNING: This thread is configured to ask a human\nwarning: retrying\nfatal: retry failed\n");
    const final = await tailJobLog(id);
    assert.equal(final.entries[3].summary, "one, two");
    assert.equal(final.entries[3].meta, "1 add · 1 update");
    assert.deepEqual(final.entries.slice(4).map(e => [e.title, e.summary]), [
      ["Turn completed", "1.2k in · 40 out"], ["Turn started", "Turn started"], ["Running command", "last"],
      ["Turn failed", "provider unavailable"], ["Warning", "warning: retrying"], ["Error", "fatal: retry failed"]
    ]);
    assert.deepEqual(final.summary, { total: 10, commands: 3, files: 1, tools: 0, messages: 0,
      errors: 3, warnings: 1, active_step: null });
    assert.match(final.text, /fatal: retry failed$/);
  });

  it("returns empty activity for absent and empty files while preserving the enumerable raw-tail contract", async t => {
    const id = "mcp-empty-tail";
    const { file, stderr } = mcpLogFixture(t, id);
    const absent = await tailJobLog(id);
    await Promise.all([fsp.writeFile(file, ""), fsp.writeFile(stderr, "")]);
    for (const tail of [absent, await tailJobLog(id), await tailJobLog("no-such-job", { codexHome: await makeTmpDir() })]) {
      assert.deepEqual(Object.keys(tail).sort(), ["job_id", "ok", "source", "text"]);
      assert.equal(tail.ok, tail.job_id === id);
      assert.equal(tail.source, tail.ok ? "mcp" : null);
      assert.equal(tail.text, "");
      assert.equal(tail.truncated, false);
      assert.deepEqual(tail.entries, []);
      assert.deepEqual(tail.summary, { total: 0, commands: 0, files: 0, tools: 0, messages: 0,
        errors: 0, warnings: 0, active_step: null });
      assert.deepEqual(JSON.parse(JSON.stringify(tail)), { ...tail, truncated: false, entries: [], summary: tail.summary });
    }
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

  it("uses Windows path comparison rules only for Windows paths", () => {
    assert.ok(sameLocalPath("C:/Users/RunnerAdmin/report.txt", "c:\\USERS\\RUNNERADMIN\\Report.TXT", path.win32));
    assert.ok(!sameLocalPath("C:/Users/runner/report.txt", "D:/Users/runner/report.txt", path.win32));
    assert.ok(!sameLocalPath("/users/runner/Report.txt", "/users/runner/report.txt", path.posix));
  });

  it("opens and reveals aliased roots and recorded assets while enforcing their canonical boundaries", async (t) => {
    t.after(() => fsp.rm(ASSETS_MANIFEST_PATH, { force: true }));
    const dir = await fsp.realpath(await makeTmpDir("file-alias-"));
    const temp = path.join(dir, "Canonical Temp Directory");
    const alias = path.join(dir, "temp-alias");
    const root = path.join(temp, "allowed");
    const outside = path.join(temp, "outside");
    await Promise.all([root, outside].map(folder => fsp.mkdir(folder, { recursive: true })));
    const directoryLink = process.platform === "win32" ? "junction" : "dir";
    await fsp.symlink(temp, alias, directoryLink);
    const file = path.join(root, "ordinary.txt");
    const recorded = path.join(outside, "recorded asset.png");
    const other = path.join(outside, "ordinary.txt");
    await Promise.all([file, recorded, other].map(p => fsp.writeFile(p, "fixture")));
    const recordedAlias = path.join(alias, "outside", path.basename(recorded));
    // Legacy manifests only stored the name selected by the user.
    const escape = path.join(root, "redirect");
    const escapedFile = path.join(escape, path.basename(other));
    await fsp.writeFile(ASSETS_MANIFEST_PATH, JSON.stringify([
      { asset_id: "recorded", path: recordedAlias }, { asset_id: "stale", path: escapedFile }
    ]));
    const allowedRoots = [path.join(alias, "allowed")];
    let launches = 0;
    const options = { allowedRoots, launcher() { launches++; } };
    await fsp.symlink(outside, escape, directoryLink);
    for (const reveal of [false, true]) {
      for (const [input, canonical] of [[file, file], [recordedAlias, recorded], [recorded, recorded]]) {
        const result = await openLocalFileInOs(input, { ...options, reveal });
        assert.deepEqual(result, { ok: true, opened: true, method: "os", path: await fsp.realpath(canonical), reveal });
      }
      await assert.rejects(openLocalFileInOs(escapedFile, { ...options, reveal }), /outside/);
      await assert.rejects(openLocalFileInOs(other, { ...options, reveal }), /outside/);
    }
    assert.equal(launches, 6);

    // New entries pin the original parent even when its alias is later retargeted.
    const saved = await saveAssetManifestEntry({ asset_id: "recorded", path: recordedAlias });
    assert.ok(sameLocalPath(saved.canonical_path, await fsp.realpath(recorded)));
    await fsp.unlink(alias);
    await fsp.symlink(dir, alias, directoryLink);
    await fsp.mkdir(path.join(dir, "outside"));
    await fsp.writeFile(recordedAlias, "different asset");
    for (const reveal of [false, true]) {
      await assert.rejects(openLocalFileInOs(recordedAlias, { ...options, allowedRoots: [], reveal }), /outside/);
      assert.ok((await openLocalFileInOs(recorded, { ...options, allowedRoots: [], reveal })).ok);
    }
    if (process.platform === "win32") {
      // %~sI returns the real 8.3 spelling on volumes where short names are enabled.
      const { stdout } = await execFileAsync("cmd.exe", ["/d", "/c", 'for %I in ("%ASSET_DIR%") do @echo %~sI'], {
        windowsVerbatimArguments: true, env: { ...process.env, ASSET_DIR: temp }
      });
      const shortDir = stdout.trim().toUpperCase();
      assert.ok(path.isAbsolute(shortDir));
      const shortAsset = path.join(shortDir, "OUTSIDE", "RECORDED ASSET.PNG");
      await fsp.writeFile(ASSETS_MANIFEST_PATH, JSON.stringify([{ path: shortAsset }]));
      for (const reveal of [false, true]) {
        for (const input of [file, recorded, shortAsset]) {
          const result = await openLocalFileInOs(input, { ...options, allowedRoots: [path.join(shortDir, "ALLOWED")], reveal });
          assert.ok(sameLocalPath(result.path, await fsp.realpath(input)));
        }
      }
    }
  });

  it("recovers a corrupt review manifest and retains the newest 30 distinct reviews privately", async (t) => {
    t.after(() => fsp.rm(REVIEWS_MANIFEST_PATH, { force: true }));
    await fsp.writeFile(REVIEWS_MANIFEST_PATH, "[broken");
    assert.deepEqual(await listReviewManifest(), []);
    const entries = Array.from({ length: 32 }, (_, i) => ({
      review_id: "review-" + i, created_at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), summary: "original"
    }));
    for (const entry of [...entries].reverse()) await saveReviewManifestEntry(entry);
    const [updated] = await Promise.all([
      saveReviewManifestEntry({ review_id: "review-25", summary: "revised", private_input: "omit" }),
      saveReviewManifestEntry({ ...entries[30], summary: "independent" })
    ]);
    assert.equal(updated.created_at, entries[25].created_at);
    const rows = await listReviewManifest({ limit: 100 });
    assert.deepEqual(rows.map(row => row.review_id), entries.slice(2).reverse().map(row => row.review_id));
    assert.equal(rows[1].summary, "independent");
    assert.equal(rows[6].summary, "revised");
    assert.ok(!Object.hasOwn(rows[6], "private_input"));
    assert.deepEqual(JSON.parse(await fsp.readFile(REVIEWS_MANIFEST_PATH, "utf8")), rows);
    assert.deepEqual(await listReviewManifest({ limit: 2 }), rows.slice(0, 2));
    if (process.platform !== "win32") assert.equal((await fsp.stat(REVIEWS_MANIFEST_PATH)).mode & 0o777, 0o600);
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

  it("conservatively redacts truncated unclosed PEM private key blocks in diffs", async () => {
    const repo = await createReviewRepo({
      "cert.txt": [
        "line 1",
        "-----BEGIN PRIVATE KEY-----",
        "UNCLOSED_SECRET_BODY_LINE_1",
        "UNCLOSED_SECRET_BODY_LINE_2",
        ...Array.from({ length: 12 }, (_, i) => `filler-${i}`),
        "-----END PRIVATE KEY-----",
        ""
      ].join("\n")
    });
    await fsp.writeFile(path.join(repo, "cert.txt"), [
      "line 1",
      "-----BEGIN PRIVATE KEY-----",
      "ROTATED_UNCLOSED_SECRET_BODY",
      "UNCLOSED_SECRET_BODY_LINE_2",
      ...Array.from({ length: 12 }, (_, i) => `filler-${i}`),
      "-----END PRIVATE KEY-----",
      ""
    ].join("\n"));
    const ctx = await collectGitReviewContext(repo);
    assert.equal(ctx.ok, true, ctx.error);
    assert.doesNotMatch(ctx.context, /UNCLOSED_SECRET_BODY|ROTATED_UNCLOSED_SECRET_BODY/);
    assert.ok(ctx.redactedSecretsCount >= 1);
  });

  it("keeps PEM private-key redaction state active across separate hunks within one file", async () => {
    const repo = await createReviewRepo({
      "multi-hunk-cert.txt": [
        "header",
        "-----BEGIN PRIVATE KEY-----",
        "HUNK1_OLD_SECRET",
        ...Array.from({ length: 12 }, (_, i) => `unchanged-key-body-${i}`),
        "HUNK2_OLD_SECRET",
        "-----END PRIVATE KEY-----",
        "footer",
        ""
      ].join("\n")
    });
    await fsp.writeFile(path.join(repo, "multi-hunk-cert.txt"), [
      "header",
      "-----BEGIN PRIVATE KEY-----",
      "HUNK1_NEW_SECRET",
      ...Array.from({ length: 12 }, (_, i) => `unchanged-key-body-${i}`),
      "HUNK2_NEW_SECRET",
      "-----END PRIVATE KEY-----",
      "footer",
      ""
    ].join("\n"));
    const ctx = await collectGitReviewContext(repo);
    assert.equal(ctx.ok, true, ctx.error);
    assert.ok((ctx.context.match(/^@@ /gm)?.length ?? 0) >= 2, "expected multiple hunks in fixture");
    assert.doesNotMatch(ctx.context, /HUNK1_OLD_SECRET|HUNK1_NEW_SECRET|HUNK2_OLD_SECRET|HUNK2_NEW_SECRET/);

    // Hunk containing only the tail of a PEM block (unmatched END without visible BEGIN)
    const tailRepo = await createReviewRepo({
      "tail-cert.txt": [
        "-----BEGIN PRIVATE KEY-----",
        ...Array.from({ length: 12 }, (_, i) => `top-secret-key-line-${i}`),
        "TAIL_SECRET_OLD",
        "-----END PRIVATE KEY-----",
        "after-key",
        ""
      ].join("\n")
    });
    await fsp.writeFile(path.join(tailRepo, "tail-cert.txt"), [
      "-----BEGIN PRIVATE KEY-----",
      ...Array.from({ length: 12 }, (_, i) => `top-secret-key-line-${i}`),
      "TAIL_SECRET_NEW",
      "-----END PRIVATE KEY-----",
      "after-key",
      ""
    ].join("\n"));
    const tailCtx = await collectGitReviewContext(tailRepo);
    assert.equal(tailCtx.ok, true, tailCtx.error);
    assert.doesNotMatch(tailCtx.context, /TAIL_SECRET_OLD|TAIL_SECRET_NEW|top-secret-key-line-/);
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

  it("redacts secrets from failed pass stderr diagnostics during two-pass merge", () => {
    const secret = "sk-proj-ReviewStderrLeakCheck1234567890";
    const merged = mergeTwoPassReviews({
      j1: { status: "failed", stderr_tail: `Auth failed with ${secret} Bearer tok_xyz123` },
      j2: { status: "failed", errors: [`Upstream echoed ${secret}`] }
    });
    assert.equal(merged.isError, true);
    assert.equal(merged.text.includes(secret), false);
    assert.equal(JSON.stringify(merged.structuredContent).includes(secret), false);
    assert.match(merged.text, /\[REDACTED_API_KEY\]/);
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
      sandbox: "workspace-write",
      auth_mode: "chatgpt-subscription",
      worktree_path: "/tmp/wt1",
      worktree_branch: "codex/wt1",
      usage: collector.state.usage,
      files_changed: ["update:a.js", "update:a.js", "update:b.js"],
      jsonl_log: "/tmp/codex-1.jsonl",
      final_message: "Done."
    });
    assert.ok(summary.includes("Forked From Thread: thr-0"));
    assert.ok(summary.includes("Sandbox: workspace-write"));
    assert.ok(summary.includes("Worktree: /tmp/wt1 (branch: codex/wt1)"));
    assert.ok(summary.includes("cache_write=10"));
    assert.ok(summary.includes("Files Touched: update:a.js, update:b.js"));
    assert.equal(summary.includes("JSONL Log:"), false);

    const timedOutSummary = formatCodexSummary({
      status: "timed_out",
      job_id: "codex-2",
      thread_id: "thr-2",
      sandbox: "read-only",
      service_tier: "ultrafast",
      errors: ["Codex timed out after 600s."],
      jsonl_log: "/tmp/codex-2.jsonl"
    });
    assert.ok(timedOutSummary.includes("Status: timed_out"));
    assert.ok(timedOutSummary.includes("Sandbox: read-only"));
    assert.ok(timedOutSummary.includes("Service Tier: ultrafast"));
    assert.ok(timedOutSummary.includes("Timeout Hint: Increase timeout_sec (default 600s, max 1800s)"));
    assert.ok(timedOutSummary.includes("NEVER escalate service_tier"));
    assert.equal(timedOutSummary.includes("Timeout Diagnostics:"), false);
    assert.ok(timedOutSummary.includes("JSONL Log: /tmp/codex-2.jsonl"));

    const activeTimeout = formatCodexSummary({
      status: "timed_out",
      job_id: "codex-3",
      commands_run: [{ command: "ls", exit_code: 0 }],
      events_count: 15,
      last_event_type: "item.completed",
      idle_before_exit_ms: 4200,
      errors: ["Codex timed out after 300s."]
    });
    assert.ok(activeTimeout.includes("Timeout Diagnostics: Active session (1 commands, 15 events; last=item.completed, quiet 4s before cutoff)."));
    assert.ok(activeTimeout.includes("Timeout Hint:"));

    const silentTimeout = formatCodexSummary({
      status: "timed_out",
      job_id: "codex-4",
      commands_run: [],
      files_changed: [],
      events_count: 2,
      last_event_type: "turn.started",
      idle_before_exit_ms: 239000,
      errors: ["Codex timed out after 240s."]
    });
    assert.ok(silentTimeout.includes("Timeout Diagnostics: No completed output item before cutoff (2 events; last=turn.started)."));
    assert.ok(silentTimeout.includes("codex exec --json buffers each message until item.completed"));
    assert.ok(silentTimeout.includes("Timeout Hint:"));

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

  it("redacts echoed API keys in HTTP errors and defaults transcription to gpt-transcribe", async (t) => {
    const secret = "sk-proj-Http401EchoCheck1234567890";
    const previous = process.env.OPENAI_API_KEY;
    const prevBase = process.env.OPENAI_BASE_URL;
    process.env.OPENAI_API_KEY = secret;
    process.env.OPENAI_BASE_URL = "https://openai-suite.test/v1";
    t.after(() => {
      if (previous === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
      if (prevBase === undefined) delete process.env.OPENAI_BASE_URL;
      else process.env.OPENAI_BASE_URL = prevBase;
    });

    let capturedModel = null;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (String(url).endsWith("/models")) {
        return new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${secret}.` } }), { status: 401 });
      }
      capturedModel = init.body.get("model");
      return Response.json({ text: "transcribed ok" });
    });

    const errRes = await handleOpenAiListModels({});
    assert.equal(errRes.isError, true);
    assert.match(errRes.content[0].text, /HTTP 401/);
    assert.match(errRes.content[0].text, /\[REDACTED_API_KEY\]/);
    assert.ok(!errRes.content[0].text.includes(secret));

    const audioFile = path.join(TEST_ROOT, "sample.mp3");
    await fsp.writeFile(audioFile, Buffer.from("ID3"));
    const tr = await handleOpenAiAudioTranscribe({ audio_path: audioFile });
    assert.equal(tr.isError, undefined, tr.content[0]?.text);
    assert.equal(capturedModel, "gpt-transcribe");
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
        body: { model: "gpt-6.3-astra", input: "Keep context", previous_response_id: responseId }
      }
    ]);
  });

  it("redacts echoed secrets in HTTP 200 failed responses and rejects unsupported GPT-6.3 API tiers", async (t) => {
    const secret = "sk-proj-Http200FailLeakCheck1234567890";
    const requests = mockOpenAi(t, () => Response.json({
      id: "resp_fail_200",
      status: "failed",
      error: { code: "invalid_request", message: `Key rejected: ${secret} Bearer secret_tok_999` }
    }));

    const badTier = await runOpenAIResponses({ input: "test", model: "gpt-6.3-astra", service_tier: "flex" });
    assert.equal(badTier.isError, true);
    assert.match(badTier.content[0].text, /does not support service_tier 'flex'/);
    assert.equal(requests.length, 0);

    const res = await runOpenAIResponses({ input: "test", stream: false, background: false });
    assert.equal(res.isError, true);
    assert.equal(res.content[0].text.includes(secret), false);
    assert.equal(JSON.stringify(res.structuredContent).includes(secret), false);
    assert.match(res.content[0].text, /\[REDACTED_API_KEY\]/);
    assert.match(res.structuredContent.error.message, /Bearer \[REDACTED\]/);
  });

  it("rejects HTTP 200 error-only envelopes in GET/POST responses and redacts secret keys before clipping", async (t) => {
    const keySecret = "sk-proj-EnvelopeKeyNameLeak999999";
    const valSecret = "sk-proj-EnvelopeValueLeak888888";
    const replies = [
      Response.json({ error: { [keySecret]: `echo ${valSecret} ${"x".repeat(500)}` } }),
      Response.json({
        id: "resp_clip_fail",
        status: "failed",
        error: { [keySecret]: `${"a".repeat(200)} ${valSecret}` }
      }),
      Response.json({
        id: "resp_completed_with_err",
        status: "completed",
        output_text: "ok",
        error: { message: `leaked ${valSecret}` }
      }),
      Response.json({ id: "resp_cancel_err", error: { message: `leaked ${valSecret}` } }),
      Response.json({ id: "resp_compact_err", error: { message: `leaked ${valSecret}` } })
    ];
    mockOpenAi(t, () => replies.shift());

    const getErr = await getOpenAIResponse({ response_id: "resp_missing" });
    assert.equal(getErr.isError, true);
    assert.equal(getErr.content[0].text.includes(keySecret), false);
    assert.equal(getErr.content[0].text.includes(valSecret), false);
    assert.equal(JSON.stringify(getErr.structuredContent).includes(keySecret), false);
    assert.equal(JSON.stringify(getErr.structuredContent).includes(valSecret), false);

    const postErr = await runOpenAIResponses({ input: "test", stream: false, background: false, max_output_chars: 120 });
    assert.equal(postErr.isError, true);
    assert.equal(postErr.content[0].text.includes(keySecret), false);
    assert.equal(postErr.content[0].text.includes(valSecret), false);
    assert.equal(JSON.stringify(postErr.structuredContent).includes(keySecret), false);
    assert.equal(JSON.stringify(postErr.structuredContent).includes(valSecret), false);

    const getCompletedWithErr = await getOpenAIResponse({ response_id: "resp_completed_with_err" });
    assert.equal(getCompletedWithErr.isError, true);
    assert.equal(JSON.stringify(getCompletedWithErr).includes(valSecret), false);

    const cancelWithErr = await cancelOpenAIResponse({ response_id: "resp_cancel_err" });
    assert.equal(cancelWithErr.isError, true);
    assert.equal(JSON.stringify(cancelWithErr).includes(valSecret), false);

    const compactWithErr = await compactOpenAIResponse({ input: "keep" });
    assert.equal(compactWithErr.isError, true);
    assert.equal(JSON.stringify(compactWithErr).includes(valSecret), false);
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

  it("validates speech length, format, overwrite, Realtime WS, Chat Audio REST, and legacy TTS shutdown", async (t) => {
    const cwd = await makeTmpDir();
    t.after(() => fsp.rm(cwd, { recursive: true, force: true }));
    const rawPcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);
    const mp3Audio = Buffer.from("ID3-mock-mp3");
    const legacyAudio = Uint8Array.of(9, 8, 7);

    const requests = mockOpenAi(t, (init) => {
      const last = requests.at(-1);
      if (last.url.endsWith("/realtime/client_secrets")) {
        return Response.json({ value: "ek_synthetic_realtime_token" });
      }
      if (last.url.endsWith("/chat/completions")) {
        return Response.json({
          id: "chatcmpl_audio_1",
          choices: [{ finish_reason: "stop", message: { audio: { data: mp3Audio.toString("base64") } } }],
          usage: { prompt_tokens: 12, completion_tokens: 40, completion_tokens_details: { audio_tokens: 35 } }
        });
      }
      return new Response(legacyAudio, { headers: { "content-type": "audio/wav" } });
    });

    const sentFrames = [];
    class MockRealtimeWebSocket {
      constructor(url, protocols) {
        this.url = url;
        this.protocols = protocols;
        this.readyState = 0;
        this.listeners = new Map();
        queueMicrotask(() => {
          this.readyState = 1;
          this.emit("open", {});
        });
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      emit(type, evt) {
        for (const fn of this.listeners.get(type) || []) fn(evt);
      }
      send(data) {
        const frame = JSON.parse(data);
        sentFrames.push(frame);
        if (frame.type === "response.create") {
          queueMicrotask(() => {
            this.emit("message", { data: JSON.stringify({ type: "response.output_audio.delta", delta: rawPcm.toString("base64") }) });
            this.emit("message", {
              data: JSON.stringify({
                type: "response.done",
                response: {
                  id: "resp_rt_1",
                  status: "completed",
                  usage: { input_tokens: 15, output_tokens: 50, output_token_details: { audio_tokens: 45 } }
                }
              })
            });
          });
        }
      }
      close() {
        this.readyState = 3;
      }
    }

    for (const input of ["", "a".repeat(4097)]) {
      const result = await handleOpenAiAudioSpeech({ cwd, output_path: "speech.wav", input }, { createWebSocket: MockRealtimeWebSocket });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /between 1 and 4096 characters/);
    }
    for (const args of [
      { output_path: "speech.wav", response_format: "mp3" },
      { output_path: "speech.txt" },
      { output_path: "speech.aac" }
    ]) {
      const result = await handleOpenAiAudioSpeech({ cwd, input: "test", ...args }, { createWebSocket: MockRealtimeWebSocket });
      assert.equal(result.isError, true);
    }
    assert.equal(requests.length, 0);
    assert.deepEqual(await fsp.readdir(cwd), []);

    // Default wav routes to gpt-realtime-2.1-mini with 44-byte WAV header + boundary length 4096
    const rtResult = await handleOpenAiAudioSpeech(
      { cwd, output_path: "draft.v2", input: "a".repeat(4096) },
      { createWebSocket: MockRealtimeWebSocket }
    );
    assert.equal(rtResult.isError, undefined, rtResult.content[0].text);
    assert.equal(rtResult.structuredContent.model, "gpt-realtime-2.1-mini");
    assert.equal(rtResult.structuredContent.endpoint_used, "realtime");
    assert.equal(rtResult.structuredContent.output_path, path.join(cwd, "draft.v2.wav"));
    const wavBytes = await fsp.readFile(rtResult.structuredContent.output_path);
    assert.deepEqual(wavBytes, encodePcm16ToWav(rawPcm, 24000, 1));
    assert.equal(wavBytes.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(sentFrames.some((f) => f.type === "conversation.item.create" && f.item.content[0].text.length === 4096), true);

    // Overwrite protection blocks replacing existing file unless overwrite: true
    const blockedOverwrite = await handleOpenAiAudioSpeech(
      { cwd, output_path: "draft.v2.wav", input: "second" },
      { createWebSocket: MockRealtimeWebSocket }
    );
    assert.equal(blockedOverwrite.isError, true);
    assert.match(blockedOverwrite.content[0].text, /already exists.*overwrite: true/i);

    const allowedOverwrite = await handleOpenAiAudioSpeech(
      { cwd, output_path: "draft.v2.wav", input: "second", overwrite: true },
      { createWebSocket: MockRealtimeWebSocket }
    );
    assert.equal(allowedOverwrite.isError, undefined, allowedOverwrite.content[0].text);

    // Default mp3 routes to gpt-audio-mini over /chat/completions
    const mp3Result = await handleOpenAiAudioSpeech({ cwd, output_path: "clip.mp3", input: "hello mp3" });
    assert.equal(mp3Result.isError, undefined, mp3Result.content[0].text);
    assert.equal(mp3Result.structuredContent.model, "gpt-audio-mini");
    assert.equal(mp3Result.structuredContent.endpoint_used, "chat_audio");
    assert.deepEqual(await fsp.readFile(path.join(cwd, "clip.mp3")), mp3Audio);

    // Legacy TTS warns before 2027-01-06 and blocks on/after 2027-01-06
    const beforeShutdown = await handleOpenAiAudioSpeech(
      { cwd, output_path: "legacy.wav", input: "old tts", model: "gpt-4o-mini-tts" },
      { nowMs: Date.parse("2026-12-22T12:00:00Z") }
    );
    assert.equal(beforeShutdown.isError, undefined, beforeShutdown.content[0].text);
    assert.equal(beforeShutdown.structuredContent.endpoint_used, "audio_speech");
    assert.match(beforeShutdown.structuredContent.deprecation_warning, /2027-01-06/);

    const afterShutdown = await handleOpenAiAudioSpeech(
      { cwd, output_path: "legacy-after.wav", input: "old tts", model: "gpt-4o-mini-tts" },
      { nowMs: Date.parse("2027-01-06T00:00:00Z") }
    );
    assert.equal(afterShutdown.isError, true);
    assert.match(afterShutdown.content[0].text, /shut down on 2027-01-06/i);
  });

  it("handles Node without WebSocket, malformed Realtime/Chat Audio payloads, and atomic file permissions/symlinks", async (t) => {
    const cwd = await makeTmpDir("speech-hardening-");
    t.after(() => fsp.rm(cwd, { recursive: true, force: true }));

    // 1. Node 20 fallback (no global WebSocket): implicit wav routes to gpt-audio-mini; explicit realtime errors cleanly
    const prevWs = globalThis.WebSocket;
    globalThis.WebSocket = undefined;
    t.after(() => { globalThis.WebSocket = prevWs; });

    const validWav = encodePcm16ToWav(Buffer.from([1, 0, 2, 0]));
    let chatReply = () => Response.json({
      id: "chatcmpl_fallback",
      choices: [{ finish_reason: "stop", message: { audio: { data: validWav.toString("base64") } } }],
      usage: { prompt_tokens: 5, completion_tokens: 10 }
    });
    mockOpenAi(t, () => {
      if (globalThis.__mockRealtimeSecret) {
        globalThis.__mockRealtimeSecret = false;
        return Response.json({ value: "ek_secret_token_never_leak_12345" });
      }
      return chatReply();
    });

    // Stem sibling directory must not block writing draft.v2.wav
    await fsp.mkdir(path.join(cwd, "stem-dir"));
    const stemWav = await handleOpenAiAudioSpeech({ cwd, output_path: "stem-dir", input: "hello" });
    assert.equal(stemWav.isError, undefined, stemWav.content[0]?.text);
    assert.equal(stemWav.structuredContent.output_path, path.join(cwd, "stem-dir.wav"));

    const node20Wav = await handleOpenAiAudioSpeech({ cwd, output_path: "node20.wav", input: "hello" });
    assert.equal(node20Wav.isError, undefined, node20Wav.content[0]?.text);
    assert.equal(node20Wav.structuredContent.model, "gpt-audio-mini");
    assert.equal(node20Wav.structuredContent.endpoint_used, "chat_audio");

    // Multi-megabyte valid base64 audio (6 MiB decoded / 8 MiB base64) must not overflow V8 regex stack
    const largePayload = Buffer.alloc(6 * 1024 * 1024, 0x2a);
    chatReply = () => Response.json({
      id: "chatcmpl_large",
      choices: [{ finish_reason: "stop", message: { audio: { data: largePayload.toString("base64") } } }]
    });
    const largeMp3 = await handleOpenAiAudioSpeech({ cwd, output_path: "large.mp3", input: "big" });
    assert.equal(largeMp3.isError, undefined, largeMp3.content[0]?.text);
    assert.equal(largeMp3.structuredContent.bytes, largePayload.length);

    const explicitRtNoWs = await handleOpenAiAudioSpeech({
      cwd, output_path: "rt-fail.wav", input: "hello", model: "gpt-realtime-2.1-mini"
    });
    assert.equal(explicitRtNoWs.isError, true);
    assert.match(explicitRtNoWs.content[0].text, /WebSocket support.*gpt-audio-mini/i);

    // 2. Chat Audio rejects truncated/missing finish_reason, odd PCM16, bad WAV, and malformed base64
    const protectedFile = path.join(cwd, "keep.mp3");
    await fsp.writeFile(protectedFile, Buffer.from("ORIGINAL"), { mode: 0o640 });
    for (const [label, outPath, replyFn, pattern] of [
      ["length finish", "keep.mp3", () => Response.json({
        id: "chatcmpl_len",
        choices: [{ finish_reason: "length", message: { audio: { data: Buffer.from("PARTIAL").toString("base64") } } }]
      }), /finish_reason='length'/],
      ["missing finish", "keep.mp3", () => Response.json({
        id: "chatcmpl_nofinish",
        choices: [{ message: { audio: { data: Buffer.from("PARTIAL").toString("base64") } } }]
      }), /finish_reason='missing'/],
      ["bad b64", "keep.mp3", () => Response.json({
        id: "chatcmpl_b64",
        choices: [{ finish_reason: "stop", message: { audio: { data: "%%%not-base64%%%" } } }]
      }), /malformed base64/i],
      ["odd pcm16", "odd.pcm", () => Response.json({
        id: "chatcmpl_oddpcm",
        choices: [{ finish_reason: "stop", message: { audio: { data: Buffer.from([1]).toString("base64") } } }]
      }), /truncated PCM16/i],
      ["bad wav", "bad.wav", () => Response.json({
        id: "chatcmpl_badwav",
        choices: [{ finish_reason: "stop", message: { audio: { data: Buffer.from("NOT-A-WAV").toString("base64") } } }]
      }), /invalid WAV/i]
    ]) {
      chatReply = replyFn;
      const bad = await handleOpenAiAudioSpeech({ cwd, output_path: outPath, input: "hi", overwrite: true });
      assert.equal(bad.isError, true, label);
      assert.match(bad.content[0].text, pattern, label);
    }
    assert.equal((await fsp.readFile(protectedFile)).toString(), "ORIGINAL");

    // 3. Overwrite preserves POSIX file mode and rejects symlink destination
    chatReply = () => Response.json({
      id: "chatcmpl_ok",
      choices: [{ finish_reason: "stop", message: { audio: { data: Buffer.from("UPDATED").toString("base64") } } }]
    });
    const okOverwrite = await handleOpenAiAudioSpeech({ cwd, output_path: "keep.mp3", input: "hi", overwrite: true });
    assert.equal(okOverwrite.isError, undefined, okOverwrite.content[0]?.text);
    assert.equal((await fsp.readFile(protectedFile)).toString(), "UPDATED");
    if (process.platform !== "win32") {
      assert.equal((await fsp.stat(protectedFile)).mode & 0o777, 0o640);
      assert.equal((await fsp.stat(path.join(cwd, "node20.wav"))).mode & 0o777, 0o600);
      const linkPath = path.join(cwd, "link.mp3");
      await fsp.symlink(protectedFile, linkPath);
      const symlinkBlocked = await handleOpenAiAudioSpeech({ cwd, output_path: "link.mp3", input: "hi", overwrite: true });
      assert.equal(symlinkBlocked.isError, true);
      assert.match(symlinkBlocked.content[0].text, /symlink/i);
    }

    // 4. Realtime rejects malformed JSON null frame, empty audio delta, missing status, and odd-byte PCM16, and detaches listeners
    for (const [label, emitFrames, expectedErr] of [
      ["null frame", (ws) => ws.emit("message", { data: "null" }), /invalid WebSocket frame/i],
      ["empty delta", (ws) => {
        ws.emit("message", { data: JSON.stringify({ type: "response.output_audio.delta", delta: "" }) });
      }, /empty audio data/i],
      ["missing done status", (ws) => {
        ws.emit("message", { data: JSON.stringify({ type: "response.output_audio.delta", delta: Buffer.from([1, 0]).toString("base64") }) });
        ws.emit("message", { data: JSON.stringify({ type: "response.done", response: { id: "rt_nostatus" } }) });
      }, /missing status/i],
      ["odd PCM16", (ws) => {
        ws.emit("message", { data: JSON.stringify({ type: "response.output_audio.delta", delta: Buffer.from([1, 2, 3]).toString("base64") }) });
        ws.emit("message", { data: JSON.stringify({ type: "response.done", response: { id: "rt_odd", status: "completed" } }) });
      }, /truncated PCM16 audio/i]
    ]) {
      let removedCount = 0;
      let closedCount = 0;
      class BadFrameWs {
        constructor() {
          this.readyState = 1;
          this.listeners = new Map();
          queueMicrotask(() => this.emit("open", {}));
        }
        addEventListener(type, fn) {
          if (!this.listeners.has(type)) this.listeners.set(type, new Set());
          this.listeners.get(type).add(fn);
        }
        removeEventListener(type, fn) {
          if (this.listeners.get(type)?.delete(fn)) removedCount++;
        }
        emit(type, evt) {
          for (const fn of [...(this.listeners.get(type) || [])]) fn(evt);
        }
        send(raw) {
          if (JSON.parse(raw).type === "response.create") queueMicrotask(() => emitFrames(this));
        }
        close() {
          closedCount++;
          this.readyState = 3;
        }
      }
      globalThis.__mockRealtimeSecret = true;
      const res = await handleOpenAiAudioSpeech(
        { cwd, output_path: `bad-${label.replace(/\s+/g, "-")}.wav`, input: "hi", model: "gpt-realtime-2.1-mini" },
        { createWebSocket: BadFrameWs }
      );
      assert.equal(res.isError, true, label);
      assert.match(res.content[0].text, expectedErr, label);
      assert.equal(closedCount, 1, label);
      assert.ok(removedCount >= 4, `${label} should detach all listeners`);
    }
    assert.throws(() => encodePcm16ToWav(Buffer.from([1, 2, 3])), /Incomplete PCM16/);
  });

  it("validates gpt-transcribe languages/formats, image options, overwrite safety, and model lifecycle snapshots", async (t) => {
    const cwd = await makeTmpDir();
    t.after(() => fsp.rm(cwd, { recursive: true, force: true }));
    const audioFile = path.join(cwd, "clip.mp3");
    const imgFile = path.join(cwd, "src.png");
    const maskFile = path.join(cwd, "mask.png");
    await Promise.all([
      fsp.writeFile(audioFile, Buffer.from("ID3")),
      fsp.writeFile(imgFile, Buffer.from([137, 80, 78, 71])),
      fsp.writeFile(maskFile, Buffer.from([137, 80, 78, 71]))
    ]);

    const capturedForms = [];
    const requests = mockOpenAi(t, (init) => {
      if (init.body instanceof FormData) capturedForms.push(init.body);
      const last = requests.at(-1);
      if (last.url.endsWith("/models")) {
        return Response.json({
          data: [
            { id: "gpt-4o-mini-tts-2025-12-15" },
            { id: "gpt-image-2-2026-04-21" },
            { id: "gpt-4o-mini-transcribe-2025-12-15" },
            { id: "gpt-6.3-astra" }
          ]
        });
      }
      if (last.url.endsWith("/audio/transcriptions")) {
        return Response.json({ text: "hello", languages: [{ code: "en" }] });
      }
      return Response.json({ data: [{ b64_json: Buffer.from("img").toString("base64") }] });
    });

    // Transcribe contract checks
    const badFmt = await handleOpenAiAudioTranscribe({ cwd, audio_path: "clip.mp3", response_format: "verbose_json" });
    assert.equal(badFmt.isError, true);
    assert.match(badFmt.content[0].text, /does not support response_format 'verbose_json'/);

    const bothLangs = await handleOpenAiAudioTranscribe({ cwd, audio_path: "clip.mp3", language: "en", languages: ["en"] });
    assert.equal(bothLangs.isError, true);

    for (const invalidLang of ["not a code 123", "eng", "en-US"]) {
      const badLang = await handleOpenAiAudioTranscribe({ cwd, audio_path: "clip.mp3", language: invalidLang });
      assert.equal(badLang.isError, true, invalidLang);
      assert.match(badLang.content[0].text, /ISO 639-1/i, invalidLang);
    }

    const okTranscribe = await handleOpenAiAudioTranscribe({ cwd, audio_path: "clip.mp3", language: "EN" });
    assert.equal(okTranscribe.isError, undefined, okTranscribe.content[0].text);
    assert.equal(capturedForms[0].get("language"), null);
    assert.equal(capturedForms[0].get("languages"), JSON.stringify(["en"]));

    // Image option validation + overwrite protection + GPT Image 2+ input_fidelity omission
    const retiredImg = await handleOpenAiImageGenerate({ cwd, output_path: "ret.png", prompt: "x", model: "gpt-image-1" });
    assert.equal(retiredImg.isError, true);
    assert.match(retiredImg.content[0].text, /retired on 2026-10-23/i);

    const gifMask = await handleOpenAiImageEdit({ cwd, image_paths: ["src.png"], mask_path: "mask.png", output_path: "out.gif", prompt: "x" });
    assert.equal(gifMask.isError, true);
    assert.match(gifMask.content[0].text, /GIF image edits do not support mask_path/i);

    const jpegTrans = await handleOpenAiImageGenerate({ cwd, output_path: "out.jpg", prompt: "x", background: "transparent" });
    assert.equal(jpegTrans.isError, true);

    const svgMulti = await handleOpenAiImageGenerate({ cwd, output_path: "out.svg", prompt: "x", n: 2 });
    assert.equal(svgMulti.isError, true);

    const editRes = await handleOpenAiImageEdit({
      cwd, image_paths: ["src.png"], output_path: "edited.png", prompt: "brighten", input_fidelity: "high"
    });
    assert.equal(editRes.isError, false, editRes.content[0].text);
    assert.equal(capturedForms.at(-1).get("input_fidelity"), null);
    assert.match(editRes.structuredContent.warnings[0], /Omitted input_fidelity/);

    // Overwrite refusal on existing edited.png
    const blockedImg = await handleOpenAiImageGenerate({ cwd, output_path: "edited.png", prompt: "replace" });
    assert.equal(blockedImg.isError, true);
    assert.match(blockedImg.content[0].text, /already exists.*overwrite: true/i);

    // Model lifecycle prefix matching for dated snapshots
    const listed = await handleOpenAiListModels({});
    assert.equal(listed.isError, undefined);
    const byId = Object.fromEntries(listed.structuredContent.model_details.map((d) => [d.id, d]));
    assert.equal(byId["gpt-4o-mini-tts-2025-12-15"].shutdown_date, "2027-01-06");
    assert.equal(byId["gpt-image-2-2026-04-21"].shutdown_date, "2027-02-10");
    assert.equal(byId["gpt-4o-mini-transcribe-2025-12-15"].shutdown_date, "2027-02-26");
    assert.equal(byId["gpt-6.3-astra"].shutdown_date, undefined);
    assert.equal(getModelLifecycleInfo("gpt-image-2.6-sunburst"), null);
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
      ["openai-suite_codex", "codex_fork", { thread_id: "fixture-thread", service_tier: "ultrafast" }, "force_ask"],
      ["openai-suite_api", "openai_responses", '{"service_tier":"ultrafast"}', "force_ask"],
      ["openai-suite_bridge", "codex_fork", '{"sandbox":"danger-full-access"}', "force_ask"]
    ];
    for (const [server, name, args, expected] of cases) {
      const decision = evaluateGuard(lazyTool(server, name, args));
      assert.equal(decision.decision, expected, `${server} ${name}`);
      assert.match(decision.reason, name === "codex_fork" && server === "openai-suite_bridge" ? /danger-full-access/ : /ultrafast/);
    }
    assert.equal(evaluateGuard(lazyTool("openai-suite_api", "openai_responses", "{")).decision, "force_ask");
    assert.deepEqual(evaluateGuard(lazyTool("other_api", "openai_responses", cases[1][2])), { decision: "allow" });
  });

  it("forces confirmation for fast/priority tiers and fast_mode/ultrafast_mode feature flags", () => {
    for (const [server, name] of [
      ["openai-suite_codex", "codex_run"],
      ["openai-suite_codex", "codex_resume"],
      ["openai-suite_codex", "codex_fork"],
      ["openai-suite_codex", "codex_review"],
      ["openai-suite_api", "openai_responses"]
    ]) {
      for (const tier of ["fast", "priority", "FAST", " priority "]) {
        const decision = evaluateGuard(lazyTool(server, name, { service_tier: tier }));
        assert.equal(decision.decision, "force_ask", `${server}/${name} ${tier}`);
        assert.match(decision.reason, /2x/);
        assert.match(decision.reason, new RegExp(tier.trim()));
      }
    }
    const directFast = evaluateGuard({
      toolCall: { name: "mcp_openai-suite_codex_codex_run", args: { service_tier: "fast" } }
    });
    assert.equal(directFast.decision, "force_ask");
    assert.match(directFast.reason, /2x/);

    const fastFeat = evaluateGuard({
      toolCall: { name: "mcp_openai-suite_codex_codex_run", args: { enable_features: ["fast_mode"] } }
    });
    assert.equal(fastFeat.decision, "force_ask");
    assert.match(fastFeat.reason, /fast_mode.*2x/);

    const ultraFeat = evaluateGuard({
      toolCall: { name: "mcp_openai-suite_codex_codex_run", args: { enable_features: ["ultrafast_mode"] } }
    });
    assert.equal(ultraFeat.decision, "force_ask");
    assert.match(ultraFeat.reason, /ultrafast_mode/);
  });

  it("fails closed when the hook receives malformed JSON on stdin", async () => {
    const { stdout, stderr } = await runNodeEntry(hookScript, { input: '{"toolCall":' });
    const decision = JSON.parse(stdout);
    assert.equal(decision.decision, "force_ask");
    assert.match(decision.reason, /malformed hook payload JSON/);
    assert.equal(stderr, "");
  });

  it("journals exceptional decisions and keeps the subprocess output to one JSON line", async () => {
    const pluginDataDir = await makeTmpDir("guard-journal-");
    const env = { ...process.env, PLUGIN_DATA: pluginDataDir };
    const direct = (args) => ({ toolCall: { name: "mcp_openai-suite_codex_codex_run", args } });
    const secretPrompt = "guard prompt that should stay private";
    const cases = [
      [direct({ service_tier: "ultrafast" }), "force_ask", ["guard_confirmation_required"]],
      [direct({ sandbox: "danger-full-access" }), "force_ask", ["guard_confirmation_required"]],
      ['{"toolCall":', "force_ask", ["guard_confirmation_required", "guard_malformed_payload"]],
      [lazyTool("openai-suite_codex", "codex_run", "{"), "force_ask",
        ["guard_confirmation_required", "guard_malformed_payload"]],
      [lazyTool("openai-suite_codex", "codex_run", JSON.stringify({ approval_policy: "on-request", prompt: secretPrompt })),
        "allow", ["non_interactive_approval_request"]],
      [direct({ sandbox: "read-only" }), "allow", null]
    ];
    const expected = [];
    for (const [payload, status, signals] of cases) {
      const input = typeof payload === "string" ? payload : JSON.stringify(payload);
      const { stdout, stderr } = await runNodeEntry(hookScript, { env, input });
      assert.match(stdout, /^\{[^\n]*\}\n$/);
      assert.equal(stderr, "");
      assert.equal(JSON.parse(stdout).decision, status);
      if (signals) expected.push({ status, signals });
    }
    const events = readTelemetryEvents({ pluginDataDir, source: "hook_guard" });
    assert.ok(events.every(row => row.event === "guard_decision"));
    assert.deepEqual(events.map(row => ({ status: row.outcome.status, signals: row.signals })), expected);
    assert.equal(events.at(-1).params.prompt_chars, secretPrompt.length);
    assert.ok(!(await fsp.readFile(resolveEventsLogPath(pluginDataDir), "utf8")).includes(secretPrompt));

    const disabled = await runNodeEntry(hookScript, { input: "{", env: { ...env, OPENAI_SUITE_DISABLE_TELEMETRY: "1" } });
    assert.equal(JSON.parse(disabled.stdout).decision, "force_ask");
    assert.equal(disabled.stderr, "");
    assert.deepEqual(readTelemetryEvents({ pluginDataDir }), events);
  });

  it("allows unrelated malformed calls without loading telemetry", async () => {
    const pluginDataDir = await makeTmpDir("guard-unrelated-");
    const coverage = path.join(pluginDataDir, "coverage");
    const env = { ...process.env, PLUGIN_DATA: pluginDataDir, NODE_V8_COVERAGE: coverage };
    const payloads = [
      { toolCall: { args: "[" } },
      { toolCall: { name: 7, args: [] } },
      lazyTool("openai-suite_api", 7, "["),
      { toolCall: { name: "mcp_openai-suite_api_openai_list_models", args: [] } },
      lazyTool("openai-suite_api", "openai_image_generate", "{"),
      lazyTool("openai-suite_api", "openai_audio_transcribe", "null"),
      lazyTool("openai-suite_codex", "app_refresh_dashboard", "[")
    ];
    for (const payload of payloads) {
      assert.deepEqual(evaluateGuard(payload), { decision: "allow" });
      const { stdout, stderr } = await runNodeEntry(hookScript, { env, input: JSON.stringify(payload) });
      assert.equal(stdout, '{"decision":"allow"}\n');
      assert.equal(stderr, "");
    }
    const profiles = await fsp.readdir(coverage);
    assert.ok(profiles.length >= payloads.length);
    for (const profile of profiles) {
      const { result } = JSON.parse(await fsp.readFile(path.join(coverage, profile), "utf8"));
      assert.ok(result.some(({ url }) => url.endsWith("/pre-tool-guard.mjs")));
      assert.ok(result.every(({ url }) => !url.endsWith("/scripts/lib/telemetry.mjs")));
    }
    assert.deepEqual(readTelemetryEvents({ pluginDataDir }), []);
  });

  it("emits the decision before journal I/O and stays clean when the data path is blocked", async () => {
    const pluginDataDir = await makeTmpDir("guard-stdio-");
    const preload = path.join(pluginDataDir, "guard-stdio.cjs");
    await fsp.writeFile(preload, `
const fs = require("node:fs");
let sent = false;
const stdoutWrite = process.stdout.write;
const mkdir = fs.mkdirSync;
process.stdout.write = function (line, ...args) {
  if (line.startsWith('{"decision":"force_ask"')) sent = true;
  return stdoutWrite.call(this, line, ...args);
};
fs.mkdirSync = function (dir, ...args) {
  if (String(dir).includes("events.write.lock.") && !sent) process.exitCode = 1;
  return mkdir.call(this, dir, ...args);
};
`);
    const input = JSON.stringify(lazyTool("openai-suite_codex", "codex_run", { service_tier: "ultrafast" }));
    const env = { ...process.env, PLUGIN_DATA: pluginDataDir,
      NODE_OPTIONS: "--require " + JSON.stringify(preload.split(path.sep).join("/")) };
    const written = await runNodeEntry(hookScript, { env, input });
    assert.equal(written.stderr, "");
    assert.match(written.stdout, /^\{"decision":"force_ask"[^\n]*\}\n$/);
    assert.equal(readTelemetryEvents({ pluginDataDir })[0].source, "hook_guard");
    const blocked = path.join(pluginDataDir, "blocked");
    await fsp.writeFile(blocked, "");
    const rejected = await runNodeEntry(hookScript, { env: { ...env, PLUGIN_DATA: blocked }, input });
    assert.deepEqual(rejected, written);
  });

  for (const [label, envOverrides, config] of [
    ["OPENAI_SUITE_ALLOW_ULTRAFAST=1", { OPENAI_SUITE_ALLOW_ULTRAFAST: "1" }],
    ["OPENAI_SUITE_GUARD_ALLOW=ultrafast", { OPENAI_SUITE_GUARD_ALLOW: "ultrafast" }],
    ["guardrails.json allow_ultrafast", {}, { allow_ultrafast: true }]
  ]) {
    it(`allows ultrafast through ${label} while still requiring force_ask for fast/priority and high-risk overrides`, async () => {
      const dataDir = await makeTmpDir("guardrails-");
      if (config) await fsp.writeFile(path.join(dataDir, "guardrails.json"), JSON.stringify(config));
      const env = { ...process.env, PLUGIN_DATA: dataDir, ...envOverrides };
      const check = async (server, name, args) => {
        const input = JSON.stringify(lazyTool(server, name, JSON.stringify(args)));
        const { stdout } = await runNodeEntry(hookScript, { env, input });
        return JSON.parse(stdout);
      };

      assert.deepEqual(await check("openai-suite_api", "openai_responses", { service_tier: "ultrafast" }), { decision: "allow" });
      assert.deepEqual(await check("openai-suite_codex", "codex_fork", { service_tier: "ultrafast" }), { decision: "allow" });
      for (const fastArgs of [{ service_tier: "fast" }, { service_tier: "priority" }, { enable_features: ["fast_mode"] }]) {
        const decision = await check("openai-suite_codex", "codex_run", fastArgs);
        assert.equal(decision.decision, "force_ask");
        assert.match(decision.reason, /2x/);
      }
      for (const [args, reason] of highRisk) {
        const decision = await check("openai-suite_codex", "codex_run", { service_tier: "ultrafast", ...args });
        assert.equal(decision.decision, "force_ask");
        assert.match(decision.reason, reason);
        assert.doesNotMatch(decision.reason, /ultrafast/);
      }
    });
  }

  for (const [label, envOverrides, config] of [
    ["OPENAI_SUITE_ALLOW_FAST=1", { OPENAI_SUITE_ALLOW_FAST: "1" }],
    ["OPENAI_SUITE_GUARD_ALLOW=fast", { OPENAI_SUITE_GUARD_ALLOW: "fast" }],
    ["OPENAI_SUITE_GUARD_ALLOW=priority", { OPENAI_SUITE_GUARD_ALLOW: "priority" }],
    ["guardrails.json allow_fast", {}, { allow_fast: true }]
  ]) {
    it(`allows fast/priority through ${label} while still requiring force_ask for ultrafast and high-risk overrides`, async () => {
      const dataDir = await makeTmpDir("guardrails-fast-");
      if (config) await fsp.writeFile(path.join(dataDir, "guardrails.json"), JSON.stringify(config));
      const env = { ...process.env, PLUGIN_DATA: dataDir, ...envOverrides };
      const check = async (server, name, args) => {
        const input = JSON.stringify(lazyTool(server, name, JSON.stringify(args)));
        const { stdout } = await runNodeEntry(hookScript, { env, input });
        return JSON.parse(stdout);
      };

      assert.deepEqual(await check("openai-suite_api", "openai_responses", { service_tier: "fast" }), { decision: "allow" });
      assert.deepEqual(await check("openai-suite_codex", "codex_fork", { service_tier: "priority" }), { decision: "allow" });
      assert.deepEqual(await check("openai-suite_codex", "codex_run", { enable_features: ["fast_mode"] }), { decision: "allow" });
      const ultraDecision = await check("openai-suite_codex", "codex_run", { service_tier: "ultrafast" });
      assert.equal(ultraDecision.decision, "force_ask");
      assert.match(ultraDecision.reason, /ultrafast/);
      for (const [args, reason] of highRisk) {
        const decision = await check("openai-suite_codex", "codex_run", { service_tier: "fast", ...args });
        assert.equal(decision.decision, "force_ask");
        assert.match(decision.reason, reason);
        assert.doesNotMatch(decision.reason, /fast/);
      }
    });
  }

  it("loads independent allow_fast and allow_ultrafast flags in loadGuardrailsConfig", async () => {
    const dataDir = await makeTmpDir("guardrails-config-");
    assert.deepEqual(loadGuardrailsConfig({ env: {}, pluginDataDir: dataDir }), { allow_fast: false, allow_ultrafast: false });
    await fsp.writeFile(path.join(dataDir, "guardrails.json"), JSON.stringify({ allow_ultrafast: true }));
    assert.deepEqual(loadGuardrailsConfig({ env: {}, pluginDataDir: dataDir }), { allow_fast: false, allow_ultrafast: true });
    assert.deepEqual(loadGuardrailsConfig({ env: { OPENAI_SUITE_ALLOW_FAST: "1" }, pluginDataDir: dataDir }), { allow_fast: true, allow_ultrafast: true });
    assert.deepEqual(loadGuardrailsConfig({ env: { OPENAI_SUITE_GUARD_ALLOW: "priority" }, pluginDataDir: await makeTmpDir("guardrails-empty-") }),
      { allow_fast: true, allow_ultrafast: false });
  });
});

// Codex 0.174.0 keys checks by id; the process may exit nonzero with valid JSON.
function doctorFixture() {
  const checks = {};
  for (const id of ["installation", "updates.status", "auth.credentials", "network.provider_reachability",
    "network.websocket_reachability", "sandbox.helpers", "sandbox.filesystem_paths", "state.paths",
    "state.rollout_db_parity", "system.disk", "config.load", "mcp.config", "terminal.env"]) {
    checks[id] = { id, category: id.split(".")[0], status: "ok", summary: "OK",
      details: {}, remediation: null, durationMs: 1 };
  }
  checks["state.paths"].details["active rollout files"] = "12 files";
  checks["system.disk"].details["CODEX_HOME available"] = "8 GiB";
  Object.assign(checks["terminal.env"], { status: "fail", summary: "TERM=dumb", details: { TERM: "dumb" } });
  return { schemaVersion: 1, generatedAt: "1796457439s since unix epoch", overallStatus: "fail",
    codexVersion: "0.174.0", checks };
}

describe("friendly doctor diagnostics", () => {
  const check = (report, id) => report.checks.find(item => item.id === id);
  it("keeps the headless terminal failure in raw diagnostics and the missing API key optional", () => {
    const rawDoctor = doctorFixture();
    const report = buildFriendlyDoctorReport({ rawDoctor, codexInstalled: true, codexAuthenticated: true });
    assert.equal(report.raw, rawDoctor);
    assert.equal(report.raw_checks_summary.fail, 1);
    assert.equal(report.summary.error, 0);
    assert.equal(report.summary.warn, 1);
    assert.equal(report.codex_version, "0.174.0");
    assert.match(check(report, "openai-api-key").summary, /optional/i);
    assert.match(check(report, "sandbox-safety").detail, /Fast\/Priority requests require confirmation\./);
    assert.match(check(report, "sandbox-safety").detail, /UltraFast requests require confirmation\./);
    const optOutReport = buildFriendlyDoctorReport({
      rawDoctor, codexInstalled: true, codexAuthenticated: true,
      guardrails: { allow_fast: false, allow_ultrafast: true }
    });
    assert.match(check(optOutReport, "sandbox-safety").detail, /Fast\/Priority requests require confirmation\./);
    assert.match(check(optOutReport, "sandbox-safety").detail, /UltraFast confirmation opted out\./);
    assert.match(check(report, "storage-history").summary, /8 GiB.*12 local sessions/);
    for (const apiStatus of [{ configured: true, source: "setup" }, { disabled: true }]) {
      assert.equal(buildFriendlyDoctorReport({ rawDoctor, apiStatus }).overall_status, "healthy");
    }
  });

  it("distinguishes partial connectivity, complete outages, and incomplete CLI checks", () => {
    for (const [ws, http, expected] of [["ok", "fail", "warn"], ["warning", "ok", "warn"],
      ["fail", "fail", "error"], ["ok", undefined, "warn"], [undefined, undefined, "warn"]]) {
      const rawDoctor = doctorFixture();
      rawDoctor.checks["network.websocket_reachability"] = ws ? { status: ws } : null;
      rawDoctor.checks["network.provider_reachability"] = http ? { status: http } : {};
      const report = buildFriendlyDoctorReport({ rawDoctor });
      assert.equal(check(report, "connectivity").status, expected, JSON.stringify([ws, http]));
      assert.equal(report.summary.error, Number(expected === "error"));
    }
    const rawDoctor = doctorFixture();
    rawDoctor.checks["security.endpoint"] = { status: "fail", summary: "Endpoint check failed" };
    assert.equal(check(buildFriendlyDoctorReport({ rawDoctor }), "security.endpoint").status, "error");
    const partial = buildFriendlyDoctorReport({ rawDoctor: { checks: { installation: null } } });
    assert.equal(partial.overall_status, "warning");
    assert.equal(check(partial, "chatgpt-auth").status, "warn");
    assert.equal(check(buildFriendlyDoctorReport({ codexInstalled: false }), "codex-cli").status, "error");
  });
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

  it("journals Codex launches and validation while keeping app polling out of the journal", async (t) => {
    const pluginDataDir = await makeTmpDir("mcp-telemetry-");
    const home = path.join(pluginDataDir, "codex-home");
    const rolloutDir = path.join(home, "sessions", "2026", "01", "01");
    await fsp.mkdir(rolloutDir, { recursive: true });
    await fsp.writeFile(path.join(home, "config.toml"), 'service_tier = "default"\n');
    const client = await connectStdio(t, "mcp-codex-server.mjs", {
      PLUGIN_DATA: pluginDataDir, CODEX_HOME: home,
      FIXTURE_THREAD_MODEL: "fixture-model", FIXTURE_ROLLOUT_DIR: rolloutDir
    });
    const call = (name, args = {}) => client.callTool({ name, arguments: args });
    const prompt = "unique private task body for telemetry";
    const run = await call("codex_run", {
      prompt, cwd: pluginDataDir, service_tier: "ultrafast", lightweight: false,
      extra_key: "ignored by SDK", "private arbitrary key": "private value"
    });
    assert.equal(run.isError, false, run.content[0]?.text);
    const { job_id, thread_id } = run.structuredContent;
    const job = readJobRecord(job_id, path.join(pluginDataDir, "jobs"));
    assert.deepEqual(job.request_meta, {
      explicit_keys: ["cwd", "lightweight", "prompt", "service_tier"],
      unknown_keys_count: 2,
      params: { cwd: pluginDataDir, service_tier: "ultrafast", lightweight: false, prompt_chars: prompt.length }
    });
    const detail = await call("app_get_job_detail", { job_id });
    assert.deepEqual(detail.structuredContent.job.request_meta, job.request_meta);
    assert.equal((await describeMcpJobDetail({ status: "completed" })).request_meta, null);
    assert.equal(Object.hasOwn(run.structuredContent, "request_meta"), false);

    const [launch] = readTelemetryEvents({ pluginDataDir });
    assert.equal(launch.job_id, job_id);
    assert.equal(launch.thread_id, thread_id);
    assert.equal(launch.source, "mcp_codex");
    assert.equal(launch.tool, "codex_run");
    assert.equal(launch.event, "tool_call");
    assert.equal(launch.params.sandbox, "read-only");
    assert.equal(launch.params.model, job.model);
    assert.deepEqual(launch.explicit_keys, job.request_meta.explicit_keys);
    assert.equal(launch.unknown_keys_count, job.request_meta.unknown_keys_count);
    assert.equal(launch.outcome.status, "completed");
    assert.equal(launch.outcome.exit_code, 0);
    assert.equal(launch.outcome.retries_429, 0);

    const queued = await call("codex_queue", { thread_id, message: "private queue message" });
    assert.equal(queued.isError, undefined, queued.content[0]?.text);
    const [queueEvent] = readTelemetryEvents({ pluginDataDir, tool: "codex_queue" });
    assert.equal(queueEvent.thread_id, thread_id);
    const resume = await call("codex_resume", { thread_id, prompt, cwd: pluginDataDir });
    assert.equal(resume.isError, false, resume.content[0]?.text);
    const [continued] = readTelemetryEvents({ pluginDataDir, tool: "codex_resume" });
    assert.equal(continued.thread_id, thread_id);
    assert.equal(continued.params.service_tier, "default");
    assert.ok(!continued.explicit_keys.includes("service_tier"));
    assert.deepEqual(continued.signals, ["resume_tier_changed"]);

    const invalidSchema = "private malformed schema content";
    for (const [tool, args, expected] of [
      ["codex_review", { base: "main", uncommitted: true }, /Conflicting review scopes/],
      ["codex_run", { prompt, sandbox: "invalid" }, /Input validation error/],
      ["codex_run", { prompt, output_schema_json: invalidSchema }, /Invalid output_schema_json/],
      ["codex_run", { prompt, ephemeral: true, worktree: true }, /worktree cannot be combined/],
      ["codex_job_status", { job_id: "../private-job-name" }, /Invalid job_id/],
      ["codex_resume", { prompt }, /Provide thread_id/],
      ["codex_resume", { prompt, thread_id, toolSummary: "private tool summary" }, /Unrecognized key.*toolSummary/],
      ["codex_worktrees", { action: "remove" }, /worktree path is required/]
    ]) {
      const result = await call(tool, args);
      assert.equal(result.isError, true, tool);
      assert.match(result.content[0].text, expected);
      const [event] = readTelemetryEvents({ pluginDataDir, tool, limit: 1 });
      assert.equal(event.event, "validation_error", result.content[0].text);
      assert.deepEqual(event.explicit_keys, Object.keys(args).sort());
      assert.deepEqual(event.signals, ["schema_validation_reject"]);
    }
    for (const [tool, args, expected, code] of [
      ["codex_job_status", { job_id: "missing-job" }, /Job not found/, "not_found"],
      ["codex_job_cancel", { job_id: "missing-job" }, /Job not found/, "not_found"],
      ["codex_run", { prompt, cwd: path.join(pluginDataDir, "no-such-directory") }, /Working directory does not exist/, "not_found"],
      ["codex_run", { prompt, cwd: pluginDataDir, use_api_key: true }, /requires OPENAI_API_KEY/, "missing_api_key"],
      ["codex_review", { cwd: pluginDataDir }, /git rev-parse/, "io_error"]
    ]) {
      const result = await call(tool, args);
      assert.equal(result.isError, true, tool);
      assert.match(result.content[0].text, expected);
      const [event] = readTelemetryEvents({ pluginDataDir, tool, limit: 1 });
      assert.equal(event.event, "tool_call");
      assert.equal(event.outcome.status, "failed");
      assert.equal(event.outcome.error_code, code);
      assert.deepEqual(event.signals, code === "missing_api_key" ? ["api_auth_error"] : []);
    }
    const invalidRef = await call("codex_review", { base: "-git-private-reference" });
    assert.match(invalidRef.content[0].text, /git-private-reference/);
    const [refEvent] = readTelemetryEvents({ pluginDataDir, tool: "codex_review", limit: 1 });
    assert.equal(refEvent.event, "validation_error");
    assert.equal(refEvent.outcome.error, "Invalid Git review ref.");
    for (const tool of ["openai_usage", "openai_suite_dashboard"]) {
      assert.equal((await call(tool)).isError, undefined);
      assert.equal(readTelemetryEvents({ pluginDataDir, tool, limit: 1 })[0].source, "mcp_codex");
    }
    const eventsPath = resolveEventsLogPath(pluginDataDir);
    const before = await fsp.readFile(eventsPath, "utf8");
    assert.ok(!before.includes(prompt) && !before.includes(invalidSchema));
    assert.doesNotMatch(before, /private-job-name|ignored by SDK|private (?:arbitrary key|value|queue message|tool summary)|git-private-reference|git rev-parse/);
    assert.equal((await call("app_refresh_dashboard")).isError, undefined);
    assert.equal(await fsp.readFile(eventsPath, "utf8"), before);
    await fsp.rename(eventsPath, eventsPath + ".backup");
    await fsp.mkdir(eventsPath);
    assert.equal((await call("codex_status", { include_jobs: false })).isError, undefined);
    assert.deepEqual(await fsp.readdir(eventsPath), []);
  });

  it("disables journal writes and Codex job request metadata together", async (t) => {
    const pluginDataDir = await makeTmpDir("mcp-telemetry-disabled-");
    const client = await connectStdio(t, "mcp-codex-server.mjs", {
      PLUGIN_DATA: pluginDataDir, OPENAI_SUITE_DISABLE_TELEMETRY: "1"
    });
    const result = await client.callTool({ name: "codex_run", arguments: { prompt: "opt-out prompt", cwd: pluginDataDir } });
    assert.equal(result.isError, false, result.content[0]?.text);
    const { job_id } = result.structuredContent;
    const job = readJobRecord(job_id, path.join(pluginDataDir, "jobs"));
    assert.equal(job.request_meta, null);
    const detail = await client.callTool({ name: "app_get_job_detail", arguments: { job_id } });
    assert.equal(detail.structuredContent.job.request_meta, null);
    assert.equal(await fsp.stat(resolveEventsLogPath(pluginDataDir)).catch(() => null), null);
  });

  it("records Codex failure diagnostics without credentials or echoed prompts", async (t) => {
    const pluginDataDir = await makeTmpDir("mcp-telemetry-error-");
    const prompt = "this Codex prompt is confidential: HTTP 429 too many requests, quota exceeded";
    const client = await connectStdio(t, "mcp-codex-server.mjs", {
      PLUGIN_DATA: pluginDataDir, FIXTURE_TELEMETRY_ERROR: "Credentials sk-fixture-secret Bearer fixture-bearer"
    });
    const result = await client.callTool({ name: "codex_run", arguments: { prompt, cwd: pluginDataDir } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /sk-fixture-secret/);
    const [event] = readTelemetryEvents({ pluginDataDir });
    assert.equal(event.event, "tool_call");
    assert.equal(event.params.sandbox, "read-only");
    assert.equal(event.outcome.status, "failed");
    assert.equal(event.outcome.exit_code, 17);
    assert.match(event.outcome.error, /Credentials \[REDACTED(?:_API_KEY)?\] Bearer \[REDACTED\]/);
    assert.deepEqual(event.signals, ["read_only_write_blocked"]);
    const raw = await fsp.readFile(resolveEventsLogPath(pluginDataDir), "utf8");
    assert.doesNotMatch(raw, /sk-fixture-secret|fixture-bearer|confidential|summary_hint|Private stderr detail/);
  });

  it("uses the timed-out pass's terminal diagnostics for a partial two-pass review", { timeout: 25000 }, async (t) => {
    const pluginDataDir = await makeTmpDir("mcp-telemetry-review-");
    const cwd = await createReviewRepo({ "tracked.txt": "original\n" });
    await fsp.writeFile(path.join(cwd, "tracked.txt"), "changed\n");
    const client = await connectStdio(t, "mcp-codex-server.mjs", {
      PLUGIN_DATA: pluginDataDir, FIXTURE_TIMEOUT_MODEL: "fixture-slow-model"
    });
    const result = await client.callTool({ name: "codex_review", arguments: {
      cwd, mode: "two-pass", structured: false, pass2_model: "fixture-slow-model", timeout_sec: 15
    } });
    assert.equal(result.isError, false, result.content[0]?.text);
    assert.deepEqual(result.structuredContent.jobs.map(job => job.status), ["completed", "timed_out"]);
    const timedOut = readJobRecord(result.structuredContent.jobs[1].job_id, path.join(pluginDataDir, "jobs"));
    const [review] = readTelemetryEvents({ pluginDataDir, tool: "codex_review" });
    assert.equal(review.event, "tool_call");
    assert.equal(review.outcome.status, "timed_out");
    assert.equal(typeof review.outcome.exit_code, "number");
    assert.equal(review.outcome.exit_code, timedOut.exit_code);
    assert.match(review.outcome.error, /Codex timed out/);
    assert.deepEqual(review.signals, ["read_only_timeout"]);
  });

  it("journals local API validation and a terminal HTTP rejection after a 429 retry", async (t) => {
    const pluginDataDir = await makeTmpDir("mcp-api-telemetry-");
    const missing = await connectStdio(t, "mcp-api-server.mjs", {
      PLUGIN_DATA: pluginDataDir, OPENAI_SUITE_API_KEY: "skip"
    });
    const unavailable = await missing.callTool({ name: "openai_list_models", arguments: {} });
    assert.equal(unavailable.isError, true);
    const [auth] = readTelemetryEvents({ pluginDataDir });
    assert.equal(auth.source, "mcp_api");
    assert.equal(auth.event, "tool_call");
    assert.equal(auth.outcome.status, "failed");
    assert.equal(auth.outcome.error_code, "missing_api_key");
    assert.equal(auth.outcome.error, "Missing OpenAI API key.");
    assert.deepEqual(auth.signals, ["api_auth_error"]);

    const fixture = path.join(pluginDataDir, "mock-fetch.cjs");
    await fsp.writeFile(fixture, `
let count = 0;
globalThis.fetch = async () => ++count === 1
  ? new Response("", { status: 429, headers: { "Retry-After": "0" } })
  : new Response("private response body", { status: 403 });
`);
    const client = await connectStdio(t, "mcp-api-server.mjs", {
      PLUGIN_DATA: pluginDataDir, OPENAI_SUITE_API_KEY: "fixture-api-key",
      NODE_OPTIONS: "--require " + JSON.stringify(fixture.split(path.sep).join("/"))
    });
    const invalid = await client.callTool({
      name: "openai_image_generate", arguments: { prompt: "private image prompt", output_path: "out.bmp" }
    });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /Format mismatch/);
    const file = await client.callTool({
      name: "openai_audio_transcribe", arguments: { audio_path: path.join(pluginDataDir, "private-no-such-file.wav") }
    });
    assert.equal(file.isError, true);
    assert.match(file.content[0].text, /private-no-such-file/);
    const rejected = await client.callTool({
      name: "openai_responses", arguments: { input: "private test input", stream: false }
    });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /HTTP 403/);
    const [, format, unreadable, runtime] = readTelemetryEvents({ pluginDataDir });
    assert.equal(format.event, "validation_error");
    assert.deepEqual(format.signals, ["schema_validation_reject"]);
    assert.equal(unreadable.event, "tool_call");
    assert.equal(unreadable.outcome.error_code, "not_found");
    assert.deepEqual(unreadable.signals, []);
    assert.equal(runtime.event, "tool_call");
    assert.equal(runtime.outcome.error_code, 403);
    assert.equal(runtime.outcome.retries_429, 1);
    assert.deepEqual(runtime.signals, ["api_auth_error", "rate_limited_429"]);
    assert.doesNotMatch(await fsp.readFile(resolveEventsLogPath(pluginDataDir), "utf8"), /private |fixture-api-key/);
  });

  it("journals an aborted API request as cancelled", async (t) => {
    const pluginDataDir = await makeTmpDir("mcp-telemetry-abort-");
    const started = path.join(pluginDataDir, "started");
    const fixture = path.join(pluginDataDir, "mock-abort.cjs");
    await fsp.writeFile(fixture, `
globalThis.fetch = (_, { signal }) => new Promise((resolve, reject) => {
  require("node:fs").writeFileSync(${JSON.stringify(started)}, "");
  signal.addEventListener("abort", () => reject(new Error("Fixture fetch stopped")), { once: true });
});
`);
    const client = await connectStdio(t, "mcp-api-server.mjs", {
      PLUGIN_DATA: pluginDataDir, OPENAI_SUITE_API_KEY: "fixture-api-key",
      NODE_OPTIONS: "--require " + JSON.stringify(fixture.split(path.sep).join("/"))
    });
    const abort = new AbortController();
    const request = client.callTool({ name: "openai_list_models", arguments: {} }, undefined, { signal: abort.signal });
    const seen = assert.rejects(request, /abort|cancel/i);
    for (let i = 0; i < 100 && !await fsp.stat(started).catch(() => null); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(await fsp.stat(started));
    abort.abort();
    await seen;
    let rows = [];
    for (let i = 0; i < 100; i++) {
      rows = readTelemetryEvents({ pluginDataDir });
      if (rows.length) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(rows[0]?.event, "tool_call");
    assert.equal(rows[0].outcome.status, "cancelled");
    assert.deepEqual(rows[0].signals, []);
  });

  for (const transport of ["stdio", "in-memory"]) {
    it(`exposes every structured tail field through ${transport} MCP`, async t => {
      const data = await makeTmpDir("log-protocol-");
      const id = "mcp-log-protocol";
      const { file } = mcpLogFixture(t, id, transport === "stdio" ? path.join(data, "jobs") : JOBS_DIR);
      const row = { type: "item.started", item: { id: "s1", type: "command_execution", command: "fixture" } };
      await fsp.writeFile(file, jsonLog(row));
      let client;
      if (transport === "stdio") {
        client = await connectStdio(t, "mcp-codex-server.mjs", { PLUGIN_DATA: data });
      } else {
        client = new Client({ name: "tail-test", version: "1" });
        const [local, remote] = InMemoryTransport.createLinkedPair();
        await Promise.all([client.connect(local), createServer({ mode: "codex" }).connect(remote)]);
        t.after(() => client.close());
      }
      const args = { job_id: id };
      const call = (name, extra) => client.callTool({ name, arguments: { ...args, ...extra } });
      const { isError, structuredContent: tail } = await call("app_tail_job_log");
      assert.equal(isError, undefined);
      assert.deepEqual(tail, {
        ok: true, job_id: id, source: "mcp", text: JSON.stringify(row), truncated: false,
        entries: [{ id: "mcp:item:s1", kind: "command", status: "running", title: "Running command",
          summary: "fixture", detail: null, meta: null, timestamp: null }],
        summary: { total: 1, commands: 1, files: 0, tools: 0, messages: 0, errors: 0,
          warnings: 0, active_step: "Running command: fixture" }
      });
      assert.deepEqual((await call("app_get_job_detail")).structuredContent.tail, tail);
      assert.deepEqual((await call("app_tail_job_log", { max_chars: 5 })).structuredContent,
        { ...tail, text: tail.text.slice(-5), truncated: true });
    });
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

  it("persists completed reviews across restarts and only delivers their history to the app", async (t) => {
    const data = await makeTmpDir("history-protocol-");
    const repo = await createReviewRepo({ "example.txt": "original\n" });
    const output = path.join(data, "fixture-response.txt");
    const manifest = path.join(data, "reviews.json");
    const env = { PLUGIN_DATA: data, CODEX_HOME: path.join(data, "home"), FIXTURE_REVIEW_OUTPUT: output };
    const client = await connectStdio(t, "mcp-codex-server.mjs", env);
    async function review(args = {}) {
      const result = await client.callTool({ name: "codex_review", arguments: { cwd: repo, ...args } });
      assert.ok(!result.isError, result.content[0]?.text);
      return result.structuredContent;
    }
    assert.match((await review()).summary, /No changes to review/);
    await assert.rejects(fsp.stat(manifest), { code: "ENOENT" });
    await fsp.writeFile(path.join(repo, "example.txt"), "changed\n");
    const marker = "Other project review text";
    const finding = { title: marker + " finding", file: "example.txt", line: 1, severity: "P1", detail: "details", fix: "fix" };
    await fsp.writeFile(output, JSON.stringify({
      verdict: "NEEDS_CHANGES", summary: marker, findings: [finding], next_steps: ["verify the change"]
    }));
    const single = await review();
    const two = await review({ mode: "two-pass" });
    const plainText = marker + "\nPlain-text finding";
    await fsp.writeFile(output, plainText);
    const plain = await review({ structured: false });
    const plainTwo = await review({ mode: "two-pass", structured: false });
    const raw = await fsp.readFile(manifest, "utf8");
    const rows = JSON.parse(raw);
    assert.deepEqual(rows.map(row => row.review_id), [plainTwo, plain, two, single].map(row => row.review_id));
    assert.equal(new Set(rows.map(row => row.review_id)).size, 4);
    const [savedPlainTwo, savedPlain, savedTwo, savedSingle] = rows;
    assert.equal(savedSingle.review_id, single.job_id);
    assert.equal(savedSingle.summary, marker);
    assert.equal(savedSingle.verdict, "NEEDS_CHANGES");
    assert.equal(savedSingle.findings[0].title, finding.title);
    assert.equal(savedTwo.mode, "two-pass");
    assert.deepEqual(savedTwo.jobs.map(j => j.pass), ["bugs", "design"]);
    assert.deepEqual(savedTwo.pass_summaries.map(p => p.summary), [marker, marker]);
    assert.equal(savedTwo.findings.length, 1);
    assert.deepEqual(savedTwo.findings[0].passes, ["bugs", "design"]);
    assert.equal(savedPlain.summary, plainText);
    assert.deepEqual(savedPlainTwo.pass_summaries.map(p => p.summary), [plainText, plainText]);
    for (const row of [savedPlain, savedPlainTwo]) {
      assert.equal(row.structured, false);
      assert.equal(row.verdict, null);
      assert.deepEqual(row.findings, []);
      assert.ok((await fsp.readFile(row.output_file, "utf8")).includes(plainText));
    }
    await runGit(repo, ["restore", "example.txt"]);
    assert.match((await review()).summary, /No changes to review/);
    assert.equal(await fsp.readFile(manifest, "utf8"), raw);

    await client.close();
    const reader = await connectStdio(t, "mcp-codex-server.mjs", env);
    const call = (name, args = {}) => reader.callTool({ name, arguments: args });
    const refresh = await call("app_refresh_dashboard");
    assert.deepEqual(refresh.structuredContent.recent_reviews, rows);
    const { _meta, ...modelResult } = await call("openai_suite_dashboard");
    assert.deepEqual(_meta.recent_reviews, rows);
    for (const result of [modelResult, await call("codex_status"), await call("codex_status", { include_jobs: false })]) {
      assert.ok(!result.isError, result.content[0]?.text);
      assert.doesNotMatch(JSON.stringify(result), /recent_reviews|Other project review text/);
    }
  });

  it("inherits resume and fork models from rollouts, honors overrides, and defaults fresh runs to Sol", async (t) => {
    const data = await makeTmpDir("thread-model-");
    const home = path.join(data, "codex-home");
    const inherited = "gpt-6.2-astra";
    const defaultSol = "fixture-sol";
    const rolloutDir = path.join(home, "sessions", "2026", "01", "01");
    await fsp.mkdir(rolloutDir, { recursive: true });
    await fsp.writeFile(path.join(home, "config.toml"), 'model = "unrelated-local-default"\n');
    await fsp.writeFile(path.join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: defaultSol }] }));
    const recordedThread = "recorded-rollout-thread";
    await fsp.writeFile(path.join(rolloutDir, `rollout-${recordedThread}.jsonl`), [
      { type: "session_meta", payload: { id: recordedThread } },
      { type: "turn_context", payload: { model: "gpt-6-luna" } }
    ].map(row => JSON.stringify(row)).join("\n"));

    const client = await connectStdio(t, "mcp-codex-server.mjs", {
      PLUGIN_DATA: data, CODEX_HOME: home, FIXTURE_THREAD_MODEL: inherited, FIXTURE_ROLLOUT_DIR: rolloutDir
    });
    for (const [name, model, expected, ephemeral, threadOverride, expectFlag] of [
      ["codex_resume", undefined, "gpt-6-luna", false, recordedThread, true],
      ["codex_fork", undefined, "gpt-6-luna", false, recordedThread, true],
      ["codex_resume", undefined, inherited, false, "unindexed-resume-thread", false],
      ["codex_fork", undefined, inherited, false, "unindexed-fork-thread", false],
      ["codex_resume", "gpt-override", "gpt-override", false, "overridden-thread", true],
      ["codex_fork", "gpt-override", "gpt-override", false, "overridden-thread", true],
      ["codex_run", undefined, defaultSol, false, undefined, true],
      ["codex_resume", undefined, null, true, "unreported-thread", false],
      ["codex_fork", undefined, null, true, "unreported-thread", false]
    ]) {
      const thread = threadOverride;
      const args = { prompt: "Fixture", model, ephemeral, ...(name !== "codex_run" && { thread_id: thread }) };
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, result.content[0]?.text);
      const job = result.structuredContent;
      const { args: argv } = JSON.parse(await fsp.readFile(job.output_file, "utf8"));
      assert.deepEqual(argv.flatMap((arg, i) => arg === "-m" || arg === "--model" ? [argv[i + 1]] : []),
        expectFlag ? [expected] : [], `${name}:${thread}`);
      const record = readJobRecord(job.job_id, path.join(data, "jobs"));
      const ledger = (await fsp.readFile(path.join(data, "usage.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
      const billed = ledger.filter(row => row.job_id === job.job_id);
      assert.equal(billed.length, 1);
      const expectedThread = name === "codex_run" ? "fresh-thread" : name === "codex_fork" ? thread + "-fork" : thread;
      for (const row of [job, record, billed[0]]) {
        assert.equal(row.model, expected, name);
        assert.equal(row.thread_id, expectedThread);
      }
      assert.equal(billed[0].tool, name);
      assert.equal(billed[0].output_tokens, 7);
    }
  });

  it("reads the API server's private, secret-free status after each restart", async (t) => {
    const data = await makeTmpDir("shared-api-status-");
    const statusPath = path.join(data, "api-status.json");
    const codex = await connectStdio(t, "mcp-codex-server.mjs", { PLUGIN_DATA: data,
      OPENAI_API_KEY: "codex-process-only", CODEX_API_KEY: "codex-only", OPENAI_SUITE_API_KEY: "codex-setup-only" });
    const secret = "fixture-secret-for-api-process-only";
    for (const [setup, disabled, configured, source] of [
      [secret, false, true, "setup"], ["skip", false, false, "none"], ["", false, false, "none"],
      [secret, true, false, "disabled"]
    ]) {
      const api = await connectStdio(t, "mcp-api-server.mjs", { PLUGIN_DATA: data,
        OPENAI_SUITE_API_KEY: setup, OPENAI_SUITE_DISABLE_API: disabled ? "1" : "0" });
      const raw = await fsp.readFile(statusPath, "utf8");
      const report = JSON.parse(raw);
      assert.deepEqual(report, { configured: setup === secret, source: setup === secret ? "setup" : "none",
        disabled, updated_at: new Date(report.updated_at).toISOString() });
      assert.doesNotMatch(raw, /fixture-secret|codex-process-only/);
      if (process.platform !== "win32") assert.equal((await fsp.stat(statusPath)).mode & 0o777, 0o600);
      const status = await codex.callTool({ name: "codex_status", arguments: { include_jobs: false } });
      const snapshot = status.structuredContent;
      assert.deepEqual([snapshot.openai_api_key_configured, snapshot.openai_api_key_source, snapshot.openai_api_disabled],
        [configured, source, disabled]);
      assert.equal(await fsp.readFile(statusPath, "utf8"), raw);
      assert.ok(!JSON.stringify(status).includes(secret));
      if (configured) {
        const run = await runCodexFixture(codex, "codex_run", { prompt: "Check environment", use_api_key: false });
        assert.deepEqual([run.hasOpenAiApiKey, run.hasOpenAiSuiteApiKey, run.hasCodexApiKey], [false, false, false]);
      }
      await api.close();
    }
  });

  it("uses the current MCP turn's rollout counters while the CLI is still streaming", async (t) => {
    const data = await makeTmpDir("streaming-");
    const home = path.join(data, "codex-home");
    const dir = path.join(home, "sessions", "2026", "11", "04");
    await fsp.mkdir(dir, { recursive: true });
    const started = Date.now() - 1500;
    const thread = "streaming-thread";
    const job_id = "codex-streaming";
    const iso = ms => new Date(ms).toISOString();
    saveJobRecord({ job_id, thread_id: thread, started_at: iso(started), subcommand: "exec", status: "running",
      owner_pid: process.pid, usage: null }, path.join(data, "jobs"));
    const file = path.join(dir, "rollout-streaming.jsonl");
    async function writeTurn(start) {
      await fsp.writeFile(file, [
        { type: "session_meta", payload: { id: thread } },
        { type: "event_msg", timestamp: iso(start), payload: { type: "task_started" } },
        { type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { service_tier: "priority" } } },
        { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: throughputUsage } } }
      ].map(row => JSON.stringify(row)).join("\n"));
    }
    await writeTurn(started + 10);
    const client = await connectStdio(t, "mcp-codex-server.mjs", { PLUGIN_DATA: data, CODEX_HOME: home });
    const page = await client.callTool({ name: "codex_job_status", arguments: {} });
    const status = () => client.callTool({ name: "codex_job_status", arguments: { job_id } });
    const detail = await client.callTool({ name: "app_get_job_detail", arguments: { job_id } });
    assert.equal(page.structuredContent.jobs.length, 1);
    for (const job of [page.structuredContent.jobs[0], detail.structuredContent.job, (await status()).structuredContent]) {
      assert.equal(job.source, "mcp");
      assert.equal(job.speed_tier_label, "Fast");
      assert.equal(job.output_tokens_per_sec, Math.round(600000 / job.duration_ms) / 10);
    }
    await writeTurn(started - 10000);
    assert.equal((await status()).structuredContent.output_tokens_per_sec, null);
  });

  it("publishes live Codex counters and returns the same final metrics on launch, status, and detail", async (t) => {
    const data = await makeTmpDir("live-mcp-");
    const gate = path.join(data, "finish");
    const client = await connectStdio(t, "mcp-codex-server.mjs", { PLUGIN_DATA: data, FIXTURE_TURN_GATE: gate });
    const run = client.callTool({ name: "codex_run", arguments: { prompt: "Fixture", service_tier: "fast" } });
    let live;
    try {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const page = await client.callTool({ name: "codex_job_status", arguments: {} });
        live = page.structuredContent.jobs.find(job => job.thread_id === "live-mcp-thread");
        if (live?.output_tokens_per_sec > 0) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(live?.status, "running");
      assert.ok(live.duration_ms >= 250);
      assert.equal(live.output_tokens_per_sec, Math.round(600000 / live.duration_ms) / 10);
      assert.equal(live.tokens_per_sec, Math.round(3600000 / live.duration_ms) / 10);
    } finally {
      await fsp.writeFile(gate, "done");
      await run;
    }
    const { structuredContent: final, content } = await run;
    assert.equal(final.status, "completed");
    assert.match(content[0].text, /Generation speed: .+ output tok\/s/);
    const args = { job_id: final.job_id };
    const status = await client.callTool({ name: "codex_job_status", arguments: args });
    const detail = await client.callTool({ name: "app_get_job_detail", arguments: args });
    for (const job of [final, status.structuredContent, detail.structuredContent.job]) {
      assert.equal(job.service_tier, "fast");
      assert.equal(job.speed_tier_label, "Fast");
      assert.ok(job.duration_ms >= live.duration_ms);
      assert.equal(job.duration_ms, final.duration_ms);
      assert.equal(job.output_tokens_per_sec, Math.round(600000 / job.duration_ms) / 10);
      assert.equal(job.tokens_per_sec, Math.round(3600000 / job.duration_ms) / 10);
    }
  });

  it("excludes pre-resume tokens from MCP speed even when --last selects a local CLI session", async (t) => {
    const data = await makeTmpDir("resume-speed-");
    const home = path.join(data, "codex-home");
    const dir = path.join(home, "sessions", "2026", "11", "04");
    await fsp.mkdir(dir, { recursive: true });
    const id = "live-mcp-thread";
    await fsp.writeFile(path.join(dir, "rollout-local.jsonl"), [
      { type: "session_meta", payload: { id } },
      { type: "event_msg", payload: { type: "token_count", info: {
        total_token_usage: { input_tokens: 200, output_tokens: 40, reasoning_output_tokens: 30 }
      } } }
    ].map(row => JSON.stringify(row)).join("\n"));
    const gate = path.join(data, "finish");
    await fsp.writeFile(gate, "done");
    const client = await connectStdio(t, "mcp-codex-server.mjs", { PLUGIN_DATA: data,
      CODEX_HOME: home, FIXTURE_TURN_GATE: gate, FIXTURE_TURN_MIN_MS: "300" });
    const result = await client.callTool({ name: "codex_resume", arguments: { last: true, prompt: "Continue" } });
    assert.ok(!result.isError, result.content[0]?.text);
    const { job_id } = result.structuredContent;
    const status = await client.callTool({ name: "codex_job_status", arguments: { job_id } });
    for (const job of [result.structuredContent, status.structuredContent]) {
      assert.equal(job.usage.output_tokens, 60);
      assert.ok(job.duration_ms >= 250);
      assert.equal(job.output_tokens_per_sec, Math.round(200000 / job.duration_ms) / 10);
      assert.equal(job.tokens_per_sec, Math.round(1200000 / job.duration_ms) / 10);
    }
  });

  it("normalizes successful, nonzero, and non-JSON doctor output through both tools", async (t) => {
    const fixture = path.join(await makeTmpDir("doctor-"), "response.json");
    const client = await connectStdio(t, "mcp-codex-server.mjs", { FIXTURE_DOCTOR: fixture, TERM: "dumb" });
    const raw = doctorFixture();
    for (const [stdout, exitCode] of [[JSON.stringify(raw), 0], [JSON.stringify(raw), 1], ["old CLI output", 0], ["", 1]]) {
      await fsp.writeFile(fixture, JSON.stringify({ stdout, exitCode }));
      for (const [name, args] of [["app_run_doctor", {}], ["codex_status", { diagnose: true, include_jobs: false }]]) {
        const result = await client.callTool({ name, arguments: args });
        assert.ok(!result.isError, name);
        const { doctor } = result.structuredContent;
        assert.equal(doctor.overall_status, "warning");
        assert.equal(doctor.summary.error, 0);
        const config = doctor.checks.find(item => item.id === "codex-config");
        if (stdout.startsWith("{")) {
          assert.deepEqual(doctor.raw, raw);
          assert.equal(config.status, "ok");
        } else {
          assert.equal(doctor.raw, null);
          assert.equal(config.status, "warn");
          assert.match(config.detail, exitCode ? /could not finish/ : /unreadable/);
        }
      }
    }
  });

  for (const entry of ["mcp-codex-server.mjs", "mcp-api-server.mjs", "mcp-server.mjs"]) {
    it("validates app-only file opening and reveal through " + entry, async (t) => {
      const dir = await makeTmpDir("file-protocol-");
      const home = path.join(dir, "home");
      const brain = path.join(home, ".gemini", "antigravity", "brain", "conversation-id");
      const data = path.join(dir, "plugin-data");
      const tmp = path.join(dir, "allowed-tmp");
      const elsewhere = path.join(dir, "outside");
      await Promise.all([brain, data, tmp, elsewhere].map(folder => fsp.mkdir(folder, { recursive: true })));
      const icon = path.join(brain, "ui-icon.png");
      const tracked = path.join(elsewhere, "tracked image.png");
      const audio = path.join(data, "speech.mp3");
      const outside = path.join(elsewhere, "ordinary.txt");
      const launchLog = path.join(dir, "launches.jsonl");
      const mock = path.join(dir, "record-launch.cjs");
      // Intercept the actual spawn boundary on every OS, including explorer.exe on Windows.
      await fsp.writeFile(mock, [
        'const { EventEmitter } = require("node:events");',
        'require("node:child_process").spawn = (cmd, args, options) => {',
        '  const hasKey = Object.keys(options.env).some(k => /^(OPENAI_API_KEY|OPENAI_SUITE_API_KEY|CODEX_API_KEY)$/i.test(k));',
        '  require("node:fs").appendFileSync(process.env.LAUNCH_LOG, JSON.stringify({ cmd, args, shell: options.shell, hasKey }) + "\\n");',
        '  const child = new EventEmitter();',
        '  process.nextTick(() => child.emit("exit", 0));',
        '  return child;',
        '};',
        'require("node:module").syncBuiltinESMExports();'
      ].join("\n"));
      await Promise.all([icon, tracked, audio, outside].map(p => fsp.writeFile(p, "inert fixture")));
      const moved = path.join(elsewhere, "moved.png");
      await fsp.writeFile(path.join(data, "assets.json"), JSON.stringify([
        { asset_id: "tracked", path: tracked }, { asset_id: "moved", path: moved }
      ]));
      const client = await connectStdio(t, entry, { PLUGIN_DATA: data, CODEX_HOME: path.join(home, ".codex"),
        HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp, LAUNCH_LOG: launchLog,
        OPENAI_API_KEY: "fixture", CODEX_API_KEY: "fixture", OPENAI_SUITE_API_KEY: "fixture",
        NODE_OPTIONS: "--require " + JSON.stringify(mock.split(path.sep).join("/")) });
      const tool = (await client.listTools()).tools.find(item => item.name === "app_open_local_file");
      assert.deepEqual(tool?._meta?.ui?.visibility, ["app"]);
      const call = (filename, reveal = false) => client.callTool({
        name: "app_open_local_file", arguments: { path: filename, reveal }
      });
      const expectedLaunches = [];
      for (const [p, reveal] of [[icon, false], [audio, false], [tracked, false], [tracked, true]]) {
        const canonical = await fsp.realpath(p);
        const result = await call(p, reveal);
        assert.ok(!result.isError, result.content[0]?.text);
        assert.deepEqual(result.structuredContent, { ok: true, opened: true, method: "os", path: canonical, reveal });
        const mac = process.platform === "darwin", win = process.platform === "win32";
        const cmd = mac ? "open" : win ? "explorer.exe" : "xdg-open";
        const args = !reveal ? [canonical] : mac ? ["-R", canonical] : win ? ["/select," + canonical] : [path.dirname(canonical)];
        expectedLaunches.push({ cmd, args, shell: false, hasKey: false });
      }
      const denied = ["relative.txt", icon + "\0", icon + "\n", icon + "\x7f", brain, path.join(brain, "missing"), outside];
      for (const name of [".env", "auth.json", "example.sh", "example.EXE", "example.bat", "example.desktop", "example.command"]) {
        const file = path.join(brain, name);
        await fsp.writeFile(file, "inert fixture");
        denied.push(file);
      }
      if (process.platform !== "win32") {
        await fsp.symlink(outside, moved);
        denied.push(moved);
        const executable = path.join(brain, "notes.txt");
        await fsp.writeFile(executable, "inert fixture", { mode: 0o755 });
        const control = path.join(brain, "notes\x7f.txt");
        await fsp.writeFile(control, "inert fixture");
        const mislabeled = path.join(brain, "text-with-media-extension.png");
        await fsp.writeFile(mislabeled, "inert plain text", { mode: 0o755 });
        denied.push(executable, control, mislabeled);
        for (const [i, dest] of [outside, path.join(brain, ".env"), path.join(brain, "auth.json"), control].entries()) {
          const link = path.join(brain, "link-" + i + ".png");
          await fsp.symlink(dest, link);
          denied.push(link);
          assert.equal((await call(link, true)).isError, true);
        }
      }
      for (const p of denied) {
        const result = await call(p);
        assert.equal(result.isError, true, JSON.stringify(p));
        assert.equal(result.structuredContent.ok, false);
      }
      const launches = (await fsp.readFile(launchLog, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      assert.deepEqual(launches, expectedLaunches);
    });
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
      if (name === "codex_review") {
        assert.ok(args.includes('service_tier="default"'), "codex_review must default to service_tier=default");
        assert.equal(args.includes("fast_mode"), false, "codex_review must not enable fast_mode by default");
      }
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

  async function mountApp({ callServerTool, request, toolName = "codex_status", assetKey, setupDom, built = false }) {
    const { runInNewContext } = await import("node:vm");
    const nodes = new Map();
    const handlers = new Map();
    const documentHandlers = new Map();
    const windowHandlers = new Map();
    let renderCount = 0;
    const tab = {
      dataset: { view: "dashboard" },
      getAttribute: () => "panel-dashboard",
      setAttribute: () => { renderCount++; }
    };
    const element = {
      addEventListener() {}, contains: () => false, querySelectorAll: () => [], querySelector: () => null,
      focus() { document.activeElement = this; }
    };
    const root = {
      ...element,
      append(child) { child.parentElement = this; },
      addEventListener: (name, handler) => handlers.set(name, handler),
      querySelectorAll: (selector) => selector === ".tab" ? [tab] : [],
      querySelector(selector) {
        if (!nodes.has(selector)) nodes.set(selector, {
          ...element,
          querySelectorAll(query) {
            return assetKey && query === "[data-asset-key]" && this.innerHTML?.includes('data-asset-key="' + assetKey + '"')
              ? [{ dataset: { assetKey } }] : [];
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
      getHostContext() { return { toolInfo: { tool: { name: toolName } } }; }
      callServerTool(params) { return callServerTool(params); }
      request(params) { return request(params); }
    }
    const document = {
      ...element, hidden: false, getElementById: () => root,
      addEventListener: (name, handler) => documentHandlers.set(name, handler)
    };
    const timers = new Map();
    let now = Date.parse("2026-01-01T10:00:00Z");
    let nextTimerId = 0;
    const browserGlobals = setupDom?.({ document, root, nodes, element });
    const window = {
      addEventListener: (name, handler) => windowHandlers.set(name, handler),
      removeEventListener: name => windowHandlers.delete(name)
    };
    const context = {
      document, window,
      AbortController, URL, HTMLInputElement: class {}, ...browserGlobals,
      Date: class extends Date { static now() { return now; } },
      clearTimeout: id => timers.delete(id),
      setTimeout(callback, delay) {
        const id = ++nextTimerId;
        timers.set(id, { callback, dueAt: now + delay });
        return id;
      }
    };
    if (built) {
      const html = await fsp.readFile(path.join(PLUGIN_ROOT, "ui/dist/app.html"), "utf8");
      const send = message => windowHandlers.get("message")({
        source: window.parent, data: { jsonrpc: "2.0", ...message }
      });
      window.parent = {
        postMessage({ id, method, params }) {
          if (method === "ui/notifications/initialized" || method === "ui/notifications/size-changed") return;
          let result;
          if (method === "ui/initialize") {
            result = { protocolVersion: params.protocolVersion, hostInfo: { name: "test-host", version: "1" },
              hostCapabilities: { serverTools: {}, updateModelContext: { text: {} } },
              hostContext: { toolInfo: { tool: { name: toolName, inputSchema: { type: "object" } } } } };
          } else {
            assert.equal(method, "tools/call");
            result = { content: [], ...callServerTool(params) };
          }
          queueMicrotask(() => send({ id, result }));
        }
      };
      bridge = { ontoolresult: result => send({ method: "ui/notifications/tool-result", params: { content: [], ...result } }) };
      runInNewContext(html.match(/<script>([\s\S]+?)<\/script>/)[1], {
        ...context, TextEncoder, TextDecoder, URLSearchParams, structuredClone, queueMicrotask,
        requestAnimationFrame() {}, ResizeObserver: class { observe() {} }
      });
    } else {
      const [{ transform }, { z }, source] = await Promise.all([
        import("esbuild"), import("zod"), fsp.readFile(path.join(PLUGIN_ROOT, "ui/src/app.js"), "utf8")
      ]);
      const { code } = await transform(source, { format: "cjs" });
      runInNewContext(code, { ...context, require: name => name === "@modelcontextprotocol/ext-apps" ? { App: TestApp } : { z } });
    }
    await new Promise(setImmediate);
    const click = (action, data = {}) => handlers.get("click")({
      target: { closest: () => ({ dataset: { action, ...data } }) }
    });
    const change = (action, value, props) => handlers.get("change")({ target: { dataset: { action }, value, ...props } });
    const input = (action, value) => handlers.get("input")({ target: { dataset: { action }, value, closest: () => null } });
    const keydown = (key, target) => documentHandlers.get("keydown")({ key, target, preventDefault() {} });
    const setHidden = (hidden) => {
      document.hidden = hidden;
      documentHandlers.get("visibilitychange")();
    };
    const windowEvent = (name) => windowHandlers.get(name)?.();
    const advanceTime = async (ms) => {
      const end = now + ms;
      for (;;) {
        const next = [...timers].sort((a, b) => a[1].dueAt - b[1].dueAt)[0];
        if (!next || next[1].dueAt > end) break;
        const [id, { callback, dueAt }] = next;
        now = dueAt;
        timers.delete(id);
        callback();
        await new Promise(setImmediate);
      }
      now = end;
    };
    return { bridge, click, change, input, keydown, nodes, setHidden, windowEvent, advanceTime, renderCount: () => renderCount };
  }

  async function mountJobLog(tail, { status = "running", clipboard, execCommand } = {}) {
    const calls = [];
    const fixture = { tail, job: { job_id: "log-job", source: "mcp", status } };
    const dashboard = () => ({ view: "dashboard", recent_jobs: [fixture.job], recent_assets: [],
      active_job_count: Number(fixture.job.status === "running") });
    const ui = await mountApp({
      callServerTool({ name, arguments: args }) {
        calls.push({ name, args });
        const responses = { app_refresh_dashboard: dashboard(), app_get_job_detail: { job: fixture.job },
          app_tail_job_log: fixture.tail };
        assert.ok(Object.hasOwn(responses, name), name);
        return { structuredContent: responses[name] };
      },
      setupDom({ document, root, element }) {
        const dialog = root.querySelector("dialog");
        const content = root.querySelector(".live-log-content");
        Object.assign(dialog, {
          querySelector: s => s === ".log-tail" ? content.querySelector(s) : root.querySelector(s),
          showModal() { this.open = true; }, append: root.append
        });
        document.activeElement = document.body = {};
        document.createElement = tag => {
          assert.equal(tag, "textarea");
          return { ...element, select() { document.activeElement = this; }, remove() { this.parentElement = null; } };
        };
        document.execCommand = cmd => execCommand(cmd, document.activeElement);
        fixture.document = document;
        fixture.root = root;
        return { navigator: { clipboard }, CSS: { escape: s => s } };
      }
    });
    ui.bridge.ontoolresult({ structuredContent: dashboard() });
    ui.click("open-job", { jobId: fixture.job.job_id });
    await new Promise(setImmediate);
    return { ...ui, fixture, calls, content: ui.nodes.get(".live-log-content") };
  }

  it("ships the live log renderer and stylesheet built from the current UI sources", async () => {
    const [{ build }, html, css] = await Promise.all([import("esbuild"),
      fsp.readFile(path.join(PLUGIN_ROOT, "ui/dist/app.html"), "utf8"),
      fsp.readFile(path.join(PLUGIN_ROOT, "ui/src/styles.css"), "utf8")]);
    const bundle = await build({ absWorkingDir: PLUGIN_ROOT, entryPoints: ["ui/src/app.js"], bundle: true,
      format: "iife", platform: "browser", target: "es2022", minify: true, write: false });
    const normalized = html.replaceAll("\r\n", "\n");
    assert.ok(normalized.includes("<script>" + bundle.outputFiles[0].text.replace(/<\/script/gi, "<\\/script").replaceAll("\r\n", "\n") + "</script>"),
      "rebuild ui/dist/app.html after changing ui/src/app.js");
    assert.ok(normalized.includes("<style>" + css.replaceAll("\r\n", "\n") + "</style>"));
  });

  it("renders a live summary and treats every untrusted feed field and raw text as literal text", async () => {
    const mark = `"'<tag>&`;
    const escaped = "&quot;&#39;&lt;tag&gt;&amp;";
    const entry = { kind: "command", status: "running" };
    for (const key of ["id", "title", "detail", "summary", "meta"]) entry[key] = key + mark;
    const { nodes, content, fixture } = await mountJobLog({ entries: [entry], text: "raw" + mark, truncated: true,
      summary: { active_step: "active" + mark, commands: 1, files: 2, warnings: 1, errors: 2 } });
    assert.match(fixture.root.innerHTML, /<h3 id="live-log-title">Live Log Tail<\/h3>/);
    assert.equal(nodes.get(".live-log-status").textContent, "active" + mark);
    assert.equal(nodes.get(".live-log-title .live").hidden, false);
    assert.ok(!fixture.root.innerHTML.includes("live-log-counts"));
    assert.equal(nodes.has(".live-log-counts"), false);
    const html = content.innerHTML;
    assert.ok(!html.includes("<tag>"));
    for (const attr of ["data-log-id", "data-entry-id"]) assert.ok(html.includes(attr + '="id' + escaped + '"'));
    for (const key of ["title", "summary", "meta", "detail", "raw"]) assert.ok(html.includes(key + escaped), key);
    assert.match(html, /class="log-feed log-tail"[^>]+role="region"/);
    assert.match(html, />LIVE<\/span>/);
    assert.match(html, /Raw log \(JSONL \/ stderr · latest lines\)/);
  });

  it("filters all six activity categories and clears an empty selection", async () => {
    const entries = [
      ["command", "error"], ["file", "ok"], ["message", "info"], ["complete", "ok"], ["tool", "info"], ["warning", "warn"]
    ].map(([kind, status]) => ({ id: kind, title: kind, kind, status }));
    const { click, content, fixture, advanceTime } = await mountJobLog({ entries, summary: { tools: 1, warnings: 1 } });
    for (const [label, expected] of [
      ["All", entries.map(e => e.id)], ["Commands", ["command"]], ["Files", ["file"]],
      ["Messages", ["message", "complete"]], ["Tools", ["tool"]], ["Issues", ["command", "warning"]]
    ]) {
      const filter = label.toLowerCase();
      assert.ok(content.innerHTML.includes(">" + label + " (" + expected.length + ")</button>"));
      click("filter-job-log", { filter });
      assert.ok(content.innerHTML.includes('data-focus="log-filter-' + filter + '" aria-pressed="true"'));
      assert.deepEqual([...content.innerHTML.matchAll(/data-log-id="([^"]+)"/g)].map(m => m[1]), expected);
    }
    fixture.tail = { entries: [entries[1]], summary: { files: 1 } };
    await advanceTime(3500);
    assert.match(content.innerHTML, /aria-pressed="true">Issues \(0\)/);
    assert.match(content.innerHTML, /No matching log entries/);
    assert.match(content.innerHTML, /data-filter="all"\s+data-focus="log-clear-filter">Clear filter/);
    click("filter-job-log", { filter: "all" });
    assert.match(content.innerHTML, /aria-pressed="true">All \(1\)/);
    assert.match(content.innerHTML, /data-log-id="file"/);
  });

  it("keeps disclosures, filter, focus and scroll anchor through a changed 3.5s poll and skips quiet redraws", async () => {
    const command = id => ({ id, kind: "command", status: "ok", title: id, detail: "output" });
    const tail = { entries: ["one", "two", "three"].map(command), text: "raw lines", summary: { commands: 3 } };
    const { click, nodes, calls, advanceTime, fixture, content } = await mountJobLog(tail);
    click("filter-job-log", { filter: "commands" });
    const body = nodes.get(".dialog-body");
    body.scrollTop = 73;
    // The VM has no layout engine. Give the renderer a viewport with 100px
    // rows. Replacing innerHTML detaches focus and resets the new viewport.
    const { document } = fixture;
    const makeLayout = (html) => {
      const log = { scrollTop: 0, clientHeight: 100, getBoundingClientRect: () => ({ top: 10 }) };
      const rows = [...html.matchAll(/data-log-id="([^"]+)"/g)].map(([_, id], i) => ({
        dataset: { logId: id }, getBoundingClientRect: () => ({ top: 10 + i * 100 - log.scrollTop, bottom: 110 + i * 100 - log.scrollTop })
      }));
      log.scrollHeight = rows.length * 100;
      log.querySelectorAll = () => rows;
      log.querySelector = s => rows.find(row => s === '[data-log-id="' + row.dataset.logId + '"]');
      const raw = { matches: s => s === ".log-raw", open: /class="doctor-raw log-raw" open/.test(html) };
      const detail = { dataset: { entryId: "two" }, matches: s => s === ".log-entry-detail",
        open: /data-entry-id="two" open/.test(html) };
      const pre = key => ({ dataset: { focus: key }, scrollTop: 0, focus() { document.activeElement = this; } });
      return { log, raw, detail, output: pre("log-output-two"), rawPre: pre("log-raw-pre") };
    };
    let html = content.innerHTML;
    let layout = makeLayout(html);
    let writes = 0;
    Object.defineProperty(content, "innerHTML", { get: () => html, set(value) {
      writes++;
      html = value;
      layout = makeLayout(html);
      document.activeElement = document.body;
      body.scrollTop = 0;
    } });
    content.contains = node => [layout.output, layout.rawPre].includes(node);
    content.querySelectorAll = s => {
      if (s === "details") return [layout.raw, layout.detail];
      if (s === "details[open] .pre-box[data-focus]") return [
        ...(layout.raw.open ? [layout.rawPre] : []), ...(layout.detail.open ? [layout.output] : [])
      ];
      return [];
    };
    content.querySelector = s => s === ".log-tail" ? layout.log :
      [layout.output, layout.rawPre].find(pre => s === '[data-focus="' + pre.dataset.focus + '"]');
    layout.raw.open = layout.detail.open = true;
    layout.rawPre.scrollTop = 47;
    layout.output.scrollTop = 28;
    layout.log.scrollTop = 120; // "two" is 20px above the viewport.
    layout.output.focus();
    const tails = () => calls.filter(c => c.name === "app_tail_job_log").length;
    await advanceTime(3499);
    assert.equal(tails(), 1);
    await advanceTime(1);
    assert.equal(tails(), 2);
    assert.equal(writes, 0);
    fixture.tail = { ...tail, summary: { ...tail.summary, active_step: "A new live step" } };
    await advanceTime(3500);
    assert.equal(nodes.get(".live-log-status").textContent, "A new live step");
    assert.equal(writes, 0);
    fixture.tail = { ...tail, entries: [command("new"), ...tail.entries] };
    await advanceTime(3500);
    assert.equal(writes, 1);
    assert.match(html, /aria-pressed="true">Commands \(4\)/);
    assert.equal(layout.raw.open, true);
    assert.equal(layout.detail.open, true);
    assert.equal(layout.log.scrollTop, 220);
    assert.equal(body.scrollTop, 73);
    assert.equal(layout.rawPre.scrollTop, 47);
    assert.equal(layout.output.scrollTop, 28);
    assert.equal(document.activeElement, layout.output);
    // Readers at the bottom follow new output.
    layout.log.scrollTop = layout.log.scrollHeight - layout.log.clientHeight;
    fixture.tail = { ...tail, entries: [...fixture.tail.entries, command("last")] };
    await advanceTime(3500);
    assert.ok(layout.log.scrollTop >= layout.log.scrollHeight - layout.log.clientHeight);
  });

  it("drops stale live indicators on completion and manually refreshes a finished job", async () => {
    const entry = { id: "cmd", kind: "command", title: "Command", status: "running" };
    const { click, advanceTime, fixture, content, calls, nodes } = await mountJobLog({
      entries: [entry], text: "first", summary: { active_step: "Last live command" }
    });
    fixture.job = { ...fixture.job, status: "completed" };
    await advanceTime(3500);
    assert.equal(nodes.get(".live-log-title .live").hidden, true);
    assert.equal(nodes.get(".live-log-status").textContent, "1 recent step");
    assert.doesNotMatch(content.innerHTML, />LIVE</);
    const count = () => calls.filter(c => c.name === "app_tail_job_log").length;
    const before = count();
    await advanceTime(10000);
    assert.equal(count(), before);
    const refresh = nodes.get('[data-action="refresh-job-log"]');
    assert.match(fixture.root.innerHTML, /<button[^>]+data-action="refresh-job-log"[^>]*>Refresh<\/button>/);
    assert.equal(refresh.disabled, false);
    refresh.focus();
    fixture.tail = { entries: [], text: "manual replacement" };
    click("refresh-job-log");
    assert.equal(refresh.disabled, true);
    fixture.document.activeElement = fixture.document.body; // Native disabled buttons relinquish focus.
    await new Promise(setImmediate);
    assert.equal(refresh.disabled, false);
    assert.equal(fixture.document.activeElement, refresh);
    assert.equal(count(), before + 1);
    assert.match(content.innerHTML, /manual replacement/);
    assert.doesNotMatch(content.innerHTML, /data-log-id=/);
  });

  it("copies structured raw text and falls back to selecting a temporary field for a legacy tail", async () => {
    const copied = [];
    const raw = "<literal> & text\nnext";
    const ui = await mountJobLog({ text: raw, entries: [] }, {
      clipboard: { writeText: async value => copied.push(value) }
    });
    assert.match(ui.content.innerHTML, /data-action="copy-raw-log"/);
    ui.click("copy-raw-log");
    await new Promise(setImmediate);
    assert.deepEqual(copied, [raw]);
    assert.equal(ui.nodes.get(".toast").textContent, "Copied raw log");

    let field;
    let allowCopy = true;
    const legacy = await mountJobLog({ text: raw }, {
      status: "completed", clipboard: { writeText() { throw new Error("Permission denied"); } },
      execCommand(cmd, selection) {
        assert.equal(cmd, "copy");
        assert.equal(selection.parentElement, legacy.nodes.get("dialog"));
        assert.equal(selection.readOnly, true);
        field = selection;
        return allowCopy;
      }
    });
    assert.match(legacy.content.innerHTML, /class="pre-box log-tail"[\s\S]*&lt;literal&gt; &amp; text\nnext/);
    assert.doesNotMatch(legacy.content.innerHTML, /class="log-feed|<details|data-action="filter-job-log"/);
    assert.equal(legacy.nodes.get(".live-log-status").textContent, "Showing the raw activity log.");
    const focused = legacy.nodes.get('[data-action="refresh-job-log"]');
    focused.focus();
    for (allowCopy of [true, false]) {
      legacy.click("copy-raw-log");
      await new Promise(setImmediate);
      assert.equal(field.value, raw);
      assert.equal(field.parentElement, null);
      assert.equal(legacy.fixture.document.activeElement, focused);
      assert.equal(legacy.nodes.get(".toast").textContent, allowCopy ? "Copied raw log" : "Select the raw log text to copy it.");
    }
    legacy.fixture.tail = { lines: ["legacy first", "legacy last"] };
    legacy.click("refresh-job-log");
    await new Promise(setImmediate);
    assert.match(legacy.content.innerHTML, /legacy first\nlegacy last<\/pre>/);
  });

  it("polls a visible dashboard at the idle cadence and follows discovered active jobs across views", async () => {
    const idle = { view: "dashboard", active_job_count: 0, recent_jobs: [], recent_assets: [], recent_reviews: [] };
    let snapshot = idle;
    let calls = 0;
    const ui = await mountApp({
      callServerTool({ name }) {
        assert.equal(name, "app_refresh_dashboard");
        calls++;
        return { structuredContent: snapshot };
      }
    });
    ui.bridge.ontoolresult({ structuredContent: idle });
    await ui.advanceTime(9999);
    assert.equal(calls, 0);
    ui.windowEvent("blur");
    snapshot = { ...idle, active_job_count: 1, total_jobs_count: 1,
      recent_jobs: [{ job_id: "new-cli-job", source: "codex-cli", status: "running" }] };
    await ui.advanceTime(1);
    assert.equal(calls, 1);
    assert.match(ui.nodes.get("#panel-dashboard").innerHTML, /data-job-id="new-cli-job"/);

    ui.click("switch-view", { view: "code_review" });
    await ui.advanceTime(3499);
    assert.equal(calls, 1);
    snapshot = idle;
    await ui.advanceTime(1);
    assert.equal(calls, 2);

    ui.click("switch-view", { view: "dashboard" });
    assert.equal(calls, 2);
    await ui.advanceTime(2999);
    ui.click("switch-view", { view: "code_review" });
    ui.click("switch-view", { view: "dashboard" });
    assert.equal(calls, 2);
    await ui.advanceTime(1);
    ui.click("switch-view", { view: "code_review" });
    ui.click("switch-view", { view: "dashboard" });
    assert.equal(calls, 3);
    await new Promise(setImmediate);

    ui.click("switch-view", { view: "code_review" });
    await ui.advanceTime(20000);
    assert.equal(calls, 3);
    ui.click("switch-view", { view: "dashboard" });
    assert.equal(calls, 4);
    await new Promise(setImmediate);
    ui.setHidden(true);
    await ui.advanceTime(20000);
    assert.equal(calls, 4);
  });

  it("loads missing Review history and observes the cooldown for an empty response in the shipped app", async () => {
    const snapshot = { view: "dashboard", recent_jobs: [], recent_assets: [] };
    let response = snapshot;
    let calls = 0;
    const ui = await mountApp({ built: true, callServerTool({ name }) {
      assert.equal(name, "app_refresh_dashboard");
      calls++;
      return { structuredContent: response };
    } });
    const tab = view => ui.click("switch-view", { view });
    ui.bridge.ontoolresult({ structuredContent: { view: "dashboard", recent_jobs: [] } });
    await new Promise(setImmediate);
    assert.equal(calls, 1); // The status view fetched assets, but its response lacked reviews.
    response = { ...snapshot, recent_reviews: [] };
    tab("code_review");
    await new Promise(setImmediate);
    assert.equal(calls, 2);
    assert.match(ui.nodes.get("#panel-code_review").innerHTML, /No code reviews recorded yet/);
    tab("dashboard");
    await ui.advanceTime(2999);
    tab("code_review");
    assert.equal(calls, 2);
    tab("dashboard");
    ui.bridge.ontoolresult({ structuredContent: snapshot });
    await new Promise(setImmediate); // A partial snapshot must not reset review freshness.
    await ui.advanceTime(1);
    response = { ...snapshot, recent_reviews: [{ review_id: "fresh", created_at: "2026-01-01", summary: "First saved review" }] };
    tab("code_review");
    await new Promise(setImmediate);
    assert.equal(calls, 3);
    assert.match(ui.nodes.get("#panel-code_review").innerHTML, /First saved review/);
    assert.doesNotMatch(ui.nodes.get("#panel-code_review").innerHTML, /No review loaded|No code reviews recorded/);
  });

  it("keeps Review filters on a quiet poll, follows the latest review, and honors the picker in the shipped app", async () => {
    function saved(id, day) {
      return { review_id: id, created_at: `2026-01-0${day}T12:00:00Z`, verdict: "NEEDS_CHANGES", summary: id + " summary",
        findings: [
          { title: id + " first", severity: "P1", pass: "bugs" },
          { title: id + " second", severity: "P2", pass: "design" }
        ] };
    }
    const [older, latest, newer, newest] = ["older", "latest", "newer", "newest"].map((id, i) => saved(id, i + 1));
    const snapshot = { view: "dashboard", recent_jobs: [], active_job_count: 1, recent_assets: [] };
    let response = snapshot;
    let calls = 0;
    const ui = await mountApp({ built: true, toolName: "openai_suite_dashboard", callServerTool({ name }) {
      assert.equal(name, "app_refresh_dashboard");
      calls++;
      return { structuredContent: response };
    } });
    // The launcher sends history out of band. Its automatic asset refresh is partial.
    ui.bridge.ontoolresult({ structuredContent: { view: "dashboard", recent_jobs: [] }, _meta: { recent_reviews: [latest, older] } });
    await new Promise(setImmediate);
    assert.equal(calls, 1);
    ui.click("switch-view", { view: "code_review" });
    const html = () => ui.nodes.get("#panel-code_review").innerHTML;
    assert.match(html(), /latest summary/);
    assert.doesNotMatch(html(), /No review loaded|No code reviews recorded|older summary/);
    const filter = () => {
      ui.change("filter-sev", "P1");
      ui.change("filter-pass", "bugs");
      ui.input("search-findings", "first");
      ui.change("select-finding", "", { checked: true, dataset: { action: "select-finding", index: "0" } });
    };
    const assertFiltered = () => {
      assert.match(html(), /value="P1"\s+selected/);
      assert.match(html(), /value="bugs"\s+selected/);
      assert.match(html(), /value="first" data-action="search-findings"/);
      assert.match(html(), /aria-label="Select latest first"\s+data-action="select-finding"[^>]+\schecked>/);
      assert.match(html(), /latest first/);
      assert.doesNotMatch(html(), /latest second/);
    };
    const assertReset = id => {
      assert.ok(html().includes(id + " first") && html().includes(id + " second"));
      assert.equal((html().match(/value="ALL"\s+selected/g) || []).length, 2);
      assert.match(html(), /value="" data-action="search-findings"/);
      assert.doesNotMatch(html(), /data-focus="select-\d+"\s+checked/);
    };
    filter();
    response = { ...snapshot, recent_reviews: [{ ...latest, summary: "updated in place", findings: [...latest.findings].reverse() }, older] };
    await ui.advanceTime(3500);
    assert.match(html(), /updated in place/);
    assertFiltered();
    response = { ...snapshot, recent_reviews: [{ ...latest, findings: [latest.findings[1]] }, older] };
    await ui.advanceTime(3500);
    assert.match(html(), /No findings match the current filter/);
    assert.doesNotMatch(html(), /Attach to Context \(1\)/);
    response = { ...snapshot, recent_reviews: [newer, latest, older] };
    await ui.advanceTime(3500);
    assertReset("newer");
    assert.doesNotMatch(html(), /latest first/);
    filter();
    ui.change("select-review", "older");
    assertReset("older");
    assert.doesNotMatch(html(), /newer first/);
    response = { ...snapshot, recent_reviews: [older] };
    await ui.advanceTime(3500);
    response = { ...snapshot, recent_reviews: [newest, newer] };
    await ui.advanceTime(3500);
    assert.match(html(), /value="older"\s+selected/);
    assertReset("older");
    ui.change("select-review", "newest");
    assertReset("newest");
    assert.doesNotMatch(html(), /older first/);
  });

  it("renders plain-text Review history and escapes picker, metadata, summary and file attributes in the shipped app", async () => {
    const special = `"'<tag>&`;
    const escaped = "&quot;&#39;&lt;tag&gt;&amp;";
    const plain = { review_id: "id" + special, created_at: "2026-01-02", structured: false,
      verdict: "verdict" + special, cwd: "/project/folder" + special, summary: "Line 1\nLine 2" + special,
      mode: "mode" + special, scope: "scope" + special, output_file: "/out" + special, findings: [],
      service_tier: special, speed_tier_label: special, risk_signals: ["risk" + special] };
    const older = { review_id: "older", created_at: "2026-01-01", verdict: "APPROVE" };
    const ui = await mountApp({ built: true, callServerTool: () => assert.fail("Unexpected refresh") });
    ui.bridge.ontoolresult({ structuredContent: { view: "dashboard", recent_jobs: [], recent_assets: [] },
      _meta: { recent_reviews: [plain, older] } });
    await new Promise(setImmediate);
    ui.click("switch-view", { view: "code_review" });
    const html = ui.nodes.get("#panel-code_review").innerHTML;
    for (const fragment of ['value="id' + escaped + '"', "selected>REVIEW · folder" + escaped, ">mode" + escaped,
      ">scope" + escaped, ">risk" + escaped, 'data-file="/out' + escaped + '"', 'data-cwd="/project/folder' + escaped + '"',
      'data-origin="review-id' + escaped + '-output"', "Line 1\nLine 2" + escaped,
      'class="sub mono review-cwd">/project/folder' + escaped + '</div>']) {
      assert.ok(html.includes(fragment), fragment);
    }
    assert.match(html, /class="section-header review-header-bar"[\s\S]*class="toolbar review-toolbar"[\s\S]*<\/div>\s*<div class="sub mono review-cwd">/);
    assert.match(html, /verdict-banner verdict-REVIEW/);
    assert.doesNotMatch(html, /<tag>|verdict&quot;|No review loaded|No findings in this review|filter-sev|tier-badge/);
  });

  it("keeps an inline no-change review visible during polling and still offers the saved review", async () => {
    const saved = { review_id: "saved", created_at: "2026-01-01", verdict: "BLOCK", summary: "Earlier review" };
    const snapshot = { view: "dashboard", recent_jobs: [], active_job_count: 1, recent_assets: [], recent_reviews: [saved] };
    const ui = await mountApp({ built: true, callServerTool: () => ({ structuredContent: snapshot }) });
    ui.bridge.ontoolresult({ structuredContent: snapshot });
    await new Promise(setImmediate);
    ui.bridge.ontoolresult({ structuredContent: { view: "code_review", verdict: "APPROVE", summary: "No changes to review." } });
    await new Promise(setImmediate);
    await ui.advanceTime(3500);
    const panel = ui.nodes.get("#panel-code_review");
    assert.match(panel.innerHTML, /No changes to review\./);
    assert.match(panel.innerHTML, /<option value="" selected disabled>Current review/);
    ui.change("select-review", "saved");
    assert.match(panel.innerHTML, /Earlier review/);
  });

  it("quietly refreshes immediately on visibility and focus return after the cooldown", async () => {
    const snapshot = { view: "dashboard", active_job_count: 0, recent_jobs: [], recent_assets: [] };
    let calls = 0;
    const ui = await mountApp({
      callServerTool({ name }) {
        assert.equal(name, "app_refresh_dashboard");
        calls++;
        return { structuredContent: snapshot };
      }
    });
    ui.bridge.ontoolresult({ structuredContent: snapshot });
    const renders = ui.renderCount();
    ui.setHidden(true);
    await ui.advanceTime(2499);
    ui.setHidden(false);
    assert.equal(calls, 0);
    ui.setHidden(true);
    await ui.advanceTime(1);
    ui.setHidden(false);
    assert.equal(calls, 1);
    ui.windowEvent("focus");
    assert.equal(calls, 1);
    await new Promise(setImmediate);
    assert.equal(ui.renderCount(), renders);

    await ui.advanceTime(2499);
    ui.windowEvent("focus");
    assert.equal(calls, 1);
    await ui.advanceTime(1);
    ui.windowEvent("focus");
    assert.equal(calls, 2);
    await new Promise(setImmediate);
    assert.equal(ui.renderCount(), renders);

    ui.windowEvent("pagehide");
    await ui.advanceTime(10000);
    ui.windowEvent("focus");
    assert.equal(calls, 2);
    ui.windowEvent("pageshow");
    ui.windowEvent("focus");
    assert.equal(calls, 3);
  });

  it("skips rendering unchanged quiet polls and renders throughput and error changes", async () => {
    const job = { job_id: "job-1", status: "completed", output_tokens_per_sec: 12.5,
      usage: { total_tokens: 300, output_tokens: 100 } };
    const snapshot = { view: "dashboard", active_job_count: 0, total_jobs_count: 1,
      recent_jobs: [job], recent_assets: [], doctor: { checked_at: "2026-01-01T09:00:00Z" } };
    let response = { structuredContent: { ...snapshot,
      recent_jobs: [{ ...job, usage: { output_tokens: 100, total_tokens: 300 } }] } };
    let calls = 0;
    const ui = await mountApp({
      callServerTool() {
        calls++;
        return response;
      }
    });
    ui.bridge.ontoolresult({ structuredContent: snapshot });
    const panel = ui.nodes.get("#panel-dashboard");
    const renders = ui.renderCount();
    const html = panel.innerHTML;
    assert.match(html, /<details class="doctor-raw">/);
    assert.match(html, />12\.5 tok\/s<\/span>/);
    await ui.advanceTime(10000);
    assert.equal(calls, 1);
    assert.equal(ui.renderCount(), renders);
    assert.equal(panel.innerHTML, html);

    const updated = { structuredContent: { ...snapshot, recent_jobs: [{ ...job, output_tokens_per_sec: 15 }] } };
    response = updated;
    await ui.advanceTime(10000);
    assert.equal(ui.renderCount(), renders + 1);
    assert.match(panel.innerHTML, />15\.0 tok\/s<\/span>/);

    response = { isError: true, content: [{ type: "text", text: "Temporary refresh failure" }] };
    await ui.advanceTime(10000);
    assert.equal(ui.renderCount(), renders + 2);
    assert.match(panel.innerHTML, /Temporary refresh failure/);
    await ui.advanceTime(10000);
    assert.equal(ui.renderCount(), renders + 2);
    response = updated;
    await ui.advanceTime(10000);
    assert.equal(ui.renderCount(), renders + 3);
    assert.doesNotMatch(panel.innerHTML, /Temporary refresh failure/);
  });

  it("preserves API status on partial refresh and renders one badge per non-default tier", async () => {
    const jobs = tierCases.filter(([raw]) => raw !== "fast").map(([raw, service_tier, speed_tier_label], i) => ({
      job_id: "job-" + i, status: "completed", service_tier, speed_tier_label, output_tokens_per_sec: 12.5,
      started_at: "2026-01-01T10:00:00Z", finished_at: "2026-01-01T12:00:00Z", duration_ms: null
    }));
    const { bridge, click, nodes } = await mountApp({
      callServerTool: () => ({ structuredContent: {
        recent_jobs: jobs, openai_api_key_configured: null, openai_api_key_source: null
      } })
    });
    const snapshot = { view: "dashboard", recent_jobs: jobs, recent_assets: [] };
    const html = () => nodes.get("#panel-dashboard").innerHTML;
    for (const [configured, disabled, source, pill] of [
      [true, false, "setup", "API key ready"], [false, false, "none", "No API key"], [true, true, "setup", "API disabled"]
    ]) {
      bridge.ontoolresult({ structuredContent: { ...snapshot, openai_api_key_configured: configured,
        openai_api_key_source: source, openai_api_disabled: disabled } });
      click("refresh");
      await new Promise(setImmediate);
      assert.ok(html().includes(">" + pill + "</span>"));
      if (configured && !disabled) assert.match(html(), /title="Antigravity settings">API key ready/);
    }
    assert.equal(html().match(/class="tier-badge /g).length, 3);
    for (const [tier, label] of [["fast", "Fast"], ["ultrafast", "UltraFast"], ["flex", "Flex"]]) {
      assert.match(html(), new RegExp('class="tier-badge tier-' + tier + '">[^<]*' + label + '</span>'));
    }
    assert.doesNotMatch(html(), />priority<|>fast<|>ultrafast<|>default<|tier-default/);
    assert.match(html(), />12\.5 tok\/s<\/span>/);
    assert.doesNotMatch(html(), /2h 00m/);
  });

  it("renders all four model families, default service_tier, and pricing/skipped-zst notes in dashboard", async () => {
    const { bridge, nodes } = await mountApp({});
    bridge.ontoolresult({
      structuredContent: {
        view: "dashboard",
        codex_installed: true,
        codex_authenticated: true,
        codex_defaults: { model: "gpt-6.3-astra", model_reasoning_effort: "high", service_tier: "fast" },
        resolved_family_models: {
          sol: "gpt-6.2-sol",
          astra: "gpt-6.3-astra",
          terra: "gpt-6.1-terra",
          luna: "gpt-6-luna"
        },
        usage_summary: {
          pools: { chatgpt_subscription: {}, openai_platform_api: {} },
          totals: { has_unpriced_usage: true, has_estimated_usage: true },
          skipped_compressed_sessions_count: 14,
          corrupt_sessions_count: 2,
          by_model_costs: []
        },
        recent_jobs: [{
          job_id: "codex-resume-ui-1",
          status: "completed",
          source: "mcp",
          subcommand: "resume",
          model: "gpt-6.2-sol",
          usage: { input_tokens: 120000, output_tokens: 25000, total_tokens: 145000 },
          incremental_usage: { input_tokens: 20000, output_tokens: 5000, total_tokens: 25000 },
          estimated_api_usd: 0.09
        }],
        recent_assets: []
      }
    });
    const html = nodes.get("#panel-dashboard").innerHTML;
    assert.match(html, /gpt-6\.3-astra \/ high \/ fast/);
    assert.match(html, /gpt-6\.2-sol · gpt-6\.3-astra · gpt-6\.1-terra · gpt-6-luna/);
    assert.match(html, /includes unpriced calls/);
    assert.match(html, /includes approximate estimates/);
    assert.match(html, /14 compressed \.jsonl\.zst session\(s\) skipped/);
    assert.match(html, /2 unreadable session archive\(s\) skipped/);
    assert.match(html, /25,000 tokens/);
  });

  it("opens System Health immediately, escapes report text and supports re-check and close", async () => {
    let finish;
    let calls = 0;
    const { bridge, click, nodes } = await mountApp({
      callServerTool({ name }) {
        assert.equal(name, "app_run_doctor");
        calls++;
        return new Promise(resolve => { finish = resolve; });
      }
    });
    bridge.ontoolresult({ structuredContent: { view: "dashboard", recent_jobs: [], recent_assets: [] } });
    const html = () => nodes.get("#panel-dashboard").innerHTML;
    const unsafe = "<example>";
    const report = { headline: unsafe, overall_status: "warning", checks: [
      { title: unsafe, status: "warn", summary: unsafe, detail: unsafe, fix: unsafe }
    ], raw: { summary: unsafe } };
    assert.match(html(), /Health Check/);
    click("doctor");
    assert.match(html(), /<section class="health-card[\s\S]*System Health[\s\S]*Checking your setup/);
    click("doctor");
    assert.equal(calls, 1);
    finish({ structuredContent: { doctor: report } });
    await new Promise(setImmediate);
    assert.match(html(), /class="health-checks"[\s\S]*<details class="doctor-raw">/);
    assert.equal(html().match(/&lt;example&gt;/g).length, 6);
    assert.ok(!html().includes(unsafe));
    assert.match(html(), />Re-check<\/button>/);
    click("doctor");
    assert.equal(calls, 2);
    click("dismiss-doctor");
    finish({ structuredContent: { doctor: report } });
    await new Promise(setImmediate);
    assert.doesNotMatch(html(), /System Health|doctor-raw/);
  });

  it("opens media directly, reveals its folder, and falls back on either host pane failure", async () => {
    const calls = [];
    let pane = "ok";
    let refuse = false;
    const { bridge, click, nodes } = await mountApp({
      request({ method, params }) {
        calls.push([method, params.uri]);
        if (pane === "missing") throw Object.assign(new Error("Method not found"), { code: -32601 });
        if (pane === "rpc-error") return { error: { code: -32601, message: "Method not found" } };
        return { isError: pane === "error" };
      },
      callServerTool({ name, arguments: args }) {
        if (name === "app_refresh_dashboard") return { structuredContent: { recent_jobs: [], recent_assets: [] } };
        assert.equal(name, "app_open_local_file");
        calls.push([name, args.path, args.reveal]);
        return refuse ? { isError: true, structuredContent: { error: "Restricted" } }
          : { structuredContent: { ok: true, opened: true } };
      }
    });
    const file = "/images/result.png";
    const origin = "asset-file-asset:image";
    bridge.ontoolresult({ structuredContent: { view: "image_preview", saved_files: [{ path: file, asset_id: "image" }] } });
    await new Promise(setImmediate);
    const html = () => nodes.get("#panel-image_preview").innerHTML;
    assert.match(html(), /data-action="open-file"[^>]*data-prefer-os="true"/);
    assert.match(html(), /data-action="reveal-file"[^>]*aria-label="Show in Folder"[^>]*>Folder/);
    for (const action of ["open-file", "reveal-file"]) {
      click(action, { file, origin });
      await new Promise(setImmediate);
      assert.deepEqual(calls.splice(0), [["app_open_local_file", file, action === "reveal-file"]]);
    }
    refuse = true;
    click("reveal-file", { file, origin });
    await new Promise(setImmediate);
    assert.deepEqual(calls.splice(0), [["app_open_local_file", file, true]]);
    assert.match(html(), /Could not show file in folder/);
    refuse = false;
    for (pane of ["ok", "error", "missing", "rpc-error"]) {
      click("open-file", { file: "src/file name.rs", cwd: "/repo", origin: "file-1" });
      await new Promise(setImmediate);
      const expected = [["com.google.antigravity/toggle-aux-pane", "file:///repo/src/file%20name.rs"]];
      if (pane !== "ok") expected.push(["app_open_local_file", "/repo/src/file name.rs", false]);
      assert.deepEqual(calls.splice(0), expected);
    }
  });

  it("opens an escaped image prompt in the preview, copies it verbatim, and dismisses it without reloading the image", async () => {
    const prompt = "  <img src=x onerror='bad()'> & \"keep quotes\"\n second line  ";
    const assetKey = "asset:prompt-fixture";
    const dataUrl = "data:image/png;base64,ZWQ=";
    const copied = [];
    let previewRequests = 0;
    let observerResets = 0;
    let intersect;
    let overlayHtml = "";
    let expanded;
    let document;
    const overlay = { dataset: { promptKey: assetKey }, remove() { overlayHtml = ""; } };
    const stage = {
      dataset: { assetKey },
      querySelector: (selector) => selector === ".prompt-overlay" && overlayHtml ? overlay : null,
      insertAdjacentHTML(position, html) {
        assert.equal(position, "beforeend");
        overlayHtml = html;
      }
    };
    const image = { dataset: { imageKey: assetKey }, getAttribute: () => image.src };
    const toggle = {
      setAttribute(name, value) {
        assert.equal(name, "aria-expanded");
        expanded = value;
      },
      focus() { document.activeElement = this; }
    };
    const ui = await mountApp({
      toolName: "openai_image_generate",
      callServerTool({ name }) {
        if (name === "app_refresh_dashboard") return { structuredContent: { recent_jobs: [], recent_assets: [] } };
        assert.equal(name, "app_get_image_asset");
        previewRequests++;
        return { structuredContent: { data_url: dataUrl } };
      },
      setupDom(dom) {
        document = dom.document;
        const panel = dom.root.querySelector("#panel-image_preview");
        panel.querySelector = (selector) => panel.innerHTML.includes(selector.slice(1, -1))
          ? { '[data-focus="prompt-asset:prompt-fixture"]': toggle, '[data-asset-key="asset:prompt-fixture"]': stage }[selector]
          : null;
        panel.querySelectorAll = (selector) => {
          if (selector === "[data-asset-key]" && panel.innerHTML.includes('data-asset-key="' + assetKey + '"')) return [stage];
          if (selector === "[data-image-key]" && panel.innerHTML.includes('data-image-key="' + assetKey + '"')) return [image];
          return [];
        };
        return {
          navigator: { clipboard: { writeText: async value => copied.push(value) } },
          CSS: { escape: s => s },
          IntersectionObserver: class {
            constructor(callback) { intersect = () => callback([{ target: stage, isIntersecting: true }]); }
            observe() {}
            unobserve() {}
            disconnect() { observerResets++; }
          }
        };
      }
    });
    ui.bridge.ontoolresult({ structuredContent: {
      view: "image_preview", model: "image-model", operation: "edit", prompt,
      saved_files: [{ path: "/images/result.png", asset_id: "prompt-fixture", bytes: 42 }]
    } });
    intersect();
    await new Promise(setImmediate);
    const panel = ui.nodes.get("#panel-image_preview");
    const footer = panel.innerHTML.split('<div class="image-footer">')[1];
    assert.match(footer, /image-model · Edited · 42 B[\s\S]*data-action="toggle-prompt"[\s\S]*aria-expanded="false"\s+aria-controls="prompt-overlay-asset:prompt-fixture"/);
    assert.doesNotMatch(footer, /<details|prompt-overlay-body/);
    assert.equal(image.src, dataUrl);
    const resets = observerResets;
    const click = action => ui.click(action, { promptKey: assetKey });

    click("toggle-prompt");
    assert.equal(expanded, "true");
    assert.match(overlayHtml, /class="prompt-overlay" id="prompt-overlay-asset:prompt-fixture"\s+role="region" aria-label="Image prompt"/);
    assert.ok(overlayHtml.includes("  &lt;img src=x onerror=&#39;bad()&#39;&gt; &amp; &quot;keep quotes&quot;\n second line  "));
    assert.doesNotMatch(overlayHtml, /<img/);
    click("copy-prompt");
    await new Promise(setImmediate);
    assert.deepEqual(copied, [prompt]);
    assert.equal(ui.nodes.get(".toast").textContent, "Prompt copied");

    const assertClosed = () => {
      assert.equal(overlayHtml, "");
      assert.equal(expanded, "false");
    };
    click("close-prompt");
    assertClosed();
    assert.equal(document.activeElement, toggle);
    click("toggle-prompt");
    click("toggle-prompt");
    assertClosed();
    click("toggle-prompt");
    ui.keydown("Escape", { closest: () => overlay });
    assertClosed();
    assert.equal(observerResets, resets);
    assert.equal(previewRequests, 1);
    assert.equal(image.src, dataUrl);
  });

  it("keeps image previews usable when an older host lacks the dashboard refresh tool", async () => {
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
      const calls = [];
      const { bridge, click, nodes } = await mountApp({
        toolName: "openai_image_generate", assetKey: "asset:preview-fixture",
        callServerTool({ name }) {
          calls.push(name);
          if (name === "app_get_image_asset") {
            return { structuredContent: { data_url: "data:image/png;base64,ZWQ=" } };
          }
          return missingResponse();
        }
      });
      bridge.ontoolresult({ structuredContent: initial });
      await new Promise(setImmediate);
      assert.equal(calls.filter((name) => name === "app_refresh_dashboard").length, 1);

      bridge.ontoolresult({ structuredContent: image });
      await new Promise(setImmediate);
      const imagePanel = nodes.get("#panel-image_preview");
      assert.match(imagePanel.innerHTML, /<img data-image-key="asset:preview-fixture" alt="preview-fixture\.png">/);
      assert.doesNotMatch(imagePanel.innerHTML, /Gallery unavailable|app_refresh_dashboard/);

      click("switch-view", { view: "dashboard" });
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
      for (const marker of ["tok/s", "tier-fast", "tier-ultrafast", "app_open_local_file", "Health Check",
        "System Health", "API key ready", "Show in Folder", "compare-after", "review-header-bar", "review-cwd"]) {
        assert.ok(uiContent.text.includes(marker), "Missing UI bundle marker " + marker);
      }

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

      // Verify codex_run exposes sandbox & jsonl_log in structuredContent and text
      const runTmp = await makeTmpDir("codex-run-meta-");
      const runRes = await client.callTool({
        name: "codex_run",
        arguments: { prompt: "ping", cwd: runTmp, sandbox: "workspace-write" }
      });
      assert.equal(runRes.isError, false);
      assert.equal(runRes.structuredContent?.sandbox, "workspace-write");
      assert.match(runRes.structuredContent?.jsonl_log || "", /\.jsonl$/);
      assert.match(runRes.content[0].text, /Sandbox: workspace-write/);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("codex-worker & delegation consistency", () => {
  it("configures codex-worker on flash with strict verbatim forwarding, no-retry, and single-report rules", async () => {
    const worker = await fsp.readFile(path.join(PLUGIN_ROOT, "agents", "codex-worker.md"), "utf8");
    const match = worker.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    assert.ok(match, "agents/codex-worker.md must contain YAML frontmatter");
    const [, frontmatter, body] = match;

    assert.match(frontmatter, /^name:\s*codex-worker$/m);
    assert.match(frontmatter, /^model:\s*flash$/m);
    assert.match(frontmatter, /^mainAgent:\s*false$/m);
    assert.match(frontmatter, /^subagent:\s*true$/m);
    assert.match(frontmatter, /^inheritMcp:\s*true$/m);
    assert.match(frontmatter, /-\s*send_message/);

    // Verbatim forwarding & structured Arguments JSON envelope
    assert.match(body, /Arguments JSON/);
    assert.match(body, /sandbox.*service_tier|service_tier.*sandbox/i);
    assert.match(body, /NEVER add unrequested optional keys/i);
    assert.match(body, /approval_policy.*approvals_reviewer/);

    // Eager vs lazy dispatch & call_mcp_tool hygiene
    assert.match(body, /mcp_openai-suite_codex_codex_run/);
    assert.match(body, /mcp_openai-suite_codex_codex_review/);
    assert.match(body, /NEVER pass `ServerName: "default_api"`/);
    assert.match(body, /toolSummary/);

    // No polling, no autonomous retry/resume/tier-switching, single terminal send_message
    assert.match(body, /NEVER poll `manage_task`/);
    assert.match(body, /NEVER retry, resume, fork, or switch tiers/i);
    assert.match(body, /AT MOST ONCE/i);
    assert.match(body, /NEVER send internal reasoning/i);
    assert.match(body, /Thread ID/);
    assert.match(body, /JSONL Log/);
    assert.doesNotMatch(worker, /flash_lite/, "agents/codex-worker.md must not mention or recommend flash_lite");
  });

  it("keeps rules, all skills, and README aligned on flash default, direct eager calls, and Arguments JSON", async () => {
    const readDoc = (...segments) => fsp.readFile(path.join(PLUGIN_ROOT, ...segments), "utf8");
    const docs = {
      rules: await readDoc("rules", "AGENTS.md"),
      rescue: await readDoc("skills", "codex-rescue", "SKILL.md"),
      review: await readDoc("skills", "codex-review", "SKILL.md"),
      swarm: await readDoc("skills", "codex-swarm", "SKILL.md"),
      responses: await readDoc("skills", "openai-responses", "SKILL.md"),
      audio: await readDoc("skills", "openai-audio", "SKILL.md"),
      image: await readDoc("skills", "openai-image", "SKILL.md"),
      readme: await readDoc("README.md")
    };

    for (const [name, text] of Object.entries(docs)) {
      assert.match(
        text,
        /invoke_subagent\(TypeName="codex-worker",\s*Model="flash"\)/,
        `${name} must default codex-worker delegation to Model="flash"`
      );
      assert.doesNotMatch(
        text,
        /flash_lite/,
        `${name} must not recommend Model="flash_lite"`
      );
      assert.match(text, /Arguments JSON/, `${name} must document the structured Arguments JSON format`);
    }

    // Core routing & single-shot contracts must be consistent across rules, rescue, swarm, and README
    for (const name of ["rules", "rescue", "swarm", "readme"]) {
      const text = docs[name];
      assert.match(text, /direct|directly/i, `${name} must allow direct eager codex_run calls`);
      assert.match(text, /workspace-write/, `${name} must mention write tasks for direct/verbatim handling`);
      assert.match(text, /approval_policy/, `${name} must guard against unrequested approval_policy`);
    }
    for (const name of ["rules", "rescue", "readme"]) {
      const text = docs[name];
      assert.match(text, /Orchestrator/i, `${name} must document Orchestrator executor direct/delegation guidance`);
      assert.match(text, /lightweight:\s*true/, `${name} must specify lightweight: true in explicit planning defaults`);
      assert.match(text, /config\.toml/, `${name} must warn against unintended ~/.codex/config.toml default fallback`);
    }
    assert.match(docs.rules, /single-shot|without retrying/i);
    assert.match(docs.swarm, /never let `codex-worker` auto-retry/i);

    for (const name of ["rules", "rescue", "review", "swarm", "readme"]) {
      const text = docs[name];
      assert.match(text, /force_ask/, `${name} must document force_ask for elevated tiers`);
      assert.match(text, /"fast"/, `${name} must mention fast tier guardrail`);
      assert.match(text, /"priority"/, `${name} must mention priority tier guardrail`);
      assert.match(text, /"ultrafast"/, `${name} must mention ultrafast tier guardrail`);
      assert.match(text, /default(?:s)? to(?: `service_tier:)? `"default"`|`service_tier: "default"`/i, `${name} must document default service_tier`);
      assert.doesNotMatch(text, /codex_review`? defaults to `?`?"fast"`?/i, `${name} must not say codex_review defaults to fast`);
      assert.match(text, /escalate `service_tier`.*without explicit user confirmation/i, `${name} must forbid unconfirmed tier escalation`);
    }
  });
});
