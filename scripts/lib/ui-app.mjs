import fs from "node:fs";
import fsp from "node:fs/promises";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import {
  JOBS_DIR,
  isSensitiveRelativePath,
  PLUGIN_DATA_DIR,
  UI_APP_URI,
  UI_MIME_TYPE
} from "./constants.mjs";
import {
  getOpenAiApiKeyStatus,
  getOpenAiBaseUrl,
  getResolvedFamilyModels,
  isApiServerDisabled,
  loadGuardrailsConfig,
  readCodexConfigSummary,
  resolveCodexBinary,
  runQuickCommand,
  withoutApiKeys,
  writeApiKeyStatusReport
} from "./config.mjs";
import { activeJobs, terminateChild } from "./codex-runner.mjs";
import { listLocalCodexSessions } from "./codex-sessions.mjs";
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
export const APP_ONLY_META = { ui: { visibility: ["app"] } };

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

function listRecentReviews() {
  return jobsStore.listReviewManifest({ limit: 15 });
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
  return jobsStore.listUnifiedCodexJobs({ limit, offset, includeLocalSessions, activeJobIds: listActiveJobIds() });
}

function appError(message) {
  return { isError: true, content: [{ type: "text", text: message }] };
}

const LAUNCHER_EXTS = new Set((
  ".sh .bash .zsh .fish .csh .ksh .bat .cmd .exe .com .msi .msp .ps1 .psm1 .vbs .vbe " +
  ".js .jse .mjs .cjs .ts .py .pyw .pl .rb .wsf .wsh .wsc .scr .pif .cpl .app .command .desktop .run " +
  ".appimage .dmg .pkg .deb .rpm .jar .dll .so .dylib .lnk .url .scf .hta .reg .msc .gadget " +
  ".workflow .action .scpt .applescript .application .appref-ms .settingcontent-ms .msix .appx"
).split(" "));
const MEDIA_EXTS = new Set((
  ".png .jpg .jpeg .webp .gif .svg .bmp .ico .avif .mp3 .wav .opus .flac .aac .m4a .ogg .pcm " +
  ".mp4 .webm .mov .m4v .mkv .pdf"
).split(" "));
const CONTROL_CHAR = /\p{Cc}/u;

function isSensitivePath(filename) {
  return isSensitiveRelativePath(filename) || filename.split(/[\\/]/).some((part) => part.toLowerCase() === ".git");
}

export function sameLocalPath(left, right, paths = path) {
  return paths.relative(left, right) === "";
}

