import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import {
  getOpenAiApiKey,
  getOpenAiBaseUrl,
  missingApiKeyError,
  normalizeModel,
  resolvePathFrom
} from "./config.mjs";
import { clipOutputText, emitProgress } from "./codex-runner.mjs";
import { appendUsageRecord, saveOutputArtifact } from "./jobs-store.mjs";

const FORMAT_BY_EXT = new Map([
  [".png", "png"],
  [".webp", "webp"],
  [".jpg", "jpeg"],
  [".jpeg", "jpeg"],
  [".gif", "gif"],
  [".svg", "svg"]
]);

export function parseRetryAfterMs(headerVal) {
  if (!headerVal) return null;
  const secs = Number(headerVal);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(30000, Math.round(secs * 1000));
  }
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs)) {
    return Math.min(30000, Math.max(0, dateMs - Date.now()));
  }
  return null;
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
    retryStatuses = [429, 500, 502, 503, 504],
    retryOnTimeout = true
  } = {}
) {
  const retrySet = new Set(retryStatuses);
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (init.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init.signal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : timeoutSignal;

    try {
      const res = await fetch(url, { ...init, signal });
      if (!retrySet.has(res.status) || attempt === maxAttempts) {
        return res;
      }
      const retryAfter = parseRetryAfterMs(res.headers.get("retry-after"));
      try {
        await res.body?.cancel();
      } catch {
        // ignore body cancel error
      }
      const delayMs =
        retryAfter ??
        Math.min(
          30000,
          1000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 300)
        );
      await sleepWithAbort(delayMs, init.signal);
    } catch (err) {
      if (init.signal?.aborted) {
        throw err;
      }
      const isTimeout = err?.name === "TimeoutError" || timeoutSignal.aborted;
      lastError = err;
      if ((isTimeout && !retryOnTimeout) || attempt === maxAttempts) {
        throw err;
      }
      const delayMs = Math.min(
        30000,
        1000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 300)
      );
      await sleepWithAbort(delayMs, init.signal);
    }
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
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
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

export function resolveImageFormatAndPaths(
  outputPath,
  count,
  explicitFormat,
  cwd
) {
  const resolved = resolvePathFrom(cwd, outputPath);
  const extFromPath = path.extname(resolved).toLowerCase();
  const inferredFormat = FORMAT_BY_EXT.get(extFromPath) || null;

  if (explicitFormat && inferredFormat && explicitFormat !== inferredFormat) {
    throw new Error(
      `Format mismatch: output_path '${outputPath}' has extension '${extFromPath}' (${inferredFormat}) but output_format='${explicitFormat}' was requested. Align the extension or omit output_format.`
    );
  }

  const outputFormat = explicitFormat || inferredFormat || "png";
  const expectedExt = `.${outputFormat === "jpeg" ? "jpg" : outputFormat}`;
  const baseWithExt = extFromPath ? resolved : `${resolved}${expectedExt}`;

  if (count <= 1) {
    return { outputFormat, paths: [baseWithExt] };
  }
  const dir = path.dirname(baseWithExt);
  const ext = path.extname(baseWithExt);
  const stem = path.basename(baseWithExt, ext);
  const paths = Array.from({ length: count }, (_, idx) =>
    path.join(dir, `${stem}-${idx + 1}${ext}`)
  );
  return { outputFormat, paths };
}

