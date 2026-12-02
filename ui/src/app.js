import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

const root = document.getElementById("root");
const app = new App(
  { name: "openai-suite-ui", version: "2.0.0" },
  {}
);

const state = {
  view: "loading", // "loading" | "dashboard" | "code_review" | "image_preview"
  period: "30d",
  dashboard: null,
  review: null,
  imagePreview: null,
  imageUrls: new Map(), // path -> { data_url, loading, error }
  imageBackdrop: "checker", // "checker" | "dark" | "light"
  expandedJobId: null,
  jobDetails: new Map(), // job_id -> detail object
  sevFilter: "ALL",
  passFilter: "ALL",
  searchQuery: "",
  busy: false,
  toast: null
};

let toastTimer = null;

function showToast(msg) {
  state.toast = msg;
  render();
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    state.toast = null;
    render();
  }, 2600);
}

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtNum(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

function fmtBytes(bytes) {
  const b = Number(bytes || 0);
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b} B`;
}

function fmtTime(iso) {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return iso;
  }
}

function statusPillClass(status) {
  switch (status) {
    case "completed":
      return "pill-ok";
    case "running":
      return "pill-info";
    case "cancelled":
    case "timed_out":
    case "interrupted":
      return "pill-warn";
    default:
      return "pill-err";
  }
}

function sevPillClass(sev) {
  if (sev === "P0") return "pill-err";
  if (sev === "P1") return "pill-warn";
  return "pill-info";
}

function canSendMessage() {
  return Boolean(app.getHostCapabilities()?.message);
}

function canCallTools() {
  return Boolean(app.getHostCapabilities()?.serverTools);
}

async function openFileInAuxPane(absOrRelPath, cwd) {
  if (!absOrRelPath) return;
  let fullPath = absOrRelPath;
  if (!fullPath.startsWith("/") && cwd) {
    fullPath = `${cwd.replace(/\/+$/, "")}/${fullPath.replace(/^\.\//, "")}`;
  }
  const uri = fullPath.startsWith("file://")
    ? fullPath
    : `file://${encodeURI(fullPath)}`;
  try {
    const res = await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri }
      },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
    if (res?.isError) {
      showToast(`Could not open ${absOrRelPath} in side pane`);
    }
  } catch {
    showToast(`File: ${fullPath}`);
  }
}

async function sendChatPrompt(text) {
  if (!canSendMessage()) return;
  try {
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text }]
    });
    showToast("Sent to conversation");
  } catch (err) {
    showToast(`Failed to send: ${err?.message || err}`);
  }
}

async function refreshDashboard({ diagnose = false } = {}) {
  if (!canCallTools()) return;
  state.busy = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "app_get_dashboard_state",
      arguments: { period: state.period, diagnose }
    });
    if (res?.structuredContent) {
      state.dashboard = res.structuredContent;
      state.view = "dashboard";
    }
  } catch (err) {
    showToast(`Refresh failed: ${err?.message || err}`);
  } finally {
    state.busy = false;
    render();
  }
}

async function loadJobDetail(jobId) {
  if (state.expandedJobId === jobId) {
    state.expandedJobId = null;
    render();
    return;
  }
  state.expandedJobId = jobId;
  render();
  if (!canCallTools()) return;
  try {
    const res = await app.callServerTool({
      name: "app_get_job_detail",
      arguments: { job_id: jobId }
    });
    if (res?.structuredContent?.job) {
      state.jobDetails.set(jobId, res.structuredContent.job);
      render();
    }
  } catch (err) {
    showToast(`Failed to load job: ${err?.message || err}`);
  }
}

async function cancelJob(jobId) {
  if (!canCallTools()) return;
  try {
    await app.callServerTool({
      name: "app_cancel_job",
      arguments: { job_id: jobId }
    });
    showToast(`Cancelled ${jobId}`);
    await refreshDashboard();
  } catch (err) {
    showToast(`Cancel failed: ${err?.message || err}`);
  }
}

async function pruneOldJobs() {
  if (!canCallTools()) return;
  try {
    const res = await app.callServerTool({
      name: "app_prune_jobs",
      arguments: {}
    });
    const info = res?.structuredContent;
    showToast(
      `Pruned ${info?.removed_jobs ?? 0} jobs (${info?.removed_files ?? 0} files)`
    );
    await refreshDashboard();
  } catch (err) {
    showToast(`Prune failed: ${err?.message || err}`);
  }
}

