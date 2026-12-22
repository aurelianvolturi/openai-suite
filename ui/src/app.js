import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

const root = document.getElementById("root");
const app = new App({ name: "openai-suite-ui", version: "2.2.0" }, {});
const views = { dashboard: "Dashboard", code_review: "Review", image_preview: "Images" };
const periods = ["today", "7d", "30d", "all"];
const PAGE_SIZE = 30;
const MAX_PAGE_SIZE = 100;
const POLL_DELAY = 3500;
const IDLE_POLL_DELAY = 10000;
const FOCUS_REFRESH_COOLDOWN = 2500;
const DASHBOARD_TAB_REFRESH_COOLDOWN = 3000;
const MEDIA_FILE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif|mp3|wav|opus|flac|aac|m4a|ogg|pcm|mp4|webm|mov|m4v|mkv|pdf)$/i;

const state = {
  view: "dashboard",
  connected: false,
  period: "30d",
  includeLocalSessions: true,
  dashboard: null,
  jobsLoadedTarget: PAGE_SIZE,
  dashboardBusy: false,
  dashboardError: "",
  dashboardUnavailable: false,
  doctorBusy: false,
  doctorDismissed: false,
  doctorError: "",
  fileError: null,
  review: null,
  recentReviews: [],
  inlineReviews: new Map(),
  selectedReviewId: null,
  followLatestReview: true,
  severity: "ALL",
  pass: "ALL",
  search: "",
  selectedFindings: new Set(),
  imagePreview: null,
  imageUrls: new Map(),
  imageBackdrop: "checker",
  openPrompts: new Set(),
  drafts: new Map(),
  comparisons: new Map(),
  notices: new Map(),
  job: null
};

let toolArguments;
let toolEventSeen = false;
let toolView;
let fallbackTimer;
let dashboardGeneration = 0;
let dashboardRequest;
let lastDashboardSyncAt = -Infinity;
let lastReviewSyncAt = -Infinity;
let pollTimer;
let pollDelay;
let polling = false;
let pageInactive = false;
let toastTimer;
let jobTriggerId;

root.innerHTML = `
  <div class="app-shell">
    <header class="app-header">
      <h1>OpenAI &amp; Codex Suite</h1>
      <div class="tabs" role="tablist" aria-label="Suite views">
        ${Object.entries(views).map(([view, label]) => `
          <button type="button" class="tab" id="tab-${view}" role="tab" aria-controls="panel-${view}"
            data-action="switch-view" data-view="${view}">${label}</button>`).join("")}
      </div>
    </header>
    ${Object.keys(views).map((view) => `
      <section id="panel-${view}" role="tabpanel" aria-labelledby="tab-${view}" tabindex="0" hidden></section>
    `).join("")}
  </div>
  <dialog class="job-dialog" aria-labelledby="job-dialog-title">
    <div class="dialog-header">
      <div class="dialog-heading"></div>
      <button class="btn" data-action="close-job" autofocus>Close</button>
    </div>
    <div class="dialog-body">
      <div class="job-overview"></div>
      <section class="live-log-card" aria-labelledby="live-log-title">
        <header class="live-log-banner">
          <div class="live-log-heading">
            <div class="live-log-title">
              <h3 id="live-log-title">Live Log Tail</h3>
              <span class="pill log-badge log-badge-ok live" hidden>Live</span>
            </div>
            <p class="live-log-status" role="status"></p>
          </div>
          <div class="live-log-actions">
            <button type="button" class="btn btn-sm" data-action="refresh-job-log"
              aria-label="Refresh job activity log">Refresh</button>
          </div>
        </header>
        <div class="live-log-content"></div>
      </section>
    </div>
  </dialog>
  <div class="toast" role="status" hidden></div>`;

const dialog = root.querySelector("dialog");
const imagePanel = root.querySelector("#panel-image_preview");
const logRefresh = root.querySelector('[data-action="refresh-job-log"]');
const toast = root.querySelector(".toast");
const viewTabs = [...root.querySelectorAll(".tab")];

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function string(value) {
  return typeof value === "string" ? value : "";
}

const numbers = new Intl.NumberFormat();
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const percentages = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
const logTimes = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
});

function fmtNum(value) {
  return numbers.format(Number(value) || 0);
}

function fmtUsd(value) {
  return value == null || !Number.isFinite(Number(value)) ? "—" : dollars.format(Number(value));
}

function fmtCache({ input_tokens, cached_input_tokens, cache_hit_ratio, cache_hit_pct } = {}) {
  const ratio = cache_hit_ratio ?? (cache_hit_pct != null ? cache_hit_pct / 100 :
    Number(cached_input_tokens || 0) / Number(input_tokens || 0));
  return percentages.format(Number.isFinite(ratio) ? ratio : 0);
}

function tokenCount(usage) {
  return Number(usage?.total_tokens ?? 0) ||
    Number(usage?.input_tokens || 0) + Number(usage?.output_tokens || 0);
}

function fmtBytes(bytes) {
  if (bytes == null) return "—";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function fmtTime(iso) {
  if (!iso || !Number.isFinite(Date.parse(iso))) return "";
  return new Date(iso).toLocaleString([], {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
  });
}

function formatSpeed(tokPerSec) {
  if (!Number.isFinite(tokPerSec) || tokPerSec <= 0) return null;
  if (tokPerSec < 0.1) return "<0.1 tok/s";
  return `${tokPerSec >= 100 ? Math.round(tokPerSec) : tokPerSec.toFixed(1)} tok/s`;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  if (Math.round(ms) < 1000) return `${Math.round(ms)}ms`;
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const seconds = Math.floor(tenths / 10);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function jobDuration(job) {
  if (Object.hasOwn(job, "duration_ms")) return formatDuration(job.duration_ms);
  const end = job.finished_at ? Date.parse(job.finished_at) : job.status === "running" ? Date.now() : NaN;
  return formatDuration(Math.max(0, end - Date.parse(job.started_at)));
}

function showToast(message) {
  const parent = dialog.open ? dialog : root;
  if (toast.parentElement !== parent) parent.append(toast);
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 2800);
}

function resultText(result) {
  return list(result?.content).filter((block) => block?.type === "text")
    .map((block) => string(block.text)).filter(Boolean).join("\n");
}

function toolFailure(result, fallback) {
  return new Error(string(result?.structuredContent?.error) || resultText(result) || fallback);
}

function toolUnavailable(error) {
  return [-32601, -32602].includes(error?.code) ||
    /^(?:MCP error )?-3260[12]:|\b(?:unknown tool|tool (?:[^\s]+ )?(?:not found|not available|unavailable|disabled)|method not found)\b/i
      .test(error?.message);
}

function canCallTools() {
  return state.connected && Boolean(app.getHostCapabilities()?.serverTools);
}

function canRefreshDashboard() {
  return canCallTools() && !state.dashboardUnavailable;
}

function canManageJobs() {
  return canCallTools() && state.dashboard && state.dashboard.can_manage_jobs !== false;
}

function canSendMessage() {
  return state.connected && Boolean(app.getHostCapabilities()?.message);
}

function canAttachContext() {
  return state.connected && Boolean(app.getHostCapabilities()?.updateModelContext);
}

async function callTool(name, args, options) {
  const res = await app.callServerTool({ name, arguments: args }, options);
  if (res?.isError) throw toolFailure(res, "The server reported an error.");
  return res?.structuredContent;
}

function encodePathname(pathname, alreadyEncoded = false) {
  return pathname.split("/").map((segment, index) => {
    if (index <= 1 && /^[a-z]:$/i.test(segment)) return segment;
    const encoded = encodeURIComponent(segment);
    return alreadyEncoded ? encoded.replace(/%25([\da-f]{2})/gi, "%$1") : encoded;
  }).join("/");
}

function fileUri(filename, cwd) {
  if (/^file:\/\//i.test(filename)) {
    const [, authority, pathname = "/"] = /^file:\/\/([^/]*)(\/.*)?$/is.exec(filename);
    return new URL(`file://${authority}${encodePathname(pathname, true)}`).href;
  }
  if (/^[a-z]:[\\/]/i.test(filename)) {
    return `file:///${encodePathname(filename.replace(/\\/g, "/"))}`;
  }
  if (/^(?:\\\\|\/\/)[^\\/]+[\\/]/.test(filename)) {
    const [host, ...segments] = filename.slice(2).replace(/\\/g, "/").split("/");
    return new URL(`file://${host}/${encodePathname(segments.join("/"))}`).href;
  }
  if (filename.startsWith("/")) return `file://${encodePathname(filename)}`;
  if (!cwd) throw new Error("A working directory is required for this relative path.");
  const base = fileUri(cwd);
  const relative = /^[a-z]:[\\/]|^file:\/\/\/\w:|^(?:\\\\|\/\/)/i.test(cwd)
    ? filename.replace(/\\/g, "/") : filename;
  return new URL(encodePathname(relative), `${base.replace(/\/$/, "")}/`).href;
}

async function openFileInAuxPane(filename, cwd) {
  const res = await app.request({
    method: "com.google.antigravity/toggle-aux-pane",
    params: { tabType: "fileView", uri: fileUri(filename, cwd) }
  }, z.object({ isError: z.boolean().optional() }).passthrough());
  if (res?.isError || res?.error) throw new Error(string(res.error?.message) || string(res.error) ||
    string(res.message) || resultText(res) || "The Antigravity file pane could not display the file.");
}

function localFilePath(filePath, cwd) {
  if (/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(filePath)) return filePath;
  if (!cwd && !/^file:\/\//i.test(filePath)) return filePath;
  const uri = new URL(fileUri(filePath, cwd));
  const pathname = decodeURIComponent(uri.pathname);
  if (uri.hostname) return `//${uri.hostname}${pathname}`;
  return /^\/[a-z]:\//i.test(pathname) ? pathname.slice(1) : pathname;
}

async function openFile(filePath, options = {}) {
  if (!filePath) return;
  const { cwd, preferOs, reveal = false, origin } = options;
  const osFirst = preferOs || reveal || MEDIA_FILE.test(filePath);
  let path = filePath;
  let serverError;
  const openInOs = async () => {
    path = localFilePath(filePath, cwd);
    if (!canCallTools()) throw new Error("The system viewer is unavailable in this host.");
    const res = await app.callServerTool({
      name: "app_open_local_file",
      arguments: { path, reveal: Boolean(reveal) }
    });
    if (res?.isError || !res?.structuredContent?.ok || !res.structuredContent.opened) {
      throw toolFailure(res, "The server did not confirm that the file opened.");
    }
    showToast(reveal ? "Opened containing folder" : "Opened in system viewer");
  };
  const openInPane = () => openFileInAuxPane(filePath, cwd);
  try {
    if (osFirst) {
      try {
        await openInOs();
      } catch (error) {
        if (reveal || (canCallTools() && !toolUnavailable(error))) throw error;
        serverError = error;
        await openInPane();
      }
    } else {
      try {
        await openInPane();
      } catch {
        await openInOs();
      }
    }
    if (state.fileError && state.fileError.origin === origin) {
      state.fileError = null;
      render();
      if (state.job) renderJobDialog();
    }
  } catch (error) {
    const reason = serverError
      ? [serverError.message, toolUnavailable(serverError) ? error.message : ""].filter(Boolean).join("\n")
      : error.message;
    state.fileError = { origin, path, reason, reveal };
    render();
    if (state.job) renderJobDialog();
  }
}

async function copyText(text, success, fallback) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Some hosts embed the app without the Clipboard API permission.
    const active = document.activeElement;
    const field = document.createElement("textarea");
    field.value = text;
    field.readOnly = true;
    field.className = "clipboard-field";
    (dialog.open ? dialog : document.body).append(field);
    let copied = false;
    try {
      field.select();
      copied = document.execCommand?.("copy");
    } catch {
      // The text remains selectable when the host blocks copying.
    } finally {
      field.remove();
      active?.focus({ preventScroll: true });
    }
    if (!copied) {
      showToast(fallback);
      return;
    }
  }
  showToast(success);
}