export function extractResponsesOutput(data) {
  const parts = [];
  const citations = [];
  const seenUrls = new Set();

  if (Array.isArray(data?.output)) {
    for (const item of data.output) {
      if (item.type === "message" && Array.isArray(item.content)) {
        for (const c of item.content) {
          if (
            (c.type === "output_text" || c.type === "text") &&
            typeof c.text === "string"
          ) {
            parts.push(c.text);
            if (Array.isArray(c.annotations)) {
              for (const ann of c.annotations) {
                if (ann.type === "url_citation" && ann.url && !seenUrls.has(ann.url)) {
                  seenUrls.add(ann.url);
                  citations.push({
                    title: ann.title || ann.url,
                    url: ann.url
                  });
                }
              }
            }
          }
        }
      } else if (
        item.type === "code_interpreter_call" &&
        Array.isArray(item.outputs)
      ) {
        for (const out of item.outputs) {
          if (out.type === "logs" && out.logs) {
            parts.push(`\`\`\`\n${String(out.logs).trim()}\n\`\`\``);
          }
        }
      }
    }
  }

  let text = parts.join("\n\n").trim();
  if (!text && typeof data?.output_text === "string" && data.output_text.trim()) {
    text = data.output_text.trim();
  }

  if (citations.length > 0) {
    const citationBlock = [
      "",
      "### Sources",
      ...citations.map((c) => `- [${c.title}](${c.url})`)
    ].join("\n");
    text = `${text}${citationBlock}`;
  }

  return { text, citations };
}

