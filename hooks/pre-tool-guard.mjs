#!/usr/bin/env node

import fs from "node:fs";

export function evaluateGuard(payload) {
  const toolName = String(payload?.toolCall?.name || "");
  const args = payload?.toolCall?.args || {};

  // Only guard openai-suite Codex tools
  if (!toolName.startsWith("mcp_openai-suite_bridge_codex_")) {
    return { decision: "allow" };
  }

  const reasons = [];
  if (args.sandbox === "danger-full-access") {
    reasons.push("sandbox='danger-full-access' disables Codex OS sandboxing");
  }
  if (args.service_tier === "ultrafast") {
    reasons.push(
      "service_tier='ultrafast' consumes ChatGPT subscription rate-limit windows much faster"
    );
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

  if (reasons.length > 0) {
    return {
      decision: "ask",
      reason: `OpenAI & Codex Suite guardrail: ${reasons.join("; ")}.`
    };
  }

  return { decision: "allow" };
}

const isDirectRun =
  process.argv[1] &&
  process.argv[1].endsWith("pre-tool-guard.mjs");

if (isDirectRun) {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    raw = "";
  }
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }
  const decision = evaluateGuard(payload);
  process.stdout.write(`${JSON.stringify(decision)}\n`);
}