async function sendChatPrompt(text, { background = false } = {}) {
  if (!canSendMessage()) return false;
  try {
    const res = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text }],
      ...(background ? { _meta: { "com.google.antigravity/message": { target: "new" } } } : {})
    });
    if (res?.isError) throw new Error(resultText(res) || "The host rejected the message.");
    showToast(background ? "Sent to a new conversation" : "Sent to conversation");
    return true;
  } catch (error) {
    showToast(`Send failed. ${error.message}`);
    return false;
  }
}

async function attachContext(text, title) {
  if (!canAttachContext()) return;
  try {
    const res = await app.updateModelContext({
      content: [{ type: "text", text, _meta: { "openai/title": title } }]
    });
    if (res?.isError) throw new Error(resultText(res) || "The host rejected the context update.");
    showToast("Attached to context");
  } catch (error) {
    showToast(`Context attachment failed. ${error.message}`);
  }
}

function invalidateDashboard() {
  dashboardGeneration += 1;
  dashboardRequest?.abort();
  dashboardRequest = null;
  state.dashboardBusy = false;
}

function updateDashboard(snapshot) {
  const dashboard = state.dashboard;
  const previous = new Map(list(dashboard?.recent_assets).filter(Boolean).map((asset) =>
    [imageKey(asset), asset.created_at]));
  for (const asset of list(snapshot.recent_assets)) {
    if (asset && previous.has(imageKey(asset)) && previous.get(imageKey(asset)) !== asset.created_at) {
      invalidateImage(asset);
    }
  }
  updateRecentReviews(snapshot.recent_reviews);
  state.dashboard = {
    ...snapshot,
    recent_reviews: state.recentReviews,
    openai_api_key_configured: snapshot.openai_api_key_configured ?? dashboard?.openai_api_key_configured,
    openai_api_key_source: snapshot.openai_api_key_source ?? dashboard?.openai_api_key_source,
    openai_api_disabled: snapshot.openai_api_disabled ?? dashboard?.openai_api_disabled,
    doctor: snapshot.doctor ?? dashboard?.doctor
  };
  lastDashboardSyncAt = Date.now();
}

function dashboardFingerprint(dashboard) {
  if (!dashboard) return "";
  const usage = dashboard.usage_summary;
  return JSON.stringify([
    dashboard.codex_binary, dashboard.codex_installed, dashboard.codex_authenticated, dashboard.codex_version,
    dashboard.codex_auth_status, dashboard.codex_defaults?.model, dashboard.codex_defaults?.model_reasoning_effort,
    dashboard.codex_defaults?.service_tier,
    dashboard.resolved_family_models?.sol, dashboard.resolved_family_models?.astra,
    dashboard.resolved_family_models?.terra, dashboard.resolved_family_models?.luna,
    dashboard.openai_api_key_configured, dashboard.openai_api_key_source, dashboard.openai_api_disabled,
    dashboard.openai_base_url, dashboard.can_manage_jobs,
    dashboard.active_job_count, dashboard.total_jobs_count, Array.isArray(dashboard.recent_jobs),
    list(dashboard.recent_jobs).filter((job) => job?.job_id).map((job) => [
      job.job_id, job.status, job.updated_at, job.started_at, job.finished_at,
      job.source, job.model, job.subcommand, job.effort, job.service_tier, job.speed_tier_label,
      job.output_tokens_per_sec, job.tokens_per_sec, Object.hasOwn(job, "duration_ms"), job.duration_ms,
      job.estimated_api_usd,
      job.usage, job.incremental_usage, job.retries_429
    ]),
    usage?.totals, usage?.pools, usage?.by_model_costs, usage?.skipped_compressed_sessions_count, usage?.corrupt_sessions_count,
    Array.isArray(dashboard.recent_assets),
    list(dashboard.recent_assets).map((asset) => [
      asset?.path, asset?.asset_id, asset?.id, asset?.created_at, asset?.model, asset?.operation,
      asset?.bytes, asset?.prompt, asset?.source_image_path, asset?.source_asset_id
    ]),
    list(dashboard.recent_reviews).map((review) => [
      review.review_id, review.created_at, review.verdict, list(review.findings).length
    ]),
    Boolean(dashboard.doctor), dashboard.doctor?.checked_at
  ], (_, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
    : value);
}

function mergeJobs(pages) {
  const byId = new Map();
  for (const jobs of pages) {
    for (const job of list(jobs)) if (job?.job_id) byId.set(job.job_id, job);
  }
  return [...byId.values()].sort((a, b) =>
    Number(b.status === "running") - Number(a.status === "running") ||
    string(b.updated_at || b.finished_at || b.started_at)
      .localeCompare(string(a.updated_at || a.finished_at || a.started_at))
  );
}

async function refreshDashboard({ diagnose = false, more = false, quiet = false } = {}) {
  if (!canRefreshDashboard()) return;
  const previous = state.dashboard;
  const previousError = state.dashboardError;
  const previousBusy = state.dashboardBusy;
  invalidateDashboard();
  const generation = dashboardGeneration;
  const request = new AbortController();
  dashboardRequest = request;
  state.dashboardBusy = !quiet;
  if (!quiet) state.dashboardError = "";
  if ((state.view === "dashboard" && !quiet) || state.view === "code_review") render();
  try {
    const args = { period: state.period, include_local_sessions: state.includeLocalSessions, diagnose };
    const getPage = async (limit, offset, includeDiagnostics = false) => {
      const page = await callTool("app_refresh_dashboard",
        { ...args, diagnose: includeDiagnostics && diagnose, limit, offset }, { signal: request.signal });
      if (!Array.isArray(page?.recent_jobs)) throw new Error("No dashboard data was returned.");
      return page;
    };
    const shown = list(previous?.recent_jobs).length;
    const target = more ? shown + PAGE_SIZE : state.jobsLoadedTarget;
    let snapshot = await getPage(more ? PAGE_SIZE : Math.min(target, MAX_PAGE_SIZE), more ? shown : 0, true);
    let jobs = mergeJobs(more ? [previous?.recent_jobs, snapshot.recent_jobs] : [snapshot.recent_jobs]);
    if (more && jobs.length < Math.min(target, snapshot.total_jobs_count)) {
      snapshot = await getPage(Math.min(target, MAX_PAGE_SIZE), 0);
      jobs = mergeJobs([snapshot.recent_jobs]);
    }
    let offset = jobs.length;
    while (offset < Math.min(target, snapshot.total_jobs_count)) {
      const page = await getPage(Math.min(MAX_PAGE_SIZE, target - offset), offset);
      if (!page.recent_jobs.length) break;
      jobs = mergeJobs([jobs, page.recent_jobs]);
      offset += page.recent_jobs.length;
    }
    if (generation !== dashboardGeneration) return;
    updateDashboard({ ...snapshot, recent_jobs: jobs });
    state.dashboardError = "";
    state.jobsLoadedTarget = target;
    return snapshot;
  } catch (error) {
    if (generation !== dashboardGeneration) return;
    if (/^(?:MCP error -32602: )?Tool app_refresh_dashboard (?:not found|disabled)[.!]?$/i.test(error.message.trim())) {
      state.dashboardUnavailable = true;
      state.dashboardError = "";
    } else if (!diagnose) {
      state.dashboardError = error.message;
    }
    if (diagnose) throw error;
  } finally {
    if (generation === dashboardGeneration) {
      state.dashboardBusy = false;
      dashboardRequest = null;
      if (state.view === "code_review") {
        render();
      } else if (state.view === "dashboard" || state.view === "image_preview") {
        const shouldRender = !quiet || previousBusy || state.dashboardUnavailable || previousError !== state.dashboardError ||
          (previous !== state.dashboard && dashboardFingerprint(previous) !== dashboardFingerprint(state.dashboard));
        if (shouldRender) render();
      }
      schedulePoll();
    }
  }
}

async function runDoctor() {
  if (state.doctorBusy || !canCallTools()) return;
  state.doctorBusy = true;
  state.doctorDismissed = false;
  state.doctorError = "";
  render();
  try {
    let doctor;
    try {
      doctor = (await callTool("app_run_doctor", {}))?.doctor;
    } catch (error) {
      if (!toolUnavailable(error)) throw error;
      if (!canRefreshDashboard()) throw new Error("Health checks are unavailable in this host.");
      const snapshot = await refreshDashboard({ diagnose: true, quiet: true });
      if (!snapshot) return;
      doctor = snapshot.doctor;
    }
    if (!doctor || typeof doctor !== "object") throw new Error("No health report was returned.");
    state.dashboard = { ...state.dashboard, doctor };
  } catch (error) {
    state.doctorError = error.message;
  } finally {
    state.doctorBusy = false;
    if (state.view === "dashboard") render();
  }
}

function schedulePoll() {
  const refreshable = canRefreshDashboard();
  const active = (refreshable && Number(state.dashboard?.active_job_count) > 0) ||
    state.job?.job.status === "running";
  const idle = state.view === "dashboard" && refreshable;
  if ((!active && !idle) || document.hidden || pageInactive || !canCallTools()) {
    stopPolling();
    return;
  }
  const delay = active ? POLL_DELAY : IDLE_POLL_DELAY;
  if (polling || (pollTimer && pollDelay === delay)) return;
  stopPolling();
  pollDelay = delay;
  pollTimer = setTimeout(async () => {
    pollTimer = null;
    polling = true;
    try {
      await Promise.all([
        dashboardRequest || !canRefreshDashboard() ? null : refreshDashboard({ quiet: true }),
        state.job?.job.status === "running" ? refreshJob(state.job) : null
      ]);
    } finally {
      polling = false;
      schedulePoll();
    }
  }, delay);
}

function stopPolling() {
  clearTimeout(pollTimer);
  pollTimer = null;
}

function hidePage() {
  pageInactive = true;
  clearTimeout(fallbackTimer);
  stopPolling();
  invalidateDashboard();
}

function refreshDashboardIfStale(cooldown) {
  if (state.view === "dashboard" && !document.hidden && !pageInactive &&
      canRefreshDashboard() && !dashboardRequest && Date.now() - lastDashboardSyncAt >= cooldown) {
    void refreshDashboard({ quiet: true });
  }
}

function resumePolling() {
  refreshDashboardIfStale(FOCUS_REFRESH_COOLDOWN);
  schedulePoll();
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopPolling();
    return;
  }
  resumePolling();
});
window.addEventListener("focus", resumePolling);
window.addEventListener("pagehide", hidePage);
window.addEventListener("beforeunload", hidePage);
window.addEventListener("pageshow", () => {
  pageInactive = false;
  schedulePoll();
});

function refreshReviewsIfStale() {
  if (canRefreshDashboard() && !dashboardRequest &&
      Date.now() - lastReviewSyncAt >= DASHBOARD_TAB_REFRESH_COOLDOWN) {
    void refreshDashboard({ quiet: true });
  }
}

function selectView(view) {
  if (!Object.hasOwn(views, view) || (view === state.view && view !== "code_review")) return;
  if (view === "image_preview") invalidateDashboard();
  state.view = view;
  if (state.job) closeJob();
  if (view === "code_review") refreshReviewsIfStale();
  render();
  if (view === "dashboard") {
    refreshDashboardIfStale(DASHBOARD_TAB_REFRESH_COOLDOWN);
  } else if (view === "image_preview" && !Array.isArray(state.dashboard?.recent_assets)) {
    void refreshDashboard({ quiet: Boolean(state.dashboard) });
  }
  schedulePoll();
}

function openJob(jobId) {
  const summary = list(state.dashboard?.recent_jobs).find((job) => job?.job_id === jobId);
  if (!summary) return;
  redraw(dialog.querySelector(".live-log-content"), "");
  const current = {
    job: summary,
    loading: true,
    logFilter: "all",
    expandedLogIds: new Set(),
    rawLogOpen: false,
    logScrolls: new Map()
  };
  state.job = current;
  jobTriggerId = jobId;
  renderJobDialog();
  dialog.querySelector(".dialog-body").scrollTop = 0;
  dialog.showModal();
  void refreshJob(current);
  schedulePoll();
}