async function loadImagePreviews(savedFiles) {
  if (!canCallTools()) return;
  for (const item of savedFiles || []) {
    if (!item?.path || state.imageUrls.has(item.path)) continue;
    state.imageUrls.set(item.path, { loading: true });
    render();
    try {
      const res = await app.callServerTool({
        name: "app_get_image_preview",
        arguments: { file_path: item.path }
      });
      if (res?.structuredContent?.data_url) {
        state.imageUrls.set(item.path, {
          loading: false,
          data_url: res.structuredContent.data_url,
          mime: res.structuredContent.mime
        });
      } else {
        state.imageUrls.set(item.path, {
          loading: false,
          error: res?.content?.[0]?.text || "Preview unavailable"
        });
      }
    } catch (err) {
      state.imageUrls.set(item.path, {
        loading: false,
        error: err?.message || "Failed to load preview"
      });
    }
    render();
  }
}

function ingestStructuredPayload(sc) {
  if (!sc || typeof sc !== "object") return;
  if (sc.view === "code_review") {
    state.review = sc;
    state.view = "code_review";
    render();
  } else if (sc.view === "image_preview") {
    state.imagePreview = sc;
    state.view = "image_preview";
    render();
    loadImagePreviews(sc.saved_files);
  } else if (sc.view === "dashboard" || sc.codex_binary || sc.recent_jobs) {
    state.dashboard = sc;
    if (sc.usage_summary?.period) state.period = sc.usage_summary.period;
    state.view = "dashboard";
    render();
  }
}

