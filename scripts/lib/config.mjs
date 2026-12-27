import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

import {
  API_CODEX_HOME,
  API_CONFIG_PATH,
  API_MODEL_ALIASES,
  API_STATUS_PATH,
  CODEX_FAMILIES,
  GUARDRAILS_CONFIG_PATH,
  JOBS_DIR,
  JOBS_TMP_DIR,
  MODEL_ALIASES,
  normalizeSpeedTier,
  PLUGIN_DATA_DIR
} from "./constants.mjs";

const execFileAsync = promisify(execFile);

let modelsCacheMemo = { key: null, models: [] };
let codexBinMemo = { value: null, checkedAt: 0 };
let apiCodexInitPromise = null;

export function getCodexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

export function parseSlugVersion(slug) {
  const m = String(slug).match(/(\d+(?:\.\d+)*)/);
  if (!m) return [0];
  return m[1].split(".").map((n) => Number.parseInt(n, 10) || 0);
}

export function compareVersionDesc(aSlug, bSlug) {
  const a = parseSlugVersion(aSlug);
  const b = parseSlugVersion(bSlug);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function readModelsCache(codexHome = getCodexHome()) {
  const cachePath = path.join(codexHome, "models_cache.json");
  try {
    const stat = fs.statSync(cachePath);
    const key = `${cachePath}:${stat.mtimeMs}`;
    if (modelsCacheMemo.key === key) {
      return modelsCacheMemo.models;
    }
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    const models = (Array.isArray(parsed.models) ? parsed.models : [])
      .filter((m) => m && m.visibility !== "hide" && m.slug)
      .sort((a, b) => {
        const prioDiff = (a.priority ?? 999) - (b.priority ?? 999);
        return prioDiff !== 0 ? prioDiff : compareVersionDesc(a.slug, b.slug);
      });
    modelsCacheMemo = { key, models };
    return models;
  } catch {
    return [];
  }
}

export function resolveCodexFamilyModel(family) {
  const key = String(family || "").trim().toLowerCase();
  const models = readModelsCache();
  if (models.length > 0) {
    const re = new RegExp(`(?:^|-)${key}(?:$|-)`, "i");
    const match = models.find((m) => re.test(String(m.slug)));
    if (match?.slug) return match.slug;
  }
  return MODEL_ALIASES.get(key) ?? key;
}

export function getResolvedFamilyModels() {
  return {
    sol: resolveCodexFamilyModel("sol"),
    astra: resolveCodexFamilyModel("astra"),
    terra: resolveCodexFamilyModel("terra"),
    luna: resolveCodexFamilyModel("luna")
  };
}

export function normalizeModel(model) {
  if (!model) return undefined;
  const trimmed = String(model).trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (CODEX_FAMILIES.has(lower)) {
    return resolveCodexFamilyModel(lower);
  }
  return MODEL_ALIASES.get(lower) ?? trimmed;
}

export function normalizeApiModel(model) {
  if (!model) return undefined;
  const trimmed = String(model).trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  return API_MODEL_ALIASES.get(lower) ?? trimmed;
}

export function getDefaultOpenAiApiModel() {
  return normalizeApiModel(process.env.OPENAI_SUITE_DEFAULT_API_MODEL) || "gpt-6.3-astra";
}

function extractModelSpeedTiers(modelRecord) {
  const additional = Array.isArray(modelRecord?.additional_speed_tiers)
    ? modelRecord.additional_speed_tiers
    : null;
  const serviceTiers = Array.isArray(modelRecord?.service_tiers)
    ? modelRecord.service_tiers
    : null;
  if (!additional && !serviceTiers) return null;
  const tiers = new Set();
  for (const raw of additional || []) {
    const norm = normalizeSpeedTier(raw);
    if (norm.speed_tier_label && norm.service_tier) tiers.add(norm.service_tier);
  }
  for (const entry of serviceTiers || []) {
    const raw = typeof entry === "string" ? entry : entry?.id || entry?.name;
    const norm = normalizeSpeedTier(raw);
    if (norm.speed_tier_label && norm.service_tier) tiers.add(norm.service_tier);
  }
  return [...tiers];
}

function projectModelCapabilities(entry) {
  const efforts = Array.isArray(entry?.supported_reasoning_levels)
    ? entry.supported_reasoning_levels
      .map((l) => (typeof l === "string" ? l : l?.effort))
      .filter((e) => typeof e === "string" && e)
    : [];
  const speedTiers = extractModelSpeedTiers(entry);
  const inputModalities = Array.isArray(entry?.input_modalities)
    ? entry.input_modalities.filter((m) => typeof m === "string" && m)
    : [];
  return {
    slug: entry.slug,
    display_name: entry.display_name || entry.slug,
    efforts,
    speed_tiers: speedTiers,
    input_modalities: inputModalities,
    context_window: Number.isFinite(entry.context_window) ? entry.context_window : null,
    max_context_window: Number.isFinite(entry.max_context_window) ? entry.max_context_window : null
  };
}

export function getCodexModelCapabilities(modelSlug, codexHome = getCodexHome()) {
  if (!modelSlug) return null;
  const target = String(modelSlug).trim().toLowerCase();
  if (!target) return null;
  const entry = readModelsCache(codexHome).find((m) => String(m.slug).toLowerCase() === target);
  if (!entry) return null;
  return projectModelCapabilities(entry);
}

export function validateCodexModelOptions({ model, effort, service_tier, codexHome = getCodexHome() } = {}) {
  const caps = getCodexModelCapabilities(model, codexHome);
  if (!caps) return null;
  if (effort && caps.efforts.length > 0 && !caps.efforts.includes(effort)) {
    return `Model '${caps.slug}' does not support effort '${effort}'. Supported efforts: ${caps.efforts.join(", ")}.`;
  }
  if (service_tier && Array.isArray(caps.speed_tiers)) {
    const norm = normalizeSpeedTier(service_tier);
    if (norm.speed_tier_label && !caps.speed_tiers.includes(norm.service_tier)) {
      const supported = ["default", ...caps.speed_tiers];
      return `Model '${caps.slug}' does not advertise service_tier '${service_tier}'. Supported tiers: ${supported.join(", ")}.`;
    }
  }
  return null;
}

export function invalidateCodexBinaryCache() {
  codexBinMemo = { value: null, checkedAt: 0 };
}

export async function resolveCodexBinary({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (
    !forceRefresh &&
    codexBinMemo.value &&
    now - codexBinMemo.checkedAt < 5 * 60 * 1000
  ) {
    if (codexBinMemo.value === "codex" || fs.existsSync(codexBinMemo.value)) {
      return codexBinMemo.value;
    }
  }

  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) {
    codexBinMemo = { value: process.env.CODEX_BIN, checkedAt: now };
    return process.env.CODEX_BIN;
  }

  try {
    await execFileAsync("codex", ["--version"], {
      encoding: "utf8",
      windowsHide: true,
      env: withoutApiKeys(),
      timeout: 5000
    });
    codexBinMemo = { value: "codex", checkedAt: now };
    return "codex";
  } catch {
    // probe fallback paths below
  }

  const home = os.homedir();
  const candidates = [];
  if (process.platform === "win32") {
    for (const dir of (process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
      candidates.push(path.join(dir, "codex.exe"), path.join(dir, "codex.cmd"));
    }
    candidates.push(
      path.join(
        home,
        "AppData",
        "Local",
        "Programs",
        "OpenAI",
        "Codex",
        "bin",
        "codex.exe"
      ),
      path.join(home, "AppData", "Roaming", "npm", "codex.cmd")
    );
  } else {
    candidates.push(
      path.join(home, ".local", "bin", "codex"),
      path.join(home, ".npm-global", "bin", "codex"),
      path.join(home, ".cargo", "bin", "codex"),
      path.join(home, ".volta", "bin", "codex"),
      path.join(home, ".bun", "bin", "codex"),
      "/usr/local/bin/codex",
      "/usr/bin/codex",
      "/opt/homebrew/bin/codex"
    );

    const versionRoots = [
      path.join(home, ".nvm", "versions", "node"),
      path.join(home, ".local", "share", "fnm", "node-versions"),
      path.join(home, ".fnm", "node-versions"),
      path.join(home, ".local", "share", "mise", "installs", "node")
    ];
    for (const root of versionRoots) {
      try {
        if (!fs.existsSync(root)) continue;
        const dirs = (await fsp.readdir(root)).sort().reverse();
        for (const d of dirs) {
          candidates.push(
            path.join(root, d, "bin", "codex"),
            path.join(root, d, "installation", "bin", "codex")
          );
        }
      } catch {
        // ignore unreadable version manager dir
      }
    }
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      codexBinMemo = { value: candidate, checkedAt: now };
      return candidate;
    }
  }
  codexBinMemo = { value: "codex", checkedAt: now };
  return "codex";
}

export function resolveCodexInvocation(bin, args) {
  if (process.platform === "win32" && /^cmd(?:\.exe)?$/i.test(path.basename(bin))) {
    throw new Error("Specify the Codex executable or its npm shim.");
  }
  if (!/\.(?:cmd|bat)$/i.test(bin)) return { command: bin, args };

  // npm's cmd-shim emits a quoted, literal path relative to %dp0% or %~dp0.
  // Only extract the JS entry point. Batch commands and expansions never run.
  const shim = fs.readFileSync(bin, "utf8");
  const target = shim.match(/"%(?:dp0%|~dp0)[\\/]?([^"%\r\n!]+\.(?:[cm]?js))"\s+%\*/i);
  if (!target) throw new Error(`Unsupported Windows npm shim: ${bin}`);
  const script = path.resolve(path.dirname(bin), target[1].replace(/\\/g, path.sep));
  if (!fs.statSync(script).isFile()) throw new Error(`Invalid npm shim target: ${script}`);
  return { command: process.execPath, args: [script, ...args] };
}

