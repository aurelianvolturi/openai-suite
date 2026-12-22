---
name: openai-image
description: >-
  Generate or edit images (PNG, WEBP, JPEG, GIF, SVG) using OpenAI GPT-Image
  models (gpt-image-2.6-sunburst, gpt-image-2.6-flare) funded by your OpenAI
  Platform API credits (`OPENAI_API_KEY`). Use when the user asks for
  OpenAI/ChatGPT image generation, transparent UI assets, icons, illustrations,
  or image editing.
---

# OpenAI GPT-Image Generation & Editing

Use `openai_image_generate` and `openai_image_edit` from the `openai-suite_api` MCP server to create and edit visual assets using your OpenAI Platform API credits (`OPENAI_API_KEY`). Calling them directly renders the inline Asset Preview UI (with light/dark/checkerboard backdrop toggles) — direct calls are preferred in Orchestrator executor mode as well to preserve the inline Asset Preview UI; if delegating via `invoke_subagent(TypeName="codex-worker", Model="flash")`, pass an explicit `Tool` + `Arguments JSON` block.

## Model Selection

- **`gpt-image-2.6-sunburst`** *(default, alias `"sunburst"`)* — highest visual fidelity, precise typography/UI details, complex editing, transparent PNG/WEBP, and SVG/GIF support.
- **`gpt-image-2.6-flare`** *(alias `"flare"`)* — fast iteration for drafts, variations, and concept exploration.

## Workflow

1. Pass `cwd` (the target workspace) and an explicit `output_path`. Relative `output_path`, `image_paths`, and `mask_path` resolve against `cwd`.
2. `output_format` is inferred from the `output_path` extension when omitted, and validated if both are provided (prevents writing mismatched format bytes).
3. For UI icons/logos/stickers needing transparency, set `background: "transparent"` and `output_format: "png"` (or `"webp"`, optionally with `output_compression: 85`).
4. For scalable vector icons or diagrams, set `output_format: "svg"` (`n: 1`).
5. For editing existing files, call `openai_image_edit` with `image_paths`, optional `mask_path` (PNG where transparent pixels mark editable regions; not supported with GIF), optional `output_compression` (JPEG/WEBP only), and `overwrite: true` if replacing an existing destination file. Omit legacy `input_fidelity` on GPT Image 2+ models.
6. Set `return_preview: true` if you want an inline MCP image block returned immediately for visual inspection without an extra `read_file` turn; otherwise inspect via the inline Asset Preview UI or `read_file`.