function isInsideRoot(filename, root) {
  if (root === path.parse(root).root) return false;
  const rel = path.relative(root, filename);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function absolutePaths(paths) {
  return [...new Set(paths)].filter((p) => typeof p === "string" && path.isAbsolute(p));
}

async function resolveRoots(roots) {
  const resolved = await Promise.all(absolutePaths(roots).map(async (name) => {
    const canonical = await fsp.realpath(name).catch(() => null);
    return canonical && canonical !== path.parse(canonical).root ? { name, canonical } : null;
  }));
  return resolved.filter(Boolean);
}

async function matchesRecordedAsset(filename, entry, roots) {
  const asset = entry.canonical_path ?? entry.path;
  if (typeof asset !== "string" || !path.isAbsolute(asset)) return false;
  if (sameLocalPath(asset, filename)) return true;
  // A pinned parent is already canonical. Windows can still expand a short basename.
  if (entry.canonical_path && !sameLocalPath(path.dirname(asset), path.dirname(filename))) return false;
  if (process.platform !== "win32" && path.basename(asset) !== path.basename(filename)) return false;
  const target = await fsp.realpath(asset).catch(() => null);
  if (!target || !sameLocalPath(target, filename)) return false;
  // A recorded name may share a system alias (e.g. /var) with a trusted root.
  // A symlink substituted for the asset or its own directory must not grant access.
  if (!(await fsp.lstat(asset).catch(() => null))?.isFile()) return false;
  for (let dir = path.dirname(asset); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (roots.some(({ name }) => sameLocalPath(name, dir) || isInsideRoot(name, dir))) break;
    // Older manifests can use the system temp alias even when all roots use /private.
    if (process.platform === "darwin" && (dir === "/var" || dir === "/tmp") &&
        await fsp.realpath(dir) === "/private" + dir) break;
    if (!(await fsp.lstat(dir).catch(() => null))?.isDirectory()) return false;
  }
  return true;
}

async function canOpenPath(filename, allowedRoots, allowedAssetPaths) {
  const homes = absolutePaths([os.homedir(), process.env.HOME, process.env.USERPROFILE]);
  const roots = await resolveRoots(allowedRoots ?? [path.resolve(PLUGIN_DATA_DIR), process.cwd(), os.tmpdir(),
    ...homes.map((home) => path.join(home, ".gemini", "antigravity"))]);
  if (roots.some(({ canonical }) => isInsideRoot(filename, canonical))) return true;
  const assets = allowedAssetPaths === undefined ? await jobsStore.listAssetManifest(Infinity).catch(() => [])
    : absolutePaths(allowedAssetPaths).map(asset => ({ path: asset }));
  for (const asset of assets) {
    if (await matchesRecordedAsset(filename, asset, roots)) return true;
  }
  if (allowedRoots !== undefined) return false;
  const [mcp, local] = await Promise.all([listJobRecords(100), listLocalCodexSessions({ limit: 100 })]);
  const directories = new Set([...mcp, ...local].map((job) => job.cwd));
  return (await resolveRoots(directories)).some(({ canonical }) => isInsideRoot(filename, canonical));
}

function launchDetached(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, options);
    const timer = setTimeout(() => { child.unref(); resolve(); }, 150);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0 || process.platform === "win32") resolve();
      else reject(new Error("The operating system could not open this file."));
    });
  });
}