export async function runQuickCommand(bin, args, options = {}) {
  try {
    const invocation = resolveCodexInvocation(bin, args);
    const { stdout, stderr } = await execFileAsync(invocation.command, invocation.args, {
      encoding: "utf8",
      windowsHide: true,
      timeout: options.timeout ?? 10000,
      maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
      cwd: options.cwd,
      env: options.env ?? withoutApiKeys(),
      signal: options.signal
    });
    return {
      ok: true,
      exitCode: 0,
      stdout: stdout || "",
      stderr: stderr || ""
    };
  } catch (err) {
    return {
      ok: false,
      exitCode: typeof err?.code === "number" ? err.code : -1,
      stdout: err?.stdout || "",
      stderr: err?.stderr || err?.message || ""
    };
  }
}

export function redactApiSecrets(text, extraSecret = null) {
  let out = typeof text === "string" ? text : String(text ?? "");
  if (!out) return "";
  const exact = typeof extraSecret === "string" ? extraSecret.trim() : "";
  if (exact.length >= 6) {
    out = out.split(exact).join("[REDACTED_API_KEY]");
  }
  return out
    .replace(/\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_API_KEY]")
    .replace(/(\bBearer\s+)[^\s"',;}{]+/gi, "$1[REDACTED]")
    .replace(/(\b(?:OPENAI_API_KEY|OPENAI_SUITE_API_KEY|CODEX_API_KEY)\s*[=:]\s*["']?)[^\s"',;}{]+/gi, "$1[REDACTED]");
}

function usableApiKey(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (
    !raw ||
    raw.startsWith("${") ||
    raw.toLowerCase() === "skip" ||
    raw.toLowerCase() === "env" ||
    raw.toLowerCase() === "none"
  ) {
    return null;
  }
  return raw;
}

function normalizeSetupSelection(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw || raw.startsWith("${")) return { kind: "unset", key: null };
  const lower = raw.toLowerCase();
  if (lower === "skip" || lower === "none") return { kind: "skip", key: null };
  if (lower === "env") return { kind: "env", key: null };
  return { kind: "key", key: raw };
}

function readPluginConfig(file) {
  try {
    const dir = fs.lstatSync(path.dirname(file));
    if (!dir.isDirectory()) return null;
    if (process.platform !== "win32") {
      if (process.getuid && dir.uid !== process.getuid()) return null;
      const privateDir = (dir.mode & 0o077) === 0;
      if (!privateDir && (dir.mode & 0o022) !== 0) return null;
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) return null;
        if (process.getuid && stat.uid !== process.getuid()) return null;
        if ((stat.mode & (privateDir ? 0o002 : 0o022)) !== 0) return null;
        return JSON.parse(fs.readFileSync(fd, "utf8"));
      } finally {
        fs.closeSync(fd);
      }
    }
    if (!fs.lstatSync(file).isFile()) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function getLocalOpenAiApiKeyInfo() {
  // Antigravity puts the setup field in OPENAI_SUITE_API_KEY to preserve the shell key.
  const setup = normalizeSetupSelection(process.env.OPENAI_SUITE_API_KEY);
  if (setup.kind === "key") return { key: setup.key, configured: true, source: "setup" };
  if (setup.kind === "skip") return { key: null, configured: false, source: "none" };
  if (setup.kind === "env") {
    const envOnly = usableApiKey(process.env.OPENAI_API_KEY);
    return envOnly ? { key: envOnly, configured: true, source: "env" } : { key: null, configured: false, source: "none" };
  }
  const env = usableApiKey(process.env.OPENAI_API_KEY);
  if (env) return { key: env, configured: true, source: "env" };
  const file = usableApiKey(readPluginConfig(API_CONFIG_PATH)?.openai_api_key);
  if (file) return { key: file, configured: true, source: "file" };
  return { key: null, configured: false, source: "none" };
}

export function getOpenAiApiKey() {
  return getLocalOpenAiApiKeyInfo().key;
}

export function withoutApiKeys(env = process.env) {
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) {
    if (["OPENAI_API_KEY", "OPENAI_SUITE_API_KEY", "CODEX_API_KEY"].includes(key.toUpperCase())) delete childEnv[key];
  }
  return childEnv;
}

export function isApiServerDisabled() {
  return /^(?:1|true)$/i.test(process.env.OPENAI_SUITE_DISABLE_API || "");
}

export function writeApiKeyStatusReport({ disabled = false } = {}) {
  const { configured, source } = getLocalOpenAiApiKeyInfo();
  const report = { configured, source, disabled: Boolean(disabled), updated_at: new Date().toISOString() };
  try {
    atomicWriteFileSync(API_STATUS_PATH, JSON.stringify(report));
    return report;
  } catch {
    // The local API still works if its status cannot be published to the dashboard.
    console.error("[openai-suite] Could not write api-status.json in the plugin data directory.");
    return null;
  }
}

export function readApiKeyStatusReport() {
  const report = readPluginConfig(API_STATUS_PATH);
  const source = report?.source || (report?.configured ? "setup" : "none");
  const parsedTime = typeof report?.updated_at === "string" ? Date.parse(report.updated_at) : NaN;
  if (!report || typeof report.configured !== "boolean" || typeof report.disabled !== "boolean" ||
      !["setup", "env", "file", "none"].includes(source) ||
      !Number.isFinite(parsedTime) || parsedTime > Date.now() + 5 * 60 * 1000) return null;
  const { configured, disabled, updated_at } = report;
  return { configured, source, disabled, updated_at };
}

export function getOpenAiApiKeyStatus({ mode = "all" } = {}) {
  const report = readApiKeyStatusReport();
  if (isApiServerDisabled() || report?.disabled) {
    return { configured: false, source: "disabled", disabled: true, reported_by_api_server: Boolean(report) };
  }
  if (report) {
    return { configured: report.configured, source: report.source, disabled: false, reported_by_api_server: true };
  }
  // In split codex-only mode, never read plaintext secrets from api-config.json for a status query.
  if (mode === "codex") {
    return { configured: false, source: "none", disabled: false, reported_by_api_server: false };
  }
  const { configured, source } = getLocalOpenAiApiKeyInfo();
  return { configured, source, disabled: false, reported_by_api_server: false };
}

export function loadGuardrailsConfig({ env = process.env, pluginDataDir = env.PLUGIN_DATA } = {}) {
  const configPath = pluginDataDir ? path.join(pluginDataDir, "guardrails.json") : GUARDRAILS_CONFIG_PATH;
  const fileCfg = readPluginConfig(configPath);
  const guardAllow = String(env.OPENAI_SUITE_GUARD_ALLOW ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase());
  const allow_fast = /^(?:1|true|yes)$/i.test(String(env.OPENAI_SUITE_ALLOW_FAST ?? "").trim()) ||
    guardAllow.includes("fast") ||
    guardAllow.includes("priority") ||
    fileCfg?.allow_fast === true;
  const allow_ultrafast = /^(?:1|true|yes)$/i.test(String(env.OPENAI_SUITE_ALLOW_ULTRAFAST ?? "").trim()) ||
    guardAllow.includes("ultrafast") ||
    fileCfg?.allow_ultrafast === true;
  return { allow_fast, allow_ultrafast };
}

export function getOpenAiBaseUrl() {
  return (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(
    /\/+$/,
    ""
  );
}

export function missingApiKeyError() {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: [
          "Configure an OpenAI API key for openai-suite to use OpenAI Platform API tools.",
          "Set the api server's OPENAI_API_KEY field in customization://openai-suite, export OPENAI_API_KEY in your shell before starting Antigravity, or set openai_api_key in PLUGIN_DATA/api-config.json.",
          "Codex CLI tools (codex_run, codex_review, codex_resume, codex_fork) use your local ChatGPT subscription login (Plus / Pro) without an API key."
        ].join("\n")
      }
    ]
  };
}

function secureDirectory(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dirPath).isDirectory()) {
    throw new Error(`Expected a private directory, refusing symlink or file: ${dirPath}`);
  }
  if (process.platform === "win32") return;
  const fd = fs.openSync(dirPath, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (stat.uid !== process.getuid()) throw new Error(`Private directory has another owner: ${dirPath}`);
    if ((stat.mode & 0o7777) !== 0o700) fs.fchmodSync(fd, 0o700);
  } finally {
    fs.closeSync(fd);
  }
}

