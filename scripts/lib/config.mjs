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
  CODEX_FAMILIES,
  MODEL_ALIASES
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

export function readModelsCache() {
  const cachePath = path.join(getCodexHome(), "models_cache.json");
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

export async function runQuickCommand(bin, args, options = {}) {
  try {
    const needsShell =
      process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    const { stdout, stderr } = await execFileAsync(bin, args, {
      encoding: "utf8",
      windowsHide: true,
      timeout: options.timeout ?? 10000,
      maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
      cwd: options.cwd,
      env: options.env,
      shell: needsShell,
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

export function getOpenAiApiKey() {
  const raw = (process.env.OPENAI_API_KEY || "").trim();
  if (
    !raw ||
    raw.startsWith("${") ||
    raw.toLowerCase() === "skip" ||
    raw.toLowerCase() === "none"
  ) {
    return null;
  }
  return raw;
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
          "OPENAI_API_KEY is not configured (empty or 'skip').",
          "Set OPENAI_API_KEY in Antigravity Customizations > Installed > openai-suite to use OpenAI Platform API tools.",
          "Codex CLI tools (codex_run, codex_review, codex_resume, codex_fork) use your local ChatGPT subscription login (Plus / Pro) without an API key."
        ].join("\n")
      }
    ]
  };
}

export async function ensurePrivateDir(dirPath) {
  await fsp.mkdir(dirPath, { recursive: true, mode: 0o700 });
  try {
    await fsp.chmod(dirPath, 0o700);
  } catch {
    // ignore on platforms without POSIX chmod
  }
}

export async function ensureApiCodexEnv(codexBin) {
  const apiKey = getOpenAiApiKey();
  if (!apiKey) {
    throw new Error(
      "use_api_key=true requires OPENAI_API_KEY to be configured in openai-suite plugin settings."
    );
  }

  const keyHash = crypto.createHash("sha256").update(apiKey).digest("hex");
  const env = {
    ...process.env,
    CODEX_HOME: API_CODEX_HOME,
    OPENAI_API_KEY: apiKey
  };

  const initTask = async () => {
    await ensurePrivateDir(API_CODEX_HOME);
    const authPath = path.join(API_CODEX_HOME, "auth.json");
    const hashPath = path.join(API_CODEX_HOME, ".api-key.sha256");

    let currentHash = "";
    try {
      currentHash = (await fsp.readFile(hashPath, "utf8")).trim();
    } catch {
      currentHash = "";
    }

    if (fs.existsSync(authPath) && currentHash === keyHash) {
      return env;
    }

    const needsShell =
      process.platform === "win32" && /\.(cmd|bat)$/i.test(codexBin);
    await new Promise((resolve, reject) => {
      const child = spawn(
        codexBin,
        ["-c", 'cli_auth_credentials_store="file"', "login", "--with-api-key"],
        {
          env,
          shell: needsShell,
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
        stderr += chunk.toString("utf8");
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(
          new Error(`Failed to initialize API-key Codex profile: ${err.message}`)
        );
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) {
          resolve();
        } else {
          reject(
            new Error(
              `Failed to initialize API-key Codex profile: ${stderr.trim() || `exit ${code}`}`
            )
          );
        }
      });
      child.stdin.write(`${apiKey}\n`, "utf8");
      child.stdin.end();
    });

    try {
      await fsp.chmod(authPath, 0o600);
    } catch {
      // ignore chmod failure on non-POSIX
    }
    await fsp.writeFile(hashPath, `${keyHash}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
    return env;
  };

  if (!apiCodexInitPromise) {
    apiCodexInitPromise = initTask().finally(() => {
      apiCodexInitPromise = null;
    });
  }
  return apiCodexInitPromise;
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

export function readCodexConfigSummary() {
  const codexHome = getCodexHome();
  const configPath = path.join(codexHome, "config.toml");

  const defaults = {};
  if (fs.existsSync(configPath)) {
    const content = fs.readFileSync(configPath, "utf8");
    for (const key of ["model", "model_reasoning_effort", "service_tier"]) {
      const m = content.match(new RegExp(`^\\s*${key}\\s*=\\s*"([^"]+)"`, "m"));
      if (m) defaults[key] = m[1];
    }
  }

  const models = readModelsCache().map((m) => ({
    slug: m.slug,
    display_name: m.display_name,
    efforts: Array.isArray(m.supported_reasoning_levels)
      ? m.supported_reasoning_levels.map((l) => l.effort)
      : []
  }));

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
    if (service_tier === "fast") {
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