function renderDashboard() {
  const d = state.dashboard;
  if (!d) {
    return `<div class="empty">Loading OpenAI &amp; Codex Suite status...</div>`;
  }
  const sub = d.usage_summary?.pools?.chatgpt_subscription || {};
  const api = d.usage_summary?.pools?.openai_platform_api || {};
  const families = d.resolved_family_models || {};
  const jobs = d.recent_jobs || [];

  const subTiers = Object.entries(sub.by_tier || {})
    .map(([k, v]) => `${k}: ${v}`)
    .join(" · ");

  const jobsHtml =
    jobs.length === 0
      ? `<div class="empty">No Codex jobs recorded yet.</div>`
      : jobs
          .map((j) => {
            const isExp = state.expandedJobId === j.job_id;
            const detail = state.jobDetails.get(j.job_id);
            const totTok =
              (j.usage?.input_tokens || 0) + (j.usage?.output_tokens || 0);
            return `
              <div class="job-row" data-action="toggle-job" data-job-id="${esc(j.job_id)}">
                <div class="job-row-top">
                  <div class="job-row-left">
                    <span class="pill ${statusPillClass(j.status)}">${esc(j.status)}</span>
                    <strong>${esc(j.subcommand)}</strong>
                    <span class="mono">${esc(j.model)}</span>
                    ${j.service_tier && j.service_tier !== "(codex config default)" ? `<span class="pill">${esc(j.service_tier)}</span>` : ""}
                    ${j.retries_429 > 0 ? `<span class="pill pill-warn">429×${j.retries_429}</span>` : ""}
                  </div>
                  <div class="toolbar">
                    <span class="sub">${esc(fmtTime(j.started_at))}</span>
                    ${
                      j.status === "running"
                        ? `<button class="btn btn-danger btn-sm" data-action="cancel-job" data-job-id="${esc(j.job_id)}">Cancel</button>`
                        : ""
                    }
                  </div>
                </div>
                <div class="job-row-meta">
                  <span class="mono">${esc(j.job_id)}</span>
                  ${j.thread_id ? `<span class="mono">thread: ${esc(j.thread_id.slice(0, 12))}</span>` : ""}
                  ${totTok > 0 ? `<span>${fmtNum(totTok)} tok (${fmtNum(j.usage?.cached_input_tokens)} cached)</span>` : ""}
                  ${j.files_changed_count > 0 ? `<span>${j.files_changed_count} file(s)</span>` : ""}
                  ${j.worktree_path ? `<span class="pill pill-info">worktree</span>` : ""}
                </div>
                ${isExp ? renderJobDetail(j, detail) : ""}
              </div>`;
          })
          .join("");

  return `
    <div class="header">
      <div class="brand">
        <div class="brand-mark">OS</div>
        <div>
          <h1>OpenAI &amp; Codex Suite</h1>
          <div class="sub">ChatGPT Subscription (Plus / Pro) + OpenAI Platform API</div>
        </div>
      </div>
      <div class="toolbar">
        <select class="select" data-action="change-period">
          ${["today", "7d", "30d", "all"]
            .map(
              (p) =>
                `<option value="${p}" ${state.period === p ? "selected" : ""}>${p}</option>`
            )
            .join("")}
        </select>
        <button class="btn" data-action="refresh" ${state.busy ? "disabled" : ""}>Refresh</button>
        <button class="btn" data-action="doctor" ${state.busy ? "disabled" : ""}>Doctor</button>
        <button class="btn" data-action="prune" ${state.busy ? "disabled" : ""}>Prune Old</button>
      </div>
    </div>

    <div class="grid">
      <div class="card">
        <div class="card-title">
          <span>Codex CLI (ChatGPT Subscription)</span>
          <span class="pill ${d.codex_version ? "pill-ok" : "pill-err"}">${d.codex_version ? "Ready" : "Missing"}</span>
        </div>
        <div class="kv-row"><span class="k">Version</span><span class="v">${esc(d.codex_version || "not found")}</span></div>
        <div class="kv-row"><span class="k">Auth</span><span class="v">${esc(d.codex_auth_status || "unknown")}</span></div>
        <div class="kv-row"><span class="k">Defaults</span><span class="v">${esc(d.codex_defaults?.model || "default")} / ${esc(d.codex_defaults?.model_reasoning_effort || "-")}</span></div>
        <div class="kv-row"><span class="k">Families</span><span class="v">sol→${esc(families.sol)} · astra→${esc(families.astra)}</span></div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Subscription Usage (${esc(state.period)})</span>
          <span class="pill pill-info">${sub.calls || 0} calls</span>
        </div>
        <div class="metric-big">${fmtNum((sub.input_tokens || 0) + (sub.output_tokens || 0))} <span class="sub">tokens</span></div>
        <div class="kv-row"><span class="k">Input / Cached</span><span class="v">${fmtNum(sub.input_tokens)} / ${fmtNum(sub.cached_input_tokens)}</span></div>
        <div class="kv-row"><span class="k">Output / Reason</span><span class="v">${fmtNum(sub.output_tokens)} / ${fmtNum(sub.reasoning_output_tokens)}</span></div>
        ${subTiers ? `<div class="kv-row"><span class="k">Tiers</span><span class="v">${esc(subTiers)}</span></div>` : ""}
      </div>

      <div class="card">
        <div class="card-title">
          <span>OpenAI Platform API (${esc(state.period)})</span>
          <span class="pill ${d.openai_api_key_configured ? "pill-ok" : "pill-warn"}">${d.openai_api_key_configured ? "Key Set" : "No Key"}</span>
        </div>
        <div class="metric-big">${api.calls || 0} <span class="sub">calls · ${api.images_generated || 0} img</span></div>
        <div class="kv-row"><span class="k">Input / Output</span><span class="v">${fmtNum(api.input_tokens)} / ${fmtNum(api.output_tokens)}</span></div>
        <div class="kv-row"><span class="k">Audio Calls</span><span class="v">${api.audio_calls || 0}</span></div>
        <div class="kv-row"><span class="k">Endpoint</span><span class="v">${esc(d.openai_base_url || "")}</span></div>
      </div>
    </div>

    ${
      d.doctor
        ? `<div class="card" style="margin-bottom:14px">
            <div class="card-title"><span>Codex Doctor Diagnostics</span></div>
            <pre class="pre-box">${esc(JSON.stringify(d.doctor, null, 2))}</pre>
          </div>`
        : ""
    }

    <div class="section-header">
      <h2>Recent Codex Jobs (${jobs.length})</h2>
      <span class="sub">${d.active_job_count || 0} running</span>
    </div>
    <div class="list">${jobsHtml}</div>
  `;
}