export async function openLocalFileInOs(filePath, {
  reveal = false, allowedAssetPaths, allowedRoots, launcher = launchDetached
} = {}) {
  if (typeof filePath !== "string" || !filePath.trim() || CONTROL_CHAR.test(filePath)) {
    throw new Error("Provide a file path without control characters.");
  }
  if (!path.isAbsolute(filePath)) throw new Error("Provide an absolute file path.");
  if (process.platform === "win32" && (!/^[a-z]:[\\/]/i.test(filePath) || filePath.slice(2).includes(":"))) {
    throw new Error("Choose a regular file on a local drive.");
  }
  const resolved = await fsp.realpath(filePath);
  if (CONTROL_CHAR.test(resolved) || isSensitivePath(filePath) || isSensitivePath(resolved)) {
    throw new Error("Opening or revealing sensitive files is restricted.");
  }
  if (process.platform === "win32" && (resolved.startsWith("\\\\") || resolved.slice(2).includes(":"))) {
    throw new Error("Choose a regular file on a local drive.");
  }
  if (!await canOpenPath(resolved, allowedRoots, allowedAssetPaths)) {
    throw new Error("The file is outside the allowed local folders and recorded assets.");
  }
  const stat = await fsp.lstat(resolved);
  if (!stat.isFile()) throw new Error("Choose a regular file.");
  const ext = path.extname(resolved).toLowerCase();
  if (!reveal) {
    const restricted = "Use Reveal to locate this executable or script in its folder.";
    if (LAUNCHER_EXTS.has(ext)) throw new Error(restricted);
    if (process.platform !== "win32" && (stat.mode & 0o111) !== 0) {
      if (!MEDIA_EXTS.has(ext)) throw new Error(restricted);
      const mime = await runQuickCommand("file", ["-b", "--mime-type", "--", resolved], {
        timeout: 3000, env: withoutApiKeys()
      });
      if (!mime.ok || !/^(?:image\/[\w.+-]+|audio\/[\w.+-]+|video\/[\w.+-]+|application\/pdf)$/.test(mime.stdout.trim())) {
        throw new Error(restricted);
      }
    }
  }
  const finalStat = await fsp.lstat(resolved);
  if (finalStat.dev !== stat.dev || finalStat.ino !== stat.ino || finalStat.mode !== stat.mode ||
      finalStat.ctimeMs !== stat.ctimeMs || !sameLocalPath(await fsp.realpath(resolved), resolved)) {
    throw new Error("The file path changed while opening.");
  }
  const options = { shell: false, detached: true, stdio: "ignore", windowsHide: true, env: withoutApiKeys() };
  if (process.platform === "darwin") await launcher("open", reveal ? ["-R", resolved] : [resolved], options);
  else if (process.platform === "win32") await launcher("explorer.exe", reveal ? ["/select," + resolved] : [resolved], options);
  else await launcher("xdg-open", [reveal ? path.dirname(resolved) : resolved], options);
  return { ok: true, opened: true, method: "os", path: resolved, reveal: Boolean(reveal) };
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

export async function readCodexHealth({ diagnose = false, mode = "all", signal } = {}) {
  const codexBin = await resolveCodexBinary();
  const env = withoutApiKeys();
  const cmdTasks = [
    runQuickCommand(codexBin, ["--version"], { timeout: 5000, env, signal }),
    runQuickCommand(codexBin, ["login", "status"], { timeout: 5000, env, signal })
  ];
  if (diagnose) {
    cmdTasks.push(
      runQuickCommand(codexBin, ["doctor", "--json"], {
        timeout: 20000,
        env: { ...env, TERM: env.TERM && env.TERM !== "dumb" ? env.TERM : "xterm-256color" },
        signal
      })
    );
  }

  const [ver, auth, result] = await Promise.all(cmdTasks);
  let rawDoctor = null;
  let doctorExecError = null;
  if (result) {
    try {
      // Doctor can exit nonzero and still return a complete diagnostic report.
      const parsed = JSON.parse(result.stdout);
      if (parsed?.checks && typeof parsed.checks === "object" && !Array.isArray(parsed.checks)) rawDoctor = parsed;
    } catch { /* Older CLIs may only support text output. */ }
    if (!rawDoctor) doctorExecError = result.ok ? "Codex returned an unreadable diagnostic report." :
      "Codex could not finish the diagnostic checks.";
  }
  return {
    codexBin, codexInstalled: ver.ok, codexVersion: (ver.stdout || ver.stderr || "").trim(),
    codexAuthenticated: auth.ok, authStatusText: (auth.stdout || auth.stderr || "").trim(),
    apiStatus: getOpenAiApiKeyStatus({ mode }), guardrails: loadGuardrailsConfig(), rawDoctor, doctorExecError
  };
}

export function buildFriendlyDoctorReport({
  codexInstalled, codexVersion, codexAuthenticated, authStatusText, apiStatus = {}, guardrails = {},
  sessionsCount, skippedCompressed = 0, corruptSessions = 0, rawDoctor, doctorExecError
} = {}) {
  const raw = rawDoctor?.checks && typeof rawDoctor.checks === "object" && !Array.isArray(rawDoctor.checks)
    ? rawDoctor : null;
  const diagnostics = raw?.checks ?? {};
  const version = raw?.codexVersion || String(codexVersion || "").match(/\d+\.\d+\.\d+(?:[-+][\w.-]+)?/)?.[0] || null;
  const rawCounts = { ok: 0, warn: 0, fail: 0, total: 0 };
  function severity(check) {
    if (["error", "fail"].includes(check?.status)) return "error";
    if (["warn", "warning"].includes(check?.status)) return "warn";
    return check?.status === "ok" ? "ok" : null;
  }
  for (const diagnostic of Object.values(diagnostics)) {
    rawCounts.total++;
    const level = severity(diagnostic);
    if (level) rawCounts[level === "error" ? "fail" : level]++;
  }
  const checks = [];
  const covered = new Set(["installation", "updates.status", "auth.credentials",
    "network.provider_reachability", "network.websocket_reachability"]);
  function add(id, title, status, summary, detail = null, fix = null) {
    checks.push({ id, title, status, summary, detail, fix });
  }
  function group(id, title, ids, healthy, problem, fix, detail = null) {
    for (const key of ids) covered.add(key);
    const results = ids.map((key) => diagnostics[key]);
    const issue = results.find((r) => severity(r) === "error") ?? results.find((r) => severity(r) === "warn");
    if (issue) add(id, title, severity(issue), problem, [issue.summary, detail].filter(Boolean).join(" "), issue.remediation || fix);
    else if (results.every((r) => severity(r) === "ok")) add(id, title, "ok", healthy, detail);
    else add(id, title, "warn", "Codex could not verify this check.", detail, "Run codex doctor --json in a terminal.");
  }

  const cli = "Codex CLI";
  const versionLabel = version ? ` (v${version})` : "";
  if (codexInstalled === false) {
    add("codex-cli", cli, "error", "Codex CLI could not start.", null,
      "Install Codex CLI or check that the codex command is on your PATH.");
  } else if (!codexInstalled && !version && !severity(diagnostics.installation)) {
    add("codex-cli", cli, "warn", "Codex installation could not be verified.");
  } else {
    const install = diagnostics.installation;
    const updates = diagnostics["updates.status"];
    const current = version && updates?.details?.["cached latest version"] === version;
    const summary = (current ? "Installed and up to date" : "Installed") + versionLabel;
    const issue = [install, updates].find((r) => severity(r) === "error") ??
      [install, updates].find((r) => severity(r) === "warn" && (r !== updates || !current));
    if (issue) add("codex-cli", cli, issue === updates ? "warn" : severity(issue), summary,
      issue.summary, issue.remediation || "Check the Codex installation and available updates.");
    else add("codex-cli", cli, "ok", summary, diagnostics["runtime.provenance"]?.summary);
  }

  const auth = diagnostics["auth.credentials"];
  const signedIn = codexAuthenticated === true || (codexAuthenticated == null && severity(auth) === "ok");
  const authFailed = codexAuthenticated === false || severity(auth) === "error";
  const usesApiKey = /api[-_ ]?key/i.test(auth?.details?.["stored auth mode"] || authStatusText || "");
  const authStatus = authFailed ? "error" : !signedIn || usesApiKey || severity(auth) === "warn" ? "warn" : "ok";
  const authSummary = authFailed || !signedIn ? "ChatGPT sign-in could not be verified." :
    usesApiKey ? "Codex is signed in with an API key." : "Signed in with ChatGPT account";
  add("chatgpt-auth", "ChatGPT Subscription Sign-In", authStatus, authSummary,
    auth?.summary, authStatus === "ok" ? null : auth?.remediation || "Run codex login and sign in with ChatGPT.");

  const source = { setup: "Antigravity settings", env: "Shell environment", file: "Local config file" }[apiStatus.source];
  add("openai-api-key", "OpenAI Platform API Key", apiStatus.disabled || apiStatus.configured ? "ok" : "warn",
    apiStatus.disabled ? "Platform API server intentionally disabled — Codex-only mode" :
    apiStatus.configured ? (source ? `Configured (from ${source})` : "Configured") :
    "Not set (optional — Codex CLI still works via ChatGPT)", "Powers GPT-Image, Responses API, and Audio tools.",
    apiStatus.disabled || apiStatus.configured ? null : "Add OPENAI_API_KEY in Plugin Settings if you want GPT-Image, Responses API, or Audio tools.");

  const http = diagnostics["network.provider_reachability"];
  const ws = diagnostics["network.websocket_reachability"];
  const connectivityFix = "Check internet, VPN, or proxy settings.";
  if (severity(ws) === "error" && severity(http) === "error") {
    add("connectivity", "Connection to OpenAI", "error", "Codex could not connect over HTTPS or WebSocket.",
      [http.summary, ws.summary].filter(Boolean).join(" "), connectivityFix);
  } else if (severity(ws) === "ok" && ["warn", "error"].includes(severity(http))) {
    add("connectivity", "Connection to OpenAI", "warn", "Connected via WebSocket. The HTTP endpoint check returned a warning.",
      http.summary, http.remediation || connectivityFix);
  } else if (severity(http) === "ok" && ["warn", "error"].includes(severity(ws))) {
    add("connectivity", "Connection to OpenAI", "warn", "Connected via HTTPS. The WebSocket check returned a warning.",
      ws.summary, ws.remediation || connectivityFix);
  } else {
    group("connectivity", "Connection to OpenAI", ["network.provider_reachability", "network.websocket_reachability"],
      "Connected to OpenAI servers", "Codex could not confirm a connection to OpenAI.", connectivityFix,
      severity(ws) === "ok" ? "WebSocket handshake succeeded." : null);
  }

  const tierGuardDetail = [
    guardrails.allow_fast ? "Fast/Priority confirmation opted out." : "Fast/Priority requests require confirmation.",
    guardrails.allow_ultrafast ? "UltraFast confirmation opted out." : "UltraFast requests require confirmation."
  ].join(" ");
  group("sandbox-safety", "Sandbox & Safety Guardrails", ["sandbox.helpers", "sandbox.filesystem_paths"],
    "Sandbox and approval settings are readable.", "The sandbox needs attention.",
    "Review your Codex sandbox settings.", tierGuardDetail);

  const space = diagnostics["system.disk"]?.details?.["CODEX_HOME available"];
  const rolloutFiles = diagnostics["state.paths"]?.details?.["active rollout files"];
  const count = /^\d+/.exec(rolloutFiles)?.[0] ?? sessionsCount;
  const skippedNote = skippedCompressed > 0
    ? `${skippedCompressed} compressed .jsonl.zst session${skippedCompressed === 1 ? "" : "s"} skipped (requires Node >= 22.15)`
    : null;
  const corruptNote = corruptSessions > 0
    ? `${corruptSessions} unreadable session archive${corruptSessions === 1 ? "" : "s"} skipped`
    : null;
  const storage = [space && `${space} free`, count != null && `${count} local sessions`, skippedNote, corruptNote].filter(Boolean).join(" · ");
  group("storage-history", "Local Storage & Session History", ["system.disk", "state.paths", "state.rollout_db_parity"],
    storage ? `Storage healthy (${storage})` : "Storage healthy", "Local storage or session history needs attention.",
    skippedNote ? "Upgrade Node.js to >= 22.15 to index compressed .jsonl.zst sessions." : "Check free disk space and the session history in your Codex home.",
    storage || null);

  const config = diagnostics["config.load"];
  const mcp = diagnostics["mcp.config"];
  if (!raw) add("codex-config", "Codex & MCP Configuration", "warn", "Detailed diagnostics are unavailable.",
    doctorExecError ? String(doctorExecError) : null, "Run codex doctor --json in a terminal.");
  else group("codex-config", "Codex & MCP Configuration", ["config.load", "mcp.config"],
    "Codex and MCP configuration loaded.", severity(config) === "error" ? "Codex could not load its configuration." :
    severity(mcp) === "warn" ? "An optional MCP server setting needs attention." : "Review the Codex or MCP configuration.",
    "Check config.toml and the environment variables for your configured MCP servers.");

  // Preserve other actionable CLI findings, including checks introduced in newer versions.
  for (const [id, check] of Object.entries(diagnostics)) {
    const level = severity(check);
    if (!covered.has(id) && !id.startsWith("terminal.") && (level === "warn" || level === "error")) {
      add(id, "Additional Codex check", level, check.summary || id, id, check.remediation);
    }
  }
  const summary = { ok: 0, warn: 0, error: 0, total: checks.length };
  for (const check of checks) summary[check.status]++;
  const headline = summary.error ? `Action required to fix ${summary.error} issue${summary.error === 1 ? "" : "s"}` :
    summary.warn ? `Ready to use (${summary.warn} optional note${summary.warn === 1 ? "" : "s"})` : "Everything is ready to use";
  return { overall_status: summary.error ? "error" : summary.warn ? "warning" : "healthy",
    headline, checked_at: nowIso(), codex_version: version, summary, checks, raw_checks_summary: rawCounts, raw };
}

export async function buildDashboardSnapshot({
  includeJobs = true, includeAssets = false, diagnose = false, period = "30d",
  limit = 30, offset = 0, includeLocalSessions = true, mode = "all", signal
} = {}) {
  const [health, jobPage, usage, assets] = await Promise.all([
    readCodexHealth({ diagnose, mode, signal }),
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

  const recentJobs = jobPage.jobs.map((j) => ({
    job_id: j.job_id,
    status: jobStatus(j),
    source: j.source || "mcp",
    subcommand: j.subcommand ?? null,
    model: j.model ?? null,
    models_used: Array.isArray(j.models_used) && j.models_used.length ? j.models_used : undefined,
    effort: j.effort ?? null,
    service_tier: j.service_tier,
    speed_tier_label: j.speed_tier_label,
    duration_ms: j.duration_ms,
    output_tokens_per_sec: j.output_tokens_per_sec,
    tokens_per_sec: j.tokens_per_sec,
    auth_mode: j.auth_mode ?? null,
    thread_id: j.thread_id ?? null,
    parent_thread_id: j.parent_thread_id || null,
    worktree_path: j.worktree_path || null,
    cwd: j.cwd ?? null,
    rollout_path: j.rollout_path ?? null,
    usage: j.usage || null,
    incremental_usage: j.incremental_usage ?? null,
    estimated_api_usd: j.estimated_api_usd ?? null,
    cache_savings_usd: j.cache_savings_usd ?? null,
    pricing_confidence: j.pricing_confidence ?? null,
    files_changed_count: Array.isArray(j.files_changed)
      ? j.files_changed.length
      : j.files_changed_count || 0,
    commands_count: Array.isArray(j.commands_run) ? j.commands_run.length : j.commands_count || 0,
    retries_429: j.retries_429 || 0,
    updated_at: j.updated_at ?? null,
    started_at: j.started_at ?? null,
    finished_at: j.finished_at ?? null
  }));

  return {
    view: "dashboard",
    codex_binary: health.codexBin,
    codex_installed: health.codexInstalled,
    codex_authenticated: health.codexAuthenticated,
    codex_version: health.codexVersion,
    codex_auth_status: health.authStatusText,
    codex_defaults: cfg.defaults,
    resolved_family_models: getResolvedFamilyModels(),
    available_codex_models: cfg.models,
    openai_api_key_configured: health.apiStatus.configured,
    openai_api_key_source: health.apiStatus.source,
    openai_api_disabled: health.apiStatus.disabled,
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
    ...(diagnose ? { doctor: buildFriendlyDoctorReport({ ...health,
      sessionsCount: includeLocalSessions && includeJobs ? jobPage.local_cli_count : null,
      skippedCompressed: usage?.skipped_compressed_sessions_count || 0,
      corruptSessions: usage?.corrupt_sessions_count || 0 }) } : {})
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

  if (canManageJobs) registerDashboardEntrypoint(server, { mode });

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
  } = {}, extra) => {
    if (mode !== "codex") writeApiKeyStatusReport({ disabled: isApiServerDisabled() });
    const [snapshot, recentReviews] = await Promise.all([
      buildDashboardSnapshot({ diagnose, period, limit, offset, includeLocalSessions, includeAssets: true, mode, signal: extra?.signal }),
      listRecentReviews()
    ]);
    return { content: [{ type: "text", text: "ok" }],
      structuredContent: { ...snapshot, can_manage_jobs: canManageJobs, recent_reviews: recentReviews } };
  };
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
      const job = record ? await jobsStore.describeMcpJobDetail(record, listActiveJobIds()) : await findUnifiedJob(job_id);
      if (!job) return appError(`Job not found: ${job_id}`);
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
          tail: tail?.toJSON?.() ?? tail ?? null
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
        structuredContent: tail.toJSON?.() ?? tail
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

function registerDashboardEntrypoint(server, { mode = "all" } = {}) {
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
      const [snapshot, recentReviews] = await Promise.all([
        buildDashboardSnapshot({ period, mode, signal: extra?.signal }), listRecentReviews()
      ]);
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
        structuredContent: snapshot,
        // This launcher is also model-callable. Only the app receives result metadata.
        _meta: { recent_reviews: recentReviews }
      };
    }
  );
}
