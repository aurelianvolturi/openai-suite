import os from "node:os";
import path from "node:path";
import process from "node:process";
import { z } from "zod";
import { resolveEventsLogPath } from "./telemetry.mjs";

export const SERVER_NAME = "openai-suite";
export const SERVER_VERSION = "2.2.0";

export const UI_APP_URI = "ui://openai-suite/app.html";
export const UI_MIME_TYPE = "text/html;profile=mcp-app";

export const PLUGIN_DATA_DIR =
  process.env.PLUGIN_DATA ||
  path.join(os.tmpdir(), "antigravity-openai-suite-data-" + (process.getuid?.() ?? os.userInfo().username ?? "user"));
export const JOBS_DIR = path.join(PLUGIN_DATA_DIR, "jobs");
export const JOBS_TMP_DIR = path.join(JOBS_DIR, ".tmp");
export const ASSETS_MANIFEST_PATH = path.join(PLUGIN_DATA_DIR, "assets.json");
export const REVIEWS_MANIFEST_PATH = path.join(PLUGIN_DATA_DIR, "reviews.json");
export const MAX_REVIEWS_RETAINED = 30;
export const GUARDRAILS_CONFIG_PATH = path.join(PLUGIN_DATA_DIR, "guardrails.json");
export const PRICING_CONFIG_PATH = path.join(PLUGIN_DATA_DIR, "pricing.json");
export const API_CONFIG_PATH = path.join(PLUGIN_DATA_DIR, "api-config.json");
export const API_STATUS_PATH = path.join(PLUGIN_DATA_DIR, "api-status.json");
export const USAGE_LEDGER_PATH = path.join(PLUGIN_DATA_DIR, "usage.jsonl");
export const SESSIONS_INDEX_PATH = path.join(PLUGIN_DATA_DIR, "sessions-index.json");
export const EVENTS_LOG_PATH = resolveEventsLogPath(PLUGIN_DATA_DIR);
export const API_CODEX_HOME = path.join(PLUGIN_DATA_DIR, "codex-api-home");

export const MAX_JOBS_RETAINED = Math.max(
  10,
  Number.parseInt(process.env.OPENAI_SUITE_MAX_JOBS || "100", 10) || 100
);
export const JOB_RETENTION_DAYS = Math.max(
  1,
  Number.parseInt(process.env.OPENAI_SUITE_RETENTION_DAYS || "14", 10) || 14
);
export const MAX_TIMEOUT_SEC = 1800;

export const CODEX_FAMILIES = new Set(["sol", "astra", "terra", "luna"]);
export const MODEL_ALIASES = new Map([
  ["sol", "gpt-6.2-sol"],
  ["astra", "gpt-6.3-astra"],
  ["terra", "gpt-6.1-terra"],
  ["luna", "gpt-6-luna"],
  ["sunburst", "gpt-image-2.6-sunburst"],
  ["flare", "gpt-image-2.6-flare"]
]);

export const API_MODEL_ALIASES = new Map([
  ["sol", "gpt-6.2-sol"],
  ["astra", "gpt-6.3-astra"],
  ["terra", "gpt-6.1-terra"],
  ["luna", "gpt-6-luna"],
  ["sunburst", "gpt-image-2.6-sunburst"],
  ["flare", "gpt-image-2.6-flare"]
]);

export const EFFORT_ENUM = z.enum([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent"
]);

export const API_EFFORT_ENUM = z.enum([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
]);

export const CODEX_TIER_ENUM = z.enum([
  "default",
  "priority",
  "fast",
  "ultrafast",
  "flex"
]);

export const ISO_639_1_RE = /^[a-z]{2}$/i;

export function normalizeSpeedTier(rawTier) {
  const tier = typeof rawTier === "string" ? rawTier.trim().toLowerCase() : "";
  switch (tier) {
    case "priority":
    case "fast": return { service_tier: "fast", speed_tier_label: "Fast" };
    case "ultra_fast":
    case "ultra-fast":
    case "ultrafast": return { service_tier: "ultrafast", speed_tier_label: "UltraFast" };
    case "flex": return { service_tier: "flex", speed_tier_label: "Flex" };
    default: return { service_tier: tier || null, speed_tier_label: null };
  }
}

export function jobSpeedTier(rawTier) {
  const normalized = normalizeSpeedTier(rawTier);
  if (normalized.speed_tier_label) return normalized;
  const standard = ["default", "standard"].includes(normalized.service_tier);
  return { service_tier: standard ? "default" : null, speed_tier_label: null };
}