function renderJobDetail(summary, detail) {
  if (!detail) {
    return `<div class="detail-panel"><span class="sub">Loading job details...</span></div>`;
  }
  const files = (detail.files_changed || []).slice(0, 12);
  return `
    <div class="detail-panel" data-stop-prop="true">
      <div class="kv-row"><span class="k">Working Dir</span><span class="v">${esc(detail.cwd)}</span></div>
      ${detail.thread_id ? `<div class="kv-row"><span class="k">Thread ID</span><span class="v">${esc(detail.thread_id)}</span></div>` : ""}
      ${detail.parent_thread_id ? `<div class="kv-row"><span class="k">Forked From</span><span class="v">${esc(detail.parent_thread_id)}</span></div>` : ""}
      ${detail.worktree_path ? `<div class="kv-row"><span class="k">Worktree</span><span class="v">${esc(detail.worktree_path)} ${detail.worktree_branch ? `(${esc(detail.worktree_branch)})` : ""}</span></div>` : ""}
      ${files.length ? `<div class="kv-row"><span class="k">Files Touched</span><span class="v">${esc(files.join(", "))}</span></div>` : ""}
      <div class="toolbar" style="margin-top:8px">
        ${
          canSendMessage() && detail.thread_id
            ? `<button class="btn btn-sm" data-action="resume-thread" data-thread-id="${esc(detail.thread_id)}" data-cwd="${esc(detail.cwd || "")}">Resume in Chat</button>
               <button class="btn btn-sm" data-action="fork-thread" data-thread-id="${esc(detail.thread_id)}" data-cwd="${esc(detail.cwd || "")}">Fork Thread</button>`
            : ""
        }
        ${
          detail.output_file
            ? `<button class="btn btn-sm" data-action="open-file" data-file="${esc(detail.output_file)}">Open Output File</button>`
            : ""
        }
      </div>
      ${
        detail.final_message
          ? `<pre class="pre-box">${esc(detail.final_message)}</pre>`
          : detail.errors?.length
            ? `<pre class="pre-box">${esc(detail.errors.join("\n"))}</pre>`
            : ""
      }
    </div>`;
}

