---
name: codex-review
description: >-
  Run a read-only standard, adversarial, design, or two-pass code review via
  OpenAI Codex CLI (`codex_review`, works with any ChatGPT Plus or Pro
  subscription). Use when the user asks Codex to review uncommitted changes,
  specific files, a branch diff, or a commit.
---

# Codex Code Review

Perform a read-only cross-model review using the `codex_review` MCP tool (backed by your local ChatGPT subscription login: Plus, Pro 100, Pro 200, or Pro 500). Results render in the interactive Code Review Viewer UI when `structured: true`.

## Workflow

1. Determine the repository path (`cwd`) and **one** review scope (mutually exclusive):
   - Uncommitted working-tree changes → `uncommitted: true` (or omit scope flags; optionally narrow with `files: ["path/a", "path/b"]` when multiple tasks share one tree)
   - Branch comparison → `base: "<branch>"` (e.g. `"main"`)
   - Single commit → `commit: "<sha>"`
2. Choose the review `mode`:
   - **`standard`:** normal bug, regression, and edge-case review (`astra` by default).
   - **`adversarial`:** skeptical audit challenging design assumptions, race conditions, auth/security, rollback safety, and data loss (pass focus areas in `focus`).
   - **`design`:** duplication, dead code, and module boundary audit (`sol` by default).
   - **`two-pass`:** runs Pass 1 (`pass1_mode`: `"standard"` on `terra`, or `"adversarial"` on `astra`) and Pass 2 (`design` on `pass2_model` / `sol`) in parallel inside one MCP call, deduplicates overlapping findings, and merges combined verdicts, findings, and token stats.
3. Options & safety:
   - `structured: true` (default) enforces a strict JSON findings schema, renders a compact report, and populates the interactive Review Viewer (`P0`/`P1`/`P2` filters, clickable file jumps, one-click fix handoff).
   - `codex_review` automatically detects high-risk diff signals (`auth/secrets`, `payments/billing`, `sql/migrations`, `concurrency/locks`, `dangerous-exec`) and **excludes sensitive untracked files** (`.env*`, `*.pem`, `*.key`, credentials) from inline review prompts.
   - Default to `effort: "high"`, `service_tier: "fast"` (or `"default"` on Plus / Pro 100 to conserve rate windows), `lightweight: true`. Use `effort: "xhigh"` or `"ultra"` for high-risk diffs.
   - Antigravity runs `codex_review` natively in the background with MCP progress updates and wakes you automatically on completion.
4. Do **not** modify files during the review. Present Codex's verdict and prioritized findings (`P0`/`P1`/`P2`) with the returned `thread_id` so the user can fix or continue via `codex_resume`.