export function ensurePrivateDirSync(dirPath) {
  const root = path.resolve(PLUGIN_DATA_DIR);
  const resolved = path.resolve(dirPath);
  const relative = path.relative(root, resolved);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    secureDirectory(resolved);
    return;
  }
  // Secure the shared-host root before creating or following any descendants.
  let current = root;
  secureDirectory(current);
  for (const name of relative.split(path.sep)) {
    current = path.join(current, name);
    secureDirectory(current);
  }
}

export async function ensurePrivateDir(dirPath) {
  ensurePrivateDirSync(dirPath);
}

export function atomicWriteFileSync(filePath, content) {
  const dir = path.dirname(filePath);
  const tmpDir = dir === JOBS_DIR ? JOBS_TMP_DIR : dir;
  ensurePrivateDirSync(tmpDir);
  const tmpPath = path.join(tmpDir, `.tmp-${process.pid}-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(tmpPath, filePath);
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

export async function ensureApiCodexEnv(codexBin) {
  const apiKey = getOpenAiApiKey();
  if (!apiKey) {
    throw new Error(
      "use_api_key=true requires OPENAI_API_KEY in your shell environment or openai_api_key in PLUGIN_DATA/api-config.json. " +
      "The Codex server is intentionally isolated from the api server's Plugin Settings key in customization://openai-suite."
    );
  }

  const keyHash = crypto.createHash("sha256").update(apiKey).digest("hex");
  const profileHome = path.join(API_CODEX_HOME, keyHash.slice(0, 16));
  const env = {
    ...process.env,
    CODEX_HOME: profileHome,
    CODEX_API_KEY: apiKey,
    OPENAI_API_KEY: apiKey
  };

  const initTask = async () => {
    await ensurePrivateDir(profileHome);
    const authPath = path.join(profileHome, "auth.json");
    const hashPath = path.join(profileHome, ".api-key.sha256");

    let currentHash = "";
    try {
      currentHash = (await fsp.readFile(hashPath, "utf8")).trim();
    } catch {
      currentHash = "";
    }

    if (currentHash === keyHash) {
      const auth = readPluginConfig(authPath);
      const validAuth =
        auth &&
        typeof auth === "object" &&
        !Array.isArray(auth) &&
        Object.keys(auth).length > 0 &&
        (typeof auth.OPENAI_API_KEY !== "string" || auth.OPENAI_API_KEY === apiKey);
      if (validAuth) {
        return env;
      }
    }

    const invocation = resolveCodexInvocation(codexBin, [
      "-c", 'cli_auth_credentials_store="file"', "login", "--with-api-key"
    ]);
    await new Promise((resolve, reject) => {
      const child = spawn(
        invocation.command,
        invocation.args,
        {
          env,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"]
        }
      );
      let stderr = "";
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(new Error("Timed out initializing API-key Codex profile."));
      }, 15000);

      child.stderr.on("data", (chunk) => {
        if (stderr.length < 4096) stderr += chunk.toString("utf8");
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(
          new Error(`Failed to initialize API-key Codex profile: ${redactApiSecrets(err.message, apiKey)}`)
        );
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) {
          resolve();
        } else {
          const sanitized = redactApiSecrets(stderr.trim(), apiKey).slice(0, 500);
          reject(
            new Error(
              `Failed to initialize API-key Codex profile: ${sanitized || `exit ${code}`}`
            )
          );
        }
      });
      child.stdin.on("error", reject);
      child.stdout.resume();
      child.stdin.end(`${apiKey}\n`, "utf8");
    });

    try {
      await fsp.chmod(authPath, 0o600);
    } catch {
      // ignore chmod failure on non-POSIX
    }
    atomicWriteFileSync(hashPath, `${keyHash}\n`);
    return env;
  };

  // Serialize profile updates, including a key rotation during another login.
  const pending = apiCodexInitPromise
    ? apiCodexInitPromise.catch(() => {}).then(initTask)
    : initTask();
  apiCodexInitPromise = pending;
  try {
    return await pending;
  } finally {
    if (apiCodexInitPromise === pending) apiCodexInitPromise = null;
  }
}

export function parseConfiguredMcpServerNames(tomlContent) {
  if (!tomlContent) return [];
  const names = new Set();
  // Match both [mcp_servers.foo], [mcp_servers."foo.bar"], [mcp_servers.foo.env]
  const tableRe =
    /^\s*\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\.|\])/gm;
  let m;
  while ((m = tableRe.exec(tomlContent)) !== null) {
    const name = m[1] || m[2] || m[3];
    if (name) names.add(name);
  }
  // Match inline table: mcp_servers = { foo = { ... }, "bar" = { ... } } with brace depth tracking
  const inlineStartRe = /^\s*mcp_servers\s*=\s*\{/gm;
  while ((m = inlineStartRe.exec(tomlContent)) !== null) {
    let i = m.index + m[0].length;
    let depth = 1;
    let inQuote = null;
    let escaped = false;
    let tokenStart = i;

    const recordTopLevelKey = (segment) => {
      const km = segment.match(
        /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*=/
      );
      if (km) {
        const name = km[1] || km[2] || km[3];
        if (name) names.add(name);
      }
    };

    for (; i < tomlContent.length && depth > 0; i++) {
      const ch = tomlContent[i];
      if (inQuote) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\" && inQuote === '"') {
          escaped = true;
        } else if (ch === inQuote) {
          inQuote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === "{") {
        if (depth === 1) {
          recordTopLevelKey(tomlContent.slice(tokenStart, i));
        }
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          recordTopLevelKey(tomlContent.slice(tokenStart, i));
        }
      } else if (ch === "," && depth === 1) {
        recordTopLevelKey(tomlContent.slice(tokenStart, i));
        tokenStart = i + 1;
      }
    }
  }
  return [...names];
}

export function readConfiguredMcpServerNames() {
  const configPath = path.join(getCodexHome(), "config.toml");
  if (!fs.existsSync(configPath)) return [];
  try {
    return parseConfiguredMcpServerNames(fs.readFileSync(configPath, "utf8"));
  } catch {
    return [];
  }
}

export function readCodexConfigSummary(codexHome = getCodexHome()) {
  const configPath = path.join(codexHome, "config.toml");

  const defaults = {};
  try {
    const content = fs.readFileSync(configPath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) break;
      const m = /^\s*(model|model_reasoning_effort|service_tier)\s*=\s*(["'])([^"']+)\2\s*(?:#.*)?$/.exec(line);
      if (m) defaults[m[1]] = m[3];
    }
  } catch {
    // A profile may have no readable config file.
  }

  const models = readModelsCache(codexHome).map((m) => {
    const projected = projectModelCapabilities(m);
    return {
      slug: projected.slug,
      display_name: m.display_name,
      efforts: projected.efforts,
      speed_tiers: projected.speed_tiers ?? [],
      input_modalities: projected.input_modalities,
      context_window: projected.context_window
    };
  });

  return { codexHome, defaults, models };
}

export function buildConfigArgs({
  model,
  effort,
  service_tier,
  lightweight,
  ignore_user_config,
  extraConfigs
}) {
  const args = [];
  const normModel = normalizeModel(model);
  if (normModel) {
    args.push("-m", normModel);
  }
  if (effort) {
    args.push("-c", `model_reasoning_effort="${effort}"`);
  }
  if (service_tier) {
    args.push("-c", `service_tier="${service_tier}"`);
    if (service_tier === "fast" || service_tier === "priority") {
      args.push("--enable", "fast_mode");
    } else if (service_tier === "ultrafast") {
      args.push("--enable", "ultrafast_mode");
    }
  }
  if (ignore_user_config) {
    args.push("--ignore-user-config", "--ignore-rules");
  }
  if (lightweight) {
    args.push("--disable", "plugins", "--disable", "apps");
    if (!ignore_user_config) {
      for (const srvName of readConfiguredMcpServerNames()) {
        const key = /^[A-Za-z0-9_-]+$/.test(srvName) ? srvName : `"${srvName}"`;
        args.push("-c", `mcp_servers.${key}.enabled=false`);
      }
      args.push("-c", "notify=[]");
    }
  }
  args.push("-c", "suppress_unstable_features_warning=true");
  if (Array.isArray(extraConfigs)) {
    for (const cfg of extraConfigs) {
      if (cfg && typeof cfg === "string") {
        args.push("-c", cfg);
      }
    }
  }
  return args;
}

export function resolvePathFrom(baseDir, inputPath) {
  if (!inputPath) return baseDir;
  if (path.isAbsolute(inputPath)) return path.normalize(inputPath);
  return path.resolve(baseDir || process.cwd(), inputPath);
}
