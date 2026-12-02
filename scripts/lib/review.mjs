import {
  accumulateUsage,
  clipOutputText,
  formatUsageLine
} from "./codex-runner.mjs";
import { saveOutputArtifact } from "./jobs-store.mjs";

const VERDICT_RANK = { APPROVE: 0, NEEDS_CHANGES: 1, BLOCK: 2 };
const SEVERITY_RANK = { P0: 0, P1: 1, P2: 2 };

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
      ? `Note: ${skippedSensitiveFiles.length} untracked sensitive file(s) were omitted from inline context (${skippedSensitiveFiles.join(", ")}).`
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
      "Do NOT edit files. Rely on the pre-collected diff below.",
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
      "Do NOT edit files. Rely on the pre-collected diff below.",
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
    "Do NOT edit files. Rely on the pre-collected diff below.",
    focus ? `Focus: ${focus}` : "",
    formatInstruction,
    "\n--- GIT REVIEW CONTEXT ---\n",
    context
  ]
    .filter(Boolean)
    .join("\n");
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
    if (!parsed || typeof parsed !== "object" || !parsed.verdict) {
      return null;
    }
    return {
      verdict: String(parsed.verdict),
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
      findings: Array.isArray(parsed.findings) ? parsed.findings : [],
      next_steps: Array.isArray(parsed.next_steps) ? parsed.next_steps : []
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
  if (parsed.findings.length === 0) {
    lines.push("No findings.");
  } else {
    for (const f of parsed.findings) {
      const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "?";
      lines.push(
        `- **${f.severity || "P2"}** \`${loc}\` — **${f.title || ""}**: ${f.detail || ""}`
      );
      if (f.fix) lines.push(`  - Fix: ${f.fix}`);
    }
  }
  if (parsed.next_steps.length > 0) {
    lines.push("", "**Next steps:**");
    for (const step of parsed.next_steps) {
      lines.push(`- ${step}`);
    }
  }
  return lines.join("\n");
}

function normalizeFileKey(filePath) {
  return String(filePath || "")
    .trim()
    .replace(/^\.\//, "")
    .replace(/\\/g, "/")
    .toLowerCase();
}

function titleTokens(str) {
  return new Set(
    String(str || "")
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3)
  );
}

function titlesOverlap(a, b) {
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  if (ta.size === 0 || tb.size === 0) return false;
  let shared = 0;
  for (const w of ta) {
    if (tb.has(w)) shared += 1;
  }
  const ratio = shared / Math.min(ta.size, tb.size);
  return shared >= 2 || ratio >= 0.5;
}

export function deduplicateFindings(findings) {
  const merged = [];
  for (const f of findings) {
    const fFile = normalizeFileKey(f.file);
    const fLine = Number(f.line) || 0;
    const existing = merged.find((m) => {
      if (normalizeFileKey(m.file) !== fFile) return false;
      const mLine = Number(m.line) || 0;
      const closeLine = fLine === 0 || mLine === 0 || Math.abs(mLine - fLine) <= 3;
      return closeLine && titlesOverlap(m.title, f.title);
    });
    if (!existing) {
      merged.push({ ...f, passes: [f.pass].filter(Boolean) });
      continue;
    }
    if (f.pass && !existing.passes.includes(f.pass)) {
      existing.passes.push(f.pass);
    }
    if (
      (SEVERITY_RANK[f.severity] ?? 9) < (SEVERITY_RANK[existing.severity] ?? 9)
    ) {
      existing.severity = f.severity;
    }
    if ((f.detail || "").length > (existing.detail || "").length) {
      existing.detail = f.detail;
    }
    if ((f.fix || "").length > (existing.fix || "").length) {
      existing.fix = f.fix;
    }
  }

  return merged
    .map((m) => ({
      ...m,
      pass: m.passes.join("+")
    }))
    .sort(
      (a, b) =>
        (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9)
    );
}

