---
name: codex-rescue
description: Delegate coding, debugging, and investigation to the local Codex CLI.
metadata:
  icon: 🛟
---

# Codex Rescue

Use `openai-suite_codex` with the local ChatGPT subscription. Call eager `codex_run` directly for long prompts (> ~2 KB) or write/strict-flag tasks (`sandbox: "workspace-write"` / `"danger-full-access"`, `worktree: true`, exact `service_tier` / `approval_policy`) to guarantee lossless parameters and avoid double-generating the prompt. A fast Orchestrator executor (e.g., Hydrogen) may also call short lazy tools (`codex_resume`, `codex_fork`, `codex_worktrees`) directly, while reserving `invoke_subagent(TypeName="codex-worker", Model="flash")` (using a structured forwarding envelope at the top of the prompt) for heavy single-model parents or compressing verbose outputs before planner reviews:

```text
Tool: openai-suite_codex / <tool>
Arguments JSON: {"cwd": "/path/to/repo", "model": "sol", "effort": "high", "service_tier": "default", "sandbox": "read-only", "lightweight": true}
Prompt:
<exact prompt text>
```

Choose `sandbox: "read-only"` for investigation and `"workspace-write"` for authorized edits. Pass `approval_policy` and `approvals_reviewer` only when the user explicitly specifies approval behavior; never broaden permissions or invent approval flags implicitly.

Use `codex_run` for a new task, `codex_resume` with its `thread_id` for follow-up, and `codex_fork` to branch its context. `worktree: true` isolates edits in a Codex-managed Git worktree. Use `codex_queue` when explicitly managing queued work. `lightweight: true` reduces startup overhead; in Orchestrator or multi-step plans, explicitly specify `cwd`, `model`, `effort`, `service_tier`, `sandbox`, `lightweight: true` (unless Codex plugins/MCPs are needed), and `timeout_sec` so execution does not fall back to heavy `~/.codex/config.toml` defaults. `service_tier: "default"` conserves quota; `ultrafast` is confirmation-guarded unless opted out via `OPENAI_SUITE_ALLOW_ULTRAFAST=1` or `PLUGIN_DATA/guardrails.json`.

For requested reviews use `codex_review`, including `scope: "files"` and `files` for static file review. Long calls run in the background; avoid redundant `codex_status`, `codex_job_status`, or `manage_task` polling. On any timeout or error, inspect the returned `thread_id`, effective `sandbox`/`service_tier`, error text, and log path before deciding whether to resume explicitly. Return the result, changed paths, worktree, and `thread_id` when available.