async function cancelOpenAiResponseBestEffort(baseUrl, apiKey, responseId) {
  if (!responseId) return;
  try {
    await fetch(`${baseUrl}/responses/${encodeURIComponent(responseId)}/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5000)
    });
  } catch {
    // best-effort cancel
  }
}

export async function handleOpenAiResponses(params, extra) {
  const apiKey = getOpenAiApiKey();
  if (!apiKey) return missingApiKeyError();

  const signal = extra?.signal;
  const model = normalizeModel(params.model) || "gpt-6.2-astra";
  const cwd = params.cwd ? path.resolve(params.cwd) : process.cwd();
  let inputPayload = params.input;

  const hasImages =
    Array.isArray(params.image_paths) && params.image_paths.length > 0;
  const hasFiles =
    Array.isArray(params.file_paths) && params.file_paths.length > 0;

  if (hasImages || hasFiles) {
    const content = [{ type: "input_text", text: params.input }];
    if (hasImages) {
      for (const imgPath of params.image_paths) {
        const resolved = resolvePathFrom(cwd, imgPath);
        if (!fs.existsSync(resolved)) {
          return {
            isError: true,
            content: [{ type: "text", text: `Image file not found: ${resolved}` }]
          };
        }
        const buf = await fsp.readFile(resolved);
        const mime = mimeTypeForPath(resolved);
        content.push({
          type: "input_image",
          image_url: `data:${mime};base64,${buf.toString("base64")}`
        });
      }
    }
    if (hasFiles) {
      for (const filePath of params.file_paths) {
        const resolved = resolvePathFrom(cwd, filePath);
        if (!fs.existsSync(resolved)) {
          return {
            isError: true,
            content: [{ type: "text", text: `Input file not found: ${resolved}` }]
          };
        }
        const buf = await fsp.readFile(resolved);
        const mime = mimeTypeForPath(resolved);
        content.push({
          type: "input_file",
          filename: path.basename(resolved),
          file_data: `data:${mime};base64,${buf.toString("base64")}`
        });
      }
    }
    inputPayload = [{ role: "user", content }];
  }

  const tools = [];
  if (params.web_search) tools.push({ type: "web_search" });
  if (params.code_interpreter) {
    tools.push({ type: "code_interpreter", container: { type: "auto" } });
  }

  const useAsyncBg =
    params.async_background ??
    (params.reasoning_effort === "xhigh" || params.reasoning_effort === "max");

  const body = {
    model,
    input: inputPayload
  };
  if (params.instructions) body.instructions = params.instructions;
  if (params.reasoning_effort) {
    body.reasoning = { effort: params.reasoning_effort };
  }
  if (params.service_tier) body.service_tier = params.service_tier;
  if (tools.length > 0) body.tools = tools;
  if (params.previous_response_id) {
    body.previous_response_id = params.previous_response_id;
  }
  if (params.max_output_tokens) {
    body.max_output_tokens = params.max_output_tokens;
  }
  if (params.truncation) {
    body.truncation = params.truncation;
  }
  if (typeof params.store === "boolean") {
    body.store = params.store;
  }
  if (useAsyncBg) {
    body.background = true;
    body.store = true;
  }
  if (params.output_schema_json) {
    let parsedSchema;
    try {
      parsedSchema = JSON.parse(params.output_schema_json);
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Invalid output_schema_json: ${err.message}`
          }
        ]
      };
    }
    body.text = {
      format: {
        type: "json_schema",
        name: "structured_response",
        strict: true,
        schema: parsedSchema
      }
    };
  }

  const baseUrl = getOpenAiBaseUrl();
  let res;
  try {
    res = await fetchWithRetry(
      `${baseUrl}/responses`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify(body),
        signal
      },
      {
        timeoutMs: useAsyncBg ? 60000 : 300000,
        maxAttempts: 3,
        retryStatuses: [429, 500, 502, 503, 504],
        retryOnTimeout: useAsyncBg
      }
    );
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: signal?.aborted
            ? "OpenAI Responses API request cancelled."
            : `OpenAI Responses API network error: ${err?.message || err}`
        }
      ]
    };
  }

  let data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `OpenAI Responses API error (HTTP ${res.status}): ${JSON.stringify(data, null, 2)}`
        }
      ]
    };
  }

  // Poll when OpenAI background mode is active
  if (
    useAsyncBg &&
    data.id &&
    (data.status === "queued" || data.status === "in_progress")
  ) {
    const responseId = data.id;
    const maxPollMs = (params.timeout_sec ?? 900) * 1000;
    const deadline = Date.now() + maxPollMs;
    let pollStep = 0;

    while (
      (data.status === "queued" || data.status === "in_progress") &&
      Date.now() < deadline
    ) {
      pollStep += 1;
      await emitProgress(
        extra,
        pollStep,
        `OpenAI Response ${responseId.slice(0, 12)} status: ${data.status}...`
      );
      try {
        await sleepWithAbort(Math.min(5000, 1500 + pollStep * 500), signal);
      } catch {
        await cancelOpenAiResponseBestEffort(baseUrl, apiKey, responseId);
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `OpenAI Response ${responseId} cancelled.`
            }
          ]
        };
      }

      try {
        const pollRes = await fetchWithRetry(
          `${baseUrl}/responses/${encodeURIComponent(responseId)}`,
          {
            headers: { Authorization: `Bearer ${apiKey}` },
            signal
          },
          { timeoutMs: 30000, maxAttempts: 3 }
        );
        if (!pollRes.ok) {
          const errData = await pollRes.json().catch(() => ({}));
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Error polling OpenAI Response ${responseId} (HTTP ${pollRes.status}): ${JSON.stringify(errData)}`
              }
            ]
          };
        }
        data = await pollRes.json().catch(() => ({}));
      } catch (err) {
        if (signal?.aborted) {
          await cancelOpenAiResponseBestEffort(baseUrl, apiKey, responseId);
          return {
            isError: true,
            content: [
              { type: "text", text: `OpenAI Response ${responseId} cancelled.` }
            ]
          };
        }
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Network error polling OpenAI Response ${responseId}: ${err?.message || err}`
            }
          ]
        };
      }
    }

    if (data.status === "queued" || data.status === "in_progress") {
      await cancelOpenAiResponseBestEffort(baseUrl, apiKey, responseId);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `OpenAI Response ${responseId} timed out while ${data.status}.`
          }
        ]
      };
    }

    if (data.status === "failed" || data.status === "cancelled") {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `OpenAI Response ${responseId} ${data.status}: ${JSON.stringify(data.error || data, null, 2)}`
          }
        ]
      };
    }
  }

  const { text: extractedText, citations } = extractResponsesOutput(data);
  const text = extractedText || JSON.stringify(data, null, 2);
  const maxChars = params.max_output_chars ?? 8000;
  const outFile =
    maxChars > 0 && text.length > maxChars
      ? saveOutputArtifact(data.id || `resp-${Date.now().toString(36)}`, text)
      : null;

  await appendUsageRecord({
    tool: "openai_responses",
    pool: "openai_platform_api",
    model: data.model || model,
    service_tier: data.service_tier || params.service_tier || "default",
    status: data.status || "completed",
    input_tokens: data.usage?.input_tokens || 0,
    cached_input_tokens: data.usage?.input_tokens_details?.cached_tokens || 0,
    output_tokens: data.usage?.output_tokens || 0,
    reasoning_output_tokens:
      data.usage?.output_tokens_details?.reasoning_tokens || 0
  });

  const header = [
    `Response ID: ${data.id || "unknown"}`,
    `Model: ${data.model || model}`,
    data.service_tier ? `Service Tier: ${data.service_tier}` : null,
    data.usage
      ? `Tokens: input=${data.usage.input_tokens ?? "?"} (cached=${data.usage.input_tokens_details?.cached_tokens ?? 0}), output=${data.usage.output_tokens ?? "?"} (reasoning=${data.usage.output_tokens_details?.reasoning_tokens ?? 0})`
      : null,
    "",
    "--- Output ---",
    clipOutputText(text, maxChars, outFile)
  ]
    .filter((x) => x !== null)
    .join("\n");

  return {
    content: [{ type: "text", text: header }],
    structuredContent: {
      response_id: data.id || null,
      model: data.model || model,
      service_tier: data.service_tier || null,
      status: data.status || "completed",
      usage: data.usage || null,
      citations,
      output_file: outFile
    }
  };
}

