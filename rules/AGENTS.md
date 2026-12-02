# OpenAI & Codex Suite

- **Billing:** `codex_*` (`use_api_key: false`) = ChatGPT subscription (`codex login`: Plus / Pro 100 / Pro 200 / Pro 500); `openai_*` = OpenAI Platform API (`OPENAI_API_KEY`).
- **Quota & Context:** Use `service_tier="default"` in parallel `/swarm`, `"fast"` selectively for reviews/fixes (conserve on Plus / Pro 100), `"ultrafast"` only for urgent fixes; prefer `lightweight: true` (or `ignore_user_config: true` for isolated minimal runs).
- **Turns:** Pass explicit `cwd`, reuse `thread_id` via `codex_resume`, or branch warm context via `codex_fork`. Long tools run natively in background with MCP cancellation & progress support.