function closeJob() {
  if (dialog.open) dialog.close();
  state.job = null;
  schedulePoll();
}

dialog.addEventListener("close", () => {
  if (dialog.open) return;
  state.job = null;
  const trigger = root.querySelector(`[data-focus="${CSS.escape(`job-${jobTriggerId}`)}"]`);
  if (state.view === "dashboard") trigger?.focus({ preventScroll: true });
  schedulePoll();
});

function rememberLogDisclosure(current, disclosure) {
  if (disclosure.matches(".log-raw")) {
    current.rawLogOpen = disclosure.open;
  } else if (disclosure.matches(".log-entry-detail")) {
    const id = disclosure.dataset.entryId;
    if (disclosure.open) current.expandedLogIds.add(id);
    else current.expandedLogIds.delete(id);
  }
}

dialog.addEventListener("toggle", (event) => {
  if (state.job && event.target instanceof HTMLDetailsElement) {
    rememberLogDisclosure(state.job, event.target);
  }
}, true);

async function refreshJob(current) {
  if (current.refreshing) return;
  current.refreshing = true;
  const refreshHadFocus = document.activeElement === logRefresh;
  logRefresh.disabled = true;
  const jobId = current.job.job_id;
  const loadTail = async () => {
    try {
      const tail = await callTool("app_tail_job_log", { job_id: jobId, tail_lines: 80, max_chars: 16000 });
      if (!tail) throw new Error("No log data was returned.");
      current.tail = tail;
      current.tailError = "";
    } catch (error) {
      current.tailError = error.message;
    }
    if (state.job === current) renderJobDialog();
  };
  const loadDetail = async () => {
    try {
      if (!canCallTools()) throw new Error("Job details are unavailable in this host.");
      const result = await callTool("app_get_job_detail", { job_id: jobId });
      if (!result?.job) throw new Error("No job details were returned.");
      const status = current.job.status === "cancelled" ? "cancelled" : result.job.status;
      current.job = { ...current.job, ...result.job, status };
      current.error = "";
    } catch (error) {
      current.error = error.message;
    } finally {
      current.loading = false;
      if (state.job === current) renderJobDialog();
    }
  };
  try {
    await Promise.all([loadDetail(), canCallTools() ? loadTail() : null]);
  } finally {
    current.refreshing = false;
    if (state.job === current) {
      logRefresh.disabled = !canCallTools();
      if (refreshHadFocus && [document.body, dialog].includes(document.activeElement)) {
        logRefresh.focus({ preventScroll: true });
      }
      schedulePoll();
    }
  }
}

async function cancelJob() {
  const current = state.job;
  if (!current || current.cancelling) return;
  current.cancelling = true;
  renderJobDialog();
  try {
    const result = await callTool("app_cancel_job", { job_id: current.job.job_id });
    if (result?.cancelled === true) {
      current.job = { ...current.job, status: "cancelled", finished_at: new Date().toISOString() };
      current.cancelNotice = { title: "Job cancelled", tone: "info" };
      showToast("Job cancelled");
    } else {
      current.cancelNotice = { title: "The job is no longer running.", tone: "warning" };
      showToast("The job is no longer running.");
    }
    if (state.job === current) renderJobDialog();
    await Promise.all([refreshJob(current), refreshDashboard({ quiet: true })]);
  } catch (error) {
    current.cancelNotice = { title: "Cancel failed", text: error.message, tone: "error" };
    showToast(`Cancel failed. ${error.message}`);
  } finally {
    current.cancelling = false;
    if (state.job === current) renderJobDialog();
  }
}

async function pruneOldJobs() {
  try {
    const result = await callTool("app_prune_jobs", {});
    if (!result) throw new Error("No prune result was returned.");
    showToast(`Pruned ${fmtNum(result.removed_jobs)} jobs and ${fmtNum(result.removed_files)} files`);
    await refreshDashboard();
  } catch (error) {
    showToast(`Prune failed. ${error.message}`);
  }
}

function statusPill(status) {
  const styles = { running: "pill-info live", completed: "pill-ok", cancelled: "pill-warn",
    timed_out: "pill-warn", interrupted: "pill-warn", failed: "pill-err" };
  return `<span class="pill ${Object.hasOwn(styles, status) ? styles[status] : ""}">${esc(string(status).replaceAll("_", " ") || "unknown")}</span>`;
}

function tierBadge(job) {
  const tiers = { fast: "⚡ Fast", ultrafast: "⚡ UltraFast", flex: "Flex" };
  const label = string(job.speed_tier_label).toLowerCase();
  const service = string(job.service_tier).toLowerCase().replace(/^priority$/, "fast");
  const tier = Object.hasOwn(tiers, label) ? label : service;
  return Object.hasOwn(tiers, tier) ? `<span class="tier-badge tier-${esc(tier)}">${esc(tiers[tier])}</span>` : "";
}

function jobSpeedChip(job) {
  const speed = formatSpeed(job.output_tokens_per_sec);
  if (!speed) return "";
  const title = [
    `Generation speed: ${speed}`,
    `Total throughput: ${formatSpeed(job.tokens_per_sec) ?? "Unavailable"}`,
    `Duration: ${jobDuration(job) ?? "Unavailable"}`
  ].join("\n");
  return `<span class="job-speed" title="${esc(title)}">${esc(speed)}</span>`;
}

function apiKeyPill(dashboard) {
  if (dashboard.openai_api_disabled) {
    return '<span class="pill" title="OpenAI Platform API server is disabled (Codex-only mode)">API disabled</span>';
  }
  if (dashboard.openai_api_key_configured) {
    const sources = { setup: "Antigravity settings", env: "Shell environment", file: "Local config file" };
    const source = dashboard.openai_api_key_source;
    const title = Object.hasOwn(sources, source) ? sources[source] : "OpenAI Platform API key is configured";
    return `<span class="pill pill-ok" title="${esc(title)}">API key ready</span>`;
  }
  return '<span class="pill pill-warn" title="Optional — Codex CLI works on your ChatGPT subscription without an API key. Add OPENAI_API_KEY in plugin settings for GPT-Image, Responses API, or Audio.">No API key</span>';
}

function kv(label, value) {
  return `<div class="kv-row"><span class="k">${esc(label)}</span><span class="v">${esc(value)}</span></div>`;
}

function dashboardControls() {
  return `<div class="toolbar">
    ${canRefreshDashboard() ? `<button class="btn" data-action="refresh" data-focus="refresh" ${state.dashboardBusy ? "disabled" : ""}>Refresh</button>` : ""}
    ${canCallTools() ? `<button type="button" class="btn health-button" data-action="doctor" data-focus="doctor"
      aria-label="Run system health check" aria-disabled="${state.doctorBusy}">
      ${healthIcon("shield")}${state.doctorBusy ? "Checking…" : "Health Check"}
    </button>` : ""}
    ${canRefreshDashboard() && canManageJobs() ? `<button class="btn" data-action="prune" data-focus="prune" ${state.dashboardBusy ? "disabled" : ""}>Prune old jobs</button>` : ""}
  </div>`;
}

function healthIcon(kind) {
  const icons = {
    shield: '<path d="M12 22c5-2.5 8-5.5 8-11V5l-8-3-8 3v6c0 5.5 3 8.5 8 11Z"/><path d="m9 12 2 2 4-4"/>',
    ok: '<circle cx="12" cy="12" r="9"/><path d="m8 12 2.5 2.5L16 9"/>',
    warn: '<path d="M10.3 4.5a2 2 0 0 1 3.4 0l7.9 13A2 2 0 0 1 19.9 20H4.1a2 2 0 0 1-1.7-2.5Z"/><path d="M12 9v4m0 3h.01"/>',
    error: '<circle cx="12" cy="12" r="9"/><path d="m9 9 6 6m0-6-6 6"/>'
  };
  return `<svg class="health-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[kind]}</svg>`;
}

function renderHealthCheck(check) {
  const status = ["ok", "warn", "error"].includes(check.status) ? check.status : "warn";
  const label = { ok: "OK", warn: "Attention", error: "Issue" }[status];
  return `<li class="health-check health-${status}">
    ${healthIcon(status)}
    <div class="health-check-copy">
      <div class="health-check-title"><h3>${esc(check.title || "System check")}</h3>
        <span class="pill health-pill">${label}</span>
      </div>
      ${check.summary ? `<p>${esc(check.summary)}</p>` : ""}
      ${check.detail ? `<p class="sub health-detail">${esc(check.detail)}</p>` : ""}
      ${check.fix ? `<div class="health-fix"><strong>How to fix</strong><p>${esc(check.fix)}</p></div>` : ""}
    </div>
  </li>`;
}

function renderSystemHealth(doctor) {
  if (state.doctorDismissed || !(doctor || state.doctorBusy || state.doctorError)) return "";
  const status = { healthy: "ok", warning: "warn", error: "error" };
  const tone = Object.hasOwn(status, doctor?.overall_status) ? status[doctor.overall_status] : "neutral";
  const checks = Array.isArray(doctor?.checks) ? doctor.checks.filter((check) => check && typeof check === "object") : null;
  const summary = doctor?.summary;
  const time = fmtTime(doctor?.checked_at);
  const raw = checks ? doctor.raw : doctor?.raw ?? doctor;
  const rawCounts = doctor?.raw_checks_summary;
  return `<section class="health-card section-gap" aria-labelledby="health-title">
    <header class="health-banner health-${tone}">
      <div>
        <div class="health-heading">
          ${healthIcon(tone === "neutral" ? "shield" : tone)}
          <div>
            <h2 id="health-title">System Health</h2>
            <p class="health-headline" role="status">${esc(doctor?.headline || (state.doctorBusy
              ? "Checking your setup…" : doctor ? "Diagnostics are ready to view" : "Health check could not finish"))}</p>
          </div>
        </div>
        ${Number.isFinite(summary?.ok) ? `<div class="toolbar health-counts">
          <span class="pill pill-ok">${fmtNum(summary.ok)} Passed</span>
          ${summary.warn > 0 ? `<span class="pill pill-warn">${fmtNum(summary.warn)} Attention</span>` : ""}
          ${summary.error > 0 ? `<span class="pill pill-err">${fmtNum(summary.error)} ${summary.error === 1 ? "Issue" : "Issues"}</span>` : ""}
        </div>` : ""}
      </div>
      <div class="health-actions toolbar">
        ${time ? `<time class="sub" datetime="${esc(doctor.checked_at)}">Checked ${esc(time)}</time>` : ""}
        ${canCallTools() ? `<button type="button" class="btn btn-sm" data-action="doctor" data-focus="doctor-recheck"
          aria-disabled="${state.doctorBusy}">${state.doctorBusy ? "Checking…" : "Re-check"}</button>` : ""}
        <button type="button" class="btn btn-sm health-close" data-action="dismiss-doctor" data-focus="doctor-close"
          aria-label="Close system health check" title="Close">×</button>
      </div>
    </header>
    ${state.doctorError ? notice("Health check failed", state.doctorError, "error") : ""}
    ${checks?.length ? `<ul class="health-checks" role="list">${checks.map(renderHealthCheck).join("")}</ul>` :
      doctor && !checks ? '<p class="sub health-legacy">This report is available under Technical details.</p>' : ""}
    ${doctor ? `<details class="doctor-raw">
      <summary data-focus="doctor-raw">Technical details (raw diagnostics${rawCounts
        ? ` · ${fmtNum(rawCounts.ok)}/${fmtNum(rawCounts.total)} CLI checks` : ""})</summary>
      ${raw == null ? '<p class="sub">No raw CLI diagnostics were returned.</p>'
        : `<pre class="pre-box" tabindex="0" data-focus="doctor-json" aria-label="Raw diagnostics">${esc(JSON.stringify(raw, null, 2))}</pre>`}
    </details>` : ""}
  </section>`;
}

