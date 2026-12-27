# Changelog

All notable changes to **OpenAI & Codex Suite** are documented in this file.

## [2.2.1] - 2026-12-27

### Fixed & Hardened — Tier Confirmation Guardrails, Safe Review Default & Timeout Diagnostics
- **Enforced `force_ask` guardrail for `fast`, `priority`, and `ultrafast` tiers (`hooks/pre-tool-guard.mjs`):**
  - Guarded `service_tier` values `"fast"`, `"priority"` (2× usage/pricing), and `"ultrafast"`, plus `enable_features` overrides `"fast_mode"` and `"ultrafast_mode"`, with `"decision": "force_ask"` (ignoring Antigravity's *Always Allow* cache).
  - Split opt-outs cleanly so `allow_fast` (`OPENAI_SUITE_ALLOW_FAST=1`, `OPENAI_SUITE_GUARD_ALLOW=fast|priority`, `PLUGIN_DATA/guardrails.json`) and `allow_ultrafast` (`OPENAI_SUITE_ALLOW_ULTRAFAST=1`, `OPENAI_SUITE_GUARD_ALLOW=ultrafast`, `PLUGIN_DATA/guardrails.json`) are strictly independent.
  - Updated `loadGuardrailsConfig()` (`scripts/lib/config.mjs`) and Health Check `sandbox-safety` diagnostics (`scripts/lib/ui-app.mjs`) to report Fast/Priority and UltraFast confirmation states separately.
- **Switched `codex_review` default `service_tier` from `"fast"` to `"default"` (`scripts/mcp-server.mjs`):**
  - Eliminated silent 2× quota consumption on `codex_review` when `service_tier` is omitted.
  - Added concise schema descriptions for `service_tier` and `timeout_sec` (`600`s default, `1800`s max) across `codex_run`, `codex_resume`, `codex_fork`, `codex_review`, and `openai_responses`.
  - Updated `rules/AGENTS.md`, skills (`codex-rescue`, `codex-review`, `codex-swarm`, `openai-responses`), and `README.md` to forbid parent/main agents and `codex-worker` from escalating `service_tier` without explicit user confirmation, document the one-word `default` fallback after a tier denial, and provide `600`–`900`s `timeout_sec` guidance for deep `default`-tier runs.
- **Timeout diagnostics & escalation telemetry (`scripts/lib/codex-runner.mjs`, `scripts/lib/telemetry.mjs`):**
  - Recorded `timeout_sec`, `events_count`, `last_event_type`, and `idle_before_exit_ms` on Codex jobs and surfaced `Timeout Diagnostics:` + `Timeout Hint:` in `formatCodexSummary()` (and `Timeout Hint:` on timed-out `codex_review` errors) to distinguish active tool sessions from buffered `codex exec --json` cutoffs without recommending tier escalation.
  - Added the `tier_escalated_after_timeout` telemetry signal when an elevated tier runs within 5 minutes of a lower-tier timeout in the same `cwd`.
  - Expanded the automated test suite from 149 to **156 passing tests**.

## [2.2.0] - 2026-12-22

### Added & Improved — Compressed Session Indexing, Segment Merging, Accurate Resume Accounting & Pricing v2
- **Native `.jsonl.zst` Codex session support & persistent metadata index (`PLUGIN_DATA/sessions-index.json`):**
  - Added zero-dependency streaming Zstd decompression (`node:zlib.createZstdDecompress`, feature-detected for Node ≥ 22.15 with graceful Node 20 fallback and `skipped_compressed_sessions_count` reporting) in `codex-sessions.mjs` with a 512 MiB decompressed zip-bomb cap and corrupt-archive resilience.
  - Added streaming ring-buffer log tailing for `.jsonl.zst` in `readLogTailWindow()` and O(1) filename-priority lookup in `findLocalSessionLog()`.
  - Added a private (`0600`), versioned, stat-validated persistent index (`SESSIONS_INDEX_PATH`) so immutable `.jsonl.zst` rollouts are parsed once and subsequent scans complete in milliseconds across server restarts.
  - Merged segmented rollouts (`<thread_id>.jsonl[.zst]` + `<thread_id>_<segment_id>.jsonl[.zst]`) by canonical `thread_id` (earliest `started_at`, deduplicated `turn_id` durations, chronological monotonic snapshots, and newest segment terminal state).
- **Per-interval `(model, service_tier)` tracking & accurate multi-model attribution:**
  - Recorded active `model` and normalized `service_tier` alongside compacted hourly token snapshots, computed `usage_by_bucket` and `models_used` per local session, and attributed each bucket to its actual model and tier in `summarizeUsage()` without inflating session call counts.
- **Exact incremental `codex_resume` accounting across Dashboard UI and `usage.jsonl`:**
  - Expanded `readResumeBaselines()` to capture all 5 token counters (`input_tokens`, `cached_input_tokens`, `cache_write_input_tokens`, `output_tokens`, `reasoning_output_tokens`) + `total_tokens` across both `.jsonl` and `.jsonl.zst` rollouts.
  - Added `incrementalJobUsage()` and applied it consistently in `mcpJobThroughput()`, `describeMcpJob()`, and `priceThreadRows()` (via `baseline_usage`), fixing inflated Dashboard job costs and preventing historical CLI tokens from shifting into `today` on the first MCP resume of a CLI-originated thread.
- **Pricing v2 & Dashboard visibility:**
  - Added `service_tier` multipliers (`fast`/`priority`: 2×, `flex`: 0.5×, `default`/`standard`/`auto`: 1×; overridable via `tier_multipliers` in `pricing.json` / `OPENAI_SUITE_PRICING_JSON`), `gpt-6.3-astra` long-context (>272k single-call input) pricing, and explicit `pricing_confidence` (`exact`, `override`, `estimated`, `unknown`).
  - Fixed media-only model pricing (`gpt-transcribe`, `whisper-1`) so non-zero `output_tokens` no longer suppresses per-minute billing, and returned `priced: false` (`pricing_confidence: "unknown"`) when required duration/character telemetry is absent.
  - Canonicalized alias overrides in `applyOverrides()` so overriding `"astra"` applies to `"gpt-6.3-astra"` while preserving explicit-slug and env-over-file precedence.
  - Surfaced all 4 model families (`sol`, `astra`, `terra`, `luna`), default `service_tier`, and pricing/skipped-session notes in the MCP App Dashboard and Doctor report.

## [2.1.8] - 2026-12-22

### Added & Fixed — Emergency API Compatibility & Security Hardening
- **Migrated `openai_audio_speech` ahead of the 2027-01-06 legacy TTS shutdown (`gpt-4o-mini-tts*`, `tts-1*`):**
  - Added a zero-dependency Realtime API WebSocket adapter (`gpt-realtime-2.1-mini` via `/realtime/client_secrets` + native `WebSocket` + pure-JS 24 kHz PCM16 → WAV encoder) as the default for `wav`/`pcm` speech output, plus an HTTP `/chat/completions` audio adapter (`gpt-audio-mini` / `gpt-audio-1.5`) as the default for `mp3`/`opus`/`flac`.
  - Preserved legacy `/audio/speech` only when explicitly requested before `2027-01-06` (with a `deprecation_warning`), rejecting retired TTS models cleanly after shutdown, and fixed dot-in-stem output filenames (e.g. `draft.v2`).
- **Fixed `gpt-transcribe` multipart contract & expanded model lifecycle registry:**
  - Added `languages` array support in `openai_audio_transcribe`, translated singular `language` → `languages` on `gpt-transcribe`, rejected unsupported `verbose_json`/`diarized_json` on `gpt-transcribe` and `prompt` on `gpt-4o-transcribe-diarize`.
  - Upgraded `getModelLifecycleInfo()` to prefix-match dated TTS/transcription/image snapshots (`gpt-image-1`, `gpt-image-1.5`, `gpt-image-2`, `gpt-4o-mini-tts*`, `tts-1*`, `whisper-1`, `gpt-4o-transcribe*`), blocked retired models preflight, validated incompatible image option combinations (GIF masks, JPEG transparency, SVG `n > 1`, non-JPEG/WEBP compression), and omitted legacy `input_fidelity` on GPT Image 2+ edits.
- **GPT-6.3 Astra & Codex CLI 0.179.0 capability alignment:**
  - Added `"persistent"` to `EFFORT_ENUM` and telemetry `CONTROL_ENUMS.effort`, updated fallback `"astra"` alias to `gpt-6.3-astra`, and added `models_cache.json`-backed preflight validation for unsupported model `effort` and `service_tier` combinations.
  - Added independent Platform API model resolution (`normalizeApiModel` + `OPENAI_SUITE_DEFAULT_API_MODEL`, defaulting to `gpt-6.3-astra`), blocked unsupported Platform API `flex`/`ultrafast` tiers on `gpt-6.3-astra`, enabled `fast_mode` for `"priority"` alongside `"fast"`, and fixed the `openai_responses_compact` usage tool-name typo.
- **Security & redaction hardening:**
  - Recursively redacted API secrets in HTTP 200 failed/incomplete `openai_responses` / `openai_responses_get` payloads (both text and `structuredContent`).
  - Conservatively redacted truncated/unclosed PEM private-key blocks at diff/hunk boundaries in `git-context.mjs`, and sanitized `stderr_tail`/`errors` in `review.mjs`.
  - Added symlink/TOCTOU-safe atomic file writes with default overwrite protection (`overwrite: false`; opt-in via `overwrite: true`) across `openai_image_generate`, `openai_image_edit`, and `openai_audio_speech`.

## [2.1.7] - 2026-12-06

### Improved — Orchestrator Delegation & Planner Defaults
- **Orchestrator-aware delegation guidance across `rules/AGENTS.md`, all 6 skills (`codex-rescue`, `codex-review`, `codex-swarm`, `openai-responses`, `openai-audio`, `openai-image`), and `README.md`:**
  - Allowed fast Orchestrator executors (e.g., Hydrogen) to call short and inline-UI lazy tools (`codex_resume`, `openai_usage`, `openai_suite_dashboard`, `openai_image_*`) directly to eliminate redundant subagent overhead and preserve inline MCP App previews, while keeping `codex-worker` (`Model="flash"`) for heavy single-model parents, parallel batches, and isolating verbose outputs from shared planner `[plan review]` context.
- **Explicit planner-handoff defaults against heavy `~/.codex/config.toml` fallbacks:**
  - Instructed planners (including Orchestrator plan mode) to explicitly specify `cwd`, `model`, `effort`, `service_tier`, `sandbox`, `lightweight: true` (unless Codex plugins/MCPs are needed), and `timeout_sec` so executors do not unintentionally inherit heavy `~/.codex/config.toml` defaults.
- **Documentation & test consistency:**
  - Removed the ineffective `Model="flash_lite"` delegation option across all plugin docs (matching `agents/codex-worker.md`'s pinned `model: flash` frontmatter) and tightened automated consistency assertions in `tests/suite.test.mjs`.

## [2.1.6] - 2026-12-06

### Reliability & Delegation Hardening
- **Hardened `codex-worker` subagent (`agents/codex-worker.md`) and upgraded default tier to `flash`:**
  - Enforced strict verbatim parameter forwarding with a structured `Tool: <server>/<tool>` + `Arguments JSON` (+ separate `Prompt` / `Input`) envelope and explicit verification of trailing keys (`sandbox`, `service_tier`, `timeout_sec`, `use_api_key`, `worktree`) so long prompts no longer drop trailing flags.
  - Explicitly prohibited inventing unrequested optional parameters (`approval_policy`, `approvals_reviewer`, `service_tier`, `sandbox`, `use_api_key`, `trust`), calling `call_mcp_tool` with `ServerName: "default_api"`, or injecting `toolSummary` into `call_mcp_tool` `Arguments` (which caused `codex_resume` `z.strictObject` rejections).
  - Enforced strict single-shot behavior: banned autonomous retries, `codex_resume`/`codex_fork`, or `service_tier` downgrades on timeout/error; banned `manage_task`/`codex_job_status` polling; restricted `send_message` to at most one compact final report (no chain-of-thought leaks or premature "started" parent wakeups).
- **Aligned routing across `rules/AGENTS.md`, all 6 skills, and `README.md`:**
  - Direct eager `codex_run` / `codex_review` calls are now recommended for long prompts (> ~2 KB) or write/strict-flag tasks (`sandbox: "workspace-write"` / `"danger-full-access"`, `worktree: true`, exact `service_tier` / `approval_policy`) to guarantee lossless parameters and eliminate double prompt generation.
  - Delegated lazy tools and output-compressed runs standardize on `invoke_subagent(TypeName="codex-worker", Model="flash")` with the `Tool` + `Arguments JSON` forwarding envelope (`Model="flash_lite"` optional only for trivial short lookups).

### Added — Structured Diagnostics & Telemetry Layer
- **Private versioned diagnostics journal (`scripts/lib/telemetry.mjs` → `PLUGIN_DATA/events.jsonl`, `v: 1`):**
  - Dependency-free pure-Node module with `0600` permissions, `O_NOFOLLOW` symlink checks, existing-directory safety verification (without `chmod`-ing shared directories), a single bounded inter-process lock (`events.write.lock`) serializing history lookup, torn-tail repair, staged two-generation rotation (`events.jsonl` → `events.1.jsonl`, 512 KiB cap, fail-closed if rotation is blocked), and partial-write rollback.
  - Strictly privacy-preserving `extractRequestMeta()`: retains only allowlisted key names (`explicit_keys` + `unknown_keys_count`), validated enum/control values (`"<invalid>"` on bad strings), and `prompt_chars`/`files_count` — never persisting raw prompts, inputs, instructions, or secrets. Disable via `OPENAI_SUITE_DISABLE_TELEMETRY=1` (also suppresses `request_meta` on new Codex jobs).
  - Deterministic diagnostic signals (`detectTelemetrySignals` & `summarizeTelemetryEvents`) for debugging and future automated audits: `non_interactive_approval_request`, `read_only_timeout`, `read_only_write_blocked`, `resume_tier_changed`, `retry_after_timeout_truncated`, `schema_validation_reject`, `guard_malformed_payload`, `guard_confirmation_required`, `rate_limited_429`, and `api_auth_error`.
- **MCP & Guard instrumentation + Codex summary observability:**
  - Persisted `request_meta` in `PLUGIN_DATA/jobs/codex-*.json` and surfaced it in `app_get_job_detail`.
  - Instrumented all model-facing `codex_*` and `openai_*` tools (excluding `app_*` UI polling) with accurate server-mode `source` attribution (`mcp_codex` vs `mcp_api`), separated validation vs auth/not-found/I/O failures, preserved `two-pass` timeout outcomes, and applied request-aware secret/prompt redaction to all persisted diagnostics.
  - Instrumented `hooks/pre-tool-guard.mjs` (`source: "hook_guard"`) while keeping its exact tool confirmation scope unchanged, emitting the JSON stdout decision before lazy-loading telemetry only for qualifying events.
  - Added effective `Sandbox:` and failure `JSONL Log:` lines to `formatCodexSummary` and failed `codex_review` responses, plus `sandbox` and `jsonl_log` in `structuredContent`.
- Expanded automated test suite from 113 to **136 passing tests**.

## [2.1.5] - 2026-12-05

### Fixed
- **Restored visible Before/After comparison slider in Images gallery:** Anchored `.compare` inside `.asset-stage` (`position: absolute; inset: 8px; flex-direction: column`) and positioned both `.compare-before` and `.compare-after` images absolutely (`inset: 0`) so high-resolution images no longer push the `<input type="range">` slider past `.asset-stage`'s `overflow: hidden` boundary, and boosted slider track contrast on dark/checker stages.
- **Eliminated transient Windows `EPIPE` test flake:** Drained stdin in the `CODEX_FIXTURE` test helper when invoked with `-` so fast fixture exits on Windows Node 22 never race `child.stdin.end(prompt)`.

## [2.1.4] - 2026-12-05

### Security & API Key Hardening
- **Strict Option A split-server isolation for `use_api_key: true`:** Clarified and enforced that `openai-suite_codex` remains isolated from the `api` server's Plugin Settings key (`customization://openai-suite`). `codex_*(use_api_key: true)` explicitly uses shell-exported `OPENAI_API_KEY` or `PLUGIN_DATA/api-config.json`, with accurate schema descriptions, documentation, and error messages.
- **Fixed `'skip'` and `'env'` setup sentinels:** Entering `skip` (or `none`) in Antigravity Plugin Settings now strictly suppresses fallback to shell `OPENAI_API_KEY` and `PLUGIN_DATA/api-config.json`; entering `env` reads only shell `OPENAI_API_KEY` without silently falling back to stale `api-config.json`.
- **Secret redaction in HTTP & login errors:** Added `redactApiSecrets()` and applied it to OpenAI Platform API HTTP error payloads (`apiRequest` / `withOpenAI`) and `codex login --with-api-key` stderr diagnostics so echoed `sk-...` keys and `Bearer` tokens never leak into MCP tool errors or model context.
- **Hardened local credential handling & subprocess defaults:**
  - `runQuickCommand()` now strips API key environment variables by default (`withoutApiKeys()`).
  - `readPluginConfig()` opens files with `O_NOFOLLOW`, validates ownership and safe POSIX permissions on the file descriptor (eliminating symlink/TOCTOU risks), and `getOpenAiApiKeyStatus({ mode: "codex" })` never reads plaintext `api-config.json` on status queries when `api-status.json` is absent.
  - `ensureApiCodexEnv()` isolates API-key Codex profiles per key hash (`PLUGIN_DATA/codex-api-home/<hash16>`), validates cached `auth.json` contents before reuse, and writes `.api-key.sha256` atomically (`0600`).

### Fixed & Improved
- **Real thread model preservation on `codex_resume` & `codex_fork`:** When `model` is omitted on `resume` or `fork`, the server now looks up the thread's recorded model from local Codex rollouts and passes `-m <recorded_model>` so Codex CLI 0.174.0 does not override the thread with `config.toml`'s default model.
- **MCP App UI — Images & Review polish:**
  - Uniform `1:1` image stage height (`max-height: 360px`) and bottom-aligned card footers across the gallery grid.
  - Replaced inline expanding `<details>Prompt</details>` with a frosted scrollable `.prompt-overlay` (`Copy`, `Close`, `Escape`) anchored above the Before/After slider so comparison controls stay visible and operable while viewing prompts.
  - Compact single-row image action toolbar (`Open`, `Folder`, `Copy`, `Prompt ⌄`) with horizontal overflow scrolling on narrow cards.
  - Fixed transparent-pixel bleed in Before/After comparison by applying complementary `clip-path` to both `.compare-before` and `.compare-after`, and aligned the range thumb travel bounds 1:1 with the comparison divider (`0%`–`100%`).
  - Separated `.review-cwd` below `.review-header-bar` so the Review project switcher and `Refresh` button remain pinned at identical coordinates across short and long project paths, with wider auto-sized `.review-picker` and matched `28px` control height.
- **Upgraded `openai_audio_transcribe` default model** from `gpt-4o-transcribe` (sunsetting `2027-02-26`) to `gpt-transcribe`.
- Expanded automated test suite from 110 to **113 passing tests**.

## [2.1.3] - 2026-12-05

### Added
- **Durable Code Review history (`PLUGIN_DATA/reviews.json`):** `codex_review` now persists up to 30 completed reviews (`0600` atomic writes, covering single-pass, `two-pass`, and plain-text reviews while skipping empty no-change runs). History is delivered app-only via `app_refresh_dashboard` (`structuredContent.recent_reviews`) and `openai_suite_dashboard` (`_meta.recent_reviews`), and remains omitted from model-visible `codex_status`.
- **Automatic Review tab population & history switcher in MCP App UI:** Opening the **Review** tab from the side pane or sidebar now automatically loads the latest saved review instead of showing `"No review loaded."`, includes a compact recent-review selector, Refresh button, metadata chips (`mode`, `scope`, speed tier, `tok/s`, est. USD), and an output-file shortcut while preserving filters and selections across quiet refreshes.

### Fixed
- **Fixed cross-platform `app_open_local_file` failures on macOS & Windows:** Canonicalized recorded `assets.json` paths alongside allowed roots (`realpath.native` / `realpath`) with Windows case folding so `/var` ↔ `/private/var` (macOS) and 8.3 short paths like `RUNNER~1` ↔ `runneradmin` (Windows) validate reliably while still blocking symlink escapes.
- **Preserved original thread models in `codex_resume` & `codex_fork`:** Omitting `model` now omits `-m` so Codex CLI continues with the thread's recorded model without a model-mismatch warning, while still attributing reported model usage accurately.
- Expanded automated test suite from 101 to **110 passing tests**.

## [2.1.2] - 2026-12-05

### Added
- **Structured Live Log Tail parser** for both local Codex CLI rollouts (`~/.codex/sessions`) and MCP job logs (`PLUGIN_DATA/jobs`): `tailJobLog()` and `app_tail_job_log` now return structured `entries[]` and `summary` (`total`, `commands`, `files`, `tools`, `messages`, `errors`, `warnings`, `active_step`) alongside the bounded raw `text` tail, scanning up to 1 MiB / 400 lines while filtering bookkeeping noise (`world_state`, `token_count`, `token_usage_record`), unwrapping shell wrappers, upgrading live `item.started` → `item.completed` entries in place, and redacting credentials (including multiline PEM blocks in `stderr`).
- **Redesigned Live Log Tail UI** inside **Codex job details** matching the Health Check card: live `● Live` pulsing status banner and active step readout, 6 clickable filter pills (`All`, `Commands`, `Files`, `Messages`, `Tools`, `Issues`), high-contrast activity rows (`LIVE`, `CMD`, `FILE`, `TOOL`, `MSG`, `DONE`, `WARN`, `ERR`) with expandable command/diff details, state preservation (open `<details>`, active filter, focus, and scroll anchor) across 3.5s live polls with zero-flicker quiet updates, and a collapsed `Raw log (JSONL / stderr)` drawer with **Copy raw log** and legacy fallback.

### Changed
- Expanded automated test suite from 83 to **101 passing tests** (+18 Live Log Tail backend, protocol, and UI tests).

## [2.1.1] - 2026-12-05

### Added
- **Job generation speed (`tok/s`)** across MCP jobs and local Codex CLI rollouts (`output_tokens_per_sec`, `tokens_per_sec`, active `duration_ms` from `task_complete` turns without idle-gap distortion or double-counting reasoning tokens), displayed in **Recent Codex Jobs** rows and **Job Details**.
- **`Fast` / `UltraFast` / `Flex` speed-tier badges** in **Recent Codex Jobs** and **Job Details**, parsed from both MCP jobs and Codex CLI `thread_settings_applied` rollout events (`priority` → `Fast`, `ultrafast` → `UltraFast`).
- **App-only `app_open_local_file` tool** (registered on both `codex` and `api` servers) with strict path/extension containment and safe OS viewer launching (`xdg-open`, `open`, `explorer.exe`), plus **Show in Folder** (`reveal: true`) and **Copy Path** buttons in the Images view.
- **Zero-flicker idle background polling** on the **Dashboard** tab: polls every 10s while visible and idle (including while chatting in the adjacent pane), accelerates to 3.5s while any job is running, refreshes immediately on focus/visibility return, and skips DOM re-rendering when unchanged.

### Changed & Fixed
- **Fixed false `"No API key"` badge in MCP App UI:** `openai-suite_api` now writes secret-free status metadata (`PLUGIN_DATA/api-status.json`, mode `0600`) so `openai-suite_codex` accurately shows `API key ready` (with source tooltip) or `API disabled` without exposing any key to Codex CLI.
- **Fixed `Open File` failure for generated images & non-workspace files:** media assets now open directly via `app_open_local_file`, and Review source files automatically fall back to `app_open_local_file` when Antigravity's `toggle-aux-pane` cannot open a path.
- **Redesigned `Doctor` into a user-friendly `Health Check`:** normalizes `codex doctor --json` into 7 plain-language checks with status badges, actionable fix hints, `Re-check`/`Close` controls, and collapsed `Technical details` raw JSON; eliminates the false `TERM=dumb` failure under headless MCP stdio.
- Expanded automated test suite from 64 to **83 passing tests**.

## [2.1.0] - 2026-12-04

### Added
- Independent `openai-suite_codex` and `openai-suite_api` stdio servers. The `api` server declares a native `OPENAI_API_KEY` field at `customization://openai-suite`. Antigravity substitutes the form value into `OPENAI_SUITE_API_KEY`, preserving the shell-exported `OPENAI_API_KEY`. Enter `env` to inherit the shell key or `skip` for Codex-only use. Antigravity may leave a newly installed plugin disabled until you fill the field and toggle the plugin on. The API server also supports `PLUGIN_DATA/api-config.json` and `OPENAI_SUITE_DISABLE_API=1`.
- `/openai-responses`, `/openai-audio`, and `/openai-dashboard` skills, joining `/codex-rescue`, `/codex-review`, `/codex-swarm`, and `/openai-image`.
- Responses SSE streaming and response retrieval, cancellation, compaction, continuation, and privacy options; queue and worktree management and static file review support for Codex.
- Tabbed dashboard available at `customization://openai-suite`, with live MCP jobs, local CLI jobs indexed from `~/.codex/sessions`, token counts and API-equivalent USD cost estimates. Subscription estimates are comparisons, not bills.
- Node 20/22 CI on Ubuntu, macOS and Windows, full script and hook syntax checks, UI bundle verification, tests, and production-install stdio smoke tests for both servers.

### Changed
- Only `codex_run` and `codex_review` are eager; all API tools and remaining Codex tools are lazy. Long calls are configured for background execution.
- `codex-worker` uses inherited MCP tools and valid built-in tool names; delegate explicitly with `invoke_subagent(TypeName="codex-worker", Model="flash_lite")` to conserve main-model quota. Avoid unnecessary status polling.
- `codex_review` defaults to `fast`; `ultrafast` confirmation can be opted out using `OPENAI_SUITE_ALLOW_ULTRAFAST=1` or `PLUGIN_DATA/guardrails.json`. Documented native `/swarm` model and workspace semantics and the `codex exec` fallback.
- Node minimum is 20.3.0. Removed the retired image model from current guidance; image choices include `gpt-image-2.6-sunburst`, `gpt-image-2.6-flare` and `gpt-image-1`.
- Documented January–February 2027 sunsets for `tts-1`, `whisper-1` and `gpt-4o-transcribe*`, with `gpt-transcribe` as the transcription migration target where available.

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
