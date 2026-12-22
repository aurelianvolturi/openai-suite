import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import {
  getDefaultOpenAiApiModel,
  getOpenAiApiKey,
  getOpenAiBaseUrl,
  missingApiKeyError,
  normalizeApiModel,
  redactApiSecrets,
  resolvePathFrom
} from "./config.mjs";
import { clipOutputText, emitProgress } from "./codex-runner.mjs";
import { ISO_639_1_RE } from "./constants.mjs";
import * as jobsStore from "./jobs-store.mjs";

const pricing = await import("./pricing.mjs").catch((err) => {
  if (err.code === "ERR_MODULE_NOT_FOUND" && err.url === new URL("./pricing.mjs", import.meta.url).href) {
    return {};
  }
  throw err;
});

const MAX_PREVIEW_BYTES = 512 * 1024;
const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
const MAX_AUDIO_B64_CHARS = Math.ceil(MAX_AUDIO_BYTES / 3) * 4;
const REALTIME_PCM_FORMAT = Object.freeze({ sampleRate: 24000, channels: 1, bitsPerSample: 16 });
const LINEAR_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const MODELS_TTL_MS = 5 * 60 * 1000;
const modelCache = new Map();
const MODEL_LIFECYCLE_RULES = [
  {
    pattern: /^gpt-image-1(?:-|$)/i,
    shutdown_date: "2026-10-23",
    replacement: "gpt-image-2.6-sunburst or gpt-image-2.6-flare"
  },
  {
    pattern: /^gpt-image-1\.5(?:-|$)/i,
    shutdown_date: "2026-12-01",
    replacement: "gpt-image-2.6-sunburst or gpt-image-2.6-flare"
  },
  {
    pattern: /^gpt-image-2(?:-|$)/i,
    shutdown_date: "2027-02-10",
    replacement: "gpt-image-2.6-sunburst or gpt-image-2.6-flare"
  },
  {
    pattern: /^(?:tts-1(?:-hd)?|gpt-4o-mini-tts)(?:-|$)/i,
    shutdown_date: "2027-01-06",
    replacement: "gpt-realtime-2.1-mini (wav/pcm via Realtime API) or gpt-audio-mini (mp3/wav/opus/flac)"
  },
  {
    pattern: /^(?:whisper-1|gpt-4o(?:-mini)?-transcribe(?:-diarize)?)(?:-|$)/i,
    shutdown_date: "2027-02-26",
    replacement: "gpt-transcribe"
  }
];
const speechFormats = new Set(["mp3", "opus", "aac", "flac", "wav", "pcm"]);
const chatAudioFormats = new Set(["wav", "mp3", "opus", "flac", "pcm"]);
const realtimeAudioFormats = new Set(["wav", "pcm"]);
const NON_AUDIO_EXTS = new Set([
  "txt", "md", "json", "jsonl", "yaml", "yml", "xml", "html", "htm", "csv",
  "png", "jpg", "jpeg", "webp", "gif", "svg", "bmp", "ico", "pdf",
  "js", "mjs", "cjs", "ts", "py", "sh", "zip", "tar", "gz"
]);

export function getModelLifecycleInfo(modelId) {
  if (typeof modelId !== "string" || !modelId.trim()) return null;
  const id = modelId.trim();
  for (const rule of MODEL_LIFECYCLE_RULES) {
    if (rule.pattern.test(id)) {
      return { shutdown_date: rule.shutdown_date, replacement: rule.replacement };
    }
  }
  return null;
}

export function isModelRetired(lifecycleInfo, nowMs = Date.now()) {
  if (!lifecycleInfo?.shutdown_date) return false;
  const cutoff = Date.parse(`${lifecycleInfo.shutdown_date}T00:00:00Z`);
  return Number.isFinite(cutoff) && nowMs >= cutoff;
}

export function encodePcm16ToWav(
  pcmBuffer,
  sampleRate = REALTIME_PCM_FORMAT.sampleRate,
  channels = REALTIME_PCM_FORMAT.channels
) {
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new Error("Invalid WAV sample rate.");
  }
  if (!Number.isInteger(channels) || channels <= 0 || channels > 8) {
    throw new Error("Invalid WAV channel count.");
  }
  const pcm = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer);
  const bitsPerSample = REALTIME_PCM_FORMAT.bitsPerSample;
  const blockAlign = channels * (bitsPerSample / 8);
  if (pcm.length % blockAlign !== 0) {
    throw new Error(`Incomplete PCM16 audio frame: ${pcm.length} bytes is not aligned to ${blockAlign}-byte samples.`);
  }
  if (pcm.length > 0xffffffff - 36) {
    throw new Error("PCM16 payload exceeds WAV RIFF 4 GiB size limit.");
  }
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function redactStructuredSecrets(value, apiKey, seen = new WeakSet()) {
  if (typeof value === "string") return redactApiSecrets(value, apiKey);
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactStructuredSecrets(item, apiKey, seen));
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[redactApiSecrets(key, apiKey)] = redactStructuredSecrets(item, apiKey, seen);
  }
  return out;
}

const FORMAT_BY_EXT = new Map([
  [".png", "png"],
  [".webp", "webp"],
  [".jpg", "jpeg"],
  [".jpeg", "jpeg"],
  [".gif", "gif"],
  [".svg", "svg"]
]);

class ApiInputError extends Error {
  constructor(message, diagnostic = message) {
    super(message);
    this.diagnostic = diagnostic;
  }
}

class ApiFileError extends Error {
  constructor(message, action, cause) {
    super(message, { cause });
    this.diagnostic = `Could not ${action}.`;
    this.errorCode = ["ENOENT", "ENOTDIR"].includes(cause.code) ? "not_found" : "io_error";
  }
}

function retryAfterDelay(headerVal) {
  const value = String(headerVal ?? "").trim();
  if (!value) return null;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Math.ceil(Number(value) * 1000);
  if (!/[a-z]/i.test(value)) return null;
  const dateMs = Date.parse(value);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : null;
}

export function parseRetryAfterMs(headerVal) {
  const delay = retryAfterDelay(headerVal);
  return delay === null ? null : Math.min(30000, delay);
}

export async function sleepWithAbort(ms, signal) {
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  await new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

export async function fetchWithRetry(
  url,
  init = {},
  {
    timeoutMs = 120000,
    maxAttempts = 3,
    retryStatuses,
    retryOnTimeout = true,
    onRetry
  } = {}
) {
  const request = url instanceof Request ? url : null;
  const method = (init.method || request?.method || "GET").toUpperCase();
  const isGet = method === "GET";
  const body = init.body ?? request?.body;
  const replayable = !(body instanceof ReadableStream) && !body?.[Symbol.asyncIterator];
  const callerSignal = init.signal ?? request?.signal;
  const retrySet = retryStatuses && new Set(retryStatuses);
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    callerSignal?.throwIfAborted();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : timeoutSignal;

    let retryAfter;
    try {
      const res = await fetch(url, { ...init, signal });
      retryAfter = retryAfterDelay(res.headers.get("retry-after"));
      const retryStatus = retrySet
        ? retrySet.has(res.status)
        : res.status === 429 || (res.status >= 500 && res.status <= 599);
      // A paid POST is safe to replay only after an explicit rate-limit rejection.
      const safeRejection = method === "POST" && replayable && res.status === 429 &&
        retryAfter !== null && retryAfter <= 30000;
      if (attempt === maxAttempts || !retryStatus || (!isGet && !safeRejection)) {
        return res;
      }
      await res.body?.cancel().catch(() => {});
      onRetry?.(res.status);
    } catch (err) {
      const isTimeout = err?.name === "TimeoutError" || timeoutSignal.aborted;
      if (!isGet || callerSignal?.aborted || (isTimeout && !retryOnTimeout) || attempt === maxAttempts) {
        throw err;
      }
      lastError = err;
    }
    const backoffMs = 1000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 300);
    await sleepWithAbort(Math.min(30000, retryAfter ?? backoffMs), callerSignal);
  }
  throw lastError || new Error(`fetchWithRetry failed for ${url}`);
}