function renderCodeReview() {
  const r = state.review;
  if (!r) return `<div class="empty">No review data loaded.</div>`;

  const allFindings = Array.isArray(r.findings) ? r.findings : [];
  const passes = [
    ...new Set(allFindings.map((f) => f.pass).filter(Boolean))
  ];
  const q = state.searchQuery.trim().toLowerCase();

  const filtered = allFindings.filter((f) => {
    if (state.sevFilter !== "ALL" && f.severity !== state.sevFilter) return false;
    if (state.passFilter !== "ALL" && f.pass !== state.passFilter) return false;
    if (q) {
      const hay = `${f.file} ${f.title} ${f.detail} ${f.fix}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const primaryThread = r.thread_id || r.jobs?.[0]?.thread_id || "";

  return `
    <div class="header">
      <div class="brand">
        <div class="brand-mark">CR</div>
        <div>
          <h1>Codex Code Review (${esc(r.mode || "standard")})</h1>
          <div class="sub mono">${esc(r.cwd || "")}</div>
        </div>
      </div>
      <div class="toolbar">
        ${canCallTools() ? `<button class="btn" data-action="open-dashboard">Dashboard</button>` : ""}
      </div>
    </div>

    <div class="verdict-banner verdict-${esc(r.verdict || "NEEDS_CHANGES")}">
      <div class="verdict-title">
        <span>${esc(r.verdict || "REVIEW")}</span>
        <span class="pill">${allFindings.length} finding(s)</span>
        ${(r.risk_signals || []).map((s) => `<span class="pill pill-warn">${esc(s)}</span>`).join("")}
      </div>
      <div style="margin-top:6px;white-space:pre-wrap">${esc(r.summary || "")}</div>
      ${
        r.usage
          ? `<div class="sub" style="margin-top:6px">Tokens: ${fmtNum(r.usage.input_tokens)} in (${fmtNum(r.usage.cached_input_tokens)} cached) · ${fmtNum(r.usage.output_tokens)} out</div>`
          : ""
      }
    </div>

    <div class="filter-bar">
      ${["ALL", "P0", "P1", "P2"]
        .map(
          (sev) =>
            `<button class="btn btn-sm ${state.sevFilter === sev ? "btn-active" : ""}" data-action="filter-sev" data-sev="${sev}">${sev}</button>`
        )
        .join("")}
      ${
        passes.length > 1
          ? ["ALL", ...passes]
              .map(
                (p) =>
                  `<button class="btn btn-sm ${state.passFilter === p ? "btn-active" : ""}" data-action="filter-pass" data-pass="${esc(p)}">${esc(p)}</button>`
              )
              .join("")
          : ""
      }
      <input class="search-input" type="search" placeholder="Filter by file, title, or detail..." value="${esc(state.searchQuery)}" data-action="search-findings" />
    </div>

    <div class="list">
      ${
        filtered.length === 0
          ? `<div class="empty">No findings match the current filter.</div>`
          : filtered
              .map((f, idx) => {
                const loc = f.file
                  ? `${f.file}${f.line ? `:${f.line}` : ""}`
                  : "?";
                return `
                  <div class="finding-card">
                    <div class="finding-head">
                      <div class="job-row-left">
                        <span class="pill ${sevPillClass(f.severity)}">${esc(f.severity || "P2")}</span>
                        ${f.pass ? `<span class="pill">${esc(f.pass)}</span>` : ""}
                        <button class="finding-loc" data-action="open-file" data-file="${esc(f.file || "")}" data-cwd="${esc(r.cwd || "")}">${esc(loc)}</button>
                      </div>
                      ${
                        canSendMessage()
                          ? `<button class="btn btn-sm btn-primary" data-action="fix-finding" data-idx="${idx}" data-thread="${esc(primaryThread)}">Ask to Fix</button>`
                          : ""
                      }
                    </div>
                    <div class="finding-title">${esc(f.title || "")}</div>
                    <div style="margin-top:4px;color:var(--tx-2)">${esc(f.detail || "")}</div>
                    ${f.fix ? `<div class="finding-fix"><strong>Fix:</strong> ${esc(f.fix)}</div>` : ""}
                  </div>`;
              })
              .join("")
      }
    </div>

    ${
      Array.isArray(r.next_steps) && r.next_steps.length > 0
        ? `<div class="card" style="margin-top:12px">
            <div class="card-title"><span>Next Steps</span></div>
            <ul style="margin:0;padding-left:18px">
              ${r.next_steps.map((s) => `<li>${esc(s)}</li>`).join("")}
            </ul>
          </div>`
        : ""
    }
  `;
}

function renderImagePreview() {
  const img = state.imagePreview;
  if (!img) return `<div class="empty">No generated assets loaded.</div>`;
  const files = img.saved_files || [];
  const stageClass =
    state.imageBackdrop === "dark"
      ? "stage-dark"
      : state.imageBackdrop === "light"
        ? "stage-light"
        : "stage-checker";

  return `
    <div class="header">
      <div class="brand">
        <div class="brand-mark">AI</div>
        <div>
          <h1>GPT-Image ${img.operation === "edit" ? "Edit" : "Generation"}</h1>
          <div class="sub">${esc(img.model)} · ${esc(img.output_format)}</div>
        </div>
      </div>
      <div class="toolbar">
        ${["checker", "light", "dark"]
          .map(
            (b) =>
              `<button class="btn btn-sm ${state.imageBackdrop === b ? "btn-active" : ""}" data-action="set-backdrop" data-backdrop="${b}">${b}</button>`
          )
          .join("")}
        ${canCallTools() ? `<button class="btn btn-sm" data-action="open-dashboard">Dashboard</button>` : ""}
      </div>
    </div>

    <div class="card" style="margin-bottom:12px">
      <div class="card-title"><span>Prompt</span></div>
      <div>${esc(img.prompt || "")}</div>
    </div>

    <div class="asset-grid">
      ${files
        .map((f) => {
          const entry = state.imageUrls.get(f.path);
          return `
            <div class="card">
              <div class="asset-stage ${stageClass}">
                ${
                  entry?.data_url
                    ? `<img src="${entry.data_url}" alt="${esc(f.path)}" />`
                    : entry?.error
                      ? `<span class="sub">${esc(entry.error)}</span>`
                      : `<span class="sub">Loading preview...</span>`
                }
              </div>
              <div class="kv-row" style="margin-top:8px">
                <span class="k">File</span>
                <span class="v">${esc(f.path)}</span>
              </div>
              <div class="kv-row">
                <span class="k">Size</span>
                <span class="v">${fmtBytes(f.bytes)}</span>
              </div>
              <div class="toolbar" style="margin-top:8px">
                <button class="btn btn-sm" data-action="open-file" data-file="${esc(f.path)}">Open File</button>
                ${
                  canSendMessage()
                    ? `<button class="btn btn-sm btn-primary" data-action="iterate-image" data-file="${esc(f.path)}">Iterate / Edit</button>`
                    : ""
                }
              </div>
            </div>`;
        })
        .join("")}
    </div>
  `;
}

function render() {
  let content = "";
  if (state.view === "code_review") {
    content = renderCodeReview();
  } else if (state.view === "image_preview") {
    content = renderImagePreview();
  } else if (state.view === "dashboard") {
    content = renderDashboard();
  } else {
    content = `<div class="empty">Connecting to OpenAI &amp; Codex Suite...</div>`;
  }

  root.innerHTML = `<div class="app-shell">${content}</div>${
    state.toast ? `<div class="toast">${esc(state.toast)}</div>` : ""
  }`;
}

root.addEventListener("click", (e) => {
  const target = e.target.closest("[data-action]");
  if (!target) return;
  const action = target.dataset.action;

  if (action === "cancel-job") {
    e.stopPropagation();
    cancelJob(target.dataset.jobId);
    return;
  }
  if (action === "toggle-job") {
    if (e.target.closest("[data-stop-prop]")) return;
    loadJobDetail(target.dataset.jobId);
    return;
  }
  if (action === "refresh") {
    refreshDashboard({ diagnose: false });
  } else if (action === "doctor") {
    refreshDashboard({ diagnose: true });
  } else if (action === "prune") {
    pruneOldJobs();
  } else if (action === "open-dashboard") {
    state.view = "dashboard";
    refreshDashboard({ diagnose: false });
  } else if (action === "filter-sev") {
    state.sevFilter = target.dataset.sev;
    render();
  } else if (action === "filter-pass") {
    state.passFilter = target.dataset.pass;
    render();
  } else if (action === "set-backdrop") {
    state.imageBackdrop = target.dataset.backdrop;
    render();
  } else if (action === "open-file") {
    e.stopPropagation();
    openFileInAuxPane(target.dataset.file, target.dataset.cwd);
  } else if (action === "resume-thread") {
    e.stopPropagation();
    sendChatPrompt(
      `Continue Codex thread \`${target.dataset.threadId}\` in \`${target.dataset.cwd}\` via \`codex_resume\`.`
    );
  } else if (action === "fork-thread") {
    e.stopPropagation();
    sendChatPrompt(
      `Fork Codex thread \`${target.dataset.threadId}\` in \`${target.dataset.cwd}\` via \`codex_fork\` to explore an alternative approach.`
    );
  } else if (action === "iterate-image") {
    e.stopPropagation();
    sendChatPrompt(
      `Edit the generated image at \`${target.dataset.file}\` using \`openai_image_edit\`: `
    );
  } else if (action === "fix-finding") {
    e.stopPropagation();
    const r = state.review;
    const allFindings = Array.isArray(r?.findings) ? r.findings : [];
    const q = state.searchQuery.trim().toLowerCase();
    const filtered = allFindings.filter((f) => {
      if (state.sevFilter !== "ALL" && f.severity !== state.sevFilter) return false;
      if (state.passFilter !== "ALL" && f.pass !== state.passFilter) return false;
      if (q) {
        const hay = `${f.file} ${f.title} ${f.detail} ${f.fix}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const finding = filtered[Number(target.dataset.idx)];
    if (!finding) return;
    const loc = `${finding.file || "?"}${finding.line ? `:${finding.line}` : ""}`;
    const threadHint = target.dataset.thread
      ? ` (you may continue Codex thread \`${target.dataset.thread}\`)`
      : "";
    sendChatPrompt(
      `Please fix this ${finding.severity} review finding at \`${loc}\`${threadHint}:\n- **${finding.title}**: ${finding.detail}\n- Suggested fix: ${finding.fix || "N/A"}`
    );
  }
});

root.addEventListener("change", (e) => {
  const target = e.target.closest("[data-action='change-period']");
  if (target) {
    state.period = target.value;
    refreshDashboard({ diagnose: false });
  }
});

root.addEventListener("input", (e) => {
  const target = e.target.closest("[data-action='search-findings']");
  if (target) {
    state.searchQuery = target.value;
    render();
    const el = root.querySelector("[data-action='search-findings']");
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }
});

function applyHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }
}

// Register handlers BEFORE app.connect() so no initial notification is missed
app.ontoolinput = () => {
  if (state.view === "loading") {
    render();
  }
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    ingestStructuredPayload(result.structuredContent);
  }
};

app.ontoolcancelled = () => {
  showToast("Tool call cancelled");
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

async function init() {
  render();
  await app.connect();
  applyHostContext(app.getHostContext());
  // If no tool result arrives shortly (e.g. direct entrypoint launch), fetch dashboard state
  setTimeout(() => {
    if (state.view === "loading" && canCallTools()) {
      refreshDashboard({ diagnose: false });
    }
  }, 400);
}

init().catch((err) => {
  root.innerHTML = `<div class="app-shell"><div class="empty">Failed to initialize OpenAI &amp; Codex UI: ${esc(err?.message || err)}</div></div>`;
});