function renderUsage(summary) {
  const sub = summary?.pools?.chatgpt_subscription || {};
  const api = summary?.pools?.openai_platform_api || {};
  const totals = summary?.totals || {};
  const breakdown = list(summary?.by_model_costs);
  return `
    <div class="section-header">
      <h2>Token usage and estimated costs</h2>
      <div class="toolbar usage-toolbar">
        <label>Period <select class="select" data-action="period" data-focus="period" ${canRefreshDashboard() ? "" : "disabled"}>
          ${periods.map((period) => `<option value="${period}" ${state.period === period ? "selected" : ""}>${period}</option>`).join("")}
        </select></label>
        <label class="check"><input type="checkbox" data-action="include-cli" data-focus="include-cli"
          ${state.includeLocalSessions ? "checked" : ""} ${canRefreshDashboard() ? "" : "disabled"}> Include local CLI sessions</label>
      </div>
    </div>
    <div class="grid usage-grid">
      <div class="card usage-card">
        <h3 class="card-title">ChatGPT Subscription (Codex)</h3>
        <div class="cost-label">Est. API-equivalent</div>
        <div class="metric-big">${fmtUsd(sub.estimated_api_usd ?? totals.subscription_api_equivalent_usd)}</div>
        ${kv("Calls", `${fmtNum(sub.calls)} (${fmtNum(sub.mcp_calls ?? sub.calls)} MCP + ${fmtNum(sub.local_cli_calls)} CLI)`)}
        ${kv("Total tokens", fmtNum(tokenCount(sub)))}
        ${kv("Input / Cached tokens", `${fmtNum(sub.input_tokens)} / ${fmtNum(sub.cached_input_tokens)}`)}
        ${kv("Output / Reasoning tokens", `${fmtNum(sub.output_tokens)} / ${fmtNum(sub.reasoning_output_tokens)}`)}
        ${kv("Cache hit", fmtCache(sub))}
        ${kv("Cache savings", fmtUsd(sub.cache_savings_usd))}
      </div>
      <div class="card usage-card">
        <h3 class="card-title">OpenAI Platform API</h3>
        <div class="cost-label">Est. API spend</div>
        <div class="metric-big">${fmtUsd(api.estimated_usd ?? totals.platform_api_usd)}</div>
        ${kv("Calls", fmtNum(api.calls))}
        ${kv("Total tokens", fmtNum(tokenCount(api)))}
        ${kv("Input / Output tokens", `${fmtNum(api.input_tokens)} / ${fmtNum(api.output_tokens)}`)}
        ${kv("Images generated", fmtNum(api.images_generated))}
        ${kv("Audio calls", fmtNum(api.audio_calls))}
      </div>
    </div>
    <p class="sub pricing-note">${esc([
      "Estimated using configurable API pricing table",
      totals.has_unpriced_usage ? "includes unpriced calls" : null,
      totals.has_estimated_usage ? "includes approximate estimates" : null,
      summary?.skipped_compressed_sessions_count > 0
        ? `${fmtNum(summary.skipped_compressed_sessions_count)} compressed .jsonl.zst session(s) skipped (requires Node >= 22.15)`
        : null,
      summary?.corrupt_sessions_count > 0
        ? `${fmtNum(summary.corrupt_sessions_count)} unreadable session archive(s) skipped`
        : null
    ].filter(Boolean).join(" · "))}</p>
    <div class="table-wrap" role="region" aria-label="Cost by model" tabindex="0" data-focus="model-table">
      <table class="cost-table">
        <caption>Cost by model</caption>
        <thead><tr><th scope="col">Model</th><th scope="col">Pool</th><th scope="col">Calls</th>
          <th scope="col">Tokens</th><th scope="col">Cache %</th><th scope="col">Est. $</th></tr></thead>
        <tbody>
          ${breakdown.length ? breakdown.map((model) => `<tr>
            <th scope="row">${esc(model.model)}</th>
            <td>${esc(({ chatgpt_subscription: "Subscription", openai_platform_api: "Platform API" })[model.pool] || model.pool)}</td>
            <td>${fmtNum(model.calls)}</td><td>${fmtNum(tokenCount(model))}</td>
            <td>${fmtCache(model)}</td><td>${fmtUsd(model.estimated_api_usd ?? model.estimated_usd)}</td>
          </tr>`).join("") : '<tr><td colspan="6">No model usage in this period.</td></tr>'}
        </tbody>
      </table>
    </div>`;
}

function renderDashboard() {
  const d = state.dashboard;
  const commands = canCallTools() ? dashboardControls() : "";
  const error = state.dashboardError ? notice("Refresh failed", state.dashboardError, "error") : "";
  const health = renderSystemHealth(d?.doctor);
  if (!d || (!Object.hasOwn(d, "recent_jobs") && !Object.hasOwn(d, "codex_installed") && !d.codex_binary)) {
    return `${commands}${error}${health}${!health && !error && !state.notices.has("dashboard") ?
    `<div class="empty">${state.dashboardUnavailable ? "Dashboard tools are unavailable in this host."
      : state.connected ? "Loading OpenAI &amp; Codex Suite status…" : "Connecting to OpenAI &amp; Codex Suite…"}</div>` : ""}`;
  }
  const jobs = list(d.recent_jobs).filter((job) => job?.job_id);
  const total = d.total_jobs_count ?? jobs.length;
  const ready = d.codex_installed && d.codex_authenticated;
  const families = d.resolved_family_models || {};
  return `
    <div class="section-header">
      <h2>Connection status</h2>${commands}
    </div>
    ${error}
    <div class="card status-card">
      <div class="toolbar">
        <span class="pill ${ready ? "pill-ok" : d.codex_installed ? "pill-warn" : "pill-err"}">
          ${ready ? "Ready" : d.codex_installed ? "Sign-in required" : "Codex unavailable"}
        </span>
        ${apiKeyPill(d)}
      </div>
      ${kv("Codex version", d.codex_version || "Unavailable")}
      ${kv("Authentication", d.codex_auth_status || "Unknown")}
      ${kv("Codex defaults", [d.codex_defaults?.model, d.codex_defaults?.model_reasoning_effort, d.codex_defaults?.service_tier].filter(Boolean).join(" / ") || "Default")}
      ${families.sol || families.astra || families.terra || families.luna
        ? kv("Model families", [families.sol, families.astra, families.terra, families.luna].filter(Boolean).join(" · ")) : ""}
      ${d.openai_base_url ? kv("API endpoint", d.openai_base_url) : ""}
    </div>
    ${health}
    ${renderUsage(d.usage_summary)}
    <div class="section-header">
      <h2>Recent Codex Jobs <span class="sub">(showing ${fmtNum(jobs.length)} of ${fmtNum(total)} · ${fmtNum(d.active_job_count)} running)</span></h2>
    </div>
    <div class="list">
      ${jobs.length ? jobs.map((job) => `
        <button type="button" class="job-row" data-action="open-job" data-job-id="${esc(job.job_id)}"
          data-focus="job-${esc(job.job_id)}" aria-haspopup="dialog">
          <span class="job-row-top">
            <span class="job-row-left">
              ${statusPill(job.status)}
              <span class="pill source-pill">${job.source === "codex-cli" ? "CLI" : "MCP"}</span>
              <strong>${esc(job.model || "Codex")}</strong>
              ${tierBadge(job)}
              ${job.subcommand ? `<span class="sub">${esc(job.subcommand)}</span>` : ""}
            </span>
          </span>
          <span class="job-row-meta">
            <span>${esc(job.effort || "Default effort")}</span>
            ${jobSpeedChip(job)}
            <span>${job.incremental_usage || job.usage ? fmtNum(tokenCount(job.incremental_usage || job.usage)) : "—"} tokens</span>
            <span>Est. ${fmtUsd(job.estimated_api_usd)}</span>
            ${job.retries_429 > 0 ? `<span class="pill pill-warn">${fmtNum(job.retries_429)} retries</span>` : ""}
          </span>
          <span class="job-row-meta">
            <span class="mono">${esc(job.job_id)}</span>
            <span>${esc([fmtTime(job.started_at), jobDuration(job)].filter(Boolean).join(" · "))}</span>
          </span>
        </button>`).join("") : '<div class="empty">No Codex jobs recorded yet.</div>'}
    </div>
    ${jobs.length < total && canRefreshDashboard() ? `<button class="btn section-gap" data-action="load-more"
      data-focus="load-more" ${state.dashboardBusy ? "disabled" : ""}>Load more</button>` : ""}`;
}

const logFilters = [
  ["all", "All", () => true],
  ["commands", "Commands", (entry) => entry.kind === "command"],
  ["files", "Files", (entry) => entry.kind === "file"],
  ["messages", "Messages", (entry) => entry.kind === "message" || entry.kind === "complete"],
  ["tools", "Tools", (entry) => entry.kind === "tool"],
  ["issues", "Issues", (entry) => ["warn", "error"].includes(entry.status) || ["warning", "error"].includes(entry.kind)]
];

const logKinds = {
  command: ["CMD", "ok"], file: ["FILE", "ok"], tool: ["TOOL", "info"], message: ["MSG", "info"],
  thinking: ["THINK", "neutral"], complete: ["DONE", "ok"], session: ["STEP", "neutral"], turn: ["STEP", "neutral"],
  warning: ["WARN", "warn"], error: ["ERR", "error"]
};

function jobLogText(tail) {
  return string(tail?.text) || list(tail?.lines).join("\n");
}

function renderLogEntry(entry, expanded, live) {
  const { id, kind, status, title, summary, meta, timestamp, detail } = entry;
  const [label, defaultTone] = Object.hasOwn(logKinds, kind) ? logKinds[kind] : ["STEP", "neutral"];
  const running = live && status === "running";
  const tones = { warn: "warn", error: "error" };
  const tone = running ? "ok" : Object.hasOwn(tones, status) ? tones[status] : defaultTone;
  const time = timestamp && Number.isFinite(Date.parse(timestamp)) ? logTimes.format(new Date(timestamp)) : "";
  const code = kind === "command" || kind === "file";
  const detailLabel = kind === "command" ? "Show output" : kind === "file" ? "Show file details" : "Show details";
  return `<li class="log-entry log-badge-${esc(tone)}" data-log-id="${esc(id)}">
    <div class="log-entry-top">
      <span class="log-badge${running ? " live" : ""}">${esc(running ? "LIVE" : label)}</span>
      <strong>${esc(title)}</strong>
      ${meta || time ? `<div class="log-entry-meta">
        ${meta ? `<span>${esc(meta)}</span>` : ""}${meta && time ? '<span aria-hidden="true">·</span>' : ""}
        ${time ? `<time datetime="${esc(timestamp)}">${esc(time)}</time>` : ""}
      </div>` : ""}
    </div>
    ${summary ? `<p${code ? ' class="log-entry-cmd"' : ""}>${esc(summary)}</p>` : ""}
    ${detail ? `<details class="log-entry-detail" data-entry-id="${esc(id)}"${expanded ? " open" : ""}>
      <summary data-focus="log-detail-${esc(id)}">${esc(detailLabel)}</summary>
      <pre class="pre-box log-entry-pre" tabindex="0" data-focus="log-output-${esc(id)}" aria-label="${esc(title)} details">
${esc(detail)}</pre>
    </details>` : ""}
  </li>`;
}

