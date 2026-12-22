import { constants as fsConstants } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { RISK_PATTERNS, isSensitiveRelativePath } from "./constants.mjs";
import { runQuickCommand } from "./config.mjs";

const MAX_DIFF_CHARS = 80000;
const MAX_FILE_CHARS = 40000;
const MAX_FILE_BYTES = 100000;
const MAX_UNTRACKED_FILES = 20;
const DIFF_FLAGS = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--submodule=short",
  "--word-diff=none",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--output-indicator-new=+",
  "--output-indicator-old=-",
  "--output-indicator-context= "
];
const SECRET_PATTERN = /sk-(?:proj-)?[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)|Bearer eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const PRIVATE_KEY_START = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PRIVATE_KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/;
const REDACTED = "[REDACTED_SECRET]";

export function detectDiffRiskSignals(diffText) {
  if (!diffText) return [];
  const added = [];
  let inHunk = false;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --")) inHunk = false;
    if (line.startsWith("@@")) inHunk = true;
    if (line.startsWith("+") && (inHunk || !line.startsWith("+++ "))) {
      added.push(line.slice(1));
    }
  }
  return RISK_PATTERNS.filter(({ re }) => added.some((line) => re.test(line)))
    .map(({ label }) => label);
}

export function validateGitRef(refName, label) {
  if (refName == null) return null;
  const ref = String(refName);
  if (/[\r\n\0]/.test(ref)) {
    throw new Error(`Invalid ${label}: contains control characters.`);
  }
  const trimmed = ref.trim();
  if (!trimmed) throw new Error(`Invalid ${label}: must not be blank.`);
  if (trimmed.startsWith("-")) {
    throw new Error(`Invalid ${label} '${trimmed}': Git refs cannot start with '-'.`);
  }
  return trimmed;
}

function failure(error) {
  return { ok: false, error, reason: error };
}

function gitFailure(operation, result) {
  return failure(`git ${operation} failed: ${result.stderr.trim() || "no error output"}`);
}

function redactSecrets(text, metadata) {
  return text.replace(SECRET_PATTERN, () => {
    metadata.redactedSecretsCount += 1;
    return REDACTED;
  });
}

function redactDiff(raw, metadata) {
  const lines = raw.split("\n");
  const redactedLines = new Set();
  const strippedHeaders = new Set();
  const keyStarts = new Set();
  const flushOpenKey = (keyLines) => {
    if (!keyLines.length) return;
    keyStarts.add(keyLines[0]);
    for (const keyLine of keyLines) redactedLines.add(keyLine);
    keyLines.length = 0;
  };
  // Follow each version independently. An unchanged BEGIN line can be shared
  // by a deleted key and its replacement, each with its own END line.
  // Keep open-key state across hunks within the same file, strip hunk-header
  // context while inside a key, and handle truncated head/tail PEM blocks.
  for (const otherVersion of ["+", "-"]) {
    let inHunk = false;
    let keyLines = [];
    let hunkHeaderIndex = -1;
    let hunkVersionLines = [];
    for (const [index, line] of lines.entries()) {
      if (line.startsWith("diff --")) {
        flushOpenKey(keyLines);
        inHunk = false;
        hunkHeaderIndex = -1;
        hunkVersionLines = [];
        continue;
      }
      if (line.startsWith("@@")) {
        inHunk = true;
        hunkHeaderIndex = index;
        hunkVersionLines = [];
        if (keyLines.length) strippedHeaders.add(index);
        continue;
      }
      if (!inHunk || !/^[ +-]/.test(line) || line[0] === otherVersion) continue;
      hunkVersionLines.push(index);
      if (!keyLines.length) {
        if (PRIVATE_KEY_START.test(line)) {
          keyLines.push(index);
          if (PRIVATE_KEY_END.test(line)) flushOpenKey(keyLines);
        } else if (PRIVATE_KEY_END.test(line)) {
          if (hunkHeaderIndex >= 0) strippedHeaders.add(hunkHeaderIndex);
          keyStarts.add(hunkVersionLines[0]);
          for (const prevLine of hunkVersionLines) redactedLines.add(prevLine);
        }
        continue;
      }
      keyLines.push(index);
      if (PRIVATE_KEY_END.test(line)) {
        flushOpenKey(keyLines);
      }
    }
    flushOpenKey(keyLines);
  }
  metadata.redactedSecretsCount += keyStarts.size;
  return lines.map((line, index) => {
    if (redactedLines.has(index)) return line[0] + REDACTED;
    if (strippedHeaders.has(index)) {
      return line.replace(/^(@@[^@]+@@).*$/, `$1 ${REDACTED}`);
    }
    return redactSecrets(line, metadata);
  }).join("\n");
}

