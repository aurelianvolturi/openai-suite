# OpenAI & Codex Suite
- `openai-suite_codex` uses the local Codex CLI and ChatGPT subscription; `openai-suite_api` uses the optional OpenAI Platform API.
- Delegate Codex/OpenAI work using `invoke_subagent(TypeName="codex-worker", Model="flash_lite")`; always specify the model to conserve main-model quota.
- Skip redundant `codex_status` and `codex_job_status` calls; background tools report completion.
- `codex_review` defaults to `service_tier: "fast"`; `ultrafast` asks for confirmation unless opted out via `OPENAI_SUITE_ALLOW_ULTRAFAST=1` or `PLUGIN_DATA/guardrails.json`.
- Pass the requested `cwd`; reuse `thread_id` with `codex_resume`, or branch context with `codex_fork`.