function renderLiveLog(current, live) {
  const { tail, tailError, logFilter } = current;
  const entries = list(tail?.entries);
  const summary = tail?.summary ?? {};
  const tailText = jobLogText(tail);
  const legacy = Boolean(tail && !Array.isArray(tail.entries));
  const status = live ? string(summary.active_step) || "Following live updates…" :
    entries.length ? `${fmtNum(entries.length)} recent ${entries.length === 1 ? "step" : "steps"}${tail.truncated ? " · showing latest" : ""}` :
    legacy && tailText ? "Showing the raw activity log." :
    tail || tailError ? "No activity recorded yet." : "Loading activity log…";
  dialog.querySelector(".live-log-title .live").hidden = !live;
  const statusLine = dialog.querySelector(".live-log-status");
  if (statusLine.textContent !== status) statusLine.textContent = status;

  // The job's duration can change even when the activity log is identical.
  const fingerprint = JSON.stringify([entries, tailText, legacy, Boolean(tail?.truncated),
    tailError || "", logFilter, live]);
  if (current.logFingerprint === fingerprint) return;
  current.logFingerprint = fingerprint;
  const filterChanged = current.renderedLogFilter != null && current.renderedLogFilter !== logFilter;
  current.renderedLogFilter = logFilter;
  const content = dialog.querySelector(".live-log-content");
  const log = content.querySelector(".log-tail");
  const logScroll = log?.scrollTop ?? 0;
  const keepScroll = log && log.scrollHeight - log.clientHeight - logScroll > 12;
  const logTop = log?.getBoundingClientRect().top;
  const anchor = keepScroll && !filterChanged && [...log.querySelectorAll(".log-entry")]
    .find((entry) => entry.getBoundingClientRect().bottom > logTop);
  const anchorOffset = anchor ? anchor.getBoundingClientRect().top - logTop : 0;
  const focused = content.contains(document.activeElement);
  const detailScrolls = [...content.querySelectorAll("details[open] .pre-box[data-focus]")]
    .map((pre) => [pre.dataset.focus, pre.scrollTop]);
  // Read the DOM as well in case a native toggle event is still queued.
  for (const disclosure of content.querySelectorAll("details")) rememberLogDisclosure(current, disclosure);

  const filters = logFilters
    .map(([id, label, matches]) => ({ id, label, entries: entries.filter(matches) }));
  const visible = filters.find(({ id }) => id === logFilter).entries;
  const copy = `<div class="log-raw-actions">
    <button type="button" class="btn btn-sm" data-action="copy-raw-log" data-focus="copy-raw-log">Copy raw log</button>
  </div>`;
  const updated = redraw(content, `
    ${tailError ? notice("Log unavailable", tailError, "error") : ""}
    ${entries.length ? `<div class="live-log-filters" role="group" aria-label="Filter job activity">
      ${filters.map(({ id, label, entries }) =>
        `<button type="button" class="btn btn-sm" data-action="filter-job-log" data-filter="${esc(id)}"
          data-focus="log-filter-${esc(id)}" aria-pressed="${id === logFilter}">${esc(label)} (${esc(fmtNum(entries.length))})</button>`
      ).join("")}
    </div>` : ""}
    ${legacy ? `
      <div class="log-legacy toolbar">
        <p class="sub">Raw log (JSONL / stderr${tail.truncated ? " · latest lines" : ""})</p>
        ${tailText ? copy : ""}
      </div>
      <pre class="pre-box log-tail" tabindex="0" data-focus="log-tail" aria-label="Job activity log">
${esc(tailText || "No log lines available.")}</pre>` :
    entries.length || logFilter !== "all" ? `
      <div class="log-feed log-tail" role="region" tabindex="0" data-focus="log-tail" aria-label="Job activity log">
        ${visible.length ? `<ol role="list">${visible.map((entry) => renderLogEntry(entry, current.expandedLogIds.has(entry.id), live)).join("")}</ol>` :
          `<div class="empty log-empty"><p>No matching log entries.</p>
            <button type="button" class="btn btn-sm" data-action="filter-job-log" data-filter="all"
              data-focus="log-clear-filter">Clear filter</button>
          </div>`}
      </div>` : ""}
    ${tailText && !legacy ? `<details class="doctor-raw log-raw"${current.rawLogOpen ? " open" : ""}>
      <summary data-focus="log-raw">Raw log (JSONL / stderr${tail?.truncated ? " · latest lines" : ""})</summary>
      ${copy}
      <pre class="pre-box log-raw-pre" tabindex="0" data-focus="log-raw-pre" aria-label="Raw job log">
${esc(tailText)}</pre>
    </details>` : ""}
  `.trim());

  if (!updated) return;
  const nextLog = content.querySelector(".log-tail");
  if (nextLog) {
    if (filterChanged) {
      nextLog.scrollTop = current.logScrolls.get(logFilter) ?? 0;
    } else if (!keepScroll) {
      nextLog.scrollTop = nextLog.scrollHeight;
    } else {
      const nextAnchor = anchor && nextLog.querySelector(`[data-log-id="${CSS.escape(anchor.dataset.logId)}"]`);
      nextLog.scrollTop = nextAnchor
        ? nextAnchor.getBoundingClientRect().top - nextLog.getBoundingClientRect().top - anchorOffset
        : logScroll;
    }
  }
  for (const [key, top] of detailScrolls) {
    const pre = content.querySelector(`[data-focus="${CSS.escape(key)}"]`);
    if (pre) pre.scrollTop = top;
  }
  if (focused && !content.contains(document.activeElement)) {
    const target = content.querySelector('[aria-pressed="true"]') ||
      content.querySelector('[data-focus="log-clear-filter"]') || nextLog || logRefresh;
    target.focus({ preventScroll: true });
  }
}

function renderJobDialog() {
  const current = state.job;
  if (!current) return;
  const detail = current.job;
  const speed = formatSpeed(detail.output_tokens_per_sec);
  const throughput = formatSpeed(detail.tokens_per_sec);
  const duration = jobDuration(detail);
  const outputOrigin = `job-output-${detail.job_id}`;
  const files = list(detail.files_changed).slice(0, 12);
  const errors = Array.isArray(detail.errors) ? detail.errors.join("\n") : string(detail.errors);
  const live = detail.status === "running";
  const body = dialog.querySelector(".dialog-body");
  const bodyScroll = body.scrollTop;
  logRefresh.disabled = current.refreshing || !canCallTools();
  redraw(dialog.querySelector(".dialog-heading"), `
    <div class="toolbar"><h2 id="job-dialog-title">Codex job details</h2>${tierBadge(detail)}</div>
    <div class="sub mono">${esc(detail.job_id)}</div>
  `);
  redraw(dialog.querySelector(".job-overview"), `
      <div class="toolbar">${statusPill(detail.status)}
        <span class="pill source-pill">${detail.source === "codex-cli" ? "CLI" : "MCP"}</span>
      </div>
      ${current.loading ? '<p class="sub" role="status">Loading job details…</p>' : ""}
      ${current.error ? notice("Job details unavailable", current.error, "error") : ""}
      ${current.cancelNotice ? notice(current.cancelNotice.title, current.cancelNotice.text, current.cancelNotice.tone) : ""}
      ${detail.cwd ? kv("Working directory", detail.cwd) : ""}
      ${detail.thread_id ? kv("Thread ID", detail.thread_id) : ""}
      ${detail.parent_thread_id ? kv("Forked from", detail.parent_thread_id) : ""}
      ${detail.worktree_path ? kv("Worktree", [detail.worktree_path, detail.worktree_branch].filter(Boolean).join(" · ")) : ""}
      ${detail.model ? kv("Model", detail.model) : ""}
      ${detail.incremental_usage ? kv("Tokens (this resume)", fmtNum(tokenCount(detail.incremental_usage))) : ""}
      ${detail.usage ? kv(detail.incremental_usage ? "Thread total tokens" : "Tokens", fmtNum(tokenCount(detail.usage))) : ""}
      ${speed ? kv("Speed", throughput ? `${speed} (total ${throughput})` : speed)
        : throughput ? kv("Total throughput", throughput) : ""}
      ${duration ? kv("Duration", duration) : ""}
      ${kv("Est. API-equivalent", fmtUsd(detail.estimated_api_usd))}
      ${files.length ? kv("Files touched", files.join(", ")) : ""}
      <div class="toolbar section-gap">
        ${live && detail.source !== "codex-cli" && canManageJobs() ?
          `<button class="btn btn-danger" data-action="cancel-job" data-focus="cancel-job" ${current.cancelling ? "disabled" : ""}>Cancel</button>` : ""}
        ${canSendMessage() && detail.thread_id ? `
          <button class="btn btn-primary" data-action="resume-thread" data-focus="resume-thread">Resume in chat</button>
          <button class="btn" data-action="fork-thread" data-focus="fork-thread">Fork thread</button>` : ""}
        ${detail.output_file ? `<button class="btn" data-action="open-file" data-file="${esc(detail.output_file)}"
          data-cwd="${esc(detail.cwd)}" data-origin="${esc(outputOrigin)}" data-focus="${esc(outputOrigin)}">Open output file</button>` : ""}
      </div>
      ${renderFileError(outputOrigin)}
      ${detail.final_message ? `<h3>Final message</h3><pre class="pre-box">${esc(detail.final_message)}</pre>` : ""}
      ${errors ? `<h3>Errors</h3><pre class="pre-box">${esc(errors)}</pre>` : ""}
  `);
  renderLiveLog(current, live);
  if (body.scrollTop !== bodyScroll) body.scrollTop = bodyScroll;
}

function findingPasses(finding) {
  return [...new Set([string(finding.pass), ...list(finding.passes).map(string)]
    .flatMap((pass) => pass.split("+")).map((pass) => pass.trim()).filter(Boolean))];
}

function normalizeReview(review) {
  const sources = [...list(review.pass_summaries), ...list(review.jobs)].filter(Boolean);
  const occurrences = new Map();
  const findings = list(review.findings)
    .filter((finding) => finding && typeof finding === "object" &&
      [finding.file, finding.title, finding.detail, finding.fix].some(string))
    .map((finding, index) => {
      const passes = findingPasses(finding);
      const passThread = passes.map((pass) => sources.find((source) => source.pass === pass && source.thread_id))
        .find(Boolean)?.thread_id;
      const thread = string(finding.thread_id) || passThread || (passes.length ? "" : string(review.thread_id));
      const identity = JSON.stringify([thread, string(finding.file), finding.line, string(finding.title) ||
        string(finding.detail) || string(finding.fix)]);
      const occurrence = occurrences.get(identity) ?? 0;
      occurrences.set(identity, occurrence + 1);
      return {
        index, selectionKey: identity + occurrence, passes, line: finding.line,
        file: string(finding.file), title: string(finding.title), detail: string(finding.detail),
        fix: string(finding.fix), severity: string(finding.severity) || "P2",
        thread_id: thread
      };
    });
  return { ...review, findings };
}