async function saveGeneratedImageItems({
  items,
  paths,
  outputFormat,
  returnPreview,
  signal
}) {
  const saved = [];
  const previewBlocks = [];
  const downloadErrors = [];

  for (let i = 0; i < items.length; i++) {
    const dest = paths[i];
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    let buf;
    try {
      if (items[i].b64_json) {
        buf = Buffer.from(items[i].b64_json, "base64");
      } else if (items[i].url) {
        const imgRes = await fetchWithRetry(
          items[i].url,
          { signal },
          { timeoutMs: 120000, maxAttempts: 3 }
        );
        if (!imgRes.ok) {
          downloadErrors.push(
            `Image #${i + 1} download failed: HTTP ${imgRes.status}`
          );
          continue;
        }
        buf = Buffer.from(await imgRes.arrayBuffer());
      } else {
        downloadErrors.push(`Image #${i + 1} had neither b64_json nor url.`);
        continue;
      }
      await fsp.writeFile(dest, buf);
      saved.push({ path: dest, bytes: buf.length, format: outputFormat });

      if (
        returnPreview &&
        outputFormat !== "svg" &&
        buf.length <= 4 * 1024 * 1024 &&
        previewBlocks.length < 2
      ) {
        previewBlocks.push({
          type: "image",
          data: buf.toString("base64"),
          mimeType: mimeTypeForPath(dest)
        });
      }
    } catch (err) {
      downloadErrors.push(
        `Image #${i + 1} save/download error: ${err?.message || err}`
      );
    }
  }

  return { saved, previewBlocks, downloadErrors };
}

