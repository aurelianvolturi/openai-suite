---
name: codex-rescue
description: Delegate coding, debugging, and investigation to the local Codex CLI.
metadata:
  icon: 🛟
---

# Codex Rescue

Use `openai-suite_codex` with the local ChatGPT subscription. Prefer `invoke_subagent(TypeName="codex-worker", Model="flash_lite")` with the exact `cwd`, prompt, and requested options; or call the tool directly. Choose `sandbox: "read-only"` for investigation and `"workspace-write"` for authorized edits. Pass `approval_policy` and `approvals_reviewer` when the user specifies approval behavior; do not broaden permissions implicitly.

Use `codex_run` for a new task, `codex_resume` with its `thread_id` for follow-up, and `codex_fork` to branch its context. `worktree: true` isolates edits in a Codex-managed Git worktree. Use `codex_queue` when explicitly managing queued work. `lightweight: true` reduces startup overhead. `service_tier: "default"` conserves quota; `ultrafast` is confirmation-guarded unless opted out via `OPENAI_SUITE_ALLOW_ULTRAFAST=1` or `PLUGIN_DATA/guardrails.json`.

For requested reviews use `codex_review`, including `scope: "files"` and `files` for static file review. Long calls run in the background; avoid redundant status or job polling. Return the result, changed paths, worktree and `thread_id` when available.
