<div align="center">
  <img src="assets/logo.svg" alt="OpenAI & Codex Suite" width="96" height="96" />
  <h1>OpenAI &amp; Codex Suite for Antigravity</h1>
  <p>Codex CLI and OpenAI Platform API tools, a low-quota worker, and an interactive dashboard.</p>
  <img src="https://img.shields.io/badge/version-2.2.1-10A37F" alt="Version 2.2.1" />
  <img src="https://img.shields.io/badge/node-%3E%3D20.3-2563EB" alt="Node >= 20.3" />
</div>

## Quick start

Install Node.js 20.3.0 or later and, for Codex tools, install the Codex CLI and authenticate with `codex login` using your ChatGPT account. Then:

```bash
git clone https://github.com/aurelianvolturi/openai-suite.git ~/.gemini/config/plugins/openai-suite
cd ~/.gemini/config/plugins/openai-suite
npm ci --omit=dev
```

Antigravity discovers the plugin in its global plugins directory. Open `customization://openai-suite`, or use **Customizations → Installed → OpenAI & Codex Suite**. In the `api` server's **OpenAI API Key (for OpenAI Platform API)** field, enter your Platform API key, `env` to inherit a shell-exported `OPENAI_API_KEY`, or `skip` for Codex-only use. Antigravity may leave a newly installed plugin disabled until you fill the field and toggle the plugin on. Codex calls use the local ChatGPT subscription login by default.

After an update, reinstall dependencies and restart `openai-suite_codex` and `openai-suite_api` in MCP Servers settings or reload Antigravity:

```bash
git pull
npm ci --omit=dev
```

## Two independent MCP servers

| Server | Authentication / billing | Tools and loading |
| --- | --- | --- |
| `openai-suite_codex` | Local Codex CLI and ChatGPT subscription by default | `codex_run` and `codex_review` eager; `codex_resume`, `codex_fork`, queue, status and worktree tools lazy. Long run, review, resume and fork calls run in the background. |
| `openai-suite_api` | Optional OpenAI Platform API key | Responses, image, audio and model tools all lazy. Responses, image and audio operations run in the background. |

The split avoids sending API tool schemas to the main model on every turn. Both servers use Node stdio and a 1,800-second timeout.

For new coding or investigation tasks use `codex_run`; pass an explicit `cwd`, an appropriate `sandbox`, and optionally `model`, `effort`, `service_tier`, `approval_policy` and `approvals_reviewer`. Use `codex_resume` with the returned `thread_id` for follow-up, or `codex_fork` to branch its context. `worktree: true` requests a managed Git worktree. `codex_queue` supports queue management and `codex_worktrees` worktree inspection. `codex_review` supports standard, adversarial, design and two-pass reviews, including `scope: "files"` with `files` for static file review. It defaults to `service_tier: "default"`.

## Low-quota delegation and swarms

Call eager `codex_run` / `codex_review` **directly** for long prompts (> ~2 KB) or write/strict-flag tasks (`sandbox: "workspace-write"` / `"danger-full-access"`, `worktree: true`, exact `service_tier` / `approval_policy`) so no arguments are lost or double-generated.

For lazy tools (`openai_*`, `codex_resume`, `codex_fork`, `codex_status`, etc.) or verbose/output-heavy runs where compressing verbose output keeps main-model context small, delegate with:

```text
invoke_subagent(TypeName="codex-worker", Model="flash")
```

When already running as a fast Orchestrator executor (e.g., Hydrogen), call short or inline-UI lazy tools (`codex_resume`, `openai_usage`, `openai_suite_dashboard`, `openai_image_*`) directly to avoid redundant subagent overhead and preserve the inline MCP App UI, keeping `codex-worker` for verbose/output-heavy calls or parallel batches so raw output does not bloat shared planner `[plan review]` context. When planning Codex calls in Orchestrator plan mode, specify explicit `cwd`, `model`, `effort`, `service_tier`, `sandbox`, `lightweight: true` (unless Codex plugins/MCPs are needed), and `timeout_sec` so executors do not unintentionally fall back to heavy `~/.codex/config.toml` defaults.