export function mimeTypeForPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".svg":
      return "image/svg+xml";
    case ".pdf":
      return "application/pdf";
    case ".txt":
      return "text/plain";
    case ".md":
      return "text/markdown";
    case ".json":
      return "application/json";
    case ".csv":
      return "text/csv";
    case ".mpeg":
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".aac":
      return "audio/aac";
    case ".mp4":
    case ".m4a":
      return "audio/mp4";
    case ".ogg":
    case ".opus":
      return "audio/ogg";
    case ".flac":
      return "audio/flac";
    case ".webm":
      return "audio/webm";
    default:
      return "application/octet-stream";
  }
}

function fileError(action, file, err) {
  const hint = {
    EISDIR: "Choose a file path instead of a directory.",
    ENOENT: "Check that the file and its parent directory exist.",
    ENOTDIR: "A parent path is a file. Choose a directory for the parent.",
    EACCES: "Check file and directory permissions.",
    EPERM: "Check file and directory permissions.",
    EROFS: "Choose a writable output directory."
  }[err.code];
  return new ApiFileError(`Cannot ${action} '${file}': ${err.message}${hint ? " " + hint : ""}`, action, err);
}

function resolveFilePath(cwd, file, label) {
  if (typeof file !== "string" || !file.trim() || file.includes("\0") || /[\\/]$/.test(file) ||
      [".", ".."].includes(path.basename(file))) {
    throw new ApiInputError(`${label} requires a filename. Include the filename after the directory.`);
  }
  return resolvePathFrom(cwd, file);
}

function assertOutputPathReady(resolved, { overwrite = false } = {}) {
  let stat;
  try {
    stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
  } catch (err) {
    throw fileError("inspect output path", resolved, err);
  }
  if (!stat) return null;
  if (stat.isSymbolicLink()) {
    throw new ApiInputError(
      `Refusing to write to symlink '${resolved}'. Choose a regular file path.`,
      "Refusing to write to a symlink output path."
    );
  }
  if (stat.isDirectory()) {
    throw new ApiInputError(
      `output_path '${resolved}' is a directory. Include an output filename.`,
      "output_path is a directory. Include an output filename."
    );
  }
  if (!stat.isFile()) {
    throw new ApiInputError(
      `Refusing to write to non-regular file '${resolved}'.`,
      "Refusing to write to a non-regular output path."
    );
  }
  if (!overwrite) {
    throw new ApiInputError(
      `Output file '${resolved}' already exists. Pass overwrite: true to replace it.`,
      "Output file already exists."
    );
  }
  return stat;
}

async function pinOutputDirectory(filePath) {
  const dir = path.dirname(filePath);
  try {
    await fsp.mkdir(dir, { recursive: true });
  } catch (err) {
    throw fileError("create output directory", dir, err);
  }
  let dirStat;
  let realDir;
  try {
    dirStat = await fsp.lstat(dir);
    if (dirStat.isSymbolicLink()) {
      throw new ApiInputError(
        `Refusing to write inside symlink directory '${dir}'.`,
        "Refusing to write inside a symlink directory."
      );
    }
    realDir = await fsp.realpath(dir);
    dirStat = await fsp.stat(realDir);
  } catch (err) {
    if (err instanceof ApiInputError) throw err;
    throw fileError("resolve output directory", dir, err);
  }
  return { dir, realDir, dev: dirStat.dev, ino: dirStat.ino };
}

function outputFilePath(cwd, outputPath, options = {}) {
  const resolved = resolveFilePath(cwd, outputPath, "output_path");
  assertOutputPathReady(resolved, { overwrite: true, ...options });
  return resolved;
}

async function readLocalFile(file) {
  try {
    return await fsp.readFile(file);
  } catch (err) {
    throw fileError("read file", file, err);
  }
}

async function assertPinnedDirUnchanged(pin) {
  let currentLstat;
  let currentReal;
  let currentStat;
  try {
    currentLstat = await fsp.lstat(pin.dir);
    if (currentLstat.isSymbolicLink()) {
      throw new ApiInputError(
        `Output directory '${pin.dir}' became a symlink before writing.`,
        "Output directory became a symlink."
      );
    }
    currentReal = await fsp.realpath(pin.dir);
    currentStat = await fsp.stat(currentReal);
  } catch (err) {
    if (err instanceof ApiInputError) throw err;
    throw fileError("verify output directory", pin.dir, err);
  }
  if (currentReal !== pin.realDir || currentStat.dev !== pin.dev || currentStat.ino !== pin.ino) {
    throw new ApiInputError(
      `Output directory '${pin.dir}' changed before writing. Aborting to prevent directory substitution.`,
      "Output directory changed before writing."
    );
  }
}

async function writeLocalFile(file, bytes, { overwrite = false, pinnedDir = null } = {}) {
  const pin = pinnedDir ?? await pinOutputDirectory(file);
  await assertPinnedDirUnchanged(pin);

  const target = path.join(pin.realDir, path.basename(file));
  const existingStat = assertOutputPathReady(target, { overwrite });

  const tmpPath = path.join(pin.realDir, `.openai-suite-${process.pid}-${randomUUID()}.tmp`);
  const createFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  let handle = null;
  let createdTmp = false;
  try {
    try {
      handle = await fsp.open(tmpPath, createFlags, 0o600);
      createdTmp = true;
    } catch (err) {
      throw fileError("create temporary output file", tmpPath, err);
    }
    try {
      await handle.writeFile(bytes);
      if (process.platform !== "win32") {
        const finalMode = existingStat ? (existingStat.mode & 0o777) : 0o600;
        await handle.chmod(finalMode);
      }
    } catch (err) {
      throw fileError("write temporary output file", tmpPath, err);
    } finally {
      await handle.close().catch(() => {});
      handle = null;
    }

    await assertPinnedDirUnchanged(pin);
    if (!overwrite) {
      try {
        await fsp.link(tmpPath, target);
      } catch (err) {
        if (err.code === "EEXIST") {
          throw new ApiInputError(
            `Output file '${file}' already exists. Pass overwrite: true to replace it.`,
            "Output file already exists."
          );
        }
        throw fileError("publish output file atomically", file, err);
      }
    } else {
      assertOutputPathReady(target, { overwrite: true });
      try {
        await fsp.rename(tmpPath, target);
      } catch (err) {
        throw fileError("write output file", file, err);
      }
    }
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (createdTmp) await fsp.rm(tmpPath, { force: true }).catch(() => {});
  }
}

export function resolveImageFormatAndPaths(outputPath, count, explicitFormat, cwd) {
  const resolved = outputFilePath(cwd, outputPath);
  const ext = path.extname(resolved).toLowerCase();
  const inferred = FORMAT_BY_EXT.get(ext);
  const outputFormat = explicitFormat || inferred || "png";
  if (![...FORMAT_BY_EXT.values()].includes(outputFormat)) {
    throw new ApiInputError(`Unsupported output_format '${outputFormat}'. Choose png, webp, jpeg, gif or svg.`,
      "Unsupported output_format.");
  }
  if ((inferred && inferred !== outputFormat) || /^\.(bmp|tiff?|ico|avif|heic|heif|jxl)$/i.test(ext)) {
    throw new ApiInputError(`Format mismatch: output_path '${outputPath}' has extension '${ext}'. Choose an extension matching '${outputFormat}'.`,
      "Format mismatch: output_path extension does not match output_format.");
  }
  const suffix = inferred ? path.extname(resolved) : `.${outputFormat === "jpeg" ? "jpg" : outputFormat}`;
  const stem = inferred ? resolved.slice(0, -suffix.length) : resolved;
  return { outputFormat, paths: imagePaths(stem + suffix, count) };
}

function imagePaths(file, count) {
  if (!(count > 1)) return [file];
  const ext = path.extname(file);
  const stem = file.slice(0, -ext.length);
  return Array.from({ length: count }, (_, i) => stem + "-" + (i + 1) + ext);
}

