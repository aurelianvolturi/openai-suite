<div align="center">
  <img src="assets/logo.svg" alt="OpenAI & Codex Suite" width="96" height="96" />
  <h1>OpenAI &amp; Codex Suite for Antigravity</h1>
  <p>Codex CLI and OpenAI Platform API tools, a low-quota worker, and an interactive dashboard.</p>
  <img src="https://img.shields.io/badge/version-2.1.5-10A37F" alt="Version 2.1.5" />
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

For new coding or investigation tasks use `codex_run`; pass an explicit `cwd`, an appropriate `sandbox`, and optionally `model`, `effort`, `service_tier`, `approval_policy` and `approvals_reviewer`. Use `codex_resume` with the returned `thread_id` for follow-up, or `codex_fork` to branch its context. `worktree: true` requests a managed Git worktree. `codex_queue` supports queue management and `codex_worktrees` worktree inspection. `codex_review` supports standard, adversarial, design and two-pass reviews, including `scope: "files"` with `files` for static file review. It defaults to `service_tier: "fast"`.

## Low-quota delegation and swarms

To keep main-model usage small, pass the task, exact `cwd` and options to:

```text
invoke_subagent(TypeName="codex-worker", Model="flash_lite")
```

Always supply `Model="flash_lite"` explicitly. The worker forwards the task to the appropriate inherited MCP server and returns a compact result. Background tools report completion; avoid redundant `codex_status` or `codex_job_status` polling. Use parallel workers or parallel direct `codex_run` calls for parallel Codex work. `/swarm` uses Antigravity workers, defaulting to the coordinator's model, and does not provide native GPT workers; do not override `/swarm` worker models unless the user asks. `workspace: "share"` shares Antigravity directory storage; Codex's `worktree: true` requests a Git worktree. `swarm add{fork}` forks Antigravity worker context, while `codex_fork` forks a Codex thread. A swarm worker without MCP can fall back to local `codex exec`; its sessions are indexed into the dashboard.

The guardrail normally asks before `service_tier: "ultrafast"`. Opt out with `OPENAI_SUITE_ALLOW_ULTRAFAST=1` or set `{"allow_ultrafast": true}` in `PLUGIN_DATA/guardrails.json`. `run_workflow` automatically denies `ask` hook decisions, so plan for that when using guarded options. Respect other approval and sandbox settings.

## OpenAI API

The `api` server declares the native `OPENAI_API_KEY` setup variable. Antigravity substitutes the form value into `OPENAI_SUITE_API_KEY`, preserving any shell-exported `OPENAI_API_KEY`. Setting `skip` (or `none`) opts out of API key usage even if a shell or file key exists; setting `env` uses only the shell-exported `OPENAI_API_KEY`; leaving the field unset falls back from `OPENAI_API_KEY` to `openai_api_key` in `PLUGIN_DATA/api-config.json`. Set `OPENAI_SUITE_DISABLE_API=1` to disable API functionality. The `codex` server is intentionally isolated from the `api` server's Plugin Settings key: `codex_*(use_api_key: true)` reads only a shell-exported `OPENAI_API_KEY` or `PLUGIN_DATA/api-config.json`. OpenAI Platform API calls are billed separately from ChatGPT subscriptions.

`openai_responses` supports SSE streaming, reasoning, structured output and continuation with `previous_response_id`; `openai_responses_get`, `openai_responses_cancel` and `openai_responses_compact` manage response lifecycles. Set `store: false` for privacy when storage is not needed; retrieval, continuation and background operation can depend on stored responses.

Use `openai_image_generate` and `openai_image_edit` with `gpt-image-2.6-sunburst`, `gpt-image-2.6-flare`, or `gpt-image-1` where available. Supply an output path and the appropriate format and transparency options. Use `openai_audio_transcribe` (defaults to `gpt-transcribe`) for speech to text and `openai_audio_speech` for speech output. Plan for the announced January–February 2027 sunsets of `tts-1`, `whisper-1` and `gpt-4o-transcribe*`. `openai_list_models` shows models available to your API account.

## Dashboard

Open `customization://openai-suite` or `openai_suite_dashboard` to view the tabbed OpenAI & Codex Dashboard. It combines live MCP jobs with local Codex CLI jobs indexed from `~/.codex/sessions`, token counts, and an API-equivalent USD cost estimator. For subscription-backed Codex jobs, the estimator is a comparison with API pricing, not the actual ChatGPT subscription bill. The MCP App also provides a review viewer and image preview.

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
