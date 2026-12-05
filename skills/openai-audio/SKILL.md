---
name: openai-audio
description: Transcribe audio or generate speech with the OpenAI Platform API.
metadata:
  icon: 🎧
---

# OpenAI Audio

Use `openai-suite_api` and OpenAI Platform API credentials, optionally via `invoke_subagent(TypeName="codex-worker", Model="flash_lite")`. For speech to text call `openai_audio_transcribe` with `audio_path`, `cwd` and any requested language/model. For text to speech call `openai_audio_speech` with `input`, `output_path`, `cwd` and requested voice/model/format. Report the transcript or saved path.

Plan migration for the announced January–February 2027 sunsets of `tts-1`, `whisper-1`, and `gpt-4o-transcribe*`: use `gpt-transcribe` as the transcription successor where available, and choose a supported TTS model for speech. Check model availability before migration.
