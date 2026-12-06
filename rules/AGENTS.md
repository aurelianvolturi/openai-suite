# OpenAI & Codex Suite
- `openai-suite_codex` uses the local Codex CLI and ChatGPT subscription; `openai-suite_api` uses the optional OpenAI Platform API.
- Call eager `codex_run` / `codex_review` directly for long prompts (> ~2 KB) or write/strict-flag tasks (`sandbox: "workspace-write"` / `"danger-full-access"`, `worktree: true`, exact `service_tier` / `approval_policy`) so no arguments are lost or double-generated.
- Delegate lazy tools (`openai_*`, `codex_resume`, `codex_fork`, `codex_status`, etc.) or short output-heavy runs via `invoke_subagent(TypeName="codex-worker", Model="flash")` (or `Model="flash_lite"` only for trivial short lookups); always specify `Model` to conserve main-model quota.
- When delegating to `codex-worker`, start the prompt with an explicit `Tool: <server>/<tool>` line and verbatim `Arguments JSON` block (plus a separate `Prompt`/`Input` section for long text) so `sandbox`, `service_tier`, and `timeout_sec` are preserved verbatim and unrequested flags (`approval_policy`, `approvals_reviewer`) are never added.
- Skip redundant `codex_status`, `codex_job_status`, and `manage_task` polling; background tools report completion. `codex-worker` is strictly single-shot and must return errors/timeouts to the parent without retrying, resuming, or switching tiers.
- `codex_review` defaults to `service_tier: "fast"`; `ultrafast` asks for confirmation unless opted out via `OPENAI_SUITE_ALLOW_ULTRAFAST=1` or `PLUGIN_DATA/guardrails.json`.
- Pass the requested `cwd`; reuse `thread_id` with `codex_resume`, or branch context with `codex_fork`.
