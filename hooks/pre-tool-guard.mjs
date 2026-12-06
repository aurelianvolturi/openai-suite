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

function allowsUltrafast(env, guardrailsConfig) {
  const optOut = env.OPENAI_SUITE_ALLOW_ULTRAFAST;
  return (
    (typeof optOut === "string" && ["1", "true", "yes"].includes(optOut.toLowerCase())) ||
    String(env.OPENAI_SUITE_GUARD_ALLOW ?? "")
      .split(",")
      .some((value) => value.trim() === "ultrafast") ||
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
  const requiresConfirmation = reasons.length > 0;
  if (
    args.service_tier === "ultrafast" &&
    !allowsUltrafast(options.env ?? {}, options.guardrailsConfig)
  ) {
    reasons.push(
      toolName === "openai_responses"
        ? "service_tier='ultrafast' requests an elevated OpenAI Platform API service tier"
        : "service_tier='ultrafast' consumes ChatGPT subscription rate-limit windows much faster"
    );
  }

  if (reasons.length > 0) {
    return {
      decision: requiresConfirmation ? "force_ask" : "ask",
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
