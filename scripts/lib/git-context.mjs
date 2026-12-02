import fsp from "node:fs/promises";
import path from "node:path";

import { RISK_PATTERNS, isSensitiveRelativePath } from "./constants.mjs";
import { runQuickCommand } from "./config.mjs";

export function detectDiffRiskSignals(diffText) {
  if (!diffText) return [];
  const hits = [];
  for (const { label, re } of RISK_PATTERNS) {
    if (re.test(diffText)) {
      hits.push(label);
    }
  }
  return hits;
}

export function validateGitRef(refName, label) {
  if (!refName) return null;
  const trimmed = String(refName).trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("-")) {
    throw new Error(
      `Invalid ${label} '${trimmed}': Git refs cannot start with '-'.`
    );
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error(`Invalid ${label}: contains control characters.`);
  }
  return trimmed;
}

export async function collectGitReviewContext(
  cwd,
  { base, commit, files, signal } = {}
) {
  let cleanBase = null;
  let cleanCommit = null;
  try {
    cleanBase = validateGitRef(base, "base");
    cleanCommit = validateGitRef(commit, "commit");
  } catch (err) {
    return { ok: false, reason: err.message };
  }

  const runGit = (gitArgs) =>
    runQuickCommand("git", ["-c", "core.quotepath=false", ...gitArgs], {
      cwd,
      timeout: 15000,
      maxBuffer: 6 * 1024 * 1024,
      signal
    });

  const inGit = await runGit(["rev-parse", "--is-inside-work-tree"]);
  if (!inGit.ok) {
    return {
      ok: false,
      reason: inGit.stderr.trim() || "Not a Git repository."
    };
  }

  const fileArgs = Array.isArray(files)
    ? files.map((f) => String(f).trim()).filter(Boolean)
    : [];
  const pathspec = fileArgs.length > 0 ? ["--", ...fileArgs] : [];

  const MAX_DIFF_CHARS = 80000;
  const MAX_UNTRACKED_TOTAL = 40000;
  const MAX_UNTRACKED_FILES = 20;
  const clip = (text, max) =>
    text.length > max
      ? `${text.slice(0, max)}\n... [truncated ${text.length - max} chars]`
      : text;

  const sections = [];

  if (cleanCommit) {
    const shown = await runGit([
      "show",
      "--stat",
      "--patch",
      cleanCommit,
      ...pathspec
    ]);
    if (!shown.ok) {
      return {
        ok: false,
        reason: `git show ${cleanCommit} failed: ${shown.stderr.trim()}`
      };
    }
    const out = shown.stdout.trimEnd();
    sections.push(
      `### git show ${cleanCommit}\n\`\`\`diff\n${clip(out, MAX_DIFF_CHARS)}\n\`\`\``
    );
    return {
      ok: true,
      hasChanges: out.trim().length > 0,
      riskSignals: detectDiffRiskSignals(out),
      skippedSensitiveFiles: [],
      context: sections.join("\n\n")
    };
  }

  if (cleanBase) {
    const [stat, diff] = await Promise.all([
      runGit(["diff", "--stat", `${cleanBase}...HEAD`, ...pathspec]),
      runGit(["diff", `${cleanBase}...HEAD`, ...pathspec])
    ]);
    if (!diff.ok) {
      return {
        ok: false,
        reason: `git diff ${cleanBase}...HEAD failed: ${diff.stderr.trim()}`
      };
    }
    const statOut = stat.stdout.trimEnd();
    const diffOut = diff.stdout.trimEnd();
    sections.push(
      `### git diff --stat ${cleanBase}...HEAD\n\`\`\`\n${statOut || "(none)"}\n\`\`\``
    );
    sections.push(
      `### git diff ${cleanBase}...HEAD\n\`\`\`diff\n${clip(diffOut, MAX_DIFF_CHARS)}\n\`\`\``
    );
    return {
      ok: true,
      hasChanges: diffOut.trim().length > 0,
      riskSignals: detectDiffRiskSignals(diffOut),
      skippedSensitiveFiles: [],
      context: sections.join("\n\n")
    };
  }

  const [status, staged, unstaged, untracked] = await Promise.all([
    runGit(["status", "--short", "--untracked-files=all", ...pathspec]),
    runGit(["diff", "--cached", ...pathspec]),
    runGit(["diff", ...pathspec]),
    runGit(["ls-files", "-z", "--others", "--exclude-standard", ...pathspec])
  ]);

  const statusOut = status.stdout.trimEnd();
  const stagedOut = staged.stdout.trimEnd();
  const unstagedOut = unstaged.stdout.trimEnd();

  sections.push(
    `### git status --short --untracked-files=all\n\`\`\`\n${statusOut || "(clean)"}\n\`\`\``
  );
  if (stagedOut.trim()) {
    sections.push(
      `### git diff --cached (staged)\n\`\`\`diff\n${clip(stagedOut, MAX_DIFF_CHARS / 2)}\n\`\`\``
    );
  }
  if (unstagedOut.trim()) {
    sections.push(
      `### git diff (unstaged)\n\`\`\`diff\n${clip(unstagedOut, MAX_DIFF_CHARS / 2)}\n\`\`\``
    );
  }

  const untrackedFiles = untracked.stdout
    .split("\0")
    .map((s) => s.trim())
    .filter(Boolean);

  let untrackedBudget = MAX_UNTRACKED_TOTAL;
  const untrackedRawTexts = [];
  const skippedSensitiveFiles = [];

  if (untrackedFiles.length > 0) {
    const fileBlocks = [];
    const inspected = untrackedFiles.slice(0, MAX_UNTRACKED_FILES);
    for (const rel of inspected) {
      if (isSensitiveRelativePath(rel)) {
        skippedSensitiveFiles.push(rel);
        fileBlocks.push(
          `#### ${rel}\n(skipped: matches sensitive/secret filename pattern)`
        );
        continue;
      }
      const full = path.join(cwd, rel);
      try {
        const stat = await fsp.stat(full);
        if (!stat.isFile() || stat.size > 100000) {
          fileBlocks.push(`#### ${rel}\n(skipped: ${stat.size} bytes)`);
          continue;
        }
        const buf = await fsp.readFile(full);
        if (buf.includes(0)) {
          fileBlocks.push(`#### ${rel}\n(binary file skipped)`);
          continue;
        }
        const text = buf.toString("utf8");
        untrackedRawTexts.push(text);
        const snippet = clip(text, Math.min(12000, untrackedBudget));
        untrackedBudget -= snippet.length;
        fileBlocks.push(`#### ${rel}\n\`\`\`\n${snippet}\n\`\`\``);
        if (untrackedBudget <= 0) {
          fileBlocks.push("(untracked content budget reached; remaining untracked contents omitted)");
          break;
        }
      } catch {
        // ignore unreadable file
      }
    }
    if (untrackedFiles.length > MAX_UNTRACKED_FILES) {
      fileBlocks.push(
        `... and ${untrackedFiles.length - MAX_UNTRACKED_FILES} more untracked file(s) omitted from inline preview.`
      );
    }
    if (fileBlocks.length) {
      sections.push(`### Untracked files\n${fileBlocks.join("\n\n")}`);
    }
  }

  const hasChanges = Boolean(
    statusOut.trim() ||
      stagedOut.trim() ||
      unstagedOut.trim() ||
      untrackedFiles.length > 0
  );
  const rawCombined = [stagedOut, unstagedOut, ...untrackedRawTexts].join("\n");

  return {
    ok: true,
    hasChanges,
    riskSignals: detectDiffRiskSignals(rawCombined),
    skippedSensitiveFiles,
    context: sections.join("\n\n")
  };
}

export async function listGitWorktrees(cwd) {
  const res = await runQuickCommand("git", ["worktree", "list", "--porcelain"], {
    cwd,
    timeout: 5000
  });
  if (!res.ok) return [];
  const worktrees = [];
  let current = null;
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current?.path) worktrees.push(current);
      current = null;
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (current?.path) worktrees.push(current);
      current = { path: line.slice("worktree ".length).trim(), branch: null, head: null };
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length).trim();
    } else if (current && line.startsWith("branch ")) {
      current.branch = line
        .slice("branch ".length)
        .trim()
        .replace(/^refs\/heads\//, "");
    }
  }
  if (current?.path) worktrees.push(current);
  return worktrees;
}
