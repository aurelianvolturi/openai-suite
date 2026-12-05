---
name: codex-swarm
description: Coordinate parallel Codex tasks and Antigravity swarm workers while conserving quota.
metadata:
  icon: 🐝
---

# Codex and Antigravity Swarms

Antigravity `native_swarm` `/swarm` spawns Antigravity model workers, which default to the coordinator's model (potentially XHigh); `/swarm` does not provide native GPT models. For parallel GPT/Codex work without extra XHigh worker usage, prefer parallel `invoke_subagent(TypeName="codex-worker", Model="flash_lite")` calls or parallel direct `openai-suite_codex` `codex_run` calls. Explicitly specify `Model="flash_lite"` for each `codex-worker`. When using `/swarm`, never override worker models unless the user asks.

Give each worker an explicit task and `cwd`, coordinate file ownership, and collect results. `workspace: "share"` shares directory storage among Antigravity workers; it is not a Codex Git worktree. `worktree: true` requests a separate Codex-managed Git worktree. `swarm add{fork}` forks an Antigravity worker's context; `codex_fork` branches an existing Codex `thread_id`. Resume with `codex_resume` or fork when warm Codex context is useful.

If a `/swarm` worker lacks MCP tools, it can use local `codex exec` with the appropriate sandbox and user authorization; local CLI jobs are indexed from `~/.codex/sessions` into the Dashboard. The CLI uses the local ChatGPT login; `openai-suite_api` tools use optional OpenAI Platform API credits.

Background MCP calls return on completion: avoid redundant `codex_status` or `codex_job_status` polling. Use `service_tier: "default"` for parallel work; `codex_review` defaults to `"fast"`. `ultrafast` prompts for confirmation unless opted out through `OPENAI_SUITE_ALLOW_ULTRAFAST=1` or `PLUGIN_DATA/guardrails.json`. `run_workflow` automatically denies hooks returning `ask`, so arrange authorization and guardrail settings before choosing a workflow that needs such a call. Verify the resulting changes and report paths and thread IDs.