function mergeReviews(reviews) {
  const byId = new Map();
  for (const review of reviews) {
    const id = string(review?.review_id);
    if (id && !byId.has(id)) byId.set(id, review);
  }
  return [...byId.values()].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

function setActiveReview(review) {
  const id = string(review?.review_id) || null;
  if (!id || id !== state.selectedReviewId) {
    state.severity = "ALL";
    state.pass = "ALL";
    state.search = "";
    state.selectedFindings.clear();
    if (state.fileError?.origin?.startsWith("review-")) state.fileError = null;
  }
  state.review = review ? normalizeReview(review) : null;
  state.selectedReviewId = id;
  if (state.selectedFindings.size) {
    const keys = new Set(state.review.findings.map(finding => finding.selectionKey));
    for (const key of state.selectedFindings) if (!keys.has(key)) state.selectedFindings.delete(key);
  }
}

function updateRecentReviews(reviews) {
  if (!Array.isArray(reviews)) return;
  lastReviewSyncAt = Date.now();
  const savedIds = new Set(reviews.map((review) => review?.review_id));
  const newestSavedAt = Date.parse(reviews[0]?.created_at);
  // Keep the full inline result for matching IDs and any newer inline results a snapshot missed.
  for (const [id, review] of state.inlineReviews) {
    if (!savedIds.has(id) && Date.parse(review.created_at) < newestSavedAt) state.inlineReviews.delete(id);
  }
  state.recentReviews = mergeReviews([...state.inlineReviews.values(), ...reviews]);
  const active = state.followLatestReview ? state.recentReviews[0]
    : state.recentReviews.find((review) => review.review_id === state.selectedReviewId);
  if (active || (state.followLatestReview && state.selectedReviewId)) setActiveReview(active);
}

function availableReviews() {
  const { recentReviews, review, selectedReviewId } = state;
  // A selected older review can fall outside the server's recent history while it is open.
  return selectedReviewId && !recentReviews.some((entry) => entry.review_id === selectedReviewId)
    ? mergeReviews([...recentReviews, review]) : recentReviews;
}

function reviewVerdict(review) {
  return ["APPROVE", "NEEDS_CHANGES", "BLOCK"].includes(review.verdict) ? review.verdict : "REVIEW";
}

function hasStructuredFindings(review) {
  return review.structured ?? review.verdict !== null;
}

function reviewOptionLabel(review) {
  const count = list(review.findings).length;
  const folder = string(review.cwd).split(/[\\/]+/).filter(Boolean).at(-1);
  return [reviewVerdict(review), hasStructuredFindings(review) && `${fmtNum(count)} ${count === 1 ? "finding" : "findings"}`,
    folder, fmtTime(review.created_at)].filter(Boolean).join(" · ");
}

function findingLocation(finding) {
  return finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ""}` : "";
}

function findingText(finding) {
  return [
    `[${finding.severity}] ${finding.title}`,
    findingLocation(finding),
    finding.detail,
    finding.fix ? `Suggested fix: ${finding.fix}` : "",
    finding.thread_id ? `Codex thread: ${finding.thread_id}` : ""
  ].filter(Boolean).join("\n");
}

function renderReview() {
  const review = state.review;
  const reviews = availableReviews();
  const unsaved = review && !state.selectedReviewId;
  const outputOrigin = review?.output_file ? `review-${state.selectedReviewId ?? ""}-output` : "";
  const speed = formatSpeed(review?.output_tokens_per_sec);
  const cost = fmtUsd(review?.est_api_usd);
  const header = `
    <div class="review-header">
      <div class="section-header review-header-bar">
        <h2>Codex Code Review</h2>
        <div class="toolbar review-toolbar">
          ${reviews.length > 1 || (unsaved && reviews.length) ? `<select class="select review-picker" aria-label="Recent code reviews"
            data-action="select-review" data-focus="select-review">
            ${unsaved ? '<option value="" selected disabled>Current review</option>' : ""}
            ${reviews.map((entry) => `<option value="${esc(entry.review_id)}"
              ${entry.review_id === state.selectedReviewId ? "selected" : ""}>${esc(reviewOptionLabel(entry))}</option>`).join("")}
          </select>` : ""}
          ${canRefreshDashboard() ? `<button class="btn btn-sm" data-action="refresh-reviews" data-focus="refresh-reviews"
            ${state.dashboardBusy ? "disabled" : ""}>Refresh</button>` : ""}
        </div>
      </div>
      ${review?.cwd ? `<div class="sub mono review-cwd">${esc(review.cwd)}</div>` : ""}
    </div>
    ${review ? `<div class="toolbar review-meta">
      ${review.mode ? `<span class="pill">${esc(review.mode)}</span>` : ""}
      ${review.scope ? `<span class="pill">${esc(review.scope)}</span>` : ""}
      ${tierBadge(review)}
      ${speed ? `<span class="job-speed">${esc(speed)}</span>` : ""}
      ${cost !== "—" ? `<span class="pill" title="Estimated API-equivalent cost">${esc(cost)}</span>` : ""}
      ${outputOrigin ? `<button class="btn btn-sm" data-action="open-file" data-file="${esc(review.output_file)}"
        data-cwd="${esc(review.cwd)}" data-origin="${esc(outputOrigin)}" data-focus="review-output">Open output file</button>` : ""}
    </div>` : ""}
    ${outputOrigin ? renderFileError(outputOrigin) : ""}
    ${state.dashboardError ? notice("Could not refresh reviews", state.dashboardError, "error") : ""}`;
  if (!review) {
    const empty = dashboardRequest ? '<div class="empty" role="status">Loading recent reviews…</div>'
      : state.notices.has("code_review") || state.dashboardError ? ""
      : '<div class="empty">No code reviews recorded yet. Run codex_review to inspect changes here.</div>';
    return header + empty;
  }
  const all = review.findings;
  const passes = [...new Set(all.flatMap((finding) => finding.passes))];
  const query = state.search.trim().toLowerCase();
  const findings = all.filter((finding) =>
    (state.severity === "ALL" || finding.severity === state.severity) &&
    (state.pass === "ALL" || finding.passes.includes(state.pass)) &&
    (!query || findingText(finding).toLowerCase().includes(query))
  );
  const verdict = reviewVerdict(review);
  const findingOrigin = `review-${state.selectedReviewId ?? ""}-finding`;
  const risks = list(review.risk_signals).map(string).filter(Boolean);
  const skipped = list(review.skipped_sensitive_files).map(string).filter(Boolean);
  const passSummaries = list(review.pass_summaries).filter((pass) => pass && typeof pass === "object");
  const warnings = list(review.warnings).map(string).filter(Boolean);
  const next = list(review.next_steps).map(string).filter(Boolean);
  const count = state.selectedFindings.size;
  const overview = `
    ${header}
    ${review.partial ? notice("Partial review", [
      ...list(review.failed_passes).map((pass) => `Failed pass: ${pass}`), ...warnings
    ].join("\n"), "warning") : warnings.length ? notice("Warnings", warnings.join("\n"), "warning") : ""}
    <div class="verdict-banner verdict-${verdict}">
      <div class="verdict-title">${esc(verdict.replaceAll("_", " "))}
        ${hasStructuredFindings(review) ? `<span class="pill">${fmtNum(all.length)} findings</span>` : ""}
      </div>
      ${review.summary ? `<div class="review-summary">${esc(review.summary)}</div>` : ""}
      ${review.usage ? `<div class="sub">${fmtNum(tokenCount(review.usage))} tokens · ${fmtNum(review.usage.cached_input_tokens)} cached</div>` : ""}
      ${risks.length ? `<div class="toolbar section-gap"><strong>Risk signals</strong>
        ${risks.map((risk) => `<span class="pill pill-warn">${esc(risk)}</span>`).join("")}</div>` : ""}
    </div>
    ${passSummaries.length ? `<section class="card review-meta"><h3 class="card-title">Pass summaries</h3>
      ${passSummaries.map((pass) => `<div class="pass-summary">
        <strong>${esc(pass.pass)}</strong> ${pass.status ? statusPill(pass.status) : ""}
        <span class="sub">${esc(pass.model)}</span>
        ${pass.summary ? `<div class="review-summary">${esc(pass.summary)}</div>` : ""}
      </div>`).join("")}</section>` : ""}
    ${skipped.length ? `<details class="card review-meta"><summary>Skipped sensitive files (${skipped.length})</summary>
      <ul>${skipped.map((file) => `<li>${esc(file)}</li>`).join("")}</ul></details>` : ""}`;
  if (!hasStructuredFindings(review)) return overview;
  return `${overview}
    <div class="filter-bar">
      <label>Severity <select class="select" data-action="filter-sev" data-focus="severity">
        ${["ALL", "P0", "P1", "P2"].map((severity) => `<option value="${severity}"
          ${state.severity === severity ? "selected" : ""}>${severity === "ALL" ? "All" : severity}</option>`).join("")}
      </select></label>
      ${passes.length ? `<label>Pass <select class="select" data-action="filter-pass" data-focus="pass">
        ${["ALL", ...passes].map((pass) => `<option value="${esc(pass)}"
          ${state.pass === pass ? "selected" : ""}>${esc(pass === "ALL" ? "All" : pass)}</option>`).join("")}
      </select></label>` : ""}
      <input class="search-input" type="search" aria-label="Search findings" placeholder="Search findings"
        value="${esc(state.search)}" data-action="search-findings" data-focus="search-findings">
      ${canAttachContext() ? `<button class="btn" data-action="attach-findings" data-focus="attach-findings"
        ${count ? "" : "disabled"}>Attach to Context${count ? ` (${count})` : ""}</button>` : ""}
    </div>
    <div class="list">
      ${findings.length ? findings.map((finding) => `
        <article class="finding-card">
          <div class="finding-head">
            <div class="job-row-left">
              ${canAttachContext() ? `<input type="checkbox" aria-label="Select ${esc(finding.title || findingLocation(finding) || "finding")}"
                data-action="select-finding" data-index="${finding.index}" data-focus="select-${finding.index}"
                ${state.selectedFindings.has(finding.selectionKey) ? "checked" : ""}>` : ""}
              <span class="pill ${finding.severity === "P0" ? "pill-err" : finding.severity === "P1" ? "pill-warn" : "pill-info"}">${esc(finding.severity)}</span>
              ${finding.passes.map((pass) => `<span class="pill">${esc(pass)}</span>`).join("")}
              ${finding.file ? `<button class="finding-loc" data-action="open-file" data-file="${esc(finding.file)}"
                data-cwd="${esc(review.cwd)}" data-origin="${esc(findingOrigin)}-${finding.index}"
                data-focus="file-${finding.index}">${esc(findingLocation(finding))}</button>` : ""}
            </div>
          </div>
          ${renderFileError(`${findingOrigin}-${finding.index}`)}
          ${finding.title ? `<h3 class="finding-title">${esc(finding.title)}</h3>` : ""}
          ${finding.detail ? `<div class="review-summary">${esc(finding.detail)}</div>` : ""}
          ${finding.fix ? `<div class="finding-fix"><strong>Suggested fix</strong><div>${esc(finding.fix)}</div></div>` : ""}
          ${canSendMessage() ? `<div class="toolbar section-gap">
            <button class="btn btn-sm" data-action="fix-finding" data-index="${finding.index}">Fix in Chat</button>
            <button class="btn btn-sm btn-primary" data-action="fix-background" data-index="${finding.index}">Fix in Background</button>
          </div>` : ""}
        </article>`).join("") : `<div class="empty">${all.length ? "No findings match the current filter." : "No findings in this review."}</div>`}
    </div>
    ${next.length ? `<div class="card section-gap"><h3 class="card-title">Next steps</h3>
      <ul>${next.map((step) => `<li>${esc(step)}</li>`).join("")}</ul></div>` : ""}`;
}

function imageItems() {
  const image = state.imagePreview;
  const gallery = list(state.dashboard?.recent_assets).filter((item) => item?.path);
  const recent = new Map();
  for (const asset of gallery) if (!recent.has(asset.path)) recent.set(asset.path, asset);
  const current = list(image?.saved_files).filter((item) => item?.path).map((item) => ({
    ...recent.get(item.path),
    operation: image.operation,
    model: image.model,
    prompt: image.prompt,
    source_image_path: image.source_image_path || recent.get(item.path)?.source_image_path,
    ...item
  }));
  const shown = new Set(current.map((item) => item.path));
  return { current, gallery: [...recent.values()].filter((item) => !shown.has(item.path)) };
}

function imageSource(asset) {
  const id = asset.source_asset_id;
  const path = string(asset.source_image_path);
  if (!id && (!path || path === asset.path)) return null;
  if (id) return { asset_id: id, path: path || id, key: `asset:${id}` };
  const manifestId = asset.asset_id || asset.id;
  const original = list(state.dashboard?.recent_assets).find((item) => item?.path === path);
  if (original?.asset_id) return { ...original, key: `asset:${original.asset_id}` };
  if (manifestId) return { asset_id: manifestId, path, source: true, key: `source:${manifestId}` };
  return { path, key: path };
}

function imageKey(asset) {
  const id = asset.asset_id || asset.id;
  return id ? `asset:${id}` : asset.path;
}

function findImageAsset(key) {
  const { current, gallery } = imageItems();
  return [...current, ...gallery].find((asset) => imageKey(asset) === key);
}

function invalidateImage(asset) {
  const id = asset.asset_id || asset.id;
  state.imageUrls.delete(imageKey(asset));
  state.imageUrls.delete(asset.path);
  if (id) state.imageUrls.delete(`source:${id}`);
}

function imageDataUrl(data) {
  return /^data:image\/[a-z\d.+-]+;base64,[a-z\d+/=]+$/i.test(string(data)) ? data : "";
}

async function loadImage({ key, path, asset_id: id, source }) {
  if (!canCallTools() || state.imageUrls.has(key)) return;
  const request = { loading: true };
  state.imageUrls.set(key, request);
  let preview;
  try {
    const data = id ? await callTool("app_get_image_asset", { asset_id: id, ...(source ? { source: true } : {}) })
      : await callTool("app_get_image_preview", { file_path: path });
    const dataUrl = imageDataUrl(data?.data_url);
    if (!dataUrl) throw new Error("No image preview was returned.");
    preview = { dataUrl };
  } catch (error) {
    preview = { error: error.message };
  }
  if (state.imageUrls.get(key) !== request) return;
  state.imageUrls.set(key, preview);
  if (state.view === "image_preview") render();
}

const previewObserver = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) continue;
    previewObserver.unobserve(target);
    requestImagePreviews(target);
  }
}, { rootMargin: "160px" }) : null;

function requestImagePreviews(target) {
  const asset = findImageAsset(target.dataset.assetKey);
  if (!asset) return;
  void loadImage({ ...asset, asset_id: asset.asset_id || asset.id, key: imageKey(asset) });
  const source = imageSource(asset);
  if (source) void loadImage(source);
}

function renderImagePrompt(key, prompt, focusCopy = false) {
  const toggle = imagePanel.querySelector(`[data-focus="${CSS.escape(`prompt-${key}`)}"]`);
  const stage = imagePanel.querySelector(`[data-asset-key="${CSS.escape(key)}"]`);
  if (!toggle || !stage) return;
  const promptOpen = state.openPrompts.has(key) && Boolean(prompt);
  toggle.setAttribute("aria-expanded", String(promptOpen));
  const overlay = stage.querySelector(".prompt-overlay");
  if (!promptOpen) {
    overlay?.remove();
  } else if (overlay) {
    const body = overlay.querySelector(".prompt-overlay-body");
    if (body.textContent !== prompt) body.textContent = prompt;
  } else {
    stage.insertAdjacentHTML("beforeend", `<div class="prompt-overlay" id="prompt-overlay-${esc(key)}"
      role="region" aria-label="Image prompt" data-prompt-key="${esc(key)}">
      <div class="prompt-overlay-head">
        <strong>Prompt</strong>
        <div class="prompt-overlay-actions">
          <button type="button" class="btn btn-sm" data-action="copy-prompt" data-prompt-key="${esc(key)}"
            data-focus="copy-prompt-${esc(key)}">Copy</button>
          <button type="button" class="btn btn-sm" data-action="close-prompt" data-prompt-key="${esc(key)}"
            data-focus="close-prompt-${esc(key)}" aria-label="Close prompt">Close</button>
        </div>
      </div>
      <div class="prompt-overlay-body" tabindex="0" data-focus="prompt-body-${esc(key)}">${esc(prompt)}</div>
    </div>`);
    if (focusCopy) stage.querySelector('[data-action="copy-prompt"]')?.focus({ preventScroll: true });
  }
  return toggle;
}

function renderImageCard(asset) {
  const key = imageKey(asset);
  const source = imageSource(asset);
  const image = state.imageUrls.get(key);
  const before = state.imageUrls.get(source?.key);
  const compare = image?.dataUrl && before?.dataUrl;
  const position = state.comparisons.get(asset.path) ?? 50;
  const filename = asset.path.split(/[\\/]/).at(-1);
  const origin = `asset-file-${key}`;
  return `<article class="card image-card" data-image-path="${esc(asset.path)}">
    <div class="asset-stage stage-${state.imageBackdrop}" data-asset-key="${esc(key)}">
      ${compare ? `<div class="compare" style="--split: ${position}%">
        <div class="compare-images">
          <img class="compare-after" data-image-key="${esc(key)}" alt="After edit">
          <img class="compare-before" data-image-key="${esc(source.key)}" alt="Before edit">
          <span class="compare-line" aria-hidden="true"></span>
          <span class="compare-tag before-tag">Before</span><span class="compare-tag after-tag">After</span>
        </div>
        <input type="range" min="0" max="100" value="${position}" aria-label="Before and after comparison"
          data-action="compare" data-focus="compare-${esc(asset.path)}">
      </div>` : image?.dataUrl ? `<img data-image-key="${esc(key)}" alt="${esc(filename)}">`
        : `<span class="sub">${esc(image?.error || (canCallTools() ? "Loading preview…" : "Preview unavailable in this host."))}</span>`}
    </div>
    ${source && before?.error ? '<div class="sub section-gap">Source image preview unavailable.</div>' : ""}
    <h3 class="image-name" title="${esc(asset.path)}">${esc(filename)}</h3>
    <div class="sub mono image-path">${esc(asset.path)}</div>
    <div class="image-footer">
      <div class="sub image-meta">${esc([asset.model, asset.operation === "edit" ? "Edited" : "", fmtBytes(asset.bytes)].filter(Boolean).join(" · "))}</div>
      <form class="image-actions" data-image-edit>
        ${canSendMessage() ? `<input class="search-input" name="prompt" required aria-label="Edit prompt for ${esc(filename)}"
          placeholder="Describe an edit" value="${esc(state.drafts.get(asset.path))}"
          data-action="image-draft" data-focus="draft-${esc(asset.path)}">` : ""}
        <div class="toolbar">
          ${canSendMessage() ? '<button class="btn btn-primary" type="submit">Send Edit</button>' : ""}
          <button class="btn" type="button" data-action="open-file" data-file="${esc(asset.path)}"
            data-prefer-os="true" data-origin="${esc(origin)}" data-focus="open-${esc(origin)}"
            title="Open File" aria-label="Open File">Open</button>
          <button class="btn" type="button" data-action="reveal-file" data-file="${esc(asset.path)}"
            data-origin="${esc(origin)}" data-focus="reveal-${esc(origin)}"
            title="Show in Folder" aria-label="Show in Folder">Folder</button>
          ${copyPathButton(asset.path, origin, { label: "Copy", title: "Copy Path" })}
          ${asset.prompt ? `<button type="button" class="btn prompt-toggle" data-action="toggle-prompt"
            data-prompt-key="${esc(key)}" data-focus="prompt-${esc(key)}" aria-expanded="false"
            aria-controls="prompt-overlay-${esc(key)}" title="Toggle prompt">Prompt</button>` : ""}
          ${canAttachContext() ? '<button class="btn" type="button" data-action="attach-image">Attach to Context</button>' : ""}
        </div>
      </form>
      ${renderFileError(origin, { copy: false })}
    </div>
  </article>`;
}

function renderImages() {
  const { current, gallery } = imageItems();
  const errors = list(state.imagePreview?.download_errors).map(string).filter(Boolean);
  return `
    <div class="section-header">
      <h2>Image gallery</h2>
      <div class="toolbar" aria-label="Image backdrop">
        ${["checker", "light", "dark"].map((backdrop) => `<button class="btn btn-sm ${state.imageBackdrop === backdrop ? "btn-active" : ""}"
          aria-pressed="${state.imageBackdrop === backdrop}" data-action="set-backdrop" data-backdrop="${backdrop}"
          data-focus="backdrop-${backdrop}">${backdrop === "checker" ? "Checker" : backdrop === "light" ? "Light" : "Dark"}</button>`).join("")}
      </div>
    </div>
    ${errors.length ? notice("Some images could not be saved", errors.join("\n"), "warning") : ""}
    ${state.dashboardError && !state.dashboard ? notice("Gallery unavailable", state.dashboardError, "error") : ""}
    ${current.length ? `<div class="asset-grid">${current.map(renderImageCard).join("")}</div>` : ""}
    ${gallery.length ? `<div class="section-header"><h2>Recent assets</h2></div>
      <div class="asset-grid">${gallery.map(renderImageCard).join("")}</div>` : ""}
    ${!current.length && !gallery.length && !state.notices.has("image_preview") && !state.dashboardError
      ? `<div class="empty">${dashboardRequest && !Array.isArray(state.dashboard?.recent_assets) ? "Loading recent assets…" : state.dashboardUnavailable
        ? "The recent image gallery is unavailable in this host." : "No generated assets yet."}</div>` : ""}`;
}

function notice(title, text, tone) {
  return `<div class="notice notice-${esc(tone)}" role="${tone === "error" ? "alert" : "status"}">
    <strong>${esc(title)}</strong>${text ? `<pre>${esc(text)}</pre>` : ""}
  </div>`;
}

function copyPathButton(path, origin, { label = "Copy Path", title = "Copy Path" } = {}) {
  return `<button class="btn" type="button" data-action="copy-path" data-file="${esc(path)}"
    data-focus="copy-${esc(origin)}" title="${esc(title)}" aria-label="${esc(title)}">${esc(label)}</button>`;
}

function renderFileError(origin, { copy = true } = {}) {
  const error = state.fileError;
  if (error?.origin !== origin) return "";
  return `<div class="notice notice-error file-error" role="alert">
    <strong>${error.reveal ? "Could not show file in folder" : "Could not open file"}</strong>
    <pre>${esc(`${error.reason}\n${error.path}`)}</pre>
    ${copy ? copyPathButton(error.path, origin) : ""}
  </div>`;
}

const markup = new WeakMap();
function redraw(container, html, sync) {
  if (markup.get(container) === html) {
    sync?.();
    return false;
  }
  markup.set(container, html);
  const active = container.contains(document.activeElement) ? document.activeElement : null;
  const focusKey = active?.dataset.focus;
  const selection = active instanceof HTMLInputElement ? [active.selectionStart, active.selectionEnd] : [];
  const diagnostics = ".doctor-raw:not(.log-raw)";
  const diagnosticsOpen = container.querySelectorAll(diagnostics)[0]?.open;
  container.innerHTML = html;
  if (diagnosticsOpen) {
    const details = container.querySelector(diagnostics);
    if (details) details.open = true;
  }
  sync?.();
  if (focusKey) {
    const replacement = container.querySelector(`[data-focus="${CSS.escape(focusKey)}"]`);
    replacement?.focus({ preventScroll: true });
    if (selection[0] != null) replacement?.setSelectionRange(...selection);
  }
  return true;
}

const viewRenderers = { dashboard: renderDashboard, code_review: renderReview, image_preview: renderImages };
function render() {
  for (const tab of viewTabs) {
    const active = tab.dataset.view === state.view;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    root.querySelector(`#${tab.getAttribute("aria-controls")}`).hidden = !active;
  }
  const panel = root.querySelector(`#panel-${state.view}`);
  const message = state.notices.get(state.view);
  redraw(panel, (message ? notice(message.title, message.text, message.tone) : "") + viewRenderers[state.view](),
    state.view === "image_preview" && state.openPrompts.size ? () => {
      for (const key of state.openPrompts) renderImagePrompt(key, findImageAsset(key)?.prompt);
    } : undefined);
  previewObserver?.disconnect();
  if (state.view === "image_preview") {
    for (const image of panel.querySelectorAll("[data-image-key]")) {
      const dataUrl = state.imageUrls.get(image.dataset.imageKey)?.dataUrl;
      if (dataUrl && image.getAttribute("src") !== dataUrl) image.src = dataUrl;
    }
    for (const stage of panel.querySelectorAll("[data-asset-key]")) {
      if (previewObserver) previewObserver.observe(stage);
      else requestImagePreviews(stage);
    }
  }
}

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || dialog.open || state.view !== "image_preview" || !state.openPrompts.size) return;
  event.preventDefault();
  const focusedKey = event.target.closest?.(".prompt-overlay")?.dataset.promptKey;
  const keys = [...state.openPrompts];
  state.openPrompts.clear();
  for (const key of keys) {
    const toggle = renderImagePrompt(key);
    if (key === focusedKey) toggle?.focus({ preventScroll: true });
  }
});