export function jobThroughput(usage, durationMs) {
  const duration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : null;
  function counter(value) {
    return typeof value === "number" || typeof value === "string" ? Number(value) : 0;
  }
  function rate(tokens) {
    if (duration < 250 || !Number.isFinite(tokens) || tokens <= 0) return null;
    const perSecond = tokens / (duration / 1000);
    const rounded = perSecond < 0.1 ? perSecond : Math.round(perSecond * 10) / 10;
    return Number.isFinite(rounded) ? rounded : null;
  }
  // Both reasoning and cached input are subsets of the reported counters.
  const output = counter(usage?.output_tokens);
  const total = usage?.total_tokens == null ? counter(usage?.input_tokens) + output : counter(usage.total_tokens);
  return { duration_ms: duration, output_tokens_per_sec: rate(output), tokens_per_sec: rate(total) };
}

export const API_TIER_ENUM = z.enum([
  "auto",
  "default",
  "flex",
  "priority",
  "fast",
  "ultrafast"
]);

export const SANDBOX_ENUM = z.enum([
  "read-only",
  "workspace-write",
  "danger-full-access"
]);

// codex-cli 0.174.0+ (verified through 0.179.0) accepts these string policies through --ask-for-approval.
export const APPROVAL_POLICY_ENUM = z.enum(["on-request", "never"]);
export const APPROVALS_REVIEWER_ENUM = z.enum(["user", "auto_review", "guardian_subagent"]);

export const IMAGE_QUALITY_ENUM = z.enum([
  "auto",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
]);

export const IMAGE_FORMAT_ENUM = z.enum(["png", "webp", "jpeg", "gif", "svg"]);
export const IMAGE_BACKGROUND_ENUM = z.enum(["auto", "transparent", "opaque"]);
export const IMAGE_MODERATION_ENUM = z.enum(["auto", "low"]);
export const IMAGE_FIDELITY_ENUM = z.enum(["low", "high"]);

export const REVIEW_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "summary", "findings", "next_steps"],
  properties: {
    verdict: { type: "string", enum: ["APPROVE", "NEEDS_CHANGES", "BLOCK"] },
    summary: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "file", "line", "title", "detail", "fix"],
        properties: {
          severity: { type: "string", enum: ["P0", "P1", "P2"] },
          file: { type: "string" },
          line: { type: "integer" },
          title: { type: "string" },
          detail: { type: "string" },
          fix: { type: "string" }
        }
      }
    },
    next_steps: { type: "array", items: { type: "string" } }
  }
};

export const RISK_PATTERNS = [
  {
    label: "auth/secrets",
    re: /\b(password|passwd|secret|api_?key|access_?token|auth(?:enticat\w*|oriz\w*)?|oauth|jwt|bearer|token|session|is_admin|permission|hmac|signature|encrypt|decrypt)\b/i
  },
  {
    label: "payments/billing",
    re: /\b(payment|billing|invoice|ledger|balance|wallet|refund|charge|price|pricing|subscription|payout|withdraw|deposit|currency|stripe|credits?)\b/i
  },
  {
    label: "sql/migrations",
    re: /\b(sql|migrat\w*|transaction|rollback|drop\s+table|delete\s+from|truncate|insert\s+into|update\s+\w+\s+set|alter\s+table)\b/i
  },
  {
    label: "concurrency/locks",
    re: /\b(lock|mutex|semaphore|atomic|idempoten\w*|race|asyncio\.lock|threading|weakref)\b/i
  },
  {
    label: "dangerous-exec",
    re: /(\beval\s*\(|\b(?:spawn|execFile|exec)(?:Sync)?\s*\(|\bshell\s*[:=]\s*true|child_process|innerHTML|dangerouslySetInnerHTML|pickle|yaml\.load)/i
  }
];

export const SENSITIVE_FILE_PATTERNS = [
  /(?:^|\/)(?:api-config\.json|\.api-key\.sha256)$/i,
  /(?:^|\/)\.env(?:\.[^/]+)?$/i,
  /(?:^|\/)\.npmrc$/i,
  /(?:^|\/)\.netrc$/i,
  /(?:^|\/)\.pypirc$/i,
  /(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx)$/i,
  /(?:^|\/)(?:auth|credentials|secrets?)(?:[._-][^/]*)?\.json$/i,
  /(?:^|\/)service[-_]?account[^/]*\.json$/i
];

export const VALID_JOB_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
export const VALID_THREAD_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{2,127}$/;

export function isSensitiveRelativePath(relPath) {
  const normalized = String(relPath || "").replace(/\\/g, "/");
  return SENSITIVE_FILE_PATTERNS.some((re) => re.test(normalized));
}
