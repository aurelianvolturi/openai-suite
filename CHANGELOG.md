# Changelog

All notable changes to **OpenAI & Codex Suite** are documented in this file.

## [2.0.0] - 2026-12-02

### Added
- **Interactive MCP App UI (`ui://openai-suite/app.html`, SEP-1865):**
  - Live **OpenAI & Codex Dashboard** (`openai_suite_dashboard`) available in Antigravity's side pane (`+` menu) and left sidebar (`global` view) with CLI/API status, model family aliases, subscription vs API usage breakdown, `codex doctor` diagnostics, job inspection, one-click cancellation, and log pruning.
  - Inline **Code Review Viewer** (`codex_review`) with `P0`/`P1`/`P2` severity filters, pass filters, search, clickable file jumps, and one-click fix handoff.
  - Inline **Visual Asset Preview** (`openai_image_generate` / `openai_image_edit`) with checkerboard/light/dark transparency toggles and lazy app-only preview loading.
- **`codex_fork` tool:** Wraps `codex exec fork <thread_id>` for warm-context parallel branching in `/swarm`.
- **Managed `worktree` surfacing:** Automatically detects and returns created `worktree_path` and `worktree_branch` when `worktree: true` is passed.
- **`openai_usage` tool & local usage ledger (`usage.jsonl`):** Tracks calls, tokens (`input`, `cached`, `cache_write`, `output`, `reasoning`), generated images, and audio calls split cleanly across ChatGPT subscription vs OpenAI Platform API credits.
- **OpenAI Platform API upgrades:**
  - `openai_responses`: automatic async `background` polling (with cancel-on-abort) for `xhigh`/`max`, strict `output_schema_json` structured outputs, `web_search` `url_citation` extraction, `code_interpreter`, and local PDF/document `file_paths`.
  - `openai_image_edit`: `input_fidelity`, `output_compression`, empty-items guard, and optional `return_preview: true`.
  - `openai_audio_transcribe` and `openai_audio_speech` lazy tools.
- **`codex_status(diagnose=true)`:** Runs `codex doctor --json` asynchronously.
- **Lifecycle Safety Guardrail (`hooks.json`):** `PreToolUse` hook prompting confirmation on `sandbox="danger-full-access"`, `service_tier="ultrafast"`, `use_api_key=true`, or `trust=true`.
- **MCP Protocol enhancements:** `notifications/progress` streaming, standard MCP `annotations`, `structuredContent`, and full `extra.signal` cancellation propagation.
- **Modular architecture & automated test suite:** Refactored into `scripts/lib/*` with 18 unit and MCP protocol integration tests (`node --test`).

### Fixed
- Eliminated blocking `spawnSync` calls from the shared MCP server event loop (memoized async binary resolution, async Git context, async status/job listing).
- Stopped unconditional `--trust` from polluting `~/.codex/config.toml` (now opt-in via `trust: true`).
- Fixed `lightweight: true` silently overriding the configured default model; added `ignore_user_config: true` (`--ignore-user-config --ignore-rules`).
- Preserved `--output-schema`, `sandbox_mode`, `writable_roots`, and cumulative token/file/command metrics across `429` retry resumes; cleared stale `lastMessageFile` before each retry.
- Resolved relative `images`, `add_dirs`, `output_path`, `image_paths`, `mask_path`, and `file_paths` against `cwd`.
- Fixed `codex_review` scope validation (`uncommitted`/`base`/`commit`), Git option-injection guard, Unicode untracked filenames (`core.quotepath=false` + `-z`), sensitive untracked file filtering (`.env*`, `*.pem`, `*.key`, credentials), and `two-pass` finding deduplication + combined token stats.
- Added API key rotation detection (SHA-256 hash) and concurrency lock in `ensureApiCodexEnv`.
- Added atomic JSON job writes, `0700`/`0600` permissions, startup reconciliation of orphaned `running` jobs, and automatic retention pruning (`OPENAI_SUITE_MAX_JOBS`, `OPENAI_SUITE_RETENTION_DAYS`).
- Removed deprecated `background` schema parameter from Codex tools.

### Changed
- Removed hardcoded `Pro 200` / fixed-balance assumptions everywhere — works seamlessly across any ChatGPT subscription (`Plus`, `Pro 100`, `Pro 200`, `Pro 500`) and any OpenAI Platform API credit balance.

## [1.1.0] - 2026-12-01

- Initial dual-engine Codex CLI & OpenAI Platform API bridge with `two-pass` reviews, dynamic model family aliases, native background tool configuration, and `codex-worker` subagent.
