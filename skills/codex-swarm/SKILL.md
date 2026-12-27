---
name: codex-swarm
description: Coordinate parallel Codex tasks and Antigravity swarm workers while conserving quota.
metadata:
  icon: 🐝
---

# Codex and Antigravity Swarms

Antigravity `native_swarm` `/swarm` spawns Antigravity model workers, which default to the coordinator's model (potentially XHigh); `/swarm` does not provide native GPT models. For parallel GPT/Codex work without extra XHigh worker usage:
- Prefer **parallel direct `openai-suite_codex` `codex_run` calls** for long prompts (> ~2 KB) or write/strict-flag tasks (`sandbox: "workspace-write"`, `worktree: true`, exact `service_tier`, `timeout_sec`). Direct calls run natively in parallel in the background with zero parameter-forwarding loss and zero double prompt generation.
- Use **parallel `invoke_subagent(TypeName="codex-worker", Model="flash")` calls** when delegating lazy tools or compressing verbose output from short/medium tasks. Always pass `Model="flash"` explicitly and begin each worker prompt with an explicit `Tool: <server>/<tool>` line and verbatim `Arguments JSON` block (plus a separate `Prompt` section for multiline text) so `sandbox`, `service_tier`, and `timeout_sec` are preserved verbatim and unrequested flags (`approval_policy`, `approvals_reviewer`) are never added.
- When using `/swarm`, never override worker models unless the user asks.

Give each worker an explicit task and `cwd`, coordinate strict file ownership, and collect results. In Orchestrator mode, the planner should explicitly record per-task `cwd`, `model`, `effort`, `service_tier`, `sandbox`, `lightweight: true` (unless Codex plugins/MCPs are needed), and `timeout_sec` for the executor. `workspace: "share"` shares directory storage among Antigravity workers; it is not a Codex Git worktree. `worktree: true` requests a separate Codex-managed Git worktree. `swarm add{fork}` forks an Antigravity worker's context; `codex_fork` branches an existing Codex `thread_id`. Resume with `codex_resume` or fork when warm Codex context is useful.

If a `/swarm` worker lacks MCP tools, it can use local `codex exec` with the appropriate sandbox and user authorization; local CLI jobs are indexed from `~/.codex/sessions` into the Dashboard. The CLI uses the local ChatGPT login; `openai-suite_api` tools use optional OpenAI Platform API credits.

Background MCP calls return on completion: avoid redundant `codex_status`, `codex_job_status`, or `manage_task` polling. On any timeout or failure, inspect the returned `thread_id`, effective `sandbox`/`service_tier`, error, and log path before explicitly calling `codex_resume` — never let `codex-worker` auto-retry or downgrade tiers. Use `service_tier: "default"` for parallel work unless the user requests otherwise; all Codex tools including `codex_review` default to `"default"`. `"fast"`, `"priority"` (2× usage), and `"ultrafast"` trigger `force_ask` confirmation unless opted out independently via `OPENAI_SUITE_ALLOW_FAST=1` / `OPENAI_SUITE_ALLOW_ULTRAFAST=1` or `PLUGIN_DATA/guardrails.json`. Neither `codex-worker` nor the parent/coordinator may escalate `service_tier` on timeout or retry without explicit user confirmation. `run_workflow` automatically denies `ask`/`force_ask` hook decisions, so arrange authorization and guardrail settings before choosing a workflow that needs such a call. Verify the resulting changes and report paths and thread IDs.
