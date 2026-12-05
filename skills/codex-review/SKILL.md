---
name: codex-review
description: Review changes or specific files using the local Codex CLI.
metadata:
  icon: 🔍
---

# Codex Review

Call `openai-suite_codex`'s `codex_review`, preferably through `invoke_subagent(TypeName="codex-worker", Model="flash_lite")`, supplying the exact `cwd`. Select one scope: uncommitted changes, `base`, `commit`, or `scope: "files"` with `files` for a static review of existing files. Specify `mode: "standard"`, `"adversarial"`, `"design"`, or `"two-pass"`, plus `focus` when useful. `structured: true` provides structured findings.

Review is read-only. `service_tier` defaults to `"fast"`; choose `"default"` to conserve quota. `"ultrafast"` requires confirmation unless opted out through `OPENAI_SUITE_ALLOW_ULTRAFAST=1` or `PLUGIN_DATA/guardrails.json`. Honor any requested `approval_policy` and `approvals_reviewer` for delegated Codex work. Use `codex_queue` for explicitly requested queue management and avoid unrequested status polling. Report prioritized findings, locations, and `thread_id` when available; reuse it with `codex_resume` for follow-up.