export function extractResponsesOutput(data, { structured = data?.text?.format?.type === "json_schema" } = {}) {
  const parts = [];
  const refusals = [];
  const summaries = [];
  const citations = [];
  const seenUrls = new Set();

  for (const item of data?.output || []) {
    if (item.type === "message") {
      for (const block of item.content || []) {
        if (block.type === "refusal" && typeof block.refusal === "string") {
          refusals.push(block.refusal);
        } else if (["output_text", "text"].includes(block.type) && typeof block.text === "string") {
          parts.push(block.text);
          for (const ann of block.annotations || []) {
            if (ann.type === "url_citation" && ann.url && !seenUrls.has(ann.url)) {
              seenUrls.add(ann.url);
              citations.push({ title: ann.title || ann.url, url: ann.url });
            }
          }
        }
      }
    } else if (item.type === "reasoning") {
      for (const summary of item.summary || []) {
        if (typeof summary.text === "string") summaries.push(summary.text);
      }
    } else if (item.type === "code_interpreter_call" && !structured) {
      for (const out of item.outputs || []) {
        if (out.type === "logs" && out.logs) {
          parts.push(["```", String(out.logs).trim(), "```"].join("\n"));
        }
      }
    }
  }

  const refusal = refusals.join("\n\n");
  const reasoning_summary = summaries.join("\n\n") || data?.reasoning_summary || "";
  let text = parts.join(structured ? "" : "\n\n").trim() || data?.output_text?.trim() ||
    (structured ? "" : refusal || reasoning_summary);
  if (!structured && citations.length) {
    text += "\n\n### Sources\n" + citations.map((c) => `- [${c.title}](${c.url})`).join("\n");
  }
  return { text, citations, refusal, reasoning_summary };
}

function toolError(message, details = {}) {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
    structuredContent: { ok: false, error: { message }, ...details }
  };
}

function inputError(ctx, message, diagnostic = message) {
  if (ctx.trace) ctx.trace.validationError = diagnostic;
  return toolError(message);
}

function noteFileError(trace, error) {
  if (trace && error instanceof ApiFileError) {
    trace.error = error.diagnostic;
    trace.error_code = error.errorCode;
  }
}

function toolResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload
  };
}

async function withOpenAI(extra, operation) {
  const trace = extra?.suiteTelemetry;
  const apiKey = getOpenAiApiKey();
  if (!apiKey) {
    if (trace) {
      trace.error = "Missing OpenAI API key.";
      trace.error_code = "missing_api_key";
    }
    return missingApiKeyError();
  }
  try {
    extra?.signal?.throwIfAborted();
    const result = await operation({ apiKey, baseUrl: getOpenAiBaseUrl(), signal: extra?.signal, trace });
    if (trace && result.isError && !trace.error) {
      const error = result.structuredContent?.error?.message ?? result.content?.find(block => block.type === "text")?.text;
      if (typeof error === "string") trace.error = redactApiSecrets(error, apiKey);
    }
    return result;
  } catch (err) {
    const cancelled = extra?.signal?.aborted;
    if (trace && !cancelled) {
      if (err instanceof ApiInputError) trace.validationError = err.diagnostic;
      noteFileError(trace, err);
      if (err.name === "TimeoutError") trace.status = "timed_out";
    }
    return toolError(cancelled ? "OpenAI request cancelled." : redactApiSecrets(err.message, apiKey));
  }
}

async function apiRequest(ctx, endpoint, { method = "GET", body, signal = ctx.signal, timeoutMs = 60000 } = {}) {
  const headers = { Authorization: `Bearer ${ctx.apiKey}` };
  if (body !== undefined && !(body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(body);
  }
  const res = await fetchWithRetry(`${ctx.baseUrl}${endpoint}`, { method, headers, body, signal }, {
    timeoutMs,
    retryOnTimeout: method === "GET",
    onRetry: ctx.trace && (status => {
      if (status === 429) ctx.trace.retries_429 = (ctx.trace.retries_429 ?? 0) + 1;
    })
  });
  if (!res.ok) {
    if (ctx.trace) {
      ctx.trace.error_code = res.status;
      // The response body can echo request text or contain provider diagnostics.
      ctx.trace.error = `OpenAI request failed (HTTP ${res.status}).`;
    }
    const details = redactApiSecrets((await res.text()).slice(0, 4000), ctx.apiKey);
    throw new Error(`OpenAI ${endpoint} error (HTTP ${res.status}): ${details || res.statusText}`);
  }
  return res;
}

async function readJson(res) {
  let data;
  try {
    data = await res.json();
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    throw new Error(`OpenAI returned invalid JSON (HTTP ${res.status}).`, { cause: err });
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`OpenAI returned an invalid JSON payload (HTTP ${res.status}): expected an object.`);
  }
  return data;
}

async function recordApiUsage(entry, usage) {
  const record = {
    pool: "openai_platform_api",
    service_tier: "api",
    status: "completed",
    input_tokens: usage?.input_tokens ?? 0,
    cached_input_tokens: usage?.input_tokens_details?.cached_tokens ?? 0,
    cache_write_input_tokens: usage?.input_tokens_details?.cache_write_tokens ?? usage?.cache_write_input_tokens ?? 0,
    output_tokens: usage?.output_tokens ?? 0,
    reasoning_output_tokens: usage?.output_tokens_details?.reasoning_tokens ?? 0,
    ...entry
  };
  let estimate;
  try {
    estimate = pricing.estimateTokenCostUsd?.({ ...record, single_call: true });
  } catch {
    // The API operation and raw usage remain available if pricing is unavailable.
  }
  const cost = {
    estimated_usd: estimate?.estimated_usd ?? null,
    cache_savings_usd: estimate?.cache_savings_usd ?? null,
    priced: estimate?.priced ?? false,
    pricing_confidence: estimate?.pricing_confidence ?? "unknown"
  };
  const recordUsage = jobsStore.recordUsage ?? jobsStore.appendUsageRecord;
  await recordUsage({ ...record, ...cost });
  return cost;
}

function progressReporter(extra, onProgress) {
  let lastPhase;
  let lastTime = 0;
  let step = 0;
  return (phase, responseId, detail = "") => {
    const now = Date.now();
    if (phase === lastPhase && now - lastTime < 2500) return;
    lastTime = now;
    lastPhase = phase;
    const message = `OpenAI Response ${responseId || "(pending)"}: ${phase}${detail ? " · " + detail : ""}`.slice(0, 240);
    if (typeof onProgress === "function") {
      // A stalled progress sink must not block reading the paid response.
      Promise.resolve().then(() => onProgress({ response_id: responseId, phase, message })).catch(() => {});
    }
    void emitProgress(extra, ++step, message);
  };
}

// A UTF-8 character, line terminator or complete event may span transport chunks.
async function* sseEvents(body) {
  let pending = "";
  let skipLF = false;
  let event = "";
  let fields = [];
  for await (let chunk of body.pipeThrough(new TextDecoderStream())) {
    if (!chunk) continue;
    if (skipLF && chunk.startsWith("\n")) chunk = chunk.slice(1);
    skipLF = chunk.endsWith("\r");
    const lines = chunk.split(/\r\n|[\r\n]/);
    lines[0] = pending + lines[0];
    pending = lines.pop();
    for (const line of lines) {
      if (!line) {
        if (fields.length) yield { event, data: fields.join("\n") };
        fields = [];
        event = "";
        continue;
      }
      const colon = line.indexOf(":");
      const key = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (key === "data") fields.push(value);
      if (key === "event") event = value;
    }
  }
}

const failedStatuses = new Set(["failed", "cancelled", "incomplete", "timed_out"]);
const pendingStatuses = new Set(["queued", "in_progress"]);

async function readResponseStream(res, progress) {
  let snapshot = {};
  let outputText = "";
  let summary = "";
  try {
    for await (const { event, data } of sseEvents(res.body)) {
      if (data === "[DONE]") break;
      const frame = JSON.parse(data);
      const type = frame.type || event;
      if (frame.response) snapshot = { ...snapshot, ...frame.response, usage: frame.response.usage ?? snapshot.usage };
      const id = snapshot.id;
      if (type === "response.created" || type === "response.in_progress") {
        progress(type.slice("response.".length), id);
      } else if (type === "response.output_text.delta") {
        outputText += frame.delta || "";
        progress("output_text", id, frame.delta?.slice(-120));
      } else if (type === "response.reasoning_summary_text.delta") {
        summary += frame.delta || "";
        progress("reasoning_summary", id, frame.delta?.slice(-120));
      } else if (["response.completed", "response.failed", "response.incomplete", "response.cancelled", "error"].includes(type)) {
        const status = type === "error" ? "failed" : type.slice("response.".length);
        progress(status, id);
        return {
          ...snapshot,
          status,
          output_text: snapshot.output_text || outputText,
          reasoning_summary: summary,
          error: type === "error" ? frame.error || { code: frame.code, message: frame.message } : snapshot.error
        };
      }
    }
    throw new Error("OpenAI response stream ended before a terminal event.");
  } catch (err) {
    const status = err.name === "TimeoutError" ? "timed_out" : err.name === "AbortError" ? "cancelled" : "failed";
    return { ...snapshot, status, error: { message: err.message }, output_text: outputText, reasoning_summary: summary };
  }
}

