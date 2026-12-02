---
name: codex-rescue
description: >-
  Delegate complex debugging, root-cause investigation, or implementation tasks
  to OpenAI Codex CLI (`codex_run` / `codex_resume` / `codex_fork`, works with
  any ChatGPT Plus or Pro subscription). Use when stuck on a tricky bug,
  wanting a second model's implementation pass, or handing a coding task to
  Codex with specific model, effort, worktree, or speed tier.
---

# Codex Rescue & Task Delegation

Delegate coding, debugging, or deep investigation tasks to your local Codex CLI (backed by your ChatGPT subscription: Plus, Pro 100, Pro 200, or Pro 500) via `codex_run`, `codex_resume`, and `codex_fork`.

## Workflow

1. Clarify whether Codex should **edit files** (`sandbox: "workspace-write"`) or **only diagnose/propose** (`sandbox: "read-only"`). Default to `workspace-write` when asked to fix/implement, and `read-only` when asked to investigate/explain.
2. Pick model family (resolved dynamically from `~/.codex/models_cache.json`), effort, and speed tier appropriate for your ChatGPT subscription:
   - **Deep debugging / architecture:** `model: "astra"`, `effort: "xhigh"` (or `"ultra"`), `service_tier: "default"`.
   - **Fast coding / bug fix:** `model: "sol"`, `effort: "high"`, `service_tier: "default"` (or `"fast"` when latency matters).
   - **Codebase reconnaissance:** `model: "terra"`, `effort: "high"` or `"xhigh"`, `service_tier: "default"`.
   - **Urgent short fix:** `model: "sol"`, `effort: "medium"` or `"high"`, `service_tier: "ultrafast"` (guarded by confirmation hook to protect rate windows).
   - Set `lightweight: true` to disable user Codex plugins/apps/MCP servers/notify without overriding your chosen model. Set `ignore_user_config: true` for maximum isolation (`--ignore-user-config --ignore-rules`) when you want minimal startup tokens.
3. **Continue or branch sessions:**
   - Continue an earlier Codex run in the same repo via `codex_resume(thread_id=...)` (or `last: true`) rather than starting cold.
   - Explore an alternative fix without polluting the main session via `codex_fork(thread_id=..., worktree=true)` — preserves warm context/prompt cache!
4. **Worktree isolation:** Pass `worktree: true` to isolate edits in a managed Git worktree; `codex_run` / `codex_fork` automatically detects and reports the created `worktree_path` and `worktree_branch`.
5. **Project trust:** `trust` defaults to `false` so temporary workspaces do not pollute `~/.codex/config.toml`; pass `trust: true` only when you explicitly want to persist project trust.
6. **Native background & cancellation:** Antigravity runs `codex_run`, `codex_resume`, and `codex_fork` in native MCP background mode with progress streaming, automatic cancellation on abort, and automatic `429` retry + resume. Never poll `codex_job_status` in a loop.
7. Outputs longer than `max_output_chars` (default `6000`) are clipped with a link to the full file in `PLUGIN_DATA/jobs/`.
8. **Troubleshooting:** Call `codex_status(diagnose=true)` to run `codex doctor --json` and verify login, models, and runtime health.
9. **Windows sandbox note:** If `sandbox: "workspace-write"` fails inside Codex's Windows restricted-token sandbox (`-1073741502`), retry with `sandbox: "danger-full-access"` for trusted workspaces.
10. Report Codex's summary, files touched, worktree path (if any), token usage, and `thread_id` clearly back to the user (or `/swarm` board).