export async function handleOpenAiImageGenerate(params, extra) {
  const apiKey = getOpenAiApiKey();
  if (!apiKey) return missingApiKeyError();

  const signal = extra?.signal;
  const model = normalizeModel(params.model) || "gpt-image-2.6-sunburst";
  const cwd = params.cwd ? path.resolve(params.cwd) : process.cwd();

  let outputFormat;
  let previewPaths;
  try {
    const pre = resolveImageFormatAndPaths(
      params.output_path,
      params.n ?? 1,
      params.output_format,
      cwd
    );
    outputFormat = pre.outputFormat;
    previewPaths = pre.paths;
  } catch (err) {
    return {
      isError: true,
      content: [{ type: "text", text: err.message }]
    };
  }

  const n = outputFormat === "svg" ? 1 : (params.n ?? 1);
  const body = {
    model,
    prompt: params.prompt,
    n,
    output_format: outputFormat
  };
  if (params.size) body.size = params.size;
  if (params.quality) body.quality = params.quality;
  if (params.background) body.background = params.background;
  if (params.moderation) body.moderation = params.moderation;
  if (
    typeof params.output_compression === "number" &&
    (outputFormat === "jpeg" || outputFormat === "webp")
  ) {
    body.output_compression = params.output_compression;
  }

  let res;
  try {
    res = await fetchWithRetry(
      `${getOpenAiBaseUrl()}/images/generations`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify(body),
        signal
      },
      // Paid non-idempotent endpoint: only retry 429/503, never timeout/500
      {
        timeoutMs: 300000,
        maxAttempts: 3,
        retryStatuses: [429, 503],
        retryOnTimeout: false
      }
    );
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: signal?.aborted
            ? "OpenAI Images API request cancelled."
            : `OpenAI Images API network error: ${err?.message || err}`
        }
      ]
    };
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `OpenAI Images API error (HTTP ${res.status}): ${JSON.stringify(data, null, 2)}`
        }
      ]
    };
  }

  const items = Array.isArray(data.data) ? data.data : [];
  if (items.length === 0) {
    return {
      isError: true,
      content: [
        { type: "text", text: `No images returned: ${JSON.stringify(data)}` }
      ]
    };
  }

  const { paths } =
    items.length === previewPaths.length
      ? { paths: previewPaths }
      : resolveImageFormatAndPaths(
          params.output_path,
          items.length,
          outputFormat,
          cwd
        );

  const { saved, previewBlocks, downloadErrors } =
    await saveGeneratedImageItems({
      items,
      paths,
      outputFormat,
      returnPreview: Boolean(params.return_preview),
      signal
    });

  await appendUsageRecord({
    tool: "openai_image_generate",
    pool: "openai_platform_api",
    model,
    service_tier: "api",
    status: saved.length > 0 ? "completed" : "failed",
    input_tokens: data.usage?.input_tokens || 0,
    output_tokens: data.usage?.output_tokens || 0,
    images_generated: saved.length
  });

  const payload = {
    view: "image_preview",
    operation: "generate",
    model,
    prompt: params.prompt,
    output_format: outputFormat,
    saved_files: saved,
    download_errors: downloadErrors.length ? downloadErrors : undefined,
    usage: data.usage ?? null
  };

  return {
    isError: saved.length === 0,
    content: [
      { type: "text", text: JSON.stringify(payload, null, 2) },
      ...previewBlocks
    ],
    structuredContent: payload
  };
}

