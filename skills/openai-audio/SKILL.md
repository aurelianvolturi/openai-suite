---
name: openai-audio
description: Transcribe audio or generate speech with the OpenAI Platform API.
metadata:
  icon: 🎧
---

# OpenAI Audio

Use `openai-suite_api` and OpenAI Platform API credentials; a fast Orchestrator executor can call short audio tools directly, or delegate via `invoke_subagent(TypeName="codex-worker", Model="flash")` using an explicit `Tool` + `Arguments JSON` block to conserve heavy-model quota or keep long transcripts out of main/planner context. For speech to text call `openai_audio_transcribe` (defaults to `gpt-transcribe`) with `audio_path`, `cwd` and any requested language/model. For text to speech call `openai_audio_speech` with `input`, `output_path`, `cwd` and requested voice/model/format. Report the transcript or saved path.

Plan migration for the announced January–February 2027 sunsets of `tts-1`, `whisper-1`, and `gpt-4o-transcribe*`: `openai_audio_transcribe` defaults to `gpt-transcribe`; verify supported TTS models via `openai_list_models` before migrating speech calls.