export function mergeTwoPassReviews({
  j1,
  j2,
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
  const parsed1 = structured ? parseStructuredReview(j1.final_message) : null;
  const parsed2 = structured ? parseStructuredReview(j2.final_message) : null;
  const combinedUsage = accumulateUsage(j1.usage, j2.usage);
  const totalRetries = (j1.retries_429 || 0) + (j2.retries_429 || 0);

  const headerLines = [
    `Status: Pass1=${j1.status}, Pass2=${j2.status}`,
    `Pass 1 (${pass1Label}): Job=${j1.job_id} | Thread=${j1.thread_id || "?"} | Model=${j1.model}`,
    `Pass 2 (${pass2Label}): Job=${j2.job_id} | Thread=${j2.thread_id || "?"} | Model=${j2.model}`,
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

  let bodyText = "";
  let mergedStructured = null;

  if (parsed1 && parsed2) {
    const mergedVerdict =
      (VERDICT_RANK[parsed1.verdict] ?? 1) >= (VERDICT_RANK[parsed2.verdict] ?? 1)
        ? parsed1.verdict
        : parsed2.verdict;
    const rawFindings = [
      ...(parsed1.findings || []).map((f) => ({ ...f, pass: pass1Label })),
      ...(parsed2.findings || []).map((f) => ({ ...f, pass: pass2Label }))
    ];
    const deduped = deduplicateFindings(rawFindings);
    const mergedNext = [
      ...new Set([...(parsed1.next_steps || []), ...(parsed2.next_steps || [])])
    ];

    mergedStructured = {
      view: "code_review",
      mode: "two-pass",
      cwd,
      verdict: mergedVerdict,
      summary: `Pass 1 (${pass1Label}): ${parsed1.summary}\nPass 2 (${pass2Label}): ${parsed2.summary}`,
      pass_summaries: [
        { pass: pass1Label, model: j1.model, thread_id: j1.thread_id, status: j1.status, summary: parsed1.summary },
        { pass: pass2Label, model: j2.model, thread_id: j2.thread_id, status: j2.status, summary: parsed2.summary }
      ],
      risk_signals: riskSignals,
      skipped_sensitive_files: skippedSensitiveFiles,
      findings: deduped,
      next_steps: mergedNext,
      usage: combinedUsage,
      jobs: [
        { pass: pass1Label, job_id: j1.job_id, thread_id: j1.thread_id, model: j1.model, status: j1.status },
        { pass: pass2Label, job_id: j2.job_id, thread_id: j2.thread_id, model: j2.model, status: j2.status }
      ]
    };

    const lines = [
      `## ${mergedVerdict}`,
      "",
      `- **Pass 1 (${pass1Label}):** ${parsed1.summary}`,
      `- **Pass 2 (${pass2Label}):** ${parsed2.summary}`,
      ""
    ];
    if (deduped.length === 0) {
      lines.push("No findings.");
    } else {
      for (const f of deduped) {
        const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "?";
        lines.push(
          `- **${f.severity || "P2"}** [${f.pass}] \`${loc}\` — **${f.title || ""}**: ${f.detail || ""}`
        );
        if (f.fix) lines.push(`  - Fix: ${f.fix}`);
      }
    }
    if (mergedNext.length > 0) {
      lines.push("", "**Next steps:**");
      for (const s of mergedNext) lines.push(`- ${s}`);
    }
    bodyText = lines.join("\n");
  } else if (parsed1 || parsed2) {
    // Partial structured success: render structured findings from succeeding pass + error from failing pass
    const okParsed = parsed1 || parsed2;
    const okLabel = parsed1 ? pass1Label : pass2Label;
    const failJob = parsed1 ? j2 : j1;
    const failLabel = parsed1 ? pass2Label : pass1Label;
    const failMsg =
      failJob.errors?.join(" | ") ||
      failJob.stderr_tail ||
      failJob.final_message ||
      `Pass failed with status ${failJob.status}`;

    const findings = (okParsed.findings || []).map((f) => ({
      ...f,
      pass: okLabel
    }));
    mergedStructured = {
      view: "code_review",
      mode: "two-pass",
      partial: true,
      cwd,
      verdict: okParsed.verdict,
      summary: `Partial two-pass result (${failLabel} failed: ${failMsg}). ${okParsed.summary}`,
      risk_signals: riskSignals,
      skipped_sensitive_files: skippedSensitiveFiles,
      findings,
      next_steps: okParsed.next_steps || [],
      usage: combinedUsage,
      jobs: [
        { pass: pass1Label, job_id: j1.job_id, thread_id: j1.thread_id, model: j1.model, status: j1.status },
        { pass: pass2Label, job_id: j2.job_id, thread_id: j2.thread_id, model: j2.model, status: j2.status }
      ]
    };

    bodyText = [
      `### Pass 1 (${pass1Label})`,
      parsed1 ? formatStructuredReview(j1.final_message) : `FAILED: ${failMsg}`,
      "",
      `### Pass 2 (${pass2Label})`,
      parsed2 ? formatStructuredReview(j2.final_message) : `FAILED: ${failMsg}`
    ].join("\n");
  } else {
    bodyText = [
      `### Pass 1 (${pass1Label})`,
      j1.final_message || j1.errors?.join(" | ") || j1.stderr_tail || "(no output)",
      "",
      `### Pass 2 (${pass2Label})`,
      j2.final_message || j2.errors?.join(" | ") || j2.stderr_tail || "(no output)"
    ].join("\n");
  }

  const mergedFile =
    bodyText.length > maxOutputChars && maxOutputChars > 0
      ? saveOutputArtifact(`review-twopass-${Date.now().toString(36)}`, bodyText)
      : null;

  const text = `${headerLines.join("\n")}\n\n--- Merged Review ---\n${clipOutputText(bodyText, maxOutputChars, mergedFile)}`;
  return {
    text,
    structuredContent: mergedStructured,
    isError: j1.status !== "completed" && j2.status !== "completed"
  };
}