export async function handleOpenAiImageEdit(params, extra) {
  const apiKey = getOpenAiApiKey();
  if (!apiKey) return missingApiKeyError();

  const signal = extra?.signal;
  const model = normalizeModel(params.model) || "gpt-image-2.6-sunburst";
  const cwd = params.cwd ? path.resolve(params.cwd) : process.cwd();

  let outputFormat;
  try {
    const pre = resolveImageFormatAndPaths(
      params.output_path,
      params.n ?? 1,
      params.output_format,
      cwd
    );
    outputFormat = pre.outputFormat;
  } catch (err) {
    return {
      isError: true,
      content: [{ type: "text", text: err.message }]
    };
  }

  const n = outputFormat === "svg" ? 1 : (params.n ?? 1);
  const form = new FormData();
  form.append("model", model);
  form.append("prompt", params.prompt);
  form.append("n", String(n));
  form.append("output_format", outputFormat);
  if (params.size) form.append("size", params.size);
  if (params.quality) form.append("quality", params.quality);
  if (params.background) form.append("background", params.background);
  if (params.moderation) form.append("moderation", params.moderation);
  if (params.input_fidelity) {
    form.append("input_fidelity", params.input_fidelity);
  }
  if (
    typeof params.output_compression === "number" &&
    (outputFormat === "jpeg" || outputFormat === "webp")
  ) {
    form.append("output_compression", String(params.output_compression));
  }

  const imageField = params.image_paths.length > 1 ? "image[]" : "image";
  for (const p of params.image_paths) {
    const resolved = resolvePathFrom(cwd, p);
    if (!fs.existsSync(resolved)) {
      return {
        isError: true,
        content: [{ type: "text", text: `Input image not found: ${resolved}` }]
      };
    }
    const buf = await fsp.readFile(resolved);
    form.append(
      imageField,
      new Blob([buf], { type: mimeTypeForPath(resolved) }),
      path.basename(resolved)
    );
  }

  if (params.mask_path) {
    const resolvedMask = resolvePathFrom(cwd, params.mask_path);
    if (!fs.existsSync(resolvedMask)) {
      return {
        isError: true,
        content: [
          { type: "text", text: `Mask image not found: ${resolvedMask}` }
        ]
      };
    }
    const maskBuf = await fsp.readFile(resolvedMask);
    form.append(
      "mask",
      new Blob([maskBuf], { type: "image/png" }),
      path.basename(resolvedMask)
    );
  }

  let res;
  try {
    res = await fetchWithRetry(
      `${getOpenAiBaseUrl()}/images/edits`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        signal
      },
      {
        timeoutMs: 300000,
        maxAttempts: 3,
        retryStatuses: [429, 503],
        retryOnTimeout: false
      }
    );
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: signal?.aborted
            ? "OpenAI Image Edit API request cancelled."
            : `OpenAI Image Edit API network error: ${err?.message || err}`
        }
      ]
    };
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `OpenAI Image Edit API error (HTTP ${res.status}): ${JSON.stringify(data, null, 2)}`
        }
      ]
    };
  }

  const items = Array.isArray(data.data) ? data.data : [];
  if (items.length === 0) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `No edited images returned: ${JSON.stringify(data)}`
        }
      ]
    };
  }

  const { paths } = resolveImageFormatAndPaths(
    params.output_path,
    items.length,
    outputFormat,
    cwd
  );

  const { saved, previewBlocks, downloadErrors } =
    await saveGeneratedImageItems({
      items,
      paths,
      outputFormat,
      returnPreview: Boolean(params.return_preview),
      signal
    });

  await appendUsageRecord({
    tool: "openai_image_edit",
    pool: "openai_platform_api",
    model,
    service_tier: "api",
    status: saved.length > 0 ? "completed" : "failed",
    input_tokens: data.usage?.input_tokens || 0,
    output_tokens: data.usage?.output_tokens || 0,
    images_generated: saved.length
  });

  const payload = {
    view: "image_preview",
    operation: "edit",
    model,
    prompt: params.prompt,
    output_format: outputFormat,
    saved_files: saved,
    download_errors: downloadErrors.length ? downloadErrors : undefined,
    usage: data.usage ?? null
  };

  return {
    isError: saved.length === 0,
    content: [
      { type: "text", text: JSON.stringify(payload, null, 2) },
      ...previewBlocks
    ],
    structuredContent: payload
  };
}