root.addEventListener("keydown", (event) => {
  const index = viewTabs.indexOf(event.target);
  if (index < 0) return;
  const tabs = viewTabs.length;
  const next = { ArrowRight: (index + 1) % tabs, ArrowLeft: (index - 1 + tabs) % tabs, Home: 0, End: tabs - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  selectView(viewTabs[next].dataset.view);
  viewTabs[next].focus();
});

root.addEventListener("click", (event) => {
  const target = event.target.closest("button[data-action]");
  if (!target) return;
  const { action, file, cwd, index, view, jobId, backdrop, preferOs, origin, promptKey } = target.dataset;
  switch (action) {
    case "switch-view": selectView(view); break;
    case "open-job": openJob(jobId); break;
    case "close-job": closeJob(); break;
    case "cancel-job": void cancelJob(); break;
    case "refresh-job-log":
      if (state.job && canCallTools()) void refreshJob(state.job);
      break;
    case "filter-job-log": {
      const current = state.job;
      const { filter } = target.dataset;
      if (!current || filter === current.logFilter || !logFilters.some(([id]) => id === filter)) break;
      current.logScrolls.set(current.logFilter, dialog.querySelector(".log-tail")?.scrollTop ?? 0);
      current.logFilter = filter;
      renderJobDialog();
      break;
    }
    case "copy-raw-log":
      void copyText(jobLogText(state.job?.tail), "Copied raw log", "Select the raw log text to copy it.");
      break;
    case "refresh": void refreshDashboard(); break;
    case "refresh-reviews":
      if (!state.dashboardBusy) void refreshDashboard();
      break;
    case "doctor": void runDoctor(); break;
    case "dismiss-doctor":
      state.doctorDismissed = true;
      render();
      (root.querySelector('[data-focus="doctor"]') || root.querySelector("#tab-dashboard"))?.focus();
      break;
    case "prune": void pruneOldJobs(); break;
    case "load-more": void refreshDashboard({ more: true }); break;
    case "open-file": void openFile(file, { cwd, origin, preferOs: preferOs === "true" }); break;
    case "reveal-file": void openFile(file, { origin, preferOs: true, reveal: true }); break;
    case "copy-path": void copyText(file, "Path copied", "Select the file path to copy it."); break;
    case "resume-thread":
    case "fork-thread": {
      const job = state.job?.job;
      if (!job?.thread_id) break;
      const location = job.cwd ? ` in \`${job.cwd}\`` : "";
      const prompt = action === "resume-thread"
        ? `Continue Codex thread \`${job.thread_id}\`${location} via \`codex_resume\`.`
        : `Fork Codex thread \`${job.thread_id}\`${location} via \`codex_fork\` to explore an alternative approach.`;
      void sendChatPrompt(prompt);
      break;
    }
    case "fix-finding":
    case "fix-background": {
      const finding = state.review?.findings[Number(index)];
      if (finding) void sendChatPrompt(
        `Please fix this Codex review finding${state.review.cwd ? ` in ${state.review.cwd}` : ""}.\n\n${findingText(finding)}`,
        { background: action === "fix-background" }
      );
      break;
    }
    case "attach-findings": {
      const selected = state.review?.findings.filter((finding) => state.selectedFindings.has(finding.selectionKey)) || [];
      if (selected.length) void attachContext(
        [state.review.cwd, ...selected.map(findingText)].filter(Boolean).join("\n\n"), "Codex review findings"
      );
      break;
    }
    case "set-backdrop": state.imageBackdrop = backdrop; render(); break;
    case "toggle-prompt":
      if (!state.openPrompts.delete(promptKey)) state.openPrompts.add(promptKey);
      renderImagePrompt(promptKey, findImageAsset(promptKey)?.prompt, event.detail === 0);
      break;
    case "close-prompt":
      state.openPrompts.delete(promptKey);
      renderImagePrompt(promptKey)?.focus({ preventScroll: true });
      break;
    case "copy-prompt":
      void copyText(findImageAsset(promptKey)?.prompt, "Prompt copied", "Select the prompt text to copy it.");
      break;
    case "attach-image": {
      const path = target.closest("[data-image-path]")?.dataset.imagePath;
      const draft = state.drafts.get(path)?.trim();
      if (path) void attachContext(`Image file: ${path}${draft ? `\nRequested edit: ${draft}` : ""}`, "Image edit");
      break;
    }
  }
});

root.addEventListener("change", (event) => {
  const target = event.target;
  switch (target.dataset.action) {
    case "period":
      state.period = target.value;
      void refreshDashboard();
      break;
    case "include-cli":
      state.includeLocalSessions = target.checked;
      state.jobsLoadedTarget = PAGE_SIZE;
      void refreshDashboard();
      break;
    case "select-review": {
      if (target.value === state.selectedReviewId) break;
      const review = availableReviews().find((entry) => entry.review_id === target.value);
      if (review) {
        state.followLatestReview = review.review_id === state.recentReviews[0]?.review_id;
        setActiveReview(review);
        render();
      }
      break;
    }
    case "filter-sev": state.severity = target.value; render(); break;
    case "filter-pass": state.pass = target.value; render(); break;
    case "select-finding": {
      const finding = state.review?.findings[Number(target.dataset.index)];
      if (!finding) break;
      if (target.checked) state.selectedFindings.add(finding.selectionKey);
      else state.selectedFindings.delete(finding.selectionKey);
      render();
      break;
    }
  }
});

root.addEventListener("input", (event) => {
  const target = event.target;
  const path = target.closest("[data-image-path]")?.dataset.imagePath;
  switch (target.dataset.action) {
    case "search-findings": state.search = target.value; render(); break;
    case "image-draft": state.drafts.set(path, target.value); break;
    case "compare":
      state.comparisons.set(path, Number(target.value));
      target.closest(".compare").style.setProperty("--split", `${target.value}%`);
      break;
  }
});

root.addEventListener("submit", async (event) => {
  if (!event.target.matches("[data-image-edit]")) return;
  event.preventDefault();
  const path = event.target.closest("[data-image-path]").dataset.imagePath;
  const prompt = state.drafts.get(path)?.trim();
  if (!prompt) {
    showToast("Enter an edit prompt.");
    return;
  }
  const sent = await sendChatPrompt(`Use openai_image_edit with this source image: ${path}\nSave the edit to a new file beside the source.\n\nEdit prompt: ${prompt}`);
  if (sent && state.drafts.get(path)?.trim() === prompt) {
    state.drafts.delete(path);
    if (state.view === "image_preview") render();
  }
});

function applyHostContext(context) {
  if (context?.theme) {
    applyDocumentTheme(context.theme);
    document.documentElement.dataset.theme = context.theme;
  }
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
  if (context?.styles?.css?.fonts) applyHostFonts(context.styles.css.fonts);
}

function viewForTool(toolInfo) {
  const name = string(toolInfo?.tool?.name);
  if (name.includes("review")) return "code_review";
  if (name.includes("image")) return "image_preview";
  return "dashboard";
}

function markToolEvent() {
  toolEventSeen = true;
  clearTimeout(fallbackTimer);
  invalidateDashboard();
}

function trackToolInput(params) {
  markToolEvent();
  toolArguments = params?.arguments;
  showPendingTool(app.getHostContext()?.toolInfo);
  if (state.job) closeJob();
  render();
  schedulePoll();
}

app.ontoolinputpartial = trackToolInput;
app.ontoolinput = trackToolInput;
app.ontoolresult = (result) => {
  markToolEvent();
  const payload = result?.structuredContent;
  const recentReviews = Array.isArray(payload?.recent_reviews) ? payload.recent_reviews : result?._meta?.recent_reviews;
  const view = Object.hasOwn(views, payload?.view) ? payload.view
    : payload?.codex_binary || Array.isArray(payload?.recent_jobs) ? "dashboard"
    : toolView || viewForTool(app.getHostContext()?.toolInfo);
  state.view = view;
  if (state.job) closeJob();
  if (payload?.view === "code_review") {
    if (string(payload.review_id)) {
      state.inlineReviews.set(payload.review_id, payload);
      state.recentReviews = mergeReviews([payload, ...state.recentReviews]);
    }
    setActiveReview(payload);
    state.followLatestReview = Boolean(state.selectedReviewId && state.selectedReviewId === state.recentReviews[0]?.review_id);
  } else if (payload?.view === "image_preview") {
    for (const asset of list(payload.saved_files)) {
      if (asset?.path) invalidateImage(asset);
    }
    state.imagePreview = {
      ...payload,
      source_image_path: payload.source_image_path ||
        (payload.operation === "edit" ? list(toolArguments?.image_paths)[0] : undefined)
    };
  } else if (payload?.view === "dashboard" || payload?.codex_binary || Array.isArray(payload?.recent_jobs)) {
    updateDashboard({ ...payload, recent_reviews: recentReviews });
    state.dashboardError = "";
    if (periods.includes(payload.usage_summary?.period)) state.period = payload.usage_summary.period;
    state.includeLocalSessions = payload.include_local_sessions !== false;
    state.jobsLoadedTarget = Math.max(PAGE_SIZE, list(payload.recent_jobs).length);
  } else {
    updateRecentReviews(recentReviews);
  }
  const readableText = resultText(result);
  const cancelled = payload?.status === "cancelled" || payload?.cancelled === true;
  if (cancelled || result?.isError || !payload || !Object.hasOwn(views, payload.view)) {
    state.notices.set(view, {
      title: cancelled ? "Tool call cancelled" : result?.isError ? "Tool call failed" : "Tool result",
      text: readableText || (payload ? JSON.stringify(payload, null, 2) : "No text was returned."),
      tone: cancelled ? "warning" : result?.isError ? "error" : "info"
    });
  } else {
    state.notices.delete(view);
  }
  render();
  if ((view === "image_preview" && payload?.view === "image_preview") ||
      (view === "dashboard" && state.dashboard && !Array.isArray(state.dashboard.recent_assets))) {
    void refreshDashboard({ quiet: true });
  }
  schedulePoll();
};

app.ontoolcancelled = (params) => {
  markToolEvent();
  const view = toolView || viewForTool(app.getHostContext()?.toolInfo);
  state.view = view;
  state.notices.set(view, { title: "Tool call cancelled", text: params?.reason, tone: "warning" });
  if (state.job) closeJob();
  render();
  schedulePoll();
};

app.onhostcontextchanged = (context) => {
  applyHostContext(context);
  if (!toolEventSeen && !toolView && context?.toolInfo?.tool?.name) {
    clearTimeout(fallbackTimer);
    invalidateDashboard();
    showPendingTool(context.toolInfo);
    render();
    schedulePoll();
  }
};

function showPendingTool(toolInfo) {
  toolView = viewForTool(toolInfo);
  state.view = toolView;
  state.notices.set(toolView, { title: "Waiting for tool result…", tone: "info" });
}

async function init() {
  render();
  await app.connect();
  state.connected = true;
  const context = app.getHostContext();
  applyHostContext(context);
  if (!toolEventSeen) {
    if (context?.toolInfo?.tool?.name) {
      showPendingTool(context.toolInfo);
    } else if (state.view === "code_review") {
      refreshReviewsIfStale();
    } else {
      fallbackTimer = setTimeout(() => {
        if (!toolEventSeen && !app.getHostContext()?.toolInfo?.tool?.name && state.view === "dashboard") {
          void refreshDashboard();
        }
      }, 400);
    }
  } else if ((state.view === "image_preview" && state.imagePreview) ||
      (state.view === "dashboard" && state.dashboard && !Array.isArray(state.dashboard.recent_assets))) {
    void refreshDashboard({ quiet: true });
  }
  if (!canCallTools() && !context?.toolInfo && !toolEventSeen) {
    state.notices.set("dashboard", { title: "Dashboard tools are unavailable in this host.", tone: "warning" });
  }
  render();
  schedulePoll();
}

init().catch((error) => {
  state.notices.set(state.view, { title: "Could not connect to OpenAI & Codex Suite", text: error.message, tone: "error" });
  render();
});