async function pollResponse(ctx, initial, timeoutMs, progress) {
  const endpoint = `/responses/${encodeURIComponent(initial.id)}`;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline;
  let latest = initial;
  let delayMs = 2000;
  try {
    while (pendingStatuses.has(latest.status)) {
      progress(latest.status, initial.id);
      await sleepWithAbort(delayMs, signal);
      const next = await readJson(await apiRequest(ctx, endpoint, { signal, timeoutMs: 30000 }));
      if (!next.status) throw new Error("OpenAI poll response is missing its status.");
      latest = { ...next, id: next.id || initial.id, usage: next.usage ?? latest.usage };
      delayMs = Math.min(5000, delayMs + 500);
    }
    return latest;
  } catch (err) {
    if (!signal.aborted) {
      return { ...latest, status: "failed", error: { message: err.message } };
    }
    const status = ctx.signal?.aborted ? "cancelled" : "timed_out";
    try {
      // Cancellation needs its own live signal. It can include the final usage.
      const cancelled = await readJson(await apiRequest(ctx, endpoint + "/cancel", {
        method: "POST", signal: AbortSignal.timeout(5000), timeoutMs: 5000
      }));
      latest = { ...latest, usage: cancelled.usage ?? latest.usage };
    } catch {
      // The response ID is still available for manual retrieval or cancellation.
    }
    return { ...latest, status, error: { message: `Polling ${status} while response was ${latest.status}.` } };
  }
}

function invalidEnvelopeError(data, apiKey, hasRequiredFields) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return toolError("OpenAI returned a non-object JSON payload.", { error: { message: "Invalid JSON envelope" } });
  }
  if (data.error != null) {
    const safeData = redactStructuredSecrets(data, apiKey);
    const safeError = safeData.error;
    const status = safeData.status || "failed";
    return toolError(
      `OpenAI Response ${safeData.id || "(unknown)"} ${status}: ${JSON.stringify(safeError)}`,
      {
        ...(safeData.id ? { response_id: safeData.id } : {}),
        status,
        error: safeError
      }
    );
  }
  if (!hasRequiredFields(data)) {
    const safeError = { message: "Missing response data" };
    return toolError(
      `OpenAI returned a JSON object without response data: ${JSON.stringify(safeError)}`,
      { error: safeError }
    );
  }
  return null;
}

function isInvalidResponseEnvelope(data) {
  return !data || typeof data !== "object" || Array.isArray(data) ||
    (!data.id && !data.status && !data.output && typeof data.output_text !== "string");
}

function responseResult(data, params, cost, apiKey = null) {
  const hasError = data.error != null;
  const status = data.status || (hasError ? "failed" : "completed");
  const failed = failedStatuses.has(status) || hasError;
  const effectiveData = failed ? redactStructuredSecrets(data, apiKey) : data;
  const structured = Boolean(params.output_schema_json || effectiveData.text?.format?.type === "json_schema");
  const { text, citations, refusal, reasoning_summary } = extractResponsesOutput(effectiveData, { structured });
  const maxChars = params.max_output_chars ?? 8000;
  const display = text || refusal || reasoning_summary || JSON.stringify(effectiveData, null, 2);
  const outFile = !failed && maxChars > 0 && display.length > maxChars
    ? jobsStore.saveOutputArtifact(effectiveData.id || `resp-${Date.now().toString(36)}`, display)
    : null;
  const clipped = clipOutputText(display, maxChars, outFile);
  const details = {
    response_id: effectiveData.id || null,
    model: effectiveData.model || params.model,
    service_tier: effectiveData.service_tier || null,
    status,
    usage: effectiveData.usage || null,
    ...cost,
    output_text: structured ? text : clipOutputText(text, maxChars, outFile),
    refusal,
    reasoning_summary,
    sources: citations,
    citations,
    output_file: outFile
  };
  if (failed) {
    const error = effectiveData.error || effectiveData.incomplete_details || { message: status };
    const msg = `OpenAI Response ${effectiveData.id || "(unknown)"} ${status}: ${JSON.stringify(error)}`;
    return toolError(msg, {
      ...details,
      error,
      incomplete_details: effectiveData.incomplete_details ?? null
    });
  }
  const header = [
    `Response ID: ${data.id || "unknown"}`,
    `Model: ${details.model || "unknown"}`,
    data.service_tier ? `Service Tier: ${data.service_tier}` : null,
    data.usage
      ? `Tokens: input=${data.usage.input_tokens ?? "?"} (cached=${data.usage.input_tokens_details?.cached_tokens ?? 0}), output=${data.usage.output_tokens ?? "?"} (reasoning=${data.usage.output_tokens_details?.reasoning_tokens ?? 0})`
      : null,
    "",
    "--- Output ---",
    clipped
  ].filter((line) => line !== null).join("\n");
  return { content: [{ type: "text", text: header }], structuredContent: { ok: true, ...details } };
}

async function responsesInput(params) {
  if (!params.image_paths?.length && !params.file_paths?.length) return params.input;
  const structured = Array.isArray(params.input);
  const content = structured ? [] : [{ type: "input_text", text: params.input }];
  for (const [field, type] of [["image_paths", "input_image"], ["file_paths", "input_file"]]) {
    for (const file of params[field] || []) {
      const resolved = resolveFilePath(params.cwd, file, field);
      const bytes = await readLocalFile(resolved);
      const url = `data:${mimeTypeForPath(resolved)};base64,${bytes.toString("base64")}`;
      content.push(type === "input_image"
        ? { type, image_url: url }
        : { type, filename: path.basename(resolved), file_data: url });
    }
  }
  const message = { role: "user", content };
  return structured ? [...params.input, message] : [message];
}

export async function runOpenAIResponses(params, extra) {
  return withOpenAI(extra, async (ctx) => {
    const background = params.background ?? params.async_background;
    if (background === true && params.store === false) {
      return inputError(ctx, "background: true requires store: true; pass store: true or background: false");
    }
    const useAsyncBg = background ?? (params.store !== false && ["xhigh", "max"].includes(params.reasoning_effort));
    const onProgress = extra?.onProgress ?? params.onProgress;
    const hasProgress = typeof onProgress === "function" ||
      (extra?._meta?.progressToken != null && typeof extra?.sendNotification === "function");
    const stream = !useAsyncBg && (params.stream ?? hasProgress);
    const model = normalizeApiModel(params.model) || getDefaultOpenAiApiModel();
    if (/^gpt-6\.3-astra(?:$|-)/i.test(model) && ["flex", "ultrafast"].includes(params.service_tier)) {
      return inputError(
        ctx,
        `Model '${model}' does not support service_tier '${params.service_tier}' on the OpenAI Platform API. Use 'auto', 'default', 'priority', or 'fast'.`
      );
    }
    const body = { model, input: await responsesInput(params) };
    for (const key of ["instructions", "service_tier", "previous_response_id", "max_output_tokens", "truncation", "store"]) {
      if (params[key] !== undefined) body[key] = params[key];
    }
    if (params.reasoning_effort) body.reasoning = { effort: params.reasoning_effort };
    if (useAsyncBg) {
      body.background = true;
      body.store = true;
    }
    if (stream) body.stream = true;
    const tools = [];
    if (params.web_search) tools.push({ type: "web_search" });
    if (params.code_interpreter) tools.push({ type: "code_interpreter", container: { type: "auto" } });
    if (tools.length) body.tools = tools;
    if (params.output_schema_json !== undefined) {
      try {
        body.text = { format: {
          type: "json_schema", name: "structured_response", strict: true, schema: JSON.parse(params.output_schema_json)
        } };
      } catch (err) {
        return inputError(ctx, `Invalid output_schema_json: ${err.message}`, "Invalid output_schema_json.");
      }
    }

    const progress = progressReporter(extra, onProgress);
    const timeoutMs = (params.timeout_sec ?? (useAsyncBg ? 900 : 300)) * 1000;
    const createMs = useAsyncBg ? Math.min(60000, timeoutMs) : timeoutMs;
    const deadline = AbortSignal.timeout(createMs);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline;
    const res = await apiRequest(ctx, "/responses", { method: "POST", body, signal, timeoutMs: createMs });
    let data = /^text\/event-stream\b/i.test(res.headers.get("content-type") || "")
      ? await readResponseStream(res, progress)
      : await readJson(res);
    if (useAsyncBg && pendingStatuses.has(data.status)) {
      if (!data.id) return toolError("OpenAI background response is missing its response ID.");
      data = await pollResponse(ctx, data, timeoutMs, progress);
    }
    if (isInvalidResponseEnvelope(data)) {
      const safeError = redactStructuredSecrets(data?.error || { message: "Missing response data" }, ctx.apiKey);
      return toolError(
        `OpenAI returned a JSON object without response data: ${JSON.stringify(safeError)}`,
        { error: safeError }
      );
    }
    const cost = await recordApiUsage({
      tool: "openai_responses",
      response_id: data.id,
      model: data.model || model,
      service_tier: data.service_tier || params.service_tier || "default",
      status: data.status || "completed"
    }, data.usage);
    return responseResult(data, { ...params, model }, cost, ctx.apiKey);
  });
}

