---
name: openai-responses
description: Use the OpenAI Responses API for reasoning, streaming, and continued conversations.
metadata:
  icon: 💬
---

# OpenAI Responses

Use `openai-suite_api` with OpenAI Platform API credentials. Prefer `invoke_subagent(TypeName="codex-worker", Model="flash")` with an explicit `Tool: openai-suite_api / <tool>` line and verbatim `Arguments JSON` block (plus a separate `Input` section for long prompts) to conserve heavy-model quota and keep verbose outputs out of shared planner/executor context; a fast Orchestrator executor may call short lifecycle tools (`openai_responses_get`, `openai_responses_cancel`, `openai_responses_compact`) directly. Send `input` and requested model/options to `openai_responses`; SSE streaming can deliver incremental output. Continue a stored response with `previous_response_id`; use `openai_responses_get` to retrieve, `openai_responses_cancel` to cancel an eligible background response, and `openai_responses_compact` to compact context.

Use `store: false` when privacy requires responses not be stored. Stored response retrieval, continuation and background operation can depend on storage; do not promise retrieval or continuation of an unstored response. `service_tier` `"fast"`, `"priority"` (2× pricing), and `"ultrafast"` trigger `force_ask` confirmation unless opted out independently via `OPENAI_SUITE_ALLOW_FAST=1` / `OPENAI_SUITE_ALLOW_ULTRAFAST=1` or `PLUGIN_DATA/guardrails.json`. Report the response ID and any sources or saved output returned.
