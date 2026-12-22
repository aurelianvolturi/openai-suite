---
name: openai-audio
description: Transcribe audio or generate speech with the OpenAI Platform API.
metadata:
  icon: 🎧
---

# OpenAI Audio

Use `openai-suite_api` and OpenAI Platform API credentials; a fast Orchestrator executor can call short audio tools directly, or delegate via `invoke_subagent(TypeName="codex-worker", Model="flash")` using an explicit `Tool` + `Arguments JSON` block to conserve heavy-model quota or keep long transcripts out of main/planner context. For speech to text call `openai_audio_transcribe` (defaults to `gpt-transcribe`, using `languages` array hints and `json`/`text`/`srt`/`vtt` formats) with `audio_path`, `cwd` and any requested language/model. For text to speech call `openai_audio_speech` (defaults to `gpt-realtime-2.1-mini` over the Realtime API for `wav`/`pcm`, or `gpt-audio-mini` for `mp3`/`opus`/`flac`; pass `overwrite: true` to replace an existing file) with `input`, `output_path`, `cwd` and requested voice/model/format. Report the transcript or saved path.

Legacy TTS models (`gpt-4o-mini-tts*`, `tts-1*`) shut down on **2027-01-06**, and legacy transcription models (`whisper-1`, `gpt-4o-transcribe*`, `gpt-4o-mini-transcribe*`) shut down on **2027-02-26** — prefer `gpt-realtime-2.1-mini` / `gpt-audio-mini` for speech and `gpt-transcribe` for transcription.