export { runOpenAIResponses as handleOpenAiResponses };

function responseEndpoint(id) {
  if (typeof id !== "string" || !id.trim() || id === "." || id === "..") {
    throw new ApiInputError("Provide a valid response_id.");
  }
  return `/responses/${encodeURIComponent(id)}`;
}

export async function getOpenAIResponse({ response_id, timeout_sec }, extra) {
  return withOpenAI(extra, async (ctx) => {
    const res = await apiRequest(ctx, responseEndpoint(response_id), { timeoutMs: (timeout_sec ?? 60) * 1000 });
    const data = await readJson(res);
    if (isInvalidResponseEnvelope(data)) {
      const safeError = redactStructuredSecrets(data?.error || { message: "Missing response data" }, ctx.apiKey);
      return toolError(
        `OpenAI returned a JSON object without response data: ${JSON.stringify(safeError)}`,
        { error: safeError }
      );
    }
    const result = responseResult(data, {}, undefined, ctx.apiKey);
    // Lifecycle callers can reuse tool calls and other non-text output items.
    if (!result.isError) {
      result.structuredContent = { ...data, ...result.structuredContent };
    }
    return result;
  });
}

export async function cancelOpenAIResponse({ response_id, timeout_sec }, extra) {
  return withOpenAI(extra, async (ctx) => {
    const res = await apiRequest(ctx, responseEndpoint(response_id) + "/cancel", {
      method: "POST", timeoutMs: (timeout_sec ?? 60) * 1000
    });
    const data = await readJson(res);
    const invalid = invalidEnvelopeError(data, ctx.apiKey, (d) => Boolean(d.id || d.status));
    if (invalid) return invalid;
    return toolResult({ ...data, response_id: data.id || response_id });
  });
}

export async function compactOpenAIResponse({ model, input, previous_response_id, instructions, timeout_sec }, extra) {
  return withOpenAI(extra, async (ctx) => {
    const body = { model: normalizeApiModel(model) || getDefaultOpenAiApiModel(), input, previous_response_id, instructions };
    const res = await apiRequest(ctx, "/responses/compact", { method: "POST", body, timeoutMs: (timeout_sec ?? 300) * 1000 });
    const data = await readJson(res);
    const invalid = invalidEnvelopeError(data, ctx.apiKey, (d) => Boolean(d.id || Array.isArray(d.output)));
    if (invalid) return invalid;
    const cost = await recordApiUsage({ tool: "openai_responses_compact", model: data.model || body.model }, data.usage);
    return toolResult({ ...data, ...cost });
  });
}

async function saveGeneratedImageItems(
  items, paths, outputFormat, returnPreview, signal, metadata, overwrite = false, pinnedDir = null
) {
  const saved = [];
  const previewBlocks = [];
  const downloadErrors = [];
  let previewBytes = 0;
  let previewOmittedReason;
  for (const [i, item] of items.entries()) {
    const dest = paths[i];
    try {
      let buf;
      if (item.b64_json) {
        buf = Buffer.from(item.b64_json, "base64");
      } else if (item.url) {
        const res = await fetchWithRetry(item.url, { signal });
        if (!res.ok) {
          await res.body?.cancel();
          throw new Error(`Download failed (HTTP ${res.status}).`);
        }
        buf = Buffer.from(await res.arrayBuffer());
      } else {
        throw new Error("The API returned neither b64_json nor a download URL.");
      }
      await writeLocalFile(dest, buf, { overwrite, pinnedDir });
      const file = { path: dest, bytes: buf.length, format: outputFormat };
      if (metadata.source_image_path) file.source_image_path = metadata.source_image_path;
      saved.push(file);
      try {
        const entry = await jobsStore.saveAssetManifestEntry?.({
          ...metadata, ...file, mime: mimeTypeForPath(dest), created_at: new Date().toISOString()
        });
        if (entry?.asset_id) file.asset_id = entry.asset_id;
      } catch {
        // A manifest failure must not invalidate an image already saved to disk.
      }
      if (returnPreview && outputFormat !== "svg") {
        const encodedBytes = 4 * Math.ceil(buf.length / 3);
        if (previewBytes + encodedBytes > MAX_PREVIEW_BYTES) {
          previewOmittedReason = "exceeded_512kb_cap";
        } else {
          previewBytes += encodedBytes;
          previewBlocks.push({ type: "image", data: buf.toString("base64"), mimeType: mimeTypeForPath(dest) });
        }
      }
    } catch (err) {
      downloadErrors.push(`Image #${i + 1} ('${dest}'): ${err.message}`);
    }
  }
  return { saved, previewBlocks, downloadErrors, previewOmittedReason };
}

async function editForm(params, fields, warnings) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
  if (params.input_fidelity) {
    if (/^gpt-image-(?:2(?:\.\d+)?)(?:-|$)/i.test(fields.model)) {
      warnings.push(`Omitted input_fidelity='${params.input_fidelity}': not used by ${fields.model}.`);
    } else {
      form.append("input_fidelity", params.input_fidelity);
    }
  }
  if (!params.image_paths?.length) throw new ApiInputError("Provide at least one image in image_paths.");
  const imageField = params.image_paths.length > 1 ? "image[]" : "image";
  for (const file of params.image_paths) {
    const resolved = resolveFilePath(params.cwd, file, "image_paths");
    form.append(imageField, new Blob([await readLocalFile(resolved)], { type: mimeTypeForPath(resolved) }), path.basename(resolved));
  }
  if (params.mask_path) {
    const mask = resolveFilePath(params.cwd, params.mask_path, "mask_path");
    form.append("mask", new Blob([await readLocalFile(mask)], { type: "image/png" }), path.basename(mask));
  }
  return form;
}