function fencedBlock(text, language = "") {
  const ticks = text.match(/`+/g) || [];
  const longest = ticks.reduce((length, run) => Math.max(length, run.length), 2);
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${text.endsWith("\n") ? text : text + "\n"}${fence}`;
}

function nulFields(text) {
  return text.split("\0").filter(Boolean);
}

function relativePath(root, absolute) {
  const rel = path.relative(root, absolute);
  if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)) {
    return null;
  }
  return rel.split(path.sep).join("/");
}

function isSensitivePath(rel) {
  return rel.split("/").some((part) => part.toLowerCase() === ".git") ||
    isSensitiveRelativePath(rel);
}

function diffChanges(nameStatus) {
  const changes = [];
  const fields = nulFields(nameStatus);
  for (let i = 0; i < fields.length;) {
    const status = fields[i++];
    const names = [fields[i++]];
    if (status.startsWith("R") || status.startsWith("C")) names.push(fields[i++]);
    changes.push({ status, names });
  }
  return changes;
}

function sensitiveDiffPaths(changes) {
  return new Set(changes.flatMap(({ names }) => names.some(isSensitivePath) ? names : []));
}

function patchFilePath(header) {
  if (!header.startsWith("diff --git ")) return header.replace(/^diff --(?:cc|combined) /, "");
  const paths = header.slice("diff --git ".length);
  // With renames disabled the two paths have equal widths, even when quoted.
  const source = paths.slice(0, (paths.length - 1) / 2);
  if (!source.startsWith('"')) return source.slice(2);
  const escapes = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
  return source.slice(3, -1).replace(/\\([abfnrtv"\\]|[0-7]{3})/g, (_, code) =>
    code.length === 3 ? String.fromCharCode(parseInt(code, 8)) : escapes[code] ?? code
  );
}

function isGeneratedPath(rel) {
  return /(?:^|\/)(?:dist|build|vendor|generated|node_modules)\/|(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|go\.sum)$|(?:\.lock|[-.]lock\.(?:json|ya?ml)|\.min\.[^/]+|\.bundle\.[^/]+|\.map)$/i.test(rel);
}

function budgetDiffs(diffs, metadata) {
  const files = [];
  const riskSignals = new Set();
  for (const diff of diffs) {
    diff.preview = [];
    for (const raw of diff.patch.split(/(?<=\n)(?=diff --(?:git|cc|combined) )/).filter(Boolean)) {
      const file = patchFilePath(raw.split("\n", 1)[0]);
      if (isSensitivePath(file)) {
        metadata.skippedSensitiveFiles.add(file);
        continue;
      }
      if (!diff.allowed.has(file)) {
        metadata.omittedFiles.add(file);
        continue;
      }
      for (const signal of detectDiffRiskSignals(raw)) riskSignals.add(signal);
      const [header, ...hunks] = redactDiff(raw, metadata).split(/(?<=\n)(?=@@@? )/);
      files.push({ file, header, hunks, preview: diff.preview, generated: isGeneratedPath(file) });
    }
  }
  files.sort((a, b) => Number(a.generated) - Number(b.generated));

  let budget = MAX_DIFF_CHARS;
  for (const { file, header, hunks, preview } of files) {
    let snippet = header;
    let includedHunks = 0;
    for (const hunk of hunks) {
      if (snippet.length + hunk.length > budget) continue;
      snippet += hunk;
      includedHunks += 1;
    }
    if (snippet.length <= budget && (hunks.length === 0 || includedHunks > 0)) {
      preview.push(snippet);
      budget -= snippet.length;
    } else metadata.omittedFiles.add(file);
    if (includedHunks < hunks.length) metadata.omittedFiles.add(file);
  }
  return [...riskSignals];
}

function formatDiffStat(output, allowed) {
  const rows = [];
  for (const field of nulFields(output)) {
    const match = /^([0-9]+|-)\t([0-9]+|-)\t([\s\S]+)$/.exec(field);
    if (!match) continue;
    const [, additions, deletions, file] = match;
    if (allowed.has(file)) rows.push(`${JSON.stringify(file)}\t+${additions}\t-${deletions}`);
  }
  const shown = rows.slice(0, 40);
  if (rows.length > shown.length) shown.push(`... and ${rows.length - shown.length} more paths`);
  return shown.join("\n");
}

async function readReviewFile(repoRoot, rel) {
  const full = path.resolve(repoRoot, rel);
  const initial = await fsp.lstat(full);
  if (initial.isSymbolicLink()) return { symlink: true };

  const real = await fsp.realpath(full);
  if (path.relative(full, real) !== "") return { symlink: true };
  if (!initial.isFile() || initial.size > MAX_FILE_BYTES) return {};

  const flags = fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  const handle = await fsp.open(full, flags);
  try {
    const opened = await handle.stat();
    const current = await fsp.lstat(full);
    if (!opened.isFile() || opened.size > MAX_FILE_BYTES ||
        opened.dev !== initial.dev || opened.ino !== initial.ino ||
        current.isSymbolicLink() || current.dev !== opened.dev || current.ino !== opened.ino ||
        path.relative(full, await fsp.realpath(full)) !== "") {
      return { symlink: current.isSymbolicLink() };
    }
    const buf = Buffer.alloc(MAX_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const data = buf.subarray(0, offset);
    return offset > MAX_FILE_BYTES || data.includes(0)
      ? {}
      : { content: data.toString("utf8") };
  } finally {
    await handle.close();
  }
}

async function collectFilePreviews(repoRoot, files, metadata, wholeFiles) {
  const blocks = [];
  let budget = MAX_FILE_CHARS;
  const candidates = [];
  for (const rel of new Set(files)) {
    if (!isSensitivePath(rel)) {
      candidates.push(rel);
      continue;
    }
    metadata.skippedSensitiveFiles.add(rel);
    const info = await fsp.lstat(path.resolve(repoRoot, rel)).catch(() => null);
    if (info?.isSymbolicLink()) metadata.skippedSymlinks.add(rel);
  }
  const inspected = wholeFiles ? candidates : candidates.slice(0, MAX_UNTRACKED_FILES);
  for (const rel of candidates.slice(inspected.length)) metadata.omittedFiles.add(rel);

  for (const rel of inspected) {
    let file;
    try {
      file = await readReviewFile(repoRoot, rel);
    } catch (err) {
      if (err?.code === "ELOOP") file = { symlink: true };
    }
    if (file?.symlink) {
      metadata.skippedSensitiveFiles.add(rel);
      metadata.skippedSymlinks.add(rel);
      continue;
    }
    if (file?.content === undefined) {
      metadata.omittedFiles.add(rel);
      continue;
    }

    const title = redactSecrets(JSON.stringify(rel), metadata);
    let content = redactSecrets(file.content, metadata);
    let block = `#### ${title}\n${fencedBlock(content)}`;
    if (!wholeFiles && (block.length + 2 > budget || content.length > 12000)) {
      const end = content.lastIndexOf("\n", Math.min(12000, budget - block.length + content.length - 3));
      metadata.omittedFiles.add(rel);
      if (end < 0 || budget <= 0) continue;
      content = content.slice(0, end + 1);
      block = `#### ${title}\n${fencedBlock(content)}`;
    }
    if (block.length + 2 > budget) {
      metadata.omittedFiles.add(rel);
      continue;
    }
    blocks.push(block);
    budget -= block.length + 2;
  }
  if (!wholeFiles && candidates.length > inspected.length) {
    blocks.push(`... and ${candidates.length - inspected.length} more untracked file(s) omitted from inline preview.`);
  }
  return blocks;
}

function reviewResult(scope, hasChanges, sections, metadata, riskSignals = []) {
  const skippedSensitiveFiles = [...metadata.skippedSensitiveFiles];
  const skippedSymlinks = [...metadata.skippedSymlinks];
  const omittedFiles = [...metadata.omittedFiles];
  if (skippedSensitiveFiles.length) {
    sections.push(`Skipped ${skippedSensitiveFiles.length} sensitive or symlink path(s).`);
  }
  if (omittedFiles.length) {
    const shown = omittedFiles.slice(0, 20).map((file) => redactSecrets(JSON.stringify(file), metadata));
    const remaining = omittedFiles.length - shown.length;
    sections.push(`Review context truncated. Files omitted or incomplete: ${shown.join(", ")}${remaining ? ` and ${remaining} more` : ""}.`);
  }
  if (metadata.redactedSecretsCount) {
    sections.push(`Redacted ${metadata.redactedSecretsCount} inline secret match(es).`);
  }
  return {
    ok: true,
    scope,
    hasChanges,
    context: sections.join("\n\n"),
    riskSignals,
    risk_signals: riskSignals,
    skippedSensitiveFiles,
    skipped_sensitive_files: skippedSensitiveFiles,
    skippedSymlinks,
    skipped_symlinks: skippedSymlinks,
    omittedFiles,
    omitted_files: omittedFiles,
    truncated: omittedFiles.length > 0,
    redactedSecretsCount: metadata.redactedSecretsCount,
    redacted_secrets_count: metadata.redactedSecretsCount
  };
}

export async function collectGitReviewContext(
  cwd,
  { base, commit, files, scope, allowWholeFileFallback = false, signal } = {}
) {
  let cleanBase;
  let cleanCommit;
  try {
    cleanBase = validateGitRef(base, "base");
    cleanCommit = validateGitRef(commit, "commit");
  } catch (err) {
    return failure(err.message);
  }

  const runGit = (args, dir = cwd) =>
    runQuickCommand("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false", ...args], {
      cwd: dir,
      timeout: 15000,
      maxBuffer: 6 * 1024 * 1024,
      signal
    });

  const inGit = await runGit(["rev-parse", "--is-inside-work-tree"]);
  if (!inGit.ok) return gitFailure("rev-parse --is-inside-work-tree", inGit);
  if (inGit.stdout.trim() !== "true") return failure("Not inside a Git worktree.");

  const root = await runGit(["rev-parse", "--show-toplevel"]);
  if (!root.ok) return gitFailure("rev-parse --show-toplevel", root);

  let repoRoot;
  let realCwd;
  try {
    [repoRoot, realCwd] = await Promise.all([
      fsp.realpath(root.stdout.replace(/\n$/, "")),
      fsp.realpath(cwd ?? process.cwd())
    ]);
  } catch (err) {
    return failure(`Could not resolve Git worktree: ${err.message}`);
  }
  const runRepoGit = (args) => runGit(args, repoRoot);

  const fileArgs = [];
  if (Array.isArray(files)) {
    for (const file of files) {
      if (typeof file !== "string" || !file || file.includes("\0")) {
        return failure("Review file paths must be non-empty strings without NUL characters.");
      }
      const rel = relativePath(repoRoot, path.resolve(realCwd, file));
      if (rel === null) return failure("Review file paths must be inside the Git worktree.");
      fileArgs.push(rel || ".");
    }
  }
  const pathspec = [...new Set(fileArgs)].map((rel) => `:(literal)${rel}`);
  const metadata = {
    skippedSensitiveFiles: new Set(),
    skippedSymlinks: new Set(),
    omittedFiles: new Set(),
    redactedSecretsCount: 0
  };

  const collectWholeFiles = async () => {
    if (!fileArgs.length) return failure("File review requires at least one path.");
    const blocks = await collectFilePreviews(repoRoot, fileArgs, metadata, true);
    const result = reviewResult("files", blocks.length > 0, [`### Files for static review\n${blocks.join("\n\n")}`], metadata);
    return blocks.length ? result : { ...result, ...failure("No reviewable files in the requested file scope.") };
  };
  if (scope === "files") return collectWholeFiles();

  const collectDiff = async (label, command, revisions = [], includeStat = false) => {
    const discover = [...command, ...DIFF_FLAGS, "--find-renames", "--name-status", "-z", ...revisions, "--"];
    const names = await runRepoGit([...discover, ...pathspec]);
    if (!names.ok) return gitFailure(`${command[0]} --name-status`, names);
    const changes = diffChanges(names.stdout);
    const excluded = sensitiveDiffPaths(changes);
    if (pathspec.length && changes.some(({ status }) => status === "A" || status === "D")) {
      // Git can report one side of a rename as an add or delete after path filtering.
      const allNames = await runRepoGit(discover);
      if (!allNames.ok) return gitFailure(`${command[0]} --name-status`, allNames);
      for (const file of sensitiveDiffPaths(diffChanges(allNames.stdout))) excluded.add(file);
    }

    const allowed = new Set();
    for (const { names: paths } of changes) {
      for (const file of paths) {
        if (excluded.has(file)) metadata.skippedSensitiveFiles.add(file);
        else allowed.add(file);
      }
    }
    const result = { ok: true, label, allowed, hasChanges: changes.length > 0 };
    if (!allowed.size) return { ...result, patch: "", stat: includeStat ? "" : null };

    const paths = ["--", ...[...allowed].map((rel) => `:(literal)${rel}`)];
    const common = [...command, ...DIFF_FLAGS, "--no-renames"];
    const [patch, stat] = await Promise.all([
      runRepoGit([...common, "--patch", ...revisions, ...paths]),
      includeStat && runRepoGit([...common, "--numstat", "-z", ...revisions, ...paths])
    ]);
    if (!patch.ok) return gitFailure(`${command[0]} --patch`, patch);
    if (stat && !stat.ok) return gitFailure(`${command[0]} --numstat`, stat);
    return { ...result, patch: patch.stdout, stat: stat ? formatDiffStat(stat.stdout, allowed) : null };
  };

  const sections = [];
  const diffs = [];
  let hasChanges;
  let resultScope;
  if (cleanCommit || cleanBase) {
    const ref = cleanCommit || cleanBase;
    const resolved = await runRepoGit(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
    if (!resolved.ok) return gitFailure("rev-parse --verify", resolved);
    const hash = resolved.stdout.trim();
    const diff = cleanCommit
      ? await collectDiff(
        `git show ${cleanCommit}`,
        ["show", "--format=", "--no-show-signature", "--no-notes", "--diff-merges=first-parent"],
        [hash],
        true
      )
      : await collectDiff(`git diff ${cleanBase}...HEAD`, ["diff"], [`${hash}...HEAD`], true);
    if (!diff.ok) return diff;
    diffs.push(diff);
    hasChanges = diff.hasChanges;
    resultScope = cleanCommit ? "commit" : "base";
  } else {
    const [status, staged, unstaged, untracked] = await Promise.all([
      runRepoGit(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--", ...pathspec]),
      collectDiff("git diff --cached (staged)", ["diff", "--cached"]),
      collectDiff("git diff (unstaged)", ["diff"]),
      runRepoGit(["ls-files", "-z", "--others", "--exclude-standard", "--", ...pathspec])
    ]);
    if (!status.ok) return gitFailure("status", status);
    if (!staged.ok) return staged;
    if (!unstaged.ok) return unstaged;
    if (!untracked.ok) return gitFailure("ls-files", untracked);
    const untrackedFiles = nulFields(untracked.stdout);
    hasChanges = Boolean(status.stdout || staged.hasChanges || unstaged.hasChanges || untrackedFiles.length);
    if (!hasChanges && fileArgs.length && allowWholeFileFallback) return collectWholeFiles();

    const blocks = await collectFilePreviews(repoRoot, untrackedFiles, metadata, false);
    const statusLines = nulFields(status.stdout).filter((entry) => {
      const rel = entry.slice(3);
      if (isSensitivePath(rel)) metadata.skippedSensitiveFiles.add(rel);
      return !metadata.skippedSensitiveFiles.has(rel);
    });
    const statusText = statusLines.slice(0, 40).map((entry) =>
      `${entry.slice(0, 2)} ${JSON.stringify(entry.slice(3))}`
    ).join("\n");
    const more = statusLines.length > 40 ? `\n... and ${statusLines.length - 40} more status entries` : "";
    const statusPreview = statusText ? statusText + more : hasChanges ? "(no paths shown)" : "(clean)";
    sections.push(`### git status\n${fencedBlock(redactSecrets(statusPreview, metadata))}`);
    diffs.push(staged, unstaged);
    if (blocks.length) sections.push(`### Untracked files\n${blocks.join("\n\n")}`);
    resultScope = "uncommitted";
  }

  const riskSignals = budgetDiffs(diffs, metadata);
  for (const { label, preview, stat } of diffs) {
    const title = redactSecrets(label, metadata);
    if (stat !== null) {
      sections.push(`### ${title} (stat)\n${fencedBlock(redactSecrets(stat || "(none)", metadata))}`);
    }
    if (preview.length) sections.push(`### ${title}\n${fencedBlock(preview.join(""), "diff")}`);
  }
  return reviewResult(resultScope, hasChanges, sections, metadata, riskSignals);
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
