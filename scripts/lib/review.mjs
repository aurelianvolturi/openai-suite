import {
  accumulateUsage,
  clipOutputText,
  formatUsageLine
} from "./codex-runner.mjs";
import { redactApiSecrets } from "./config.mjs";
import { saveOutputArtifact } from "./jobs-store.mjs";

const VERDICT_RANK = { APPROVE: 0, NEEDS_CHANGES: 1, BLOCK: 2 };
const SEVERITY_RANK = new Map([["P0", 0], ["P1", 1], ["P2", 2]]);

export function buildReviewPrompt({
  mode,
  cwd,
  scopeDesc,
  focus,
  riskSignals,
  skippedSensitiveFiles,
  context,
  structured
}) {
  const riskLine =
    riskSignals && riskSignals.length > 0
      ? `Detected Risk Signals: ${riskSignals.join(", ")}.`
      : "";
  const sensitiveLine =
    skippedSensitiveFiles && skippedSensitiveFiles.length > 0
      ? `${skippedSensitiveFiles.length} sensitive or unsafe file(s) were omitted from the review context.`
      : "";
  const formatInstruction = structured
    ? "Return JSON strictly matching the attached output schema (verdict: APPROVE | NEEDS_CHANGES | BLOCK; severity: P0 | P1 | P2; 1-based integer line)."
    : "Return a concise structured review with verdict, prioritized findings (P0/P1/P2) with file paths and line numbers, and concrete fixes.";

  if (mode === "adversarial") {
    return [
      "Perform a skeptical, READ-ONLY adversarial code review.",
      `Repo: ${cwd} | Scope: ${scopeDesc}.`,
      riskLine,
      sensitiveLine,
      "Do NOT edit files. Rely on the pre-collected review context below.",
      "Pressure-test: (1) correctness, edge cases, race conditions; (2) security, auth, injection, secrets; (3) data loss & rollback hazards; (4) simpler/safer design alternatives.",
      focus ? `Focus: ${focus}` : "",
      formatInstruction,
      "\n--- GIT REVIEW CONTEXT ---\n",
      context
    ]
      .filter(Boolean)
      .join("\n");
  }

  if (mode === "design") {
    return [
      "Perform a READ-ONLY architecture & duplication review.",
      `Repo: ${cwd} | Scope: ${scopeDesc}.`,
      riskLine,
      sensitiveLine,
      "Do NOT edit files. Rely on the pre-collected review context below.",
      "Identify duplicated logic, dead/unused code, over-engineering, and module boundary violations. Each finding should point to code deletion or reuse of existing helpers.",
      focus ? `Focus: ${focus}` : "",
      formatInstruction,
      "\n--- GIT REVIEW CONTEXT ---\n",
      context
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    "Perform a thorough READ-ONLY code review for bugs, regressions, security issues, and missing edge cases.",
    `Repo: ${cwd} | Scope: ${scopeDesc}.`,
    riskLine,
    sensitiveLine,
    "Do NOT edit files. Rely on the pre-collected review context below.",
    focus ? `Focus: ${focus}` : "",
    formatInstruction,
    "\n--- GIT REVIEW CONTEXT ---\n",
    context
  ]
    .filter(Boolean)
    .join("\n");
}

function isFinding(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseStructuredReview(rawText) {
  if (!rawText || typeof rawText !== "string") return null;
  let candidate = rawText.trim();
  const fenceMatch = candidate.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    candidate = fenceMatch[1].trim();
  }
  try {
    const parsed = JSON.parse(candidate);
    if (
      !parsed ||
      typeof parsed.verdict !== "string" ||
      !Object.hasOwn(VERDICT_RANK, parsed.verdict)
    ) {
      return null;
    }
    return {
      verdict: parsed.verdict,
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
      findings: Array.isArray(parsed.findings) ? parsed.findings.filter(isFinding) : [],
      next_steps: Array.isArray(parsed.next_steps)
        ? parsed.next_steps.filter((step) => typeof step === "string")
        : []
    };
  } catch {
    return null;
  }
}

export function formatStructuredReview(rawText) {
  const parsed = parseStructuredReview(rawText);
  if (!parsed) return rawText || "";
  const lines = [`## ${parsed.verdict}`, ""];
  if (parsed.summary) lines.push(parsed.summary, "");
  lines.push(...formatReviewDetails(parsed.findings, parsed.next_steps));
  return lines.join("\n");
}

function formatReviewDetails(findings, nextSteps, showPass = false) {
  const lines = [];
  if (findings.length === 0) {
    lines.push("No findings.");
  } else {
    for (const f of findings) {
      const line = findingLine(f.line);
      const loc = typeof f.file === "string" && f.file
        ? `${f.file}${line ? `:${line}` : ""}`
        : "?";
      const pass = showPass && f.pass ? ` [${f.pass}]` : "";
      const severity = SEVERITY_RANK.has(f.severity) ? f.severity : "P2";
      const title = typeof f.title === "string" ? f.title : "";
      const detail = typeof f.detail === "string" ? f.detail : "";
      lines.push(
        `- **${severity}**${pass} \`${loc}\` — **${title}**: ${detail}`
      );
      if (typeof f.fix === "string" && f.fix) lines.push(`  - Fix: ${f.fix}`);
    }
  }
  if (nextSteps.length > 0) {
    lines.push("", "**Next steps:**");
    for (const step of nextSteps) {
      lines.push(`- ${step}`);
    }
  }
  return lines;
}

function findingLine(value) {
  const line = typeof value === "string" ? Number(value) : value;
  return Number.isInteger(line) && line > 0 ? line : 0;
}

function normalizeFileKey(filePath) {
  if (typeof filePath !== "string") return "";
  const normalized = process.platform === "win32"
    ? filePath.replace(/\\/g, "/").toLowerCase()
    : filePath;
  return normalized.replace(/^\.\//, "");
}

function normalizeTitle(title) {
  if (typeof title !== "string") return "";
  return title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function titlesOverlap(a, b) {
  const ta = new Set(a.split(" "));
  const tb = new Set(b.split(" "));
  let shared = 0;
  for (const w of ta) {
    if (tb.has(w)) shared += 1;
  }
  const unionSize = ta.size + tb.size - shared;
  return shared >= 3 && shared / unionSize >= 0.6;
}

export function deduplicateFindings(findings) {
  const merged = [];
  for (const f of findings) {
    if (!isFinding(f)) continue;
    const fFile = normalizeFileKey(f.file);
    const fLine = findingLine(f.line);
    const fTitle = normalizeTitle(f.title);
    const match = merged.findIndex((m) => {
      if (!fFile || !fTitle || normalizeFileKey(m.file) !== fFile) return false;
      const mLine = findingLine(m.line);
      const mTitle = normalizeTitle(m.title);
      if (fLine === 0 || mLine === 0) {
        return fLine === mLine && fTitle === mTitle;
      }
      return Math.abs(mLine - fLine) <= 3 &&
        (fTitle === mTitle || titlesOverlap(fTitle, mTitle));
    });
    if (match === -1) {
      merged.push({ ...f, passes: [f.pass].filter(Boolean) });
      continue;
    }
    const existing = merged[match];
    const passes = existing.passes;
    if (f.pass && !passes.includes(f.pass)) passes.push(f.pass);
    // Keep a finding and its originating thread together.
    if ((SEVERITY_RANK.get(f.severity) ?? 9) < (SEVERITY_RANK.get(existing.severity) ?? 9)) {
      merged[match] = { ...f, passes };
    }
  }

  return merged
    .map((m) => ({
      ...m,
      pass: m.passes.join("+")
    }))
    .sort(
      (a, b) =>
        (SEVERITY_RANK.get(a.severity) ?? 9) - (SEVERITY_RANK.get(b.severity) ?? 9)
    );
}

function sanitizeReviewDiagnostic(text) {
  let clean = typeof text === "string" ? text : String(text ?? "");
  for (const key of ["OPENAI_API_KEY", "OPENAI_SUITE_API_KEY", "CODEX_API_KEY"]) {
    clean = redactApiSecrets(clean, process.env[key]);
  }
  clean = clean
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, "[REDACTED]")
    .replace(/\b(?:gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g, "[REDACTED]")
    .trim();
  return clean.length > 1000 ? `${clean.slice(0, 999)}…` : clean;
}

function readReviewPass(job, structured) {
  if (job.status !== "completed") {
    const errors = Array.isArray(job.errors) ? job.errors.join(" | ") : job.errors;
    const rawDetail = errors || job.stderr_tail || `Pass ended with status ${job.status}.`;
    return {
      error: sanitizeReviewDiagnostic(rawDetail) || `Pass ended with status ${job.status}.`
    };
  }
  if (structured) {
    const review = parseStructuredReview(job.final_message);
    return review ? { review } : { error: "Invalid structured review output." };
  }
  const output = typeof job.final_message === "string" && job.final_message.trim();
  return output ? { output } : { error: "No review output." };
}

export function mergeTwoPassReviews({
  j1 = { status: "failed" },
  j2 = { status: "failed" },
  pass1Label = "bugs",
  pass2Label = "design",
  cwd,
  effort,
  serviceTier,
  riskSignals = [],
  skippedSensitiveFiles = [],
  structured = true,
  maxOutputChars = 10000
}) {
  const passes = [
    { label: pass1Label, job: j1 },
    { label: pass2Label, job: j2 }
  ].map(({ label, job }, index) => ({
    label,
    job,
    heading: `Pass ${index + 1} (${label})`,
    ...readReviewPass(job, structured)
  }));
  const failed = passes.filter(({ error }) => error);
  const successful = passes.filter(({ error }) => !error);
  const partial = failed.length > 0;
  const isError = successful.length === 0;
  const warnings = failed.map(({ heading, error }) => `${heading} FAILED: ${error}`);
  const combinedUsage = accumulateUsage(j1.usage, j2.usage);
  const totalRetries = (j1.retries_429 || 0) + (j2.retries_429 || 0);

  const headerLines = [
    `Status: Pass1=${j1.status}, Pass2=${j2.status}`,
    ...passes.map(({ heading, job }) =>
      `${heading}: Job=${job.job_id || "?"} | Thread=${job.thread_id || "?"} | Model=${job.model || "?"}`
    ),
    `Effort: ${effort} | Service Tier: ${serviceTier} | Working Dir: ${cwd}`,
    riskSignals.length ? `Risk Signals: ${riskSignals.join(", ")}` : null,
    skippedSensitiveFiles.length
      ? `Sensitive Files Skipped: ${skippedSensitiveFiles.join(", ")}`
      : null,
    totalRetries > 0 ? `429 Retries (total): ${totalRetries}` : null,
    combinedUsage ? `Combined ${formatUsageLine(combinedUsage)}` : null,
    j1.usage ? `  Pass 1 ${formatUsageLine(j1.usage)}` : null,
    j2.usage ? `  Pass 2 ${formatUsageLine(j2.usage)}` : null
  ].filter(Boolean);

  let verdict = "APPROVE";
  for (const { review } of successful) {
    if (review && VERDICT_RANK[review.verdict] > VERDICT_RANK[verdict]) {
      verdict = review.verdict;
    }
  }
  if (isError) verdict = "BLOCK";
  else if (partial && verdict === "APPROVE") verdict = "NEEDS_CHANGES";

  const findings = deduplicateFindings(
    successful.flatMap(({ label, job, review }) =>
      (review?.findings ?? []).map((finding) => ({
        ...finding,
        pass: label,
        thread_id: job.thread_id ?? null
      }))
    )
  );
  const nextSteps = [...new Set(successful.flatMap(({ review }) => review?.next_steps ?? []))];
  const summaries = successful
    .filter(({ review }) => review?.summary)
    .map(({ heading, review }) => `${heading}: ${review.summary}`);
  const summary = [
    partial ? `Partial two-pass result. ${warnings.join(" ")}` : "",
    ...summaries
  ].filter(Boolean).join("\n");

  let structuredContent = null;
  if (structured || partial) {
    structuredContent = {
      view: "code_review",
      mode: "two-pass",
      cwd,
      verdict,
      summary,
      partial,
      failed_passes: failed.map(({ label }) => label),
      warnings,
      pass_summaries: passes.map(({ label, job, review }) => ({
        pass: label,
        model: job.model,
        thread_id: job.thread_id,
        status: job.status,
        summary: review?.summary ?? ""
      })),
      risk_signals: riskSignals,
      skipped_sensitive_files: skippedSensitiveFiles,
      findings,
      next_steps: nextSteps,
      usage: combinedUsage,
      jobs: passes.map(({ label, job }) => ({
        pass: label,
        job_id: job.job_id,
        thread_id: job.thread_id,
        model: job.model,
        status: job.status
      }))
    };
  }

  const lines = structured || partial ? [`## ${verdict}`, ""] : [];
  if (structured) {
    for (const { heading, error, review } of passes) {
      lines.push(`- **${heading}:** ${error ? `FAILED: ${error}` : review.summary}`);
    }
    if (!isError) lines.push("", ...formatReviewDetails(findings, nextSteps, true));
  } else {
    for (const { heading, error, output } of passes) {
      lines.push(`### ${heading}`, error ? `FAILED: ${error}` : output, "");
    }
  }
  const bodyText = lines.join("\n");

  const mergedFile =
    bodyText.length > maxOutputChars && maxOutputChars > 0
      ? saveOutputArtifact(`review-twopass-${Date.now().toString(36)}`, bodyText)
      : null;

  const text = `${headerLines.join("\n")}\n\n--- Merged Review ---\n${clipOutputText(bodyText, maxOutputChars, mergedFile)}`;
  return { text, structuredContent, isError };
}