async function imageOperation(params, extra, operation) {
  return withOpenAI(extra, async (ctx) => {
    const nowMs = Number.isFinite(extra?.nowMs) ? extra.nowMs : Date.now();
    const overwrite = Boolean(params.overwrite);
    const { outputFormat, paths: [outputFile] } = resolveImageFormatAndPaths(
      params.output_path, 1, params.output_format, params.cwd
    );
    const model = normalizeApiModel(params.model) || "gpt-image-2.6-sunburst";
    const lifecycle = getModelLifecycleInfo(model);
    if (isModelRetired(lifecycle, nowMs)) {
      return inputError(
        ctx,
        `Model '${model}' was retired on ${lifecycle.shutdown_date}. Use ${lifecycle.replacement} instead.`,
        "Retired image model."
      );
    }
    if (outputFormat === "svg" && params.n != null && params.n > 1) {
      return inputError(ctx, "SVG image output only supports n=1.");
    }
    if (outputFormat === "jpeg" && params.background === "transparent") {
      return inputError(ctx, "JPEG output does not support transparent background. Choose png or webp.");
    }
    if (typeof params.output_compression === "number" && !["jpeg", "webp"].includes(outputFormat)) {
      return inputError(ctx, `output_compression is only supported for jpeg and webp (got '${outputFormat}').`);
    }
    const edit = operation === "edit";
    if (edit && outputFormat === "gif" && params.mask_path) {
      return inputError(ctx, "GIF image edits do not support mask_path. Choose png or webp.");
    }
    const count = outputFormat === "svg" ? 1 : (params.n ?? 1);
    const plannedPaths = imagePaths(outputFile, count);
    const pinnedDir = await pinOutputDirectory(plannedPaths[0]);
    for (const planned of plannedPaths) {
      assertOutputPathReady(planned, { overwrite });
    }

    const warnings = [];
    if (lifecycle) {
      warnings.push(`Model '${model}' is scheduled for shutdown on ${lifecycle.shutdown_date}. Migrate to ${lifecycle.replacement}.`);
    }
    const fields = {
      model, prompt: params.prompt, n: count, output_format: outputFormat
    };
    for (const key of ["size", "quality", "background", "moderation"]) {
      if (params[key]) fields[key] = params[key];
    }
    if (typeof params.output_compression === "number" && ["jpeg", "webp"].includes(outputFormat)) {
      fields.output_compression = params.output_compression;
    }
    const body = edit ? await editForm(params, fields, warnings) : fields;
    const endpoint = edit ? "/images/edits" : "/images/generations";
    const data = await readJson(await apiRequest(ctx, endpoint, { method: "POST", body, timeoutMs: 300000 }));
    const items = data.data;
    if (!Array.isArray(items) || !items.length) return toolError("OpenAI returned no images.");
    const metadata = { operation, model, prompt: params.prompt, quality: data.quality || params.quality, size: data.size || params.size };
    if (edit) metadata.source_image_path = resolvePathFrom(params.cwd, params.image_paths[0]);
    const { saved, previewBlocks, downloadErrors, previewOmittedReason } = await saveGeneratedImageItems(
      items, imagePaths(outputFile, items.length), outputFormat, params.return_preview, ctx.signal, metadata, overwrite, pinnedDir
    );
    const cost = await recordApiUsage({
      tool: `openai_image_${operation}`, model, status: saved.length ? "completed" : "failed",
      images_generated: items.length, image_quality: metadata.quality
    }, data.usage);
    const result = toolResult({
      view: "image_preview", ...metadata, output_format: outputFormat, saved_files: saved,
      images_generated: items.length, preview_omitted_reason: previewOmittedReason,
      ...(warnings.length ? { warnings } : {}),
      download_errors: downloadErrors.length ? downloadErrors : undefined, usage: data.usage ?? null, ...cost
    });
    result.content.push(...previewBlocks);
    result.isError = !saved.length;
    return result;
  });
}

export async function handleOpenAiImageGenerate(params, extra) {
  return imageOperation(params, extra, "generate");
}

export async function handleOpenAiImageEdit(params, extra) {
  return imageOperation(params, extra, "edit");
}

export async function handleOpenAiAudioTranscribe(params, extra) {
  return withOpenAI(extra, async (ctx) => {
    const nowMs = Number.isFinite(extra?.nowMs) ? extra.nowMs : Date.now();
    const file = resolveFilePath(params.cwd, params.audio_path, "audio_path");
    const model = params.model || "gpt-transcribe";
    const lifecycle = getModelLifecycleInfo(model);
    if (isModelRetired(lifecycle, nowMs)) {
      return inputError(
        ctx,
        `Model '${model}' was retired on ${lifecycle.shutdown_date}. Use ${lifecycle.replacement} instead.`,
        "Retired transcription model."
      );
    }
    const isGptTranscribe = /^gpt-transcribe(?:-|$)/i.test(model);
    const responseFormat = params.response_format || "json";
    if (params.language && Array.isArray(params.languages) && params.languages.length) {
      return inputError(ctx, "Provide either language or languages, not both.");
    }
    const rawLangs = Array.isArray(params.languages) && params.languages.length
      ? params.languages
      : params.language !== undefined ? [params.language] : null;
    const normalizedLangs = rawLangs ? rawLangs.map((code) => String(code).trim().toLowerCase()) : null;
    if (normalizedLangs && normalizedLangs.some((code) => !ISO_639_1_RE.test(code))) {
      return inputError(ctx, "Language hints must be valid 2-letter ISO 639-1 language codes (e.g. 'en', 'ru').");
    }
    if (isGptTranscribe && ["verbose_json", "diarized_json"].includes(responseFormat)) {
      return inputError(
        ctx,
        `Model '${model}' does not support response_format '${responseFormat}'. Choose json, text, srt, or vtt.`
      );
    }
    if (!isGptTranscribe && Array.isArray(params.languages) && params.languages.length) {
      return inputError(
        ctx,
        `Model '${model}' does not support the languages array; use language or switch to gpt-transcribe.`
      );
    }
    if (/^gpt-4o-transcribe-diarize(?:-|$)/i.test(model) && params.prompt) {
      return inputError(ctx, `Model '${model}' does not support prompt.`);
    }

    const form = new FormData();
    form.append("file", new Blob([await readLocalFile(file)], { type: mimeTypeForPath(file) }), path.basename(file));
    form.append("model", model);
    form.append("response_format", responseFormat);
    if (isGptTranscribe) {
      if (normalizedLangs) form.append("languages", JSON.stringify(normalizedLangs));
    } else if (normalizedLangs?.[0]) {
      form.append("language", normalizedLangs[0]);
    }
    if (params.prompt) form.append("prompt", params.prompt);
    const res = await apiRequest(ctx, "/audio/transcriptions", { method: "POST", body: form, timeoutMs: 300000 });
    const json = ["json", "verbose_json", "diarized_json"].includes(responseFormat);
    const parsed = json ? await readJson(res) : null;
    const text = parsed ? parsed.text : await res.text();
    if (typeof text !== "string") return toolError("OpenAI transcription is missing its text field.");
    const cost = await recordApiUsage({
      tool: "openai_audio_transcribe", model, audio_seconds: parsed?.duration ?? parsed?.usage?.seconds
    }, parsed?.usage);
    const deprecationWarning = lifecycle
      ? `Model '${model}' is scheduled for shutdown on ${lifecycle.shutdown_date}. Migrate to ${lifecycle.replacement}.`
      : undefined;
    return {
      content: [{ type: "text", text }],
      structuredContent: {
        ...(parsed || { model, file, text }),
        ...(deprecationWarning ? { deprecation_warning: deprecationWarning } : {}),
        ...cost
      }
    };
  });
}

function buildVerbatimSpeechInstructions(extraInstructions, speed) {
  const parts = [
    "Read the user's text aloud verbatim without adding, omitting, answering, or rephrasing any words."
  ];
  if (typeof speed === "number" && speed !== 1) {
    parts.push(`Speak at approximately ${speed}x normal pace.`);
  }
  if (typeof extraInstructions === "string" && extraInstructions.trim()) {
    parts.push(extraInstructions.trim());
  }
  return parts.join(" ");
}

function realtimeWsUrl(baseUrl, model) {
  const wsBase = baseUrl.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
  return `${wsBase}/realtime?model=${encodeURIComponent(model)}`;
}

function decodeStrictBase64Audio(b64, label) {
  if (typeof b64 !== "string") throw new Error(`${label} returned non-string audio data.`);
  const compact = b64.replace(/\s+/g, "");
  if (!compact) throw new Error(`${label} returned empty audio data.`);
  if (compact.length > MAX_AUDIO_B64_CHARS) {
    throw new Error(`${label} exceeded maximum audio buffer size (64 MiB).`);
  }
  if (compact.length % 4 !== 0 || !LINEAR_BASE64_RE.test(compact)) {
    throw new Error(`${label} returned malformed base64 audio data.`);
  }
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  const decodedBytes = (compact.length * 3) / 4 - padding;
  if (decodedBytes <= 0 || decodedBytes > MAX_AUDIO_BYTES) {
    throw new Error(`${label} returned invalid audio payload size.`);
  }
  const buf = Buffer.from(compact, "base64");
  if (buf.length !== decodedBytes) {
    throw new Error(`${label} returned malformed base64 audio data.`);
  }
  return buf;
}

function assertValidPcm16Audio(buf, label) {
  const blockAlign = REALTIME_PCM_FORMAT.channels * (REALTIME_PCM_FORMAT.bitsPerSample / 8);
  if (!buf.length || buf.length % blockAlign !== 0) {
    throw new Error(`${label} returned truncated PCM16 audio (${buf.length} bytes).`);
  }
}

function assertValidWavAudio(buf, label) {
  if (
    buf.length < 44 ||
    buf.subarray(0, 4).toString("ascii") !== "RIFF" ||
    buf.subarray(8, 12).toString("ascii") !== "WAVE"
  ) {
    throw new Error(`${label} returned invalid WAV audio container.`);
  }
}