Always supply `Model="flash"` explicitly (matching `codex-worker`'s pinned `flash` tier), and open the worker prompt with a structured forwarding envelope:

```text
Tool: openai-suite_codex / codex_resume
Arguments JSON: {"cwd": "/path/to/repo", "thread_id": "...", "model": "sol", "service_tier": "default", "sandbox": "workspace-write"}
Prompt:
<exact prompt text>
```

`codex-worker` forwards arguments verbatim in a single shot — it never invents unrequested flags (`approval_policy`, `approvals_reviewer`), never polls `manage_task` / `codex_job_status`, never retries/resumes/switches tiers on timeout or error, and sends one compact final report (status, error, `thread_id`, effective `sandbox`/`service_tier`, paths, and logs). Use parallel direct `codex_run` calls (for long/write tasks) or parallel `codex-worker` calls for parallel Codex work. `/swarm` uses Antigravity workers, defaulting to the coordinator's model, and does not provide native GPT workers; do not override `/swarm` worker models unless the user asks. `workspace: "share"` shares Antigravity directory storage; Codex's `worktree: true` requests a Git worktree. `swarm add{fork}` forks Antigravity worker context, while `codex_fork` forks a Codex thread. A swarm worker without MCP can fall back to local `codex exec`; its sessions are indexed into the dashboard.

The guardrail enforces `force_ask` (ignoring Always Allow) for `service_tier: "fast"`, `"priority"` (2× usage/pricing), and `"ultrafast"`, as well as `enable_features` entries `"fast_mode"` and `"ultrafast_mode"`. Opt out independently with `OPENAI_SUITE_ALLOW_FAST=1` / `OPENAI_SUITE_ALLOW_ULTRAFAST=1`, `OPENAI_SUITE_GUARD_ALLOW` (`fast`, `priority`, `ultrafast`), or `{"allow_fast": true}` / `{"allow_ultrafast": true}` in `PLUGIN_DATA/guardrails.json`. `run_workflow` automatically denies `ask`/`force_ask` hook decisions, so plan for that when using guarded options. `timeout_sec` defaults to `600` (max `1800`); neither `codex-worker` nor the parent agent may escalate `service_tier` on timeout or retry without explicit user confirmation. Respect other approval and sandbox settings.

## OpenAI API

The `api` server declares the native `OPENAI_API_KEY` setup variable. Antigravity substitutes the form value into `OPENAI_SUITE_API_KEY`, preserving any shell-exported `OPENAI_API_KEY`. Setting `skip` (or `none`) opts out of API key usage even if a shell or file key exists; setting `env` uses only the shell-exported `OPENAI_API_KEY`; leaving the field unset falls back from `OPENAI_API_KEY` to `openai_api_key` in `PLUGIN_DATA/api-config.json`. Set `OPENAI_SUITE_DISABLE_API=1` to disable API functionality. The `codex` server is intentionally isolated from the `api` server's Plugin Settings key: `codex_*(use_api_key: true)` reads only a shell-exported `OPENAI_API_KEY` or `PLUGIN_DATA/api-config.json`. OpenAI Platform API calls are billed separately from ChatGPT subscriptions.

`openai_responses` supports SSE streaming, reasoning, structured output and continuation with `previous_response_id`; `openai_responses_get`, `openai_responses_cancel` and `openai_responses_compact` manage response lifecycles. Set `store: false` for privacy when storage is not needed; retrieval, continuation and background operation can depend on stored responses.

Use `openai_image_generate` and `openai_image_edit` with `gpt-image-2.6-sunburst` or `gpt-image-2.6-flare`. Supply an output path, format/transparency options, and `overwrite: true` if replacing an existing file. Use `openai_audio_transcribe` (defaults to `gpt-transcribe` with `languages` hints) for speech to text and `openai_audio_speech` (defaults to `gpt-realtime-2.1-mini` over the Realtime API for `wav`/`pcm`, or `gpt-audio-mini` for `mp3`/`opus`/`flac`) for speech output. Legacy TTS (`tts-1*`, `gpt-4o-mini-tts*`) shuts down on 2027-01-06 and legacy transcription (`whisper-1`, `gpt-4o-transcribe*`) on 2027-02-26. `openai_list_models` shows models available to your API account.

## Dashboard

Open `customization://openai-suite` or `openai_suite_dashboard` to view the tabbed OpenAI & Codex Dashboard. It combines live MCP jobs with local Codex CLI jobs indexed from `~/.codex/sessions` (both `.jsonl` and Zstd-compressed `.jsonl.zst` on Node ≥ 22.15, cached in `PLUGIN_DATA/sessions-index.json`), per-interval model/tier token counts, and a tier-aware API-equivalent USD cost estimator. For subscription-backed Codex jobs, the estimator is a comparison with API pricing, not the actual ChatGPT subscription bill. The MCP App also provides a review viewer and image preview.

## Privacy & Local Data

- **Zero remote telemetry:** This plugin has no telemetry backend, cloud analytics, or cross-device sync. Both MCP servers run strictly over local `stdio`; the only outbound network calls go directly to OpenAI (`OPENAI_BASE_URL`, default `https://api.openai.com/v1`) for OpenAI Platform API tools and through your local `codex` CLI under your own account.
- **What is stored locally (`PLUGIN_DATA`):** All state stays on the machine where the plugin runs (created with `0700`/`0600` permissions on POSIX) and is never shared with the author, other users, or other devices:
  - `events.jsonl` / `events.1.jsonl`: versioned (`v: 1`) diagnostics journal recording redacted tool outcomes, validation errors, and guardrail decisions (rotates at 512 KiB by default, retaining 2 generations). Raw prompts, input text, and secrets (`sk-...`, `Bearer`, `Authorization`, PEM private keys) are never persisted; Codex job details expose only `request_meta` (allowlisted argument names, validated controls, `cwd`, and prompt/file counts).
  - `usage.jsonl`, `jobs/`, `reviews.json`, `assets.json`, `sessions-index.json`: local usage ledger, Codex job records/logs, recent code reviews, generated asset paths, and the local `~/.codex/sessions` metadata index.
- **Controls & deletion:** Set `OPENAI_SUITE_DISABLE_TELEMETRY=1` to disable `events.jsonl` writes and leave `request_meta` set to `null` on new Codex jobs. Tune rotation and retention via `OPENAI_SUITE_MAX_EVENTS_BYTES` (default 512 KiB), `OPENAI_SUITE_MAX_JOBS` (default 100), and `OPENAI_SUITE_RETENTION_DAYS` (default 14). Remove the files in `PLUGIN_DATA` at any time to clear all local history and analytics.

## Slash commands

| Command | Purpose |
| --- | --- |
| `/codex-rescue` | Delegate coding, debugging and investigation to Codex. |
| `/codex-review` | Review changes, commits or static files. |
| `/codex-swarm` | Coordinate parallel Codex and Antigravity workers. |
| `/openai-image` | Generate or edit image assets. |
| `/openai-responses` | Use Responses, streaming and conversation continuation. |
| `/openai-audio` | Transcribe audio or generate speech. |
| `/openai-dashboard` | Open the jobs and usage dashboard. |

The plugin also includes the `codex-worker` subagent, a concise always-on rule, and a pre-tool guardrail hook.

## Development

```bash
npm ci
npm run start:codex  # stdio MCP server
npm run start:api    # stdio MCP server
npm run check:syntax # all scripts/**/*.mjs and hooks/*.mjs
npm run check:ui     # rebuild and verify the committed UI bundle
npm test
```

CI checks Ubuntu, macOS and Windows with Node 20 and 22; it verifies JSON, syntax, the UI bundle, tests, and both servers' MCP initialization and tool discovery after `npm ci --omit=dev`.

## License

[MIT](LICENSE)
