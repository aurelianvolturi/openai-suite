import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import {
  getOpenAiApiKey,
  getOpenAiBaseUrl,
  missingApiKeyError,
  normalizeModel,
  redactApiSecrets,
  resolvePathFrom
} from "./config.mjs";
import { clipOutputText, emitProgress } from "./codex-runner.mjs";
import * as jobsStore from "./jobs-store.mjs";

const pricing = await import("./pricing.mjs").catch((err) => {
  if (err.code === "ERR_MODULE_NOT_FOUND" && err.url === new URL("./pricing.mjs", import.meta.url).href) {
    return {};
  }
  throw err;
});

const MAX_PREVIEW_BYTES = 512 * 1024;
const MODELS_TTL_MS = 5 * 60 * 1000;
const modelCache = new Map();
const shutdownDates = new Map([
  ["gpt-image-1.5", "2026-12-01"],
  ["tts-1", "2027-01-06"],
  ["tts-1-hd", "2027-01-06"],
  ["gpt-4o-mini-tts", "2027-01-06"],
  ["whisper-1", "2027-02-26"],
  ["gpt-4o-transcribe", "2027-02-26"],
  ["gpt-4o-transcribe-diarize", "2027-02-26"]
]);
const speechFormats = new Set(["mp3", "opus", "aac", "flac", "wav", "pcm"]);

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

function outputFilePath(cwd, outputPath) {
  const resolved = resolveFilePath(cwd, outputPath, "output_path");
  let stat;
  try {
    stat = fs.statSync(resolved, { throwIfNoEntry: false });
  } catch (err) {
    throw fileError("inspect output path", resolved, err);
  }
  if (stat?.isDirectory()) {
    throw new ApiInputError(`output_path '${resolved}' is a directory. Include an output filename.`,
      "output_path is a directory. Include an output filename.");
  }
  return resolved;
}

async function readLocalFile(file) {
  try {
    return await fsp.readFile(file);
  } catch (err) {
    throw fileError("read file", file, err);
  }
}