async function synthesizeRealtimeSpeech(ctx, {
  model, voice, input, instructions, speed, responseFormat, timeoutMs, createWebSocket
}) {
  const WebSocketCtor = createWebSocket ?? globalThis.WebSocket;
  if (typeof WebSocketCtor !== "function") {
    throw new Error(
      "Realtime speech synthesis requires Node.js WebSocket support (Node >= 22). " +
      "Pass model='gpt-audio-mini' for HTTP audio synthesis or upgrade Node.js."
    );
  }
  const deadlineMs = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(1, deadlineMs - Date.now());
  const verbatimInstructions = buildVerbatimSpeechInstructions(instructions, speed);
  const secretRes = await apiRequest(ctx, "/realtime/client_secrets", {
    method: "POST",
    timeoutMs: Math.min(30000, remainingMs()),
    body: {
      session: {
        type: "realtime",
        model,
        instructions: verbatimInstructions,
        output_modalities: ["audio"],
        audio: {
          output: {
            voice,
            format: { type: "audio/pcm", rate: REALTIME_PCM_FORMAT.sampleRate }
          }
        }
      }
    }
  });
  const secretData = await readJson(secretRes);
  const clientSecret = secretData?.value || secretData?.client_secret?.value;
  if (typeof clientSecret !== "string" || !clientSecret.trim()) {
    throw new Error("OpenAI Realtime client_secrets response is missing a client token.");
  }
  if (Date.now() >= deadlineMs) {
    throw new DOMException(`Realtime speech timed out after ${Math.round(timeoutMs / 1000)}s.`, "TimeoutError");
  }

  const wsUrl = realtimeWsUrl(ctx.baseUrl, model);
  const sanitizeRealtimeError = (text) => redactApiSecrets(redactApiSecrets(text, ctx.apiKey), clientSecret);
  let ws;
  try {
    ws = new WebSocketCtor(wsUrl, ["realtime", `openai-insecure-api-key.${clientSecret}`]);
  } catch (err) {
    throw new Error(`OpenAI Realtime WebSocket init failed: ${sanitizeRealtimeError(err?.message || String(err))}`);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const pcmChunks = [];
    let pcmBytes = 0;
    let responseId = null;
    const bound = [];

    const cleanup = () => {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
      for (const [event, handler] of bound) {
        if (typeof ws.removeEventListener === "function") ws.removeEventListener(event, handler);
        else if (ws[`on${event}`] === handler) ws[`on${event}`] = null;
      }
      bound.length = 0;
      try {
        if (ws.readyState === 0 || ws.readyState === 1) ws.close(1000, "done");
      } catch {
        // ignore close errors
      }
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const succeed = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onAbort = () => fail(new DOMException("Aborted", "AbortError"));
    const timer = setTimeout(() => {
      fail(new DOMException(`Realtime speech timed out after ${Math.round(timeoutMs / 1000)}s.`, "TimeoutError"));
    }, remainingMs());
    ctx.signal?.addEventListener("abort", onAbort, { once: true });
    if (ctx.signal?.aborted) {
      onAbort();
      return;
    }

    const bind = (event, handler) => {
      const guarded = (evt) => {
        if (settled) return;
        try {
          handler(evt);
        } catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)));
        }
      };
      bound.push([event, guarded]);
      if (typeof ws.addEventListener === "function") ws.addEventListener(event, guarded);
      else ws[`on${event}`] = guarded;
    };

    bind("open", () => {
      ws.send(JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: input }]
        }
      }));
      ws.send(JSON.stringify({
        type: "response.create",
        response: { output_modalities: ["audio"] }
      }));
    });

    bind("message", (event) => {
      let frame;
      try {
        const raw = typeof event?.data === "string" ? event.data : Buffer.from(event?.data ?? "").toString("utf8");
        frame = JSON.parse(raw);
      } catch {
        fail(new Error("OpenAI Realtime returned a malformed JSON WebSocket frame."));
        return;
      }
      if (!frame || typeof frame !== "object" || Array.isArray(frame) || typeof frame.type !== "string") {
        fail(new Error("OpenAI Realtime returned an invalid WebSocket frame."));
        return;
      }
      if (frame.type === "response.output_audio.delta" || frame.type === "response.audio.delta") {
        const chunk = decodeStrictBase64Audio(frame.delta, "OpenAI Realtime audio delta");
        pcmBytes += chunk.length;
        if (pcmBytes > MAX_AUDIO_BYTES) {
          fail(new Error("Realtime audio output exceeded maximum buffer size (64 MiB)."));
          return;
        }
        pcmChunks.push(chunk);
      } else if (frame.type === "response.done") {
        const resp = frame.response;
        if (!resp || typeof resp !== "object" || Array.isArray(resp)) {
          fail(new Error("OpenAI Realtime response.done frame is missing response metadata."));
          return;
        }
        responseId = resp.id || responseId;
        if (resp.status !== "completed") {
          const reason = sanitizeRealtimeError(
            resp.status_details?.error?.message || resp.status_details?.reason || resp.status || "missing status"
          );
          fail(new Error(`OpenAI Realtime speech ${resp.status || "incomplete"}: ${reason}`));
          return;
        }
        const pcm = Buffer.concat(pcmChunks);
        if (!pcm.length) {
          fail(new Error("OpenAI Realtime response completed without audio output."));
          return;
        }
        assertValidPcm16Audio(pcm, "OpenAI Realtime");
        const rawUsage = resp.usage || {};
        const usage = {
          input_tokens: rawUsage.input_tokens ?? 0,
          cached_input_tokens: rawUsage.input_token_details?.cached_tokens ?? 0,
          audio_input_tokens: rawUsage.input_token_details?.audio_tokens ?? 0,
          cached_audio_input_tokens: rawUsage.input_token_details?.cached_tokens_details?.audio_tokens ?? 0,
          output_tokens: rawUsage.output_tokens ?? 0,
          audio_output_tokens: rawUsage.output_token_details?.audio_tokens ?? 0
        };
        const bytes = responseFormat === "wav"
          ? encodePcm16ToWav(pcm, REALTIME_PCM_FORMAT.sampleRate, REALTIME_PCM_FORMAT.channels)
          : pcm;
        succeed({ bytes, usage, responseId });
      } else if (frame.type === "error") {
        const msg = sanitizeRealtimeError(frame.error?.message || frame.message || "Realtime API error");
        fail(new Error(`OpenAI Realtime error: ${msg}`));
      }
    });

    bind("error", (event) => {
      const msg = event?.message || event?.error?.message || "WebSocket connection failed";
      fail(new Error(`OpenAI Realtime WebSocket error: ${sanitizeRealtimeError(msg)}`));
    });

    bind("close", (event) => {
      const detail = event?.reason ? `: ${sanitizeRealtimeError(String(event.reason))}` : "";
      fail(new Error(`OpenAI Realtime connection closed before audio completed (code ${event?.code ?? "unknown"})${detail}.`));
    });
  });
}

async function synthesizeChatAudioSpeech(ctx, {
  model, voice, input, instructions, speed, responseFormat, timeoutMs
}) {
  const res = await apiRequest(ctx, "/chat/completions", {
    method: "POST",
    timeoutMs,
    body: {
      model,
      modalities: ["text", "audio"],
      audio: { voice, format: responseFormat === "pcm" ? "pcm16" : responseFormat },
      store: false,
      messages: [
        { role: "system", content: buildVerbatimSpeechInstructions(instructions, speed) },
        { role: "user", content: input }
      ]
    }
  });
  const data = await readJson(res);
  const choice = data.choices?.[0];
  if (!choice) throw new Error("OpenAI audio chat completion returned no choices.");
  if (choice.finish_reason !== "stop") {
    throw new Error(`OpenAI audio chat completion ended with finish_reason='${choice.finish_reason ?? "missing"}'.`);
  }
  const bytes = decodeStrictBase64Audio(choice.message?.audio?.data, "OpenAI audio chat completion");
  if (responseFormat === "pcm") {
    assertValidPcm16Audio(bytes, "OpenAI audio chat completion");
  } else if (responseFormat === "wav") {
    assertValidWavAudio(bytes, "OpenAI audio chat completion");
  }
  const rawUsage = data.usage || {};
  const usage = {
    input_tokens: rawUsage.prompt_tokens ?? rawUsage.input_tokens ?? 0,
    cached_input_tokens: rawUsage.prompt_tokens_details?.cached_tokens ?? 0,
    audio_input_tokens: rawUsage.prompt_tokens_details?.audio_tokens ?? 0,
    output_tokens: rawUsage.completion_tokens ?? rawUsage.output_tokens ?? 0,
    audio_output_tokens: rawUsage.completion_tokens_details?.audio_tokens ?? 0
  };
  return { bytes, usage, responseId: data.id || null };
}