export async function handleOpenAiAudioTranscribe(params, extra) {
  const apiKey = getOpenAiApiKey();
  if (!apiKey) return missingApiKeyError();

  const signal = extra?.signal;
  const cwd = params.cwd ? path.resolve(params.cwd) : process.cwd();
  const resolved = resolvePathFrom(cwd, params.audio_path);
  if (!fs.existsSync(resolved)) {
    return {
      isError: true,
      content: [{ type: "text", text: `Audio file not found: ${resolved}` }]
    };
  }

  const model = params.model || "gpt-4o-transcribe";
  const responseFormat = params.response_format || "json";
  const buf = await fsp.readFile(resolved);
  const form = new FormData();
  form.append(
    "file",
    new Blob([buf], { type: mimeTypeForPath(resolved) }),
    path.basename(resolved)
  );
  form.append("model", model);
  form.append("response_format", responseFormat);
  if (params.language) form.append("language", params.language);
  if (params.prompt) form.append("prompt", params.prompt);

  let res;
  try {
    res = await fetchWithRetry(
      `${getOpenAiBaseUrl()}/audio/transcriptions`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        signal
      },
      { timeoutMs: 300000, maxAttempts: 3, retryStatuses: [429, 503] }
    );
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: signal?.aborted
            ? "Audio transcription cancelled."
            : `OpenAI Audio Transcription error: ${err?.message || err}`
        }
      ]
    };
  }

  const rawText = await res.text();
  if (!res.ok) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `OpenAI Audio API error (HTTP ${res.status}): ${rawText}`
        }
      ]
    };
  }

  let text = rawText;
  let parsed = null;
  if (responseFormat === "json" || responseFormat === "verbose_json") {
    try {
      parsed = JSON.parse(rawText);
      if (typeof parsed.text === "string") text = parsed.text;
    } catch {
      // keep raw
    }
  }

  await appendUsageRecord({
    tool: "openai_audio_transcribe",
    pool: "openai_platform_api",
    model,
    service_tier: "api",
    status: "completed"
  });

  return {
    content: [{ type: "text", text }],
    structuredContent: parsed || { model, file: resolved, text }
  };
}

export async function handleOpenAiAudioSpeech(params, extra) {
  const apiKey = getOpenAiApiKey();
  if (!apiKey) return missingApiKeyError();

  const signal = extra?.signal;
  const cwd = params.cwd ? path.resolve(params.cwd) : process.cwd();
  const model = params.model || "gpt-4o-mini-tts";
  const voice = params.voice || "alloy";
  const responseFormat = params.response_format || "mp3";
  const resolvedOut = resolvePathFrom(cwd, params.output_path);

  const body = {
    model,
    voice,
    input: params.input,
    response_format: responseFormat
  };
  if (params.instructions) body.instructions = params.instructions;
  if (typeof params.speed === "number") body.speed = params.speed;

  let res;
  try {
    res = await fetchWithRetry(
      `${getOpenAiBaseUrl()}/audio/speech`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify(body),
        signal
      },
      {
        timeoutMs: 180000,
        maxAttempts: 3,
        retryStatuses: [429, 503],
        retryOnTimeout: false
      }
    );
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: signal?.aborted
            ? "Audio speech generation cancelled."
            : `OpenAI TTS API error: ${err?.message || err}`
        }
      ]
    };
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `OpenAI TTS API error (HTTP ${res.status}): ${errText}`
        }
      ]
    };
  }

  const audioBuf = Buffer.from(await res.arrayBuffer());
  await fsp.mkdir(path.dirname(resolvedOut), { recursive: true });
  await fsp.writeFile(resolvedOut, audioBuf);

  await appendUsageRecord({
    tool: "openai_audio_speech",
    pool: "openai_platform_api",
    model,
    service_tier: "api",
    status: "completed"
  });

  const payload = {
    model,
    voice,
    response_format: responseFormat,
    output_path: resolvedOut,
    bytes: audioBuf.length
  };
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload
  };
}

export async function handleOpenAiListModels(params, extra) {
  const apiKey = getOpenAiApiKey();
  if (!apiKey) return missingApiKeyError();

  let res;
  try {
    res = await fetchWithRetry(
      `${getOpenAiBaseUrl()}/models`,
      {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: extra?.signal
      },
      { timeoutMs: 60000, maxAttempts: 3 }
    );
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `OpenAI Models API network error: ${err?.message || err}`
        }
      ]
    };
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `OpenAI Models API error (HTTP ${res.status}): ${JSON.stringify(data, null, 2)}`
        }
      ]
    };
  }

  const q = (params?.filter || "").trim().toLowerCase();
  const ids = (Array.isArray(data.data) ? data.data : [])
    .map((m) => m.id)
    .filter((id) => !q || String(id).toLowerCase().includes(q))
    .sort();

  const payload = { count: ids.length, models: ids };
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload
  };
}