async function writeLocalFile(file, bytes) {
  const dir = path.dirname(file);
  try {
    await fsp.mkdir(dir, { recursive: true });
  } catch (err) {
    throw fileError("create output directory", dir, err);
  }
  try {
    await fsp.writeFile(file, bytes);
  } catch (err) {
    throw fileError("write output file", file, err);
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
    estimate = pricing.estimateTokenCostUsd?.(record);
  } catch {
    // The API operation and raw usage remain available if pricing is unavailable.
  }
  const cost = {
    estimated_usd: estimate?.estimated_usd ?? null,
    cache_savings_usd: estimate?.cache_savings_usd ?? null,
    priced: estimate?.priced ?? false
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

function responseResult(data, params, cost) {
  const structured = Boolean(params.output_schema_json || data.text?.format?.type === "json_schema");
  const { text, citations, refusal, reasoning_summary } = extractResponsesOutput(data, { structured });
  const status = data.status || "completed";
  const failed = failedStatuses.has(status);
  const maxChars = params.max_output_chars ?? 8000;
  const display = text || refusal || reasoning_summary || JSON.stringify(data, null, 2);
  const outFile = maxChars > 0 && display.length > maxChars
    ? jobsStore.saveOutputArtifact(data.id || `resp-${Date.now().toString(36)}`, display)
    : null;
  const clipped = clipOutputText(display, maxChars, outFile);
  const details = {
    response_id: data.id || null,
    model: data.model || params.model,
    service_tier: data.service_tier || null,
    status,
    usage: data.usage || null,
    ...cost,
    output_text: structured ? text : clipOutputText(text, maxChars, outFile),
    refusal,
    reasoning_summary,
    sources: citations,
    citations,
    output_file: outFile
  };
  if (failed) {
    const error = data.error || data.incomplete_details || { message: status };
    return toolError(`OpenAI Response ${data.id || "(unknown)"} ${status}: ${JSON.stringify(error)}`, {
      ...details, error, incomplete_details: data.incomplete_details ?? null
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
    const model = normalizeModel(params.model) || "gpt-6.2-astra";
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
    if (!data.id && !data.status && !data.output && typeof data.output_text !== "string") {
      return toolError("OpenAI returned a JSON object without response data.", { error: data.error || { message: "Missing response data" } });
    }
    const cost = await recordApiUsage({
      tool: "openai_responses",
      response_id: data.id,
      model: data.model || model,
      service_tier: data.service_tier || params.service_tier || "default",
      status: data.status || "completed"
    }, data.usage);
    return responseResult(data, { ...params, model }, cost);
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
    const result = responseResult(data, {});
    // Lifecycle callers can reuse tool calls and other non-text output items.
    result.structuredContent = { ...data, ...result.structuredContent };
    return result;
  });
}

export async function cancelOpenAIResponse({ response_id, timeout_sec }, extra) {
  return withOpenAI(extra, async (ctx) => {
    const res = await apiRequest(ctx, responseEndpoint(response_id) + "/cancel", {
      method: "POST", timeoutMs: (timeout_sec ?? 60) * 1000
    });
    const data = await readJson(res);
    return toolResult({ ...data, response_id: data.id || response_id });
  });
}

export async function compactOpenAIResponse({ model, input, previous_response_id, instructions, timeout_sec }, extra) {
  return withOpenAI(extra, async (ctx) => {
    const body = { model: normalizeModel(model) || "gpt-6.2-astra", input, previous_response_id, instructions };
    const res = await apiRequest(ctx, "/responses/compact", { method: "POST", body, timeoutMs: (timeout_sec ?? 300) * 1000 });
    const data = await readJson(res);
    const cost = await recordApiUsage({ tool: "openai_response_compact", model: data.model || body.model }, data.usage);
    return toolResult({ ...data, ...cost });
  });
}

async function saveGeneratedImageItems(items, paths, outputFormat, returnPreview, signal, metadata) {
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
      await writeLocalFile(dest, buf);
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

async function editForm(params, fields) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
  if (params.input_fidelity) form.append("input_fidelity", params.input_fidelity);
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
    const { outputFormat, paths: [outputFile] } = resolveImageFormatAndPaths(
      params.output_path, 1, params.output_format, params.cwd
    );
    const model = normalizeModel(params.model) || "gpt-image-2.6-sunburst";
    const fields = {
      model, prompt: params.prompt, n: outputFormat === "svg" ? 1 : (params.n ?? 1), output_format: outputFormat
    };
    for (const key of ["size", "quality", "background", "moderation"]) {
      if (params[key]) fields[key] = params[key];
    }
    if (typeof params.output_compression === "number" && ["jpeg", "webp"].includes(outputFormat)) {
      fields.output_compression = params.output_compression;
    }
    const edit = operation === "edit";
    const body = edit ? await editForm(params, fields) : fields;
    const endpoint = edit ? "/images/edits" : "/images/generations";
    const data = await readJson(await apiRequest(ctx, endpoint, { method: "POST", body, timeoutMs: 300000 }));
    const items = data.data;
    if (!Array.isArray(items) || !items.length) return toolError("OpenAI returned no images.");
    const metadata = { operation, model, prompt: params.prompt, quality: data.quality || params.quality, size: data.size || params.size };
    if (edit) metadata.source_image_path = resolvePathFrom(params.cwd, params.image_paths[0]);
    const { saved, previewBlocks, downloadErrors, previewOmittedReason } = await saveGeneratedImageItems(
      items, imagePaths(outputFile, items.length), outputFormat, params.return_preview, ctx.signal, metadata
    );
    const cost = await recordApiUsage({
      tool: `openai_image_${operation}`, model, status: saved.length ? "completed" : "failed",
      images_generated: items.length, image_quality: metadata.quality
    }, data.usage);
    const result = toolResult({
      view: "image_preview", ...metadata, output_format: outputFormat, saved_files: saved,
      images_generated: items.length, preview_omitted_reason: previewOmittedReason,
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
    const file = resolveFilePath(params.cwd, params.audio_path, "audio_path");
    const model = params.model || "gpt-transcribe";
    const responseFormat = params.response_format || "json";
    const form = new FormData();
    form.append("file", new Blob([await readLocalFile(file)], { type: mimeTypeForPath(file) }), path.basename(file));
    form.append("model", model);
    form.append("response_format", responseFormat);
    if (params.language) form.append("language", params.language);
    if (params.prompt) form.append("prompt", params.prompt);
    const res = await apiRequest(ctx, "/audio/transcriptions", { method: "POST", body: form, timeoutMs: 300000 });
    const json = ["json", "verbose_json", "diarized_json"].includes(responseFormat);
    const parsed = json ? await readJson(res) : null;
    const text = parsed ? parsed.text : await res.text();
    if (typeof text !== "string") return toolError("OpenAI transcription is missing its text field.");
    const cost = await recordApiUsage({
      tool: "openai_audio_transcribe", model, audio_seconds: parsed?.duration ?? parsed?.usage?.seconds
    }, parsed?.usage);
    return {
      content: [{ type: "text", text }],
      structuredContent: { ...(parsed || { model, file, text }), ...cost }
    };
  });
}

export async function handleOpenAiAudioSpeech(params, extra) {
  return withOpenAI(extra, async (ctx) => {
    const text = params.input;
    if (typeof text !== "string" || !text.length || text.length > 4096) {
      return inputError(ctx, "Speech input must contain between 1 and 4096 characters.");
    }
    const output = outputFilePath(params.cwd, params.output_path);
    const ext = path.extname(output).slice(1).toLowerCase();
    const responseFormat = params.response_format || ext || "mp3";
    if (!speechFormats.has(responseFormat) || (ext && ext !== responseFormat)) {
      return inputError(ctx, "Format mismatch: use a speech output extension matching response_format (mp3, opus, aac, flac, wav or pcm).");
    }
    const file = ext ? output : `${output}.${responseFormat}`;
    const model = params.model || "gpt-4o-mini-tts";
    const voice = params.voice || "alloy";
    const body = { model, voice, input: text, response_format: responseFormat };
    if (params.instructions) body.instructions = params.instructions;
    if (typeof params.speed === "number") body.speed = params.speed;
    const res = await apiRequest(ctx, "/audio/speech", { method: "POST", body, timeoutMs: 180000 });
    const entry = { tool: "openai_audio_speech", model, tts_characters: text.length };
    let bytes;
    try {
      bytes = Buffer.from(await res.arrayBuffer());
      await writeLocalFile(file, bytes);
    } catch (err) {
      noteFileError(ctx.trace, err);
      const cost = await recordApiUsage({ ...entry, status: "failed" });
      return toolError(err.message, cost);
    }
    const cost = await recordApiUsage(entry);
    return toolResult({ model, voice, response_format: responseFormat, output_path: file, bytes: bytes.length, ...cost });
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
      const shutdown_date = shutdownDates.get(id);
      if (!shutdown_date) return { id };
      return { id, shutdown_date, deprecation_note: `Model shutdown date: ${shutdown_date}.` };
    });
    return toolResult({ count: models.length, models, model_details });
  });
}

export { listOpenAIModels as handleOpenAiListModels };