export async function handleOpenAiAudioSpeech(params, extra) {
  return withOpenAI(extra, async (ctx) => {
    const nowMs = Number.isFinite(extra?.nowMs) ? extra.nowMs : Date.now();
    const overwrite = Boolean(params.overwrite);
    const text = params.input;
    if (typeof text !== "string" || !text.length || text.length > 4096) {
      return inputError(ctx, "Speech input must contain between 1 and 4096 characters.");
    }
    const output = resolveFilePath(params.cwd, params.output_path, "output_path");
    const rawExt = path.extname(output).slice(1).toLowerCase();
    const inferredExt = speechFormats.has(rawExt) ? rawExt : null;
    if (rawExt && !inferredExt && NON_AUDIO_EXTS.has(rawExt)) {
      return inputError(
        ctx,
        `Format mismatch: output_path '${params.output_path}' has extension '.${rawExt}'. Use an audio extension (wav, pcm, mp3, opus, aac, or flac).`
      );
    }
    if (inferredExt && params.response_format && inferredExt !== params.response_format) {
      return inputError(
        ctx,
        "Format mismatch: use a speech output extension matching response_format (mp3, opus, aac, flac, wav or pcm)."
      );
    }

    const explicitModel = typeof params.model === "string" && params.model.trim() ? params.model.trim() : null;
    const isExplicitLegacy = Boolean(explicitModel && /^(?:tts-1(?:-hd)?|gpt-4o-mini-tts)(?:-|$)/i.test(explicitModel));
    const responseFormat = params.response_format || inferredExt || (isExplicitLegacy ? "mp3" : "wav");
    if (!speechFormats.has(responseFormat)) {
      return inputError(ctx, "Format mismatch: use a speech output extension matching response_format (mp3, opus, aac, flac, wav or pcm).");
    }

    const hasWebSocket = typeof (extra?.createWebSocket ?? globalThis.WebSocket) === "function";
    let model = explicitModel;
    if (!model) {
      if (realtimeAudioFormats.has(responseFormat) && hasWebSocket) {
        model = "gpt-realtime-2.1-mini";
      } else if (chatAudioFormats.has(responseFormat)) {
        model = "gpt-audio-mini";
      } else {
        return inputError(
          ctx,
          `Format '${responseFormat}' is not supported by gpt-realtime-2.1-mini or gpt-audio-mini. Choose wav, pcm, mp3, opus, or flac.`
        );
      }
    }

    const lifecycle = getModelLifecycleInfo(model);
    if (isModelRetired(lifecycle, nowMs)) {
      return inputError(
        ctx,
        `Speech model '${model}' shut down on ${lifecycle.shutdown_date}. Migrate to ${lifecycle.replacement}.`,
        "Retired speech model."
      );
    }

    const isRealtime = /^gpt-realtime(?:-|$)/i.test(model);
    const isChatAudio = /^gpt-audio(?:-|$)/i.test(model);
    if (isRealtime && !realtimeAudioFormats.has(responseFormat)) {
      return inputError(
        ctx,
        `Model '${model}' supports wav and pcm output over the Realtime API (got '${responseFormat}'). Use wav/pcm or switch to model='gpt-audio-mini' for mp3/opus/flac.`
      );
    }
    if (isChatAudio && !chatAudioFormats.has(responseFormat)) {
      return inputError(
        ctx,
        `Model '${model}' supports wav, mp3, opus, flac, and pcm output (got '${responseFormat}').`
      );
    }

    const file = inferredExt ? output : `${output}.${responseFormat}`;
    const pinnedDir = await pinOutputDirectory(file);
    assertOutputPathReady(file, { overwrite });

    const voice = params.voice || "alloy";
    const timeoutMs = (params.timeout_sec ?? 180) * 1000;
    const warnings = [];
    const deprecationWarning = lifecycle
      ? `Model '${model}' is scheduled for shutdown on ${lifecycle.shutdown_date}. Migrate to ${lifecycle.replacement}.`
      : undefined;
    if (deprecationWarning) warnings.push(deprecationWarning);

    let bytes;
    let usage;
    let responseId = null;
    let endpointUsed;
    let entry;

    if (isRealtime) {
      endpointUsed = "realtime";
      if (typeof params.speed === "number" && params.speed !== 1) {
        warnings.push("Realtime speech approximates speed via session instructions rather than a numeric speed parameter.");
      }
      const synthesized = await synthesizeRealtimeSpeech(ctx, {
        model, voice, input: text, instructions: params.instructions, speed: params.speed,
        responseFormat, timeoutMs, createWebSocket: extra?.createWebSocket
      });
      bytes = synthesized.bytes;
      usage = synthesized.usage;
      responseId = synthesized.responseId;
      entry = { tool: "openai_audio_speech", model, ...usage };
    } else if (isChatAudio) {
      endpointUsed = "chat_audio";
      if (typeof params.speed === "number" && params.speed !== 1) {
        warnings.push("Chat audio speech approximates speed via system instructions rather than a numeric speed parameter.");
      }
      const synthesized = await synthesizeChatAudioSpeech(ctx, {
        model, voice, input: text, instructions: params.instructions, speed: params.speed,
        responseFormat, timeoutMs
      });
      bytes = synthesized.bytes;
      usage = synthesized.usage;
      responseId = synthesized.responseId;
      entry = { tool: "openai_audio_speech", model, ...usage };
    } else {
      endpointUsed = "audio_speech";
      const body = { model, voice, input: text, response_format: responseFormat };
      if (params.instructions) body.instructions = params.instructions;
      if (typeof params.speed === "number") body.speed = params.speed;
      const res = await apiRequest(ctx, "/audio/speech", { method: "POST", body, timeoutMs });
      entry = { tool: "openai_audio_speech", model, tts_characters: text.length };
      try {
        bytes = Buffer.from(await res.arrayBuffer());
      } catch (err) {
        const cost = await recordApiUsage({ ...entry, status: "failed" });
        return toolError(redactApiSecrets(err.message, ctx.apiKey), cost);
      }
    }

    try {
      await writeLocalFile(file, bytes, { overwrite, pinnedDir });
    } catch (err) {
      noteFileError(ctx.trace, err);
      const cost = await recordApiUsage({ ...entry, status: "failed" });
      return toolError(err.message, cost);
    }
    const cost = await recordApiUsage(entry);
    return toolResult({
      model, voice, response_format: responseFormat, output_path: file, bytes: bytes.length,
      endpoint_used: endpointUsed,
      ...(responseId ? { response_id: responseId } : {}),
      ...(usage ? { usage } : {}),
      ...(deprecationWarning ? { deprecation_warning: deprecationWarning } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...cost
    });
  });
}

export async function listOpenAIModels(params, extra) {
  return withOpenAI(extra, async (ctx) => {
    let cached = modelCache.get(ctx.baseUrl);
    const credential = createHash("sha256").update(ctx.apiKey).digest("hex");
    if (!cached || cached.expires <= Date.now() || cached.credential !== credential) {
      const data = await readJson(await apiRequest(ctx, "/models"));
      if (!Array.isArray(data.data)) return toolError("OpenAI models response is missing its model list.");
      const ids = data.data.map((m) => m.id).filter((id) => typeof id === "string").sort();
      cached = { ids, credential, expires: Date.now() + MODELS_TTL_MS };
      modelCache.set(ctx.baseUrl, cached);
    }
    const filter = (params?.filter || "").trim().toLowerCase();
    const models = cached.ids.filter((id) => id.toLowerCase().includes(filter));
    const model_details = models.map((id) => {
      const lifecycle = getModelLifecycleInfo(id);
      if (!lifecycle) return { id };
      return {
        id,
        shutdown_date: lifecycle.shutdown_date,
        replacement: lifecycle.replacement,
        deprecation_note: `Model shutdown date: ${lifecycle.shutdown_date}. Replacement: ${lifecycle.replacement}.`
      };
    });
    return toolResult({ count: models.length, models, model_details });
  });
}

export { listOpenAIModels as handleOpenAiListModels };
