---
name: codex-swarm
description: >-
  Orchestrate parallel Codex CLI coding/review workers (Plus / Pro 100 / Pro
  200 / Pro 500), thread forking, GPT-Image asset generation, Audio, and OpenAI
  Responses API calls inside Antigravity /swarm. Use when the user wants to run
  Codex or ChatGPT models as workers, verifiers, or asset creators inside a
  swarm.
---

# Codex & OpenAI Swarm Playbook

Use the `openai-suite` MCP tools (`openai-suite_bridge`) to turn lightweight Antigravity `/swarm` workers into bridges for your **ChatGPT subscription** (Plus, Pro 100, Pro 200, or Pro 500) and **OpenAI Platform API credits** (`OPENAI_API_KEY`).

## 1. Recommended `/swarm` Worker Architecture

- **Antigravity worker model:** Pin Codex-bridging workers to a fast/economical Antigravity model (or delegate to `codex-worker` on `flash_lite`) so Antigravity quota is preserved while Codex / OpenAI does the heavy reasoning and coding.
- **Workspace isolation:** For parallel writers editing different files or packages, give each `/swarm` worker its own working copy (`workspace: "share"`), and **always pass that worker's exact workspace path in `cwd`** to `codex_run` / `codex_fork` / `codex_review` — or pass `worktree: true` to have Codex create a managed worktree (whose path & branch are returned automatically).
- **Warm-context fan-out with `codex_fork`:** Run one `@scout` reconnaissance pass with `codex_run` (`sandbox: "read-only"`), then spawn parallel implementers via **`codex_fork(thread_id=<scout_thread_id>, ...)`**. Each worker inherits the warm codebase context and prompt cache instead of cold-reading the repo from scratch!
- **Two billing pools — never mix them accidentally:**
  - Use **`codex_run` / `codex_resume` / `codex_fork` / `codex_review`** (`use_api_key: false`, default) for repo coding, debugging, refactoring, and code review → draws from your **ChatGPT subscription**.
  - Use **`openai_image_generate` / `openai_image_edit` / `openai_responses` / `openai_audio_*`** for UI assets, image edits, SVG/GIF generation, web-backed or Python-backed second opinions, and audio → draws from **OpenAI Platform API credits**.

## 2. Speed Tier & Reasoning Budget Policy (All Subscriptions)

Aliases `"terra"`, `"sol"`, `"astra"`, and `"luna"` resolve dynamically to the latest visible models in `~/.codex/models_cache.json`. Scale concurrency and speed tiers to your active subscription (Plus / Pro 100: keep concurrency modest and prefer `"default"` tier; Pro 200 / Pro 500: higher fan-out with `"default"` for workers and `"fast"` for reviews):

| Swarm Role | Tool & Model / Alias | `effort` | `service_tier` | `lightweight` / Isolation |
| :--- | :--- | :--- | :--- | :---: |
| Codebase recon (`@scout`) | `codex_run` (`terra`) | `high` / `xhigh` | `"default"` | `lightweight: true` |
| Parallel implementer (`@worker-*`) | `codex_fork` or `codex_run` (`sol` / `astra`) | `high` / `xhigh` | `"default"` | `lightweight: true` (or `ignore_user_config: true`) |
| Cross-model reviewer (`@verifier`) | `codex_review` (`two-pass`, `pass1_mode: "adversarial"`) | `high` / `xhigh` | `"fast"` (or `"default"` on Plus) | `lightweight: true` |
| Hard root-cause / architecture | `codex_run` (`astra`) | `xhigh` / `ultra` | `"default"` | `lightweight: false` |
| Short critical-path unblock | `codex_run` (`sol`) | `medium` / `high` | `"ultrafast"` *(confirmation-guarded)* | `lightweight: true` |
| Visual / UI asset worker (`@assets`) | `openai_image_generate` (`sunburst` / `flare`) | — | API | — |

## 3. Execution Pattern for Workers

1. **Native background & cancellation:** Antigravity natively backgrounds `codex_run`, `codex_resume`, `codex_fork`, `codex_review`, `openai_responses`, and `openai_image_*` (`timeoutSeconds: 1800`) and streams MCP progress updates. Cancelling a turn cleanly terminates the underlying Codex process tree.
2. Transient `429 Too Many Requests` slot contention is automatically waited out and resumed inside the MCP server while preserving `sandbox`, `output_schema_json`, and cumulative token/file metrics.
3. Always save and report the returned **`thread_id`** (and `worktree_path`, if any) on the `/swarm` board so any follow-up fix round from `@verifier` continues the same Codex context via `codex_resume(thread_id=...)` or branches via `codex_fork(thread_id=...)`.
4. For code edits, pass `sandbox: "workspace-write"`. For read-only investigation or reviews, keep `sandbox: "read-only"`.
5. Use `max_output_chars` (default `6000` for runs, `10000` for reviews) to keep Antigravity context compact; clipped outputs are saved in `PLUGIN_DATA/jobs/`.
6. Monitor subscription vs API pool usage anytime via `openai_usage` or the **OpenAI & Codex** dashboard panel.
7. After Codex finishes edits, run project tests/build locally and post a concise summary + `git diff --stat` + `thread_id` to the `/swarm` board.
