---
name: codex-review
description: Review changes or specific files using the local Codex CLI.
metadata:
  icon: 🔍
---

# Codex Review

Call `openai-suite_codex`'s eager `codex_review` directly (which guarantees exact flags and renders the inline Review UI), or delegate via `invoke_subagent(TypeName="codex-worker", Model="flash")` with an explicit `Tool` + `Arguments JSON` block when compressing verbose review output. Always supply the exact `cwd`. In Orchestrator plans, also specify explicit `model`, `effort`, `service_tier`, and `lightweight: true` so reviews stay fast and predictable instead of inheriting heavy `~/.codex/config.toml` defaults. Select one scope: uncommitted changes, `base`, `commit`, or `scope: "files"` with `files` for a static review of existing files. Specify `mode: "standard"`, `"adversarial"`, `"design"`, or `"two-pass"`, plus `focus` when useful. `structured: true` provides structured findings.

Review is read-only. `service_tier` defaults to `"default"` to conserve quota; `"fast"`, `"priority"` (2× usage), and `"ultrafast"` require `force_ask` confirmation unless opted out via `OPENAI_SUITE_ALLOW_FAST=1` / `OPENAI_SUITE_ALLOW_ULTRAFAST=1` or `PLUGIN_DATA/guardrails.json`. Never escalate `service_tier` on timeout without explicit user confirmation. `timeout_sec` defaults to `600` (max `1800`). Only pass `approval_policy` and `approvals_reviewer` on follow-up `codex_resume` work when explicitly requested by the user. Use `codex_queue` for explicitly requested queue management and avoid unrequested status or task polling. Report prioritized findings, locations, and `thread_id` when available; reuse it with `codex_resume` for follow-up.
