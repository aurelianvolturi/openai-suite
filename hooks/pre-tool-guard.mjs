#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SUITE_SERVER = /^openai-suite_(?:codex|api|bridge)$/;
const DIRECT_TOOL = /^mcp_openai-suite_(?:codex|api|bridge)_(.+)$/;
const MALFORMED_PAYLOAD = {
  decision: "force_ask",
  reason: "OpenAI & Codex Suite guardrail: malformed hook payload JSON; confirmation required."
};

function normalizeTier(raw) {
  if (typeof raw !== "string") return null;
  const tier = raw.trim().toLowerCase();
  if (tier === "fast" || tier === "priority") return "fast";
  if (tier === "ultrafast" || tier === "ultra_fast" || tier === "ultra-fast") return "ultrafast";
  return null;
}

function parseGuardAllow(env) {
  return String(env.OPENAI_SUITE_GUARD_ALLOW ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

function allowsFast(env, guardrailsConfig) {
  const optOut = env.OPENAI_SUITE_ALLOW_FAST;
  const allowed = parseGuardAllow(env);
  return (
    (typeof optOut === "string" && ["1", "true", "yes"].includes(optOut.trim().toLowerCase())) ||
    allowed.includes("fast") ||
    allowed.includes("priority") ||
    guardrailsConfig?.allow_fast === true
  );
}

function allowsUltrafast(env, guardrailsConfig) {
  const optOut = env.OPENAI_SUITE_ALLOW_ULTRAFAST;
  const allowed = parseGuardAllow(env);
  return (
    (typeof optOut === "string" && ["1", "true", "yes"].includes(optOut.trim().toLowerCase())) ||
    allowed.includes("ultrafast") ||
    guardrailsConfig?.allow_ultrafast === true
  );
}

function parseGuardCall(payload) {
  const toolCall = payload?.toolCall;
  const name = toolCall?.name;
  if (typeof name !== "string") return {};

  let toolName = DIRECT_TOOL.exec(name)?.[1];
  let args = toolCall?.args;
  if (
    name === "call_mcp_tool" &&
    typeof args?.ServerName === "string" &&
    SUITE_SERVER.test(args.ServerName)
  ) {
    toolName = args.ToolName;
    args = args.Arguments;
  }
  if (typeof toolName !== "string" ||
      (toolName !== "openai_responses" && toolName !== "codex-worker" && !toolName.startsWith("codex_"))) return {};
  args ??= {};
  try {
    if (typeof args === "string") args = JSON.parse(args);
  } catch {
    return { toolName, malformed: true };
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { toolName, malformed: true };
  }
  return { toolName, args };
}

export function evaluateGuard(payload, options = {}) {
  return evaluateCall(parseGuardCall(payload), options);
}

function evaluateCall({ toolName, args, malformed }, options) {
  if (malformed) return { ...MALFORMED_PAYLOAD };
  if (!toolName) return { decision: "allow" };

  const reasons = [];
  if (args.sandbox === "danger-full-access") {
    reasons.push("sandbox='danger-full-access' disables Codex OS sandboxing");
  }
  if (args.use_api_key === true) {
    reasons.push(
      "use_api_key=true bills OpenAI Platform API credits (OPENAI_API_KEY) instead of your ChatGPT subscription"
    );
  }
  if (args.trust === true) {
    reasons.push(
      "trust=true permanently adds cwd as trusted in ~/.codex/config.toml"
    );
  }
  const env = options.env ?? {};
  const guardrailsConfig = options.guardrailsConfig;
  const tierGroup = normalizeTier(args.service_tier);
  const rawTier = typeof args.service_tier === "string" ? args.service_tier.trim() : "";
  const enabledFeatures = Array.isArray(args.enable_features)
    ? args.enable_features.filter((f) => typeof f === "string").map((f) => f.trim().toLowerCase())
    : [];

  const requestsFastTier = tierGroup === "fast";
  const requestsFastFeature = enabledFeatures.includes("fast_mode");
  if ((requestsFastTier || requestsFastFeature) && !allowsFast(env, guardrailsConfig)) {
    if (requestsFastTier) {
      reasons.push(
        toolName === "openai_responses"
          ? `service_tier='${rawTier}' requests an elevated OpenAI Platform API service tier (2x pricing)`
          : `service_tier='${rawTier}' consumes ChatGPT subscription rate-limit windows 2x faster`
      );
    } else {
      reasons.push(
        "enable_features=['fast_mode'] consumes ChatGPT subscription rate-limit windows 2x faster"
      );
    }
  }

  const requestsUltraTier = tierGroup === "ultrafast";
  const requestsUltraFeature = enabledFeatures.includes("ultrafast_mode");
  if ((requestsUltraTier || requestsUltraFeature) && !allowsUltrafast(env, guardrailsConfig)) {
    if (requestsUltraTier) {
      reasons.push(
        toolName === "openai_responses"
          ? "service_tier='ultrafast' requests an elevated OpenAI Platform API service tier"
          : "service_tier='ultrafast' consumes ChatGPT subscription rate-limit windows much faster"
      );
    } else {
      reasons.push(
        "enable_features=['ultrafast_mode'] consumes ChatGPT subscription rate-limit windows much faster"
      );
    }
  }

  if (reasons.length > 0) {
    return {
      decision: "force_ask",
      reason: `OpenAI & Codex Suite guardrail: ${reasons.join("; ")}.`
    };
  }

  return { decision: "allow" };
}

function requestsNonInteractiveApproval({ toolName, args }) {
  return (toolName === "codex_run" || toolName === "codex_resume" || toolName === "codex_fork") &&
    (args?.approval_policy === "on-request" || args?.approvals_reviewer === "user");
}

function guardDataDir(env) {
  return env.PLUGIN_DATA ||
    path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "openai-suite");
}

function readGuardrailsConfig(env) {
  try {
    return JSON.parse(fs.readFileSync(path.join(guardDataDir(env), "guardrails.json"), "utf8"));
  } catch {
    return {};
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const env = process.env;
  let call;
  let decision;
  try {
    const raw = fs.readFileSync(0, "utf8");
    const payload = raw ? JSON.parse(raw) : {};
    call = parseGuardCall(payload);
    decision = evaluateCall(call, { env, guardrailsConfig: readGuardrailsConfig(env) });
  } catch {
    call = { malformed: true };
    decision = MALFORMED_PAYLOAD;
  }
  process.stdout.write(`${JSON.stringify(decision)}\n`);
  if ((call.malformed || decision.decision !== "allow" || requestsNonInteractiveApproval(call)) &&
      !/^(?:1|true)$/i.test((env.OPENAI_SUITE_DISABLE_TELEMETRY ?? "").trim())) {
    try {
      const { extractRequestMeta, recordTelemetryEvent } = await import("../scripts/lib/telemetry.mjs");
      recordTelemetryEvent({
        source: "hook_guard", event: "guard_decision", tool: call.toolName,
        ...extractRequestMeta(call.toolName, call.args),
        outcome: { status: decision.decision, error: decision.reason },
        malformed_payload: call.malformed
      }, { env, pluginDataDir: guardDataDir(env) });
    } catch { /* telemetry must not affect the hook decision */ }
  }
}
