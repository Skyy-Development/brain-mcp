/**
 * Client-side Editorial Reader, Controls, Workspace Modes, Command Palette,
 * Accessible Rail, Live SSE Sync, and System-Aware Theme Controller.
 *
 * Runs inside the shared IIFE right after STUDIO_GRAPH_JS (where
 * `createSpatialGraph(canvas, state, hooks)` is defined).
 */
export const STUDIO_UI_JS: string = String.raw`
(() => {
  const uiReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  const NOTE_TYPE_ORDER = ["project", "decision", "concept", "checkpoint", "note", "summary", "log"];

  const $ = (id) => document.getElementById(id);

  function readSessionToken() {
    try { return sessionStorage.getItem("vault_token") || ""; } catch { return ""; }
  }
  function writeSessionToken(tok) {
    try {
      if (tok) sessionStorage.setItem("vault_token", tok);
      else sessionStorage.removeItem("vault_token");
    } catch {}
  }

  const state = {
    token: readSessionToken(),
    nodes: [],
    edges: [],
    synapses: [],
    facts: [],
    tasks: [],
    issuesByNote: {},
    activity: [],
    stats: null,
    evolution: null,
    codeStats: null,
    verification: null,
    collab: null,
    workbench: null,
    media: [],
    refreshRequests: [],
    currentNoteData: null,
    tab: "notes",
    viewMode: "graph",
    project: "",
    typeFilter: "",
    sortBy: "updated",
    tableSortCol: "updated",
    tableSortDir: "desc",
    matchedIds: null,
    selectedId: null,
    hoveredId: null,
    followAgent: true,
    showSynapses: true,
    showClusters: true,
    showGrid: true,
    agentFocus: new Map(),
    agentTrail: [],
    crawlers: new Map(),
    bannerTimer: null,
    panX: 0,
    panY: 0,
    centerShift: 0,
    zoom: 1.0,
    targetZoom: 1.0,
    dragMode: null,
    lastX: 0,
    lastY: 0,
    sparks: [],
    rings: [],
  };

  // ── Utilities ──────────────────────────────────────────────────────────────
  function formatRelativeTime(iso) {
    if (!iso) return "—";
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "—";
    const diffSec = Math.round((Date.now() - ms) / 1000);
    if (diffSec < 45) return "just now";
    if (diffSec < 3600) return Math.round(diffSec / 60) + "m ago";
    if (diffSec < 86400) return Math.round(diffSec / 3600) + "h ago";
    if (diffSec < 2592000) return Math.round(diffSec / 86400) + "d ago";
    if (diffSec < 31536000) return Math.round(diffSec / 2592000) + "mo ago";
    return Math.round(diffSec / 31536000) + "y ago";
  }

  function stripNoteHeader(rawBody) {
    return String(rawBody || "").replace(/^\[[^\]]+\][^\n]*\n(?:tags:[^\n]*\n)?\n?/, "");
  }

  function healthInfo(status) {
    if (status === "contradicted") return { text: "conflict", cls: "badge-err" };
    if (status === "drifted") return { text: "drifted", cls: "badge-warn" };
    if (status === "disputed") return { text: "disputed", cls: "badge-warn" };
    if (status === "refresh_requested") return { text: "refresh", cls: "badge-accent" };
    if (status === "stale") return { text: "stale", cls: "badge-warn" };
    return null;
  }

  function statusTone(status) {
    if (status === "done" || status === "evergreen" || status === "verified" || status === "open") return "badge-ok";
    if (status === "blocked" || status === "contradicted") return "badge-err";
    if (status === "in_progress" || status === "draft") return "badge-accent";
    return "badge-type";
  }

  function priorityTone(priority) {
    if (priority === 1 || priority === "high") return "badge-err";
    if (priority === 2 || priority === "medium") return "badge-warn";
    return "badge-type";
  }

  function typeBadgeClass(_type) {
    return "badge badge-type";
  }

  function makeRetentionBar(retention) {
    const raw = typeof retention === "number" && Number.isFinite(retention) ? retention : 1;
    const clamped = Math.max(0, Math.min(1, raw));
    const pct = Math.round(clamped * 100);
    const tone = clamped >= 0.7 ? "ret-hi" : clamped >= 0.4 ? "ret-mid" : "ret-lo";

    const cell = document.createElement("span");
    cell.className = "ret-cell";

    const bar = document.createElement("span");
    bar.className = "ret-bar";
    bar.setAttribute("aria-hidden", "true");

    const fill = document.createElement("span");
    fill.className = "ret-fill " + tone;
    fill.style.width = pct + "%";
    bar.append(fill);

    const val = document.createElement("span");
    val.className = "ret-val";
    val.textContent = pct + "%";

    cell.append(bar, val);
    return cell;
  }

  function formatRepoName(repoRoot) {
    if (!repoRoot) return "repo";
    const clean = String(repoRoot).replace(/\\/g, "/").replace(/\/+$/, "");
    const parts = clean.split("/").filter(Boolean);
    if (parts.length >= 2) return parts.slice(-2).join("/");
    return parts[0] || clean;
  }

  async function copyText(text) {
    const str = String(text ?? "");
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(str);
        return true;
      } catch {}
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = str;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function syncToggleBtn(id, active) {
    const btn = $(id);
    if (!btn) return;
    btn.classList.toggle("active", Boolean(active));
    btn.setAttribute("aria-pressed", String(Boolean(active)));
  }

  // ── Toast Notifications ────────────────────────────────────────────────────
  function showToast(message, kind) {
    const tone = kind || "info";
    const region = $("toastRegion");
    if (typeof document.ariaNotify === "function") {
      try { document.ariaNotify(String(message)); } catch {}
    }
    if (!region) return;

    while (region.children.length >= 4) {
      region.firstElementChild.remove();
    }

    const toast = document.createElement("div");
    toast.className = "toast toast-" + tone;
    toast.setAttribute("role", "status");

    const msgSpan = document.createElement("span");
    msgSpan.textContent = String(message);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn icon-btn sm";
    closeBtn.setAttribute("aria-label", "Dismiss notification");
    closeBtn.textContent = "✕";

    let timer = null;
    let paused = false;
    const dismiss = () => {
      if (timer) clearTimeout(timer);
      toast.remove();
    };
    const armTimer = (ms) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (!paused) dismiss();
      }, ms);
    };

    closeBtn.addEventListener("click", dismiss);
    toast.addEventListener("mouseenter", () => { paused = true; });
    toast.addEventListener("mouseleave", () => { paused = false; armTimer(1800); });
    toast.addEventListener("focusin", () => { paused = true; });
    toast.addEventListener("focusout", () => { paused = false; armTimer(1800); });

    toast.append(msgSpan, closeBtn);
    region.append(toast);
    armTimer(tone === "err" ? 6000 : 4000);
  }

  // ── Light-Dismiss Fallback for <dialog closedby="any"> ─────────────────────
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const isOutside = (e, d) => {
      const r = d.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const d of document.querySelectorAll('dialog[closedby="any"]')) {
      let downOut = false;
      d.addEventListener("pointerdown", (e) => {
        downOut = e.target === d && isOutside(e, d);
      });
      d.addEventListener("pointerup", (e) => {
        if (downOut && e.target === d && isOutside(e, d)) d.close();
        downOut = false;
      });
    }
  }

  // ── Auth & API Fetch ───────────────────────────────────────────────────────
  function authHeaders(extra) {
    const base = extra || {};
    return state.token ? Object.assign({}, base, { Authorization: "Bearer " + state.token }) : base;
  }

  async function apiFetch(path, opts) {
    const options = opts || {};
    const res = await fetch(path, Object.assign({}, options, { headers: authHeaders(options.headers) }));
    if (res.status === 401) {
      const dlg = $("authDialog");
      if (dlg && !dlg.open) dlg.showModal();
      throw new Error("Unauthorized");
    }
    return res;
  }

  // ── Filter & Sort Helpers ──────────────────────────────────────────────────
  function matchesFilter(n) {
    if (!n) return false;
    if (state.project && n.project !== state.project) return false;
    if (state.typeFilter && n.type !== state.typeFilter) return false;
    if (state.matchedIds && !state.matchedIds.has(n.id)) return false;
    return true;
  }

  function getFilteredNotes() {
    return state.nodes.filter(matchesFilter);
  }

  function getFilteredFacts() {
    return (state.facts || []).filter((f) => !state.project || f.project === state.project);
  }

  function sortNotesBy(items, col, dir) {
    const factor = dir === "asc" ? 1 : -1;
    const key = col === "tokenCount" ? "tokens" : col === "updatedAt" ? "updated" : col;
    return items.slice().sort((a, b) => {
      let cmp = 0;
      if (key === "title") {
        cmp = collator.compare(a.title || "", b.title || "");
      } else if (key === "type") {
        cmp = collator.compare(a.type || "", b.type || "");
      } else if (key === "project") {
        cmp = collator.compare(a.project || "", b.project || "");
      } else if (key === "status") {
        cmp = collator.compare(a.status || "", b.status || "");
      } else if (key === "tokens") {
        cmp = (a.tokenCount || 0) - (b.tokenCount || 0);
      } else if (key === "rev") {
        cmp = (a.rev || 0) - (b.rev || 0);
      } else if (key === "retention") {
        cmp = (a.retention ?? 1) - (b.retention ?? 1);
      } else {
        const ta = Date.parse(a.updatedAt || "") || 0;
        const tb = Date.parse(b.updatedAt || "") || 0;
        cmp = ta - tb;
      }
      if (cmp !== 0) return cmp * factor;
      return collator.compare(a.title || "", b.title || "");
    });
  }

  function getRailSortedNotes() {
    const filtered = getFilteredNotes();
    const s = state.sortBy || "updated";
    const dir = s === "title" ? "asc" : "desc";
    return sortNotesBy(filtered, s, dir);
  }

  // ── Hover Card Hook & Spatial Graph Engine Initialization ──────────────────
  function renderHoverCard(hit, evOrX, maybeY) {
    const card = $("hoverCard");
    if (!card) return;
    if (!hit || state.viewMode === "table") {
      card.classList.remove("visible");
      card.style.display = "none";
      card.setAttribute("aria-hidden", "true");
      return;
    }
    const cx = typeof evOrX === "number" ? evOrX : (evOrX && typeof evOrX.clientX === "number" ? evOrX.clientX : 0);
    const cy = typeof maybeY === "number" ? maybeY : (evOrX && typeof evOrX.clientY === "number" ? evOrX.clientY : 0);
    card.replaceChildren();
    const t = document.createElement("div");
    t.className = "ht";
    t.textContent = hit.title;
    const m = document.createElement("div");
    m.className = "hm";
    const issue = state.issuesByNote[hit.id];
    const issueTag = issue ? " · " + (healthInfo(issue)?.text || issue) : "";
    m.textContent =
      hit.id +
      " · " +
      hit.type +
      issueTag +
      " · " +
      (hit.memoryTier || "working") +
      " (" +
      Math.round((hit.retention ?? 1) * 100) +
      "%) · ~" +
      hit.tokenCount +
      "t";
    const d = document.createElement("div");
    d.className = "hd";
    d.textContent = hit.tldr || "";
    card.append(t, m, d);
    card.classList.add("visible");
    card.style.display = "block";
    card.setAttribute("aria-hidden", "false");
    card.style.left = Math.min(window.innerWidth - 310, cx + 14) + "px";
    card.style.top = Math.min(window.innerHeight - 130, cy + 14) + "px";
  }

  const stageCanvas = $("stage");
  const graphHooks = {
    matchesFilter,
    isVisible: matchesFilter,
    onSelect: (id) => { openNote(id); },
    onSelectNode: (id) => { openNote(id); },
    onNodeClick: (id) => { openNote(id); },
    openNote: (id) => { openNote(id); },
    onHover: (hit, evOrX, maybeY) => { renderHoverCard(hit, evOrX, maybeY); },
  };

  const graph =
    stageCanvas && typeof createSpatialGraph === "function"
      ? createSpatialGraph(stageCanvas, state, graphHooks)
      : null;

  function syncGraphData(nodes, edges, synapses) {
    if (graph && typeof graph.syncPhysics === "function") graph.syncPhysics(nodes, edges, synapses);
    else if (graph && typeof graph.syncData === "function") graph.syncData(nodes, edges, synapses);
    else if (graph && typeof graph.sync === "function") graph.sync(nodes, edges, synapses);
    else if (graph && typeof graph.setData === "function") graph.setData(nodes, edges, synapses);
    else {
      state.nodes = nodes || [];
      state.edges = edges || [];
      state.synapses = synapses || [];
    }
  }

  function fireSignal(id) {
    if (graph && typeof graph.fireSignal === "function") graph.fireSignal(id);
  }

  function flyTo(id) {
    if (graph && typeof graph.flyTo === "function") {
      graph.flyTo(id);
    }
  }

  function hasGraphNode(id) {
    if (graph && typeof graph.hasNode === "function") return graph.hasNode(id);
    return state.nodes.some((n) => n.id === id);
  }

  function refreshGraphTheme() {
    if (graph && typeof graph.refreshThemePalette === "function") {
      graph.refreshThemePalette();
    }
  }

  function resizeGraph() {
    if (graph && typeof graph.resize === "function") {
      graph.resize();
    }
  }

  function zoomGraphBy(factor) {
    if (graph && typeof graph.zoomBy === "function") {
      graph.zoomBy(factor);
    } else {
      state.targetZoom = Math.max(0.45, Math.min(2.5, (state.targetZoom || 1) * factor));
    }
  }

  function resetGraphCamera() {
    if (graph && typeof graph.resetView === "function") graph.resetView();
    else if (graph && typeof graph.reset === "function") graph.reset();
    else {
      state.targetZoom = 1.0;
      state.panX = 0;
      state.panY = 0;
    }
  }

  function fitView() {
    if (graph && typeof graph.fitView === "function") {
      graph.fitView();
    } else {
      resetGraphCamera();
    }
  }

  function autoLayout() {
    if (graph && typeof graph.autoLayout === "function") {
      graph.autoLayout();
    } else {
      resetGraphCamera();
    }
    showToast("Auto-arranged canvas layout", "info");
  }

  function startCrawlAnimation(trace) {
    if (!trace || !Array.isArray(trace.steps) || trace.steps.length === 0) return;
    if (graph && typeof graph.startCrawlAnimation === "function") {
      graph.startCrawlAnimation(trace);
      return;
    }
    if (graph && typeof graph.startCrawl === "function") {
      graph.startCrawl(trace);
      return;
    }
    const key = String(trace.agentId || "agent");
    state.crawlers.set(key, {
      agentId: key,
      goal: trace.goal || "",
      steps: trace.steps,
      visited: trace.visitedIds || [],
      frontier: trace.frontierIds || [],
      startMs: Date.now(),
      msPerHop: 480,
      holdMs: 9500,
      lastReachedIdx: -1,
    });
    if (trace.visitedIds && trace.visitedIds.length) {
      state.agentTrail = trace.visitedIds.slice(0, 12);
    }
  }

  // ── 1. Two-State System-Aware Theme Toggle (Modern Web Guidance) ───────────
  function readStoredScheme() {
    try {
      const v = localStorage.getItem("color-scheme");
      return v === "light" || v === "dark" ? v : null;
    } catch {
      return null;
    }
  }

  function writeStoredScheme(val) {
    try {
      if (val === null) localStorage.removeItem("color-scheme");
      else localStorage.setItem("color-scheme", val);
    } catch {}
  }

  function getSystemScheme() {
    return darkMedia.matches ? "dark" : "light";
  }

  function getRenderedScheme() {
    return readStoredScheme() || getSystemScheme();
  }

  function applyColorScheme(stored) {
    let meta = document.querySelector('meta[name="color-scheme"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.setAttribute("name", "color-scheme");
      document.head.append(meta);
    }
    meta.setAttribute("content", stored === "light" || stored === "dark" ? stored : "light dark");

    const rendered = stored || getSystemScheme();
    const btn = $("themeToggleBtn");
    if (btn) {
      const next = rendered === "dark" ? "light" : "dark";
      btn.setAttribute("aria-label", "Switch to " + next + " theme");
      btn.setAttribute(
        "title",
        "Switch to " + next + " theme" + (stored ? " (manual override)" : " (system default)")
      );
      btn.dataset.scheme = rendered;
      if (btn.children.length === 0) {
        btn.textContent = rendered === "dark" ? "☀ Light" : "☾ Dark";
      }
    }
    refreshGraphTheme();
  }

  function toggleTheme() {
    const rendered = getRenderedScheme();
    const system = getSystemScheme();
    const target = rendered === "dark" ? "light" : "dark";
    if (target === system) {
      writeStoredScheme(null);
      applyColorScheme(null);
    } else {
      writeStoredScheme(target);
      applyColorScheme(target);
    }
  }

  window.addEventListener("storage", (e) => {
    if (e.key === "color-scheme" || e.key === null) {
      applyColorScheme(readStoredScheme());
    }
  });

  // Never erase a stored override on OS change; only repaint canvas/UI to stay in sync.
  if (typeof darkMedia.addEventListener === "function") {
    darkMedia.addEventListener("change", () => {
      applyColorScheme(readStoredScheme());
    });
  }

  applyColorScheme(readStoredScheme());

  // ── 2. Workspace Layout Modes (Graph | Split | Table) ──────────────────────
  let viewReframeTimer = null;
  function setViewMode(mode) {
    const next = mode === "split" || mode === "table" ? mode : "graph";
    state.viewMode = next;

    const appEl = $("app");
    if (appEl) {
      appEl.classList.remove("view-graph", "view-split", "view-table");
      appEl.classList.add("view-" + next);
    }

    const modeMap = {
      graph: $("viewGraphBtn"),
      split: $("viewSplitBtn"),
      table: $("viewTableBtn"),
    };
    for (const key of Object.keys(modeMap)) {
      const btn = modeMap[key];
      if (!btn) continue;
      const active = key === next;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    }

    const tableView = $("tableView");
    if (tableView) tableView.hidden = next !== "table";

    if (next === "table") {
      clearTimeout(viewReframeTimer);
      const drawer = $("drawer");
      if (drawer) drawer.classList.add("closed");
      renderHoverCard(null);
      renderTableView();
      return;
    }

    if (next === "split") {
      const drawer = $("drawer");
      if (drawer) {
        drawer.classList.remove("wide");
        const wideBtn = $("wideBtn");
        if (wideBtn) {
          wideBtn.textContent = "Expand";
          wideBtn.setAttribute("aria-pressed", "false");
        }
      }
      if (state.selectedId) {
        if (drawer) drawer.classList.remove("closed");
      } else {
        const first = getRailSortedNotes()[0];
        if (first) {
          void openNote(first.id);
        } else if (drawer) {
          drawer.classList.remove("closed");
          const body = $("drawerBody");
          if (body && !body.children.length) {
            const empty = document.createElement("div");
            empty.className = "empty-state";
            empty.textContent = "Select any note from the sidebar or canvas to read its full document.";
            body.append(empty);
          }
        }
      }
    }

    resizeGraph();
    requestAnimationFrame(resizeGraph);
    clearTimeout(viewReframeTimer);
    viewReframeTimer = setTimeout(() => {
      if (state.viewMode !== "table") {
        resizeGraph();
        if (graph && typeof graph.fitView === "function") graph.fitView();
      }
    }, 80);
  }

  function updateTableSortHeaders() {
    const activeCol = state.tableSortCol;
    const isAsc = state.tableSortDir === "asc";
    const ariaVal = isAsc ? "ascending" : "descending";
    for (const th of document.querySelectorAll("th[data-sort]")) {
      const col = th.dataset.sort;
      const norm = col === "tokenCount" ? "tokens" : col === "updatedAt" ? "updated" : col;
      if (norm === activeCol) {
        th.setAttribute("aria-sort", ariaVal);
        th.classList.toggle("sort-asc", isAsc);
        th.classList.toggle("sort-desc", !isAsc);
      } else {
        th.removeAttribute("aria-sort");
        th.classList.remove("sort-asc", "sort-desc");
      }
    }
  }

  function sortTableByColumn(rawCol) {
    if (!rawCol) return;
    const col = rawCol === "tokenCount" ? "tokens" : rawCol === "updatedAt" ? "updated" : rawCol;
    if (state.tableSortCol === col) {
      state.tableSortDir = state.tableSortDir === "asc" ? "desc" : "asc";
    } else {
      state.tableSortCol = col;
      state.tableSortDir = "asc";
    }
    updateTableSortHeaders();
    renderTableView();
  }

  function renderTableView() {
    const tbody = $("notesTableBody");
    if (!tbody) return;
    updateTableSortHeaders();

    const filtered = getFilteredNotes();
    const sorted = sortNotesBy(filtered, state.tableSortCol, state.tableSortDir);

    const summary = $("tableSummary");
    if (summary) {
      const dirLabel = state.tableSortDir === "asc" ? "ascending" : "descending";
      summary.textContent =
        "Notes Index — " +
        sorted.length +
        " of " +
        state.nodes.length +
        " · sorted by " +
        state.tableSortCol +
        " (" +
        dirLabel +
        ")";
    }

    tbody.replaceChildren();
    if (!sorted.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 8;
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "No notes match the active filters.";
      td.append(empty);
      tr.append(td);
      tbody.append(tr);
      return;
    }

    for (const n of sorted) {
      const tr = document.createElement("tr");
      tr.dataset.id = n.id;
      tr.tabIndex = 0;
      if (state.selectedId === n.id) tr.classList.add("selected");

      // 1. Title + optional health badge
      const tdTitle = document.createElement("td");
      const titleSpan = document.createElement("span");
      titleSpan.textContent = n.title;
      tdTitle.append(titleSpan);

      const hInfo = healthInfo(state.issuesByNote[n.id]);
      if (hInfo) {
        const hb = document.createElement("span");
        hb.className = "badge " + hInfo.cls;
        hb.style.marginInlineStart = "0.5rem";
        hb.textContent = hInfo.text;
        tdTitle.append(hb);
      }

      // 2. Type badge
      const tdType = document.createElement("td");
      const typeBadge = document.createElement("span");
      typeBadge.className = typeBadgeClass(n.type);
      typeBadge.textContent = n.type || "note";
      tdType.append(typeBadge);

      // 3. Project
      const tdProj = document.createElement("td");
      tdProj.style.fontFamily = "var(--mono)";
      tdProj.textContent = n.project || "—";

      // 4. Status
      const tdStatus = document.createElement("td");
      const statusBadge = document.createElement("span");
      statusBadge.className = "badge " + statusTone(n.status || "active");
      statusBadge.textContent = n.status || "active";
      tdStatus.append(statusBadge);

      // 5. Retention %
      const tdRet = document.createElement("td");
      tdRet.className = "num";
      const retPct = Math.round((n.retention ?? 1) * 100);
      tdRet.dataset.value = String(retPct);
      tdRet.append(makeRetentionBar(n.retention));

      // 6. Tokens
      const tdTok = document.createElement("td");
      tdTok.className = "num";
      tdTok.dataset.value = String(n.tokenCount || 0);
      tdTok.textContent = "~" + (n.tokenCount || 0);

      // 7. Rev
      const tdRev = document.createElement("td");
      tdRev.className = "num";
      tdRev.dataset.value = String(n.rev || 1);
      tdRev.textContent = "r" + (n.rev || 1);

      // 8. Relative Updated Time
      const tdUpd = document.createElement("td");
      tdUpd.className = "num";
      const timeEl = document.createElement("time");
      if (n.updatedAt) {
        timeEl.setAttribute("datetime", n.updatedAt);
        timeEl.title = n.updatedAt;
      }
      timeEl.textContent = formatRelativeTime(n.updatedAt);
      tdUpd.append(timeEl);

      tr.append(tdTitle, tdType, tdProj, tdStatus, tdRet, tdTok, tdRev, tdUpd);
      tr.addEventListener("click", () => {
        void openNote(n.id);
      });
      tr.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          void openNote(n.id);
        }
      });
      tbody.append(tr);
    }
  }

  // Bind sortable table headers cleanly (supporting both native invoker commands and click)
  const notesTable = $("notesTableBody") ? $("notesTableBody").closest("table") : null;
  if (notesTable) {
    notesTable.addEventListener("command", (e) => {
      if (e.command === "--sort" && e.source) {
        const th = e.source.closest("th[data-sort]");
        if (th) sortTableByColumn(th.dataset.sort);
      }
    });
  }
  const hasNativeCommand = "commandForElement" in HTMLButtonElement.prototype;
  for (const th of document.querySelectorAll("th[data-sort]")) {
    const cmdBtn = th.querySelector('button[command="--sort"]');
    if (cmdBtn && hasNativeCommand) {
      th.addEventListener("click", (e) => {
        if (e.target === th) sortTableByColumn(th.dataset.sort);
      });
    } else {
      th.addEventListener("click", () => {
        sortTableByColumn(th.dataset.sort);
      });
    }
  }

  // ── 3. Editorial Safe Markdown Reader (Pure DOM construction) ──────────────
  function appendInline(parent, text) {
    const tokenRe = /(\[\[[^\]|]+(?:\|[^\]]+)?\]\]|\x60[^\x60]+\x60|\[[^\]\n]+\]\([^)\s]+\)|\*\*[^*\n]+\*\*|\*[^*\s](?:[^*\n]*?[^*\s])?\*)/g;
    let last = 0;
    let m;
    while ((m = tokenRe.exec(text)) !== null) {
      if (m.index > last) {
        parent.append(document.createTextNode(text.slice(last, m.index)));
      }
      const tok = m[0];
      if (tok.startsWith("[[")) {
        const inner = tok.slice(2, -2);
        const barIdx = inner.indexOf("|");
        const rawId = barIdx >= 0 ? inner.slice(0, barIdx) : inner;
        const alias = barIdx >= 0 ? inner.slice(barIdx + 1) : "";
        const cleanId = rawId.replace(/\\+$/, "").trim();
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "wikilink";
        btn.textContent = alias ? alias.trim() : cleanId;
        btn.addEventListener("click", () => {
          flyTo(cleanId);
          void openNote(cleanId);
        });
        parent.append(btn);
      } else if (tok.charCodeAt(0) === 96) {
        const code = document.createElement("code");
        code.textContent = tok.slice(1, -1);
        parent.append(code);
      } else if (tok.charAt(0) === "[") {
        const linkMatch = /^\[([^\]\n]+)\]\(([^)\s]+)\)$/.exec(tok);
        if (linkMatch) {
          const label = linkMatch[1];
          const rawUrl = linkMatch[2];
          let safeHref = null;
          try {
            const parsed = new URL(rawUrl);
            if (parsed.protocol === "http:" || parsed.protocol === "https:") {
              safeHref = parsed.href;
            }
          } catch {}
          if (safeHref) {
            const a = document.createElement("a");
            a.href = safeHref;
            a.target = "_blank";
            a.rel = "noopener noreferrer";
            a.textContent = label;
            parent.append(a);
          } else {
            parent.append(document.createTextNode(label));
          }
        } else {
          parent.append(document.createTextNode(tok));
        }
      } else if (tok.startsWith("**")) {
        const b = document.createElement("strong");
        b.textContent = tok.slice(2, -2);
        parent.append(b);
      } else if (tok.startsWith("*")) {
        const em = document.createElement("em");
        em.textContent = tok.slice(1, -1);
        parent.append(em);
      }
      last = m.index + tok.length;
    }
    if (last < text.length) {
      parent.append(document.createTextNode(text.slice(last)));
    }
  }

  function splitTableRow(line) {
    let trimmed = line.trim();
    if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
    if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
    return trimmed.split("|").map((c) => c.trim());
  }

  function isTableSeparator(line) {
    return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line) ||
      /^\s*\|\s*:?-{3,}:?\s*\|\s*$/.test(line);
  }

  function parseTableAlignments(sepLine) {
    return splitTableRow(sepLine).map((cell) => {
      const left = cell.startsWith(":");
      const right = cell.endsWith(":");
      if (left && right) return "center";
      if (right) return "right";
      return "left";
    });
  }

  function renderMarkdownSafe(rawBody) {
    const frag = document.createElement("div");
    frag.className = "md";
    const lines = stripNoteHeader(rawBody).replace(/\r\n/g, "\n").split("\n");

    let secIdx = 0;
    let inFence = false;
    let fenceChar = "";
    let fenceLen = 3;
    let fenceLang = "";
    let fenceBuf = [];
    let ul = null;
    let ol = null;
    let bq = null;

    const flushLists = () => {
      if (ul) { frag.append(ul); ul = null; }
      if (ol) { frag.append(ol); ol = null; }
    };
    const flushQuote = () => {
      if (bq) { frag.append(bq); bq = null; }
    };
    const flushAll = () => {
      flushLists();
      flushQuote();
    };
    const flushCode = () => {
      const codeText = fenceBuf.join("\n");
      const wrap = document.createElement("div");
      wrap.className = "code-block";

      const head = document.createElement("div");
      head.className = "code-head";
      const langSpan = document.createElement("span");
      langSpan.className = "code-lang";
      langSpan.textContent = fenceLang || "text";
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "copy-code-btn";
      copyBtn.textContent = "Copy";
      copyBtn.addEventListener("click", async () => {
        const ok = await copyText(codeText);
        if (ok) {
          copyBtn.textContent = "Copied";
          showToast("Code copied to clipboard", "ok");
          setTimeout(() => { copyBtn.textContent = "Copy"; }, 1400);
        } else {
          showToast("Clipboard copy failed", "err");
        }
      });
      head.append(langSpan, copyBtn);

      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = codeText;
      pre.append(code);

      wrap.append(head, pre);
      frag.append(wrap);
      inFence = false;
      fenceLang = "";
      fenceBuf = [];
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // Fenced code blocks (backtick or tilde)
      const fenceStart = /^\s{0,3}(\x60{3,}|~{3,})\s*([A-Za-z0-9_+.#-]*)\s*$/.exec(line);
      if (inFence) {
        if (
          fenceStart &&
          fenceStart[1].charAt(0) === fenceChar &&
          fenceStart[1].length >= fenceLen &&
          !fenceStart[2]
        ) {
          flushCode();
        } else {
          fenceBuf.push(line);
        }
        continue;
      }
      if (fenceStart) {
        flushAll();
        inFence = true;
        fenceChar = fenceStart[1].charAt(0);
        fenceLen = fenceStart[1].length;
        fenceLang = fenceStart[2] || "";
        fenceBuf = [];
        continue;
      }

      // Headings h1-h3 with deterministic doc-sec-* IDs matching TOC pills
      const h = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*$/.exec(line);
      if (h) {
        flushAll();
        const level = Math.min(3, h[1].length);
        const el = document.createElement("h" + level);
        el.id = "doc-sec-" + secIdx++;
        appendInline(el, h[2].trim());
        frag.append(el);
        continue;
      }

      // Horizontal rule
      if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
        flushAll();
        frag.append(document.createElement("hr"));
        continue;
      }

      // Markdown tables (header line + separator line)
      if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        flushAll();
        const headers = splitTableRow(line);
        const aligns = parseTableAlignments(lines[i + 1]);
        i += 2;

        const wrap = document.createElement("div");
        wrap.style.overflowX = "auto";
        const table = document.createElement("table");

        const thead = document.createElement("thead");
        const htr = document.createElement("tr");
        headers.forEach((cell, idx) => {
          const th = document.createElement("th");
          th.scope = "col";
          if (aligns[idx] && aligns[idx] !== "left") th.style.textAlign = aligns[idx];
          appendInline(th, cell);
          htr.append(th);
        });
        thead.append(htr);

        const tbody = document.createElement("tbody");
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          const cells = splitTableRow(lines[i]);
          const tr = document.createElement("tr");
          for (let c = 0; c < headers.length; c++) {
            const td = document.createElement("td");
            if (aligns[c] && aligns[c] !== "left") td.style.textAlign = aligns[c];
            appendInline(td, cells[c] ?? "");
            tr.append(td);
          }
          tbody.append(tr);
          i++;
        }
        i--;

        table.append(thead, tbody);
        wrap.append(table);
        frag.append(wrap);
        continue;
      }

      // Blockquotes
      const qm = /^\s*>\s?(.*)$/.exec(line);
      if (qm) {
        flushLists();
        if (!bq) bq = document.createElement("blockquote");
        if (qm[1].trim()) {
          const qp = document.createElement("p");
          appendInline(qp, qm[1]);
          bq.append(qp);
        }
        continue;
      }
      flushQuote();

      // Unordered list + GitHub task checkboxes
      const uli = /^\s*[-*+]\s+(.+)$/.exec(line);
      if (uli) {
        if (ol) { frag.append(ol); ol = null; }
        if (!ul) ul = document.createElement("ul");
        const item = document.createElement("li");
        const taskMatch = /^\[([ xX])\]\s+(.+)$/.exec(uli[1]);
        if (taskMatch) {
          const checked = taskMatch[1].toLowerCase() === "x";
          item.className = "task-item";
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.disabled = true;
          cb.checked = checked;
          cb.style.marginBlockStart = "0.3rem";
          cb.style.flexShrink = "0";
          cb.setAttribute("aria-label", checked ? "Completed task" : "Incomplete task");
          const lbl = document.createElement("span");
          if (checked) lbl.style.textDecoration = "line-through";
          appendInline(lbl, taskMatch[2]);
          item.append(cb, lbl);
        } else {
          appendInline(item, uli[1]);
        }
        ul.append(item);
        continue;
      }

      // Ordered list
      const oli = /^\s*\d+[.)]\s+(.+)$/.exec(line);
      if (oli) {
        if (ul) { frag.append(ul); ul = null; }
        if (!ol) ol = document.createElement("ol");
        const item = document.createElement("li");
        appendInline(item, oli[1]);
        ol.append(item);
        continue;
      }

      flushLists();
      if (!line.trim()) continue;
      const p = document.createElement("p");
      appendInline(p, line);
      frag.append(p);
    }

    flushAll();
    if (inFence) flushCode();
    return frag;
  }

  function scrollToDocSection(idx, headingText) {
    const body = $("drawerBody");
    if (!body) return;
    let target = null;
    const wanted = String(headingText || "").trim().toLowerCase();
    const headings = Array.from(body.querySelectorAll('[id^="doc-sec-"]'));
    if (wanted) {
      target = headings.find((el) => el.textContent.trim().toLowerCase() === wanted) || null;
    }
    if (!target) {
      target = $("doc-sec-" + idx) || headings[idx] || null;
    }
    if (!target) return;
    target.scrollIntoView({ behavior: uiReducedMotion ? "auto" : "smooth", block: "start" });
  }

  // ── Media Lightbox ─────────────────────────────────────────────────────────
  function openMediaLightbox(m) {
    const dlg = $("mediaDialog");
    if (!dlg || !m) return;
    const titleEl = $("mediaDlgTitle");
    const imgEl = $("mediaDlgImg");
    const capEl = $("mediaDlgCap");
    if (titleEl) titleEl.textContent = m.title || "Visual Reference";
    if (imgEl) {
      imgEl.src = m.apiUrl + (state.token ? "?token=" + encodeURIComponent(state.token) : "");
      imgEl.alt = m.caption || m.title || "";
    }
    if (capEl) {
      const parts = [];
      if (m.mimeType) parts.push(m.mimeType.replace("image/", "").toUpperCase());
      if (m.commitSha) parts.push("@" + m.commitSha.slice(0, 7));
      if (m.noteId) parts.push("note:" + m.noteId);
      if (m.caption) parts.push(m.caption);
      else if (m.relPath) parts.push(m.relPath);
      capEl.textContent = parts.join(" · ");
    }
    if (!dlg.open) dlg.showModal();
  }

  // ── Top Bar Stats, Viewport HUD, Legend Sync & Filter Rows ─────────────────
  function renderTopStats(stats, evolution) {
    if (!stats) return;
    const setT = (id, val) => { const el = $(id); if (el) el.textContent = String(val); };
    setT("sNotes", stats.activeNotes);
    setT("sEdges", stats.edgeCount);
    setT("sSyn", evolution?.totalSynapses ?? 0);
    setT("sCode", state.codeStats?.totalSymbols ?? 0);
    const rEl = $("sRefresh");
    const rCount = state.refreshRequests.length;
    if (rEl) {
      rEl.textContent = String(rCount);
      rEl.className = rCount > 0 ? "ev-sig" : "";
    }
    const alertsMetricBtn = $("alertsMetricBtn");
    if (alertsMetricBtn) {
      alertsMetricBtn.classList.toggle("has-alerts", rCount > 0);
    }
    setT("sGen", evolution?.generation ?? 0);
    const rawSavings = Number(stats.telemetry?.savingsPercent ?? 0);
    const savingsPct = Number.isFinite(rawSavings) ? rawSavings : 0;
    setT("sSaved", savingsPct.toFixed(0) + "%");
    const savedMetric = $("savedMetric");
    if (savedMetric) {
      savedMetric.classList.toggle("has-savings", savingsPct > 0);
    }
  }

  function updateViewportHud() {
    const hud = $("vpHud");
    if (!hud) return;
    const total = state.nodes.length;
    const visible = getFilteredNotes().length;
    const isFiltered = Boolean(state.project || state.typeFilter || state.matchedIds);
    const parts = [];
    if (state.project) {
      parts.push(state.project);
    }
    if (state.typeFilter) {
      parts.push(state.typeFilter);
    }
    if (state.matchedIds) {
      parts.push("search");
    }
    if (isFiltered) {
      parts.push(visible + "/" + total + (total === 1 ? " note" : " notes"));
    } else {
      parts.push(total + (total === 1 ? " note" : " notes"));
      const projSet = new Set();
      for (const n of state.nodes) {
        if (n.project) projSet.add(n.project);
      }
      if (projSet.size > 0) {
        parts.push(projSet.size + (projSet.size === 1 ? " project" : " projects"));
      }
    }
    hud.textContent = parts.join(" · ");
  }

  function syncLegendState() {
    const btns = document.querySelectorAll("#vpLegend button[data-legend-type]");
    for (const btn of btns) {
      const t = btn.dataset.legendType || "";
      const active =
        t === "alert" ? state.tab === "ops" : Boolean(state.typeFilter && state.typeFilter === t);
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    }
  }

  function updateTabCounts() {
    const setC = (id, n) => { const el = $(id); if (el) el.textContent = String(n); };
    setC("cntNotes", getFilteredNotes().length);
    setC("cntFacts", getFilteredFacts().length);
    const openTasks = (state.tasks || []).filter((t) => t.status !== "done").length;
    const opsCount =
      (state.refreshRequests || []).length +
      openTasks +
      (state.collab?.claims?.length || 0) +
      (state.collab?.handoffs?.length || 0);
    setC("cntOps", opsCount);
    setC("cntStream", (state.activity || []).length);
  }

  function renderProjectRow(stats) {
    const row = $("projectRow");
    if (!row) return;
    row.replaceChildren();

    const projSet = new Set();
    for (const p of stats?.projects || []) if (p.name) projSet.add(p.name);
    for (const n of state.nodes) if (n.project) projSet.add(n.project);
    for (const f of state.facts) if (f.project) projSet.add(f.project);

    const add = (slug, label) => {
      const b = document.createElement("button");
      b.type = "button";
      const active = state.project === slug;
      b.className = "ftag" + (active ? " active" : "");
      b.setAttribute("aria-pressed", String(active));
      b.textContent = label;
      b.addEventListener("click", () => {
        state.project = slug;
        if (searchInput && searchInput.value.trim()) scheduleSearch();
        renderProjectRow(state.stats);
        syncLegendState();
        renderRail();
        updateTabCounts();
        updateViewportHud();
        if (state.viewMode === "table") renderTableView();
      });
      row.append(b);
    };

    add("", "All");
    for (const name of projSet) add(name, name);
  }

  function renderTypeRow() {
    const row = $("typeRow");
    if (!row) return;
    row.replaceChildren();

    const present = new Set(state.nodes.map((n) => n.type));
    const types = NOTE_TYPE_ORDER.filter((t) => present.has(t) || state.typeFilter === t);

    const add = (typeSlug, label) => {
      const b = document.createElement("button");
      b.type = "button";
      const active = state.typeFilter === typeSlug;
      b.className = "type-chip" + (active ? " active" : "");
      b.setAttribute("aria-pressed", String(active));
      b.textContent = label;
      b.addEventListener("click", () => {
        state.typeFilter = typeSlug;
        renderTypeRow();
        syncLegendState();
        renderRail();
        updateTabCounts();
        updateViewportHud();
        if (state.viewMode === "table") renderTableView();
      });
      row.append(b);
    };

    add("", "All");
    for (const t of types) add(t, t);
  }

  function renderFilters() {
    renderProjectRow(state.stats);
    renderTypeRow();
    syncLegendState();
  }

  function syncRailFiltersVisibility() {
    const rf = $("railFilters");
    if (!rf) return;
    const pr = $("projectRow");
    const filterBar = rf.querySelector(".filter-bar");

    if (state.tab === "notes") {
      rf.hidden = false;
      if (pr) pr.hidden = false;
      if (filterBar) filterBar.hidden = false;
    } else if (state.tab === "facts") {
      rf.hidden = false;
      if (pr) pr.hidden = false;
      if (filterBar) filterBar.hidden = true;
    } else {
      rf.hidden = true;
    }
  }

  // ── 4. High-Readability Rail (Notes | Facts | Ops | Live) ──────────────────
  function renderRail() {
    const list = $("railList");
    if (!list) return;
    list.replaceChildren();
    updateTabCounts();

    // ── Notes Tab ──
    if (state.tab === "notes") {
      const items = getRailSortedNotes();
      if (!items.length) {
        const empty = document.createElement("div");
        empty.className = "empty-state";
        empty.textContent = "No notes match the current filter.";
        list.append(empty);
        return;
      }
      for (const n of items) {
        const btn = document.createElement("button");
        btn.type = "button";
        const isSel = state.selectedId === n.id;
        btn.className = "row" + (isSel ? " selected" : "");
        btn.dataset.noteType = n.type || "note";
        if (isSel) btn.setAttribute("aria-current", "true");

        const h = document.createElement("div");
        h.className = "row-head";
        const t = document.createElement("span");
        t.className = "row-title";
        t.textContent = n.title;

        const badges = document.createElement("span");
        badges.className = "row-badges";
        const tb = document.createElement("span");
        tb.className = typeBadgeClass(n.type);
        tb.textContent = n.type || "note";
        badges.append(tb);

        const hInfo = healthInfo(state.issuesByNote[n.id]);
        if (hInfo) {
          const hb = document.createElement("span");
          hb.className = "badge " + hInfo.cls;
          hb.textContent = hInfo.text;
          badges.append(hb);
        }
        h.append(t, badges);

        const sub = document.createElement("div");
        sub.className = "row-sub";
        sub.textContent = n.tldr || "";

        const meta = document.createElement("div");
        meta.className = "row-meta";
        const idSpan = document.createElement("span");
        idSpan.className = "row-id";
        idSpan.textContent = n.id;
        const statsSpan = document.createElement("span");
        statsSpan.className = "row-stats";
        statsSpan.style.whiteSpace = "nowrap";
        statsSpan.textContent = "~" + n.tokenCount + "t · r" + n.rev;
        const timeSpan = document.createElement("span");
        timeSpan.className = "row-time";
        timeSpan.style.whiteSpace = "nowrap";
        if (n.updatedAt) timeSpan.title = n.updatedAt;
        timeSpan.textContent = formatRelativeTime(n.updatedAt);
        meta.append(idSpan, statsSpan, timeSpan);

        btn.append(h, sub, meta);
        btn.addEventListener("click", () => {
          flyTo(n.id);
          void openNote(n.id);
        });
        list.append(btn);
      }
      return;
    }

    // ── Facts Tab ──
    if (state.tab === "facts") {
      const facts = getFilteredFacts();
      if (!facts.length) {
        const empty = document.createElement("div");
        empty.className = "empty-state";
        empty.textContent = state.project
          ? "No active atomic facts for project " + state.project + "."
          : "No active atomic facts yet.";
        list.append(empty);
        return;
      }
      for (const f of facts) {
        const el = document.createElement(f.sourceNote ? "button" : "div");
        if (f.sourceNote) el.type = "button";
        el.className = "row";
        if (!f.sourceNote) el.style.cursor = "default";

        const h = document.createElement("div");
        h.className = "row-head";
        const t = document.createElement("span");
        t.className = "row-title";
        t.textContent = f.entity;

        const badges = document.createElement("span");
        badges.className = "row-badges";
        if (f.stage && f.stage !== "general") {
          const sb = document.createElement("span");
          sb.className = "badge " + (f.stage === "implemented" ? "badge-accent" : "badge-ok");
          sb.textContent = f.stage;
          badges.append(sb);
        }
        if (f.commitSha) {
          const sha = document.createElement("span");
          sha.className = "badge badge-type";
          sha.textContent = "@" + f.commitSha.slice(0, 7);
          badges.append(sha);
        }
        const proj = document.createElement("span");
        proj.className = "row-kind";
        proj.textContent = f.project || "global";
        badges.append(proj);

        h.append(t, badges);

        const s = document.createElement("div");
        s.className = "row-sub";
        s.textContent = f.fact;

        el.append(h, s);
        if (f.sourceNote || f.updatedAt) {
          const m = document.createElement("div");
          m.className = "row-meta";
          if (f.sourceNote) {
            const srcSpan = document.createElement("span");
            srcSpan.textContent = "→ " + f.sourceNote;
            m.append(srcSpan);
          }
          if (f.updatedAt) {
            const timeSpan = document.createElement("span");
            timeSpan.className = "row-time";
            timeSpan.style.whiteSpace = "nowrap";
            timeSpan.title = f.updatedAt;
            timeSpan.textContent = formatRelativeTime(f.updatedAt);
            m.append(timeSpan);
          }
          el.append(m);
        }
        if (f.sourceNote) {
          el.addEventListener("click", () => {
            flyTo(f.sourceNote);
            void openNote(f.sourceNote);
          });
        }
        list.append(el);
      }
      return;
    }

    // ── Ops Tab ──
    if (state.tab === "ops") {
      const createGroup = (title, count, actionEl) => {
        const grp = document.createElement("section");
        grp.className = "ops-group";
        const hd = document.createElement("div");
        hd.className = "ops-head";
        const left = document.createElement("span");
        left.textContent = title + " (" + count + ")";
        hd.append(left);
        if (actionEl) {
          const actWrap = document.createElement("div");
          actWrap.className = "ops-head-actions";
          actWrap.append(actionEl);
          hd.append(actWrap);
        }
        grp.append(hd);
        list.append(grp);
        return grp;
      };

      const addEmpty = (grp, msg) => {
        const e = document.createElement("div");
        e.className = "empty-state";
        e.textContent = msg;
        grp.append(e);
      };

      // 1. Verification & Refresh Queue
      const reqs = state.refreshRequests || [];
      const ver = state.verification;
      const auditInlineBtn = document.createElement("button");
      auditInlineBtn.type = "button";
      auditInlineBtn.className = "btn sm";
      auditInlineBtn.textContent = "Run Audit";
      auditInlineBtn.addEventListener("click", () => { void runVaultAudit(); });
      const verGrp = createGroup("Verification & Refresh", reqs.length, auditInlineBtn);

      if (ver) {
        const summary = document.createElement("div");
        summary.className = "row-meta";
        summary.style.padding = "0 0.5rem 0.25rem";
        summary.textContent =
          ver.verifiedCount + " ok · " +
          ver.driftedCount + " drift · " +
          ver.staleCount + " stale · " +
          ver.contradictedCount + " conflict";
        verGrp.append(summary);
      }

      if (!reqs.length) {
        addEmpty(verGrp, "All verified knowledge is fresh.");
      } else {
        for (const r of reqs) {
          const isNote = r.targetType === "note";
          const el = document.createElement(isNote ? "button" : "div");
          if (isNote) el.type = "button";
          el.className = "row";
          if (!isNote) el.style.cursor = "default";
          const h = document.createElement("div");
          h.className = "row-head";
          const t = document.createElement("span");
          t.className = "row-title";
          t.textContent = r.targetType + ":" + r.targetId;
          const p = document.createElement("span");
          p.className = "badge " + priorityTone(r.priority || "medium");
          p.textContent = String(r.priority || "medium").toUpperCase();
          h.append(t, p);
          const s = document.createElement("div");
          s.className = "row-sub";
          s.textContent = r.reason;
          el.append(h, s);
          if (isNote) {
            el.addEventListener("click", () => {
              flyTo(r.targetId);
              void openNote(r.targetId);
            });
          }
          verGrp.append(el);
        }
      }

      // 2. Tasks
      const tasks = state.tasks || [];
      const taskGrp = createGroup("Tasks", tasks.length);
      if (!tasks.length) {
        addEmpty(taskGrp, "No tracked tasks.");
      } else {
        for (const tk of tasks) {
          const hasLink = Boolean(tk.linkedNote);
          const el = document.createElement(hasLink ? "button" : "div");
          if (hasLink) el.type = "button";
          el.className = "row";
          if (!hasLink) el.style.cursor = "default";
          const h = document.createElement("div");
          h.className = "row-head";
          const t = document.createElement("span");
          t.className = "row-title";
          t.textContent = tk.title;
          const badges = document.createElement("span");
          badges.className = "row-badges";
          const prio = document.createElement("span");
          prio.className = "badge " + priorityTone(tk.priority);
          prio.textContent = "P" + tk.priority;
          const st = document.createElement("span");
          st.className = "badge " + statusTone(tk.status);
          st.textContent = tk.status;
          badges.append(prio, st);
          h.append(t, badges);
          el.append(h);
          if (tk.notes) {
            const s = document.createElement("div");
            s.className = "row-sub";
            s.textContent = tk.notes;
            el.append(s);
          }
          const m = document.createElement("div");
          m.className = "row-meta";
          const taskMetaSpan = document.createElement("span");
          taskMetaSpan.textContent =
            (tk.project || "global") + (tk.linkedNote ? " · → " + tk.linkedNote : "");
          const timeSpan = document.createElement("span");
          timeSpan.className = "row-time";
          timeSpan.style.whiteSpace = "nowrap";
          if (tk.updatedAt) timeSpan.title = tk.updatedAt;
          timeSpan.textContent = formatRelativeTime(tk.updatedAt);
          m.append(taskMetaSpan, timeSpan);
          el.append(m);
          if (hasLink) {
            el.addEventListener("click", () => {
              flyTo(tk.linkedNote);
              void openNote(tk.linkedNote);
            });
          }
          taskGrp.append(el);
        }
      }

      // 3. Work Claims & Open Handoffs
      const claims = state.collab?.claims || [];
      const claimGrp = createGroup("Work Claims", claims.length);
      if (!claims.length) {
        addEmpty(claimGrp, "No active file or task locks.");
      } else {
        for (const c of claims) {
          const el = document.createElement("div");
          el.className = "row";
          el.style.cursor = "default";
          const h = document.createElement("div");
          h.className = "row-head";
          const t = document.createElement("span");
          t.className = "row-title";
          t.textContent = c.resource;
          const k = document.createElement("span");
          k.className = "row-kind";
          k.textContent = c.agentId;
          h.append(t, k);
          const s = document.createElement("div");
          s.className = "row-sub";
          s.textContent = c.intent || c.scopeKind;
          el.append(h, s);
          claimGrp.append(el);
        }
      }

      const handoffs = state.collab?.handoffs || [];
      const hoGrp = createGroup("Open Handoffs", handoffs.length);
      if (!handoffs.length) {
        addEmpty(hoGrp, "No open handoffs.");
      } else {
        for (const ho of handoffs) {
          const el = document.createElement("div");
          el.className = "row";
          el.style.cursor = "default";
          const h = document.createElement("div");
          h.className = "row-head";
          const t = document.createElement("span");
          t.className = "row-title";
          t.textContent = ho.fromAgent + " → " + ho.toAgent;
          const k = document.createElement("span");
          k.className = "badge " + statusTone(ho.status);
          k.textContent = ho.status;
          h.append(t, k);
          const s = document.createElement("div");
          s.className = "row-sub";
          s.textContent = ho.summary;
          el.append(h, s);
          hoGrp.append(el);
        }
      }

      // 4. Code Index
      const repos = state.codeStats?.repos || [];
      const repoGrp = createGroup("Code Index", repos.length);
      if (!repos.length) {
        addEmpty(repoGrp, "No repositories indexed yet.");
      } else {
        for (const rp of repos) {
          const el = document.createElement("div");
          el.className = "row";
          el.style.cursor = "default";
          const h = document.createElement("div");
          h.className = "row-head";
          const t = document.createElement("span");
          t.className = "row-title";
          t.title = rp.repoRoot;
          t.textContent = formatRepoName(rp.repoRoot);
          const k = document.createElement("span");
          k.className = "row-kind";
          k.textContent = rp.fileCount + " files";
          h.append(t, k);
          const m = document.createElement("div");
          m.className = "row-meta";
          const repoMetaSpan = document.createElement("span");
          repoMetaSpan.textContent = rp.symbolCount + " sym · " + rp.commitCount + " commits";
          m.append(repoMetaSpan);
          if (rp.lastIndexedAt) {
            const timeSpan = document.createElement("span");
            timeSpan.className = "row-time";
            timeSpan.style.whiteSpace = "nowrap";
            timeSpan.title = rp.lastIndexedAt;
            timeSpan.textContent = formatRelativeTime(rp.lastIndexedAt);
            m.append(timeSpan);
          }
          el.append(h, m);
          repoGrp.append(el);
        }
      }

      // 5. Agent Workbench
      const wbItems = state.workbench?.items || [];
      const wbGrp = createGroup("Agent Workbench", wbItems.length);
      if (!wbItems.length) {
        addEmpty(wbGrp, "No published workbench artifacts yet.");
      } else {
        for (const w of wbItems) {
          const el = document.createElement("div");
          el.className = "row";
          el.style.cursor = "default";
          const h = document.createElement("div");
          h.className = "row-head";
          const t = document.createElement("span");
          t.className = "row-title";
          t.textContent = w.name;
          const k = document.createElement("span");
          k.className = "badge badge-type";
          k.textContent = w.kind + " r" + w.rev;
          h.append(t, k);
          const s = document.createElement("div");
          s.className = "row-sub";
          s.textContent =
            (w.forAgent && w.forAgent !== "any" ? "for:" + w.forAgent + " · " : "") +
            (w.summary || w.language);
          el.append(h, s);
          wbGrp.append(el);
        }
      }

      // 6. Visual Media
      const mediaList = state.media || [];
      const mediaGrp = createGroup("Visual Media", mediaList.length);
      if (!mediaList.length) {
        addEmpty(mediaGrp, "No visual media references yet.");
      } else {
        for (const m of mediaList) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "row";
          const h = document.createElement("div");
          h.className = "row-head";
          const t = document.createElement("span");
          t.className = "row-title";
          t.textContent = m.title;
          const k = document.createElement("span");
          k.className = "badge badge-type";
          k.textContent = (m.mimeType || "").replace("image/", "");
          h.append(t, k);
          const s = document.createElement("div");
          s.className = "row-sub";
          s.textContent = m.caption || m.relPath;
          btn.append(h, s);
          btn.addEventListener("click", () => {
            openMediaLightbox(m);
            if (m.noteId && state.selectedId !== m.noteId) {
              flyTo(m.noteId);
            }
          });
          mediaGrp.append(btn);
        }
      }
      return;
    }

    // ── Live Tab ──
    if (!state.activity.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "Listening for live MCP agent events…";
      list.append(empty);
      return;
    }
    for (const ev of state.activity) {
      const hasTouched = Array.isArray(ev.touchedIds) && ev.touchedIds.length > 0;
      const el = document.createElement(hasTouched ? "button" : "div");
      if (hasTouched) el.type = "button";
      el.className = "row";
      if (!hasTouched) el.style.cursor = "default";

      const h = document.createElement("div");
      h.className = "row-head";
      const t = document.createElement("span");
      t.className = "row-title";
      t.style.fontFamily = "var(--mono)";
      t.textContent = String(ev.action || "event").replace(/^vault_/, "");

      const badges = document.createElement("span");
      badges.className = "row-badges";
      const statusBadge = document.createElement("span");
      statusBadge.className = "badge " + (ev.ok === false ? "badge-err" : "badge-ok");
      statusBadge.textContent = ev.ok === false ? "ERR" : "OK";
      badges.append(statusBadge);

      if (ev.latencyMs != null) {
        const ms = document.createElement("span");
        ms.className = "row-kind";
        ms.textContent = Number(ev.latencyMs).toFixed(1) + "ms";
        badges.append(ms);
      }
      h.append(t, badges);

      const s = document.createElement("div");
      s.className = "row-sub";
      s.textContent = ev.detail || "";

      const m = document.createElement("div");
      m.className = "row-meta";
      m.textContent = (ev.ts || "").slice(11, 19) + (ev.result ? " · " + ev.result : "");

      el.append(h, s, m);
      if (hasTouched) {
        el.addEventListener("click", () => {
          flyTo(ev.touchedIds[0]);
          void openNote(ev.touchedIds[0]);
        });
      }
      list.append(el);
    }
  }

  // ── Accessible Rail Tabs (aria-selected + ArrowLeft/ArrowRight/Home/End) ───
  const railTabs = Array.from(document.querySelectorAll(".rail-tab"));
  const railTabList = document.querySelector('[role="tablist"]');

  function selectRailTab(tabName, shouldFocus) {
    state.tab = tabName;
    for (const t of railTabs) {
      const sel = t.dataset.tab === tabName;
      t.classList.toggle("active", sel);
      t.setAttribute("aria-selected", String(sel));
      t.tabIndex = sel ? 0 : -1;
      if (sel && shouldFocus) t.focus();
    }
    syncRailFiltersVisibility();
    syncLegendState();
    renderRail();
    const listEl = $("railList");
    if (listEl) listEl.scrollTop = 0;
  }

  function openOpsTab() {
    const appEl = $("app");
    if (appEl && appEl.classList.contains("rail-collapsed")) {
      appEl.classList.remove("rail-collapsed");
      const tb = $("toggleRail");
      if (tb) tb.setAttribute("aria-expanded", "true");
      requestAnimationFrame(resizeGraph);
    }
    selectRailTab("ops", false);
    const listEl = $("railList");
    if (listEl) listEl.scrollTop = 0;
  }

  for (const tab of railTabs) {
    tab.addEventListener("click", () => {
      if (tab.dataset.tab) selectRailTab(tab.dataset.tab, false);
    });
  }

  if (railTabList) {
    railTabList.addEventListener("keydown", (e) => {
      if (!railTabs.length) return;
      const curIdx = railTabs.findIndex((t) => t === document.activeElement || t.dataset.tab === state.tab);
      let nextIdx = -1;
      if (e.key === "ArrowRight") nextIdx = (curIdx + 1) % railTabs.length;
      else if (e.key === "ArrowLeft") nextIdx = (curIdx - 1 + railTabs.length) % railTabs.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = railTabs.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        const nextTab = railTabs[nextIdx];
        if (nextTab && nextTab.dataset.tab) selectRailTab(nextTab.dataset.tab, true);
      }
    });
  }

  // ── Editorial Note Reader Drawer ───────────────────────────────────────────
  let noteRequest = 0;
  async function openNote(id) {
    const request = ++noteRequest;
    state.selectedId = id;
    renderRail();
    if (state.viewMode === "table") renderTableView();
    fireSignal(id);

    const drawer = $("drawer");
    const body = $("drawerBody");
    const drawerIdEl = $("drawerId");
    if (drawerIdEl) drawerIdEl.textContent = id;
    if (drawer) drawer.classList.remove("closed");
    if (body) body.textContent = "Loading…";

    try {
      const res = await apiFetch("/api/note/" + encodeURIComponent(id));
      if (request !== noteRequest) return;
      if (!res.ok) {
        state.currentNoteData = null;
        if (body) body.textContent = "Note not found.";
        return;
      }
      const data = await res.json();
      if (request !== noteRequest) return;
      state.currentNoteData = data;
      const n = data.note;
      if (!body) return;
      body.replaceChildren();

      const article = document.createElement("article");
      article.className = "doc-article";

      const header = document.createElement("header");
      header.className = "doc-header";

      const h1 = document.createElement("h2");
      h1.className = "doc-title";
      h1.textContent = n.title;

      const meta = document.createElement("div");
      meta.className = "doc-meta";
      const addM = (txt, cls) => {
        const s = document.createElement("span");
        if (cls) s.className = cls;
        s.textContent = txt;
        meta.append(s);
      };
      const typePill = document.createElement("span");
      typePill.className = typeBadgeClass(n.type);
      typePill.textContent = n.type || "note";
      meta.append(typePill);

      addM(n.status, "badge " + statusTone(n.status));
      const hInfo = healthInfo(state.issuesByNote[n.id]);
      if (hInfo) addM(hInfo.text, "badge " + hInfo.cls);
      addM("~" + n.tokenCount + " tok");
      addM("rev " + n.rev);
      if (n.updatedAt) addM(formatRelativeTime(n.updatedAt));
      const retentionVal =
        typeof data.memory?.retention === "number"
          ? data.memory.retention
          : typeof n.retention === "number"
            ? n.retention
            : (state.nodes.find((x) => x.id === n.id)?.retention ?? 1);
      if (data.memory && data.memory.memoryTier) {
        addM(data.memory.memoryTier);
      }
      meta.append(makeRetentionBar(retentionVal));
      if (data.memory && data.memory.clusterId) {
        addM("cluster:" + data.memory.clusterId);
      }
      if (n.project) addM(n.project);
      for (const tg of n.tags || []) addM("#" + tg);

      const tldr = document.createElement("div");
      tldr.className = "doc-tldr";
      tldr.textContent = n.tldr;

      header.append(h1, meta, tldr);
      article.append(header);

      // Token distribution bar + interactive TOC pills
      if (data.sections && data.sections.length) {
        const tokBlock = document.createElement("div");
        tokBlock.className = "tok-block";

        const totalSecTok = data.sections.reduce((acc, s) => acc + Math.max(1, s.tokenCount), 0);
        const tl = document.createElement("div");
        tl.className = "tok-label";
        const l1 = document.createElement("span");
        l1.textContent = "SECTIONS (" + data.sections.length + ")";
        const l2 = document.createElement("span");
        l2.textContent = totalSecTok + " tok";
        tl.append(l1, l2);

        const bar = document.createElement("div");
        bar.className = "tok-bar";
        const pills = document.createElement("div");
        pills.className = "toc-list";

        data.sections.forEach((s, idx) => {
          const seg = document.createElement("button");
          seg.type = "button";
          seg.className = "tok-seg";
          seg.style.border = "0";
          seg.style.padding = "0";
          seg.style.flex = String(Math.max(1, s.tokenCount));
          seg.title = s.heading + " (~" + s.tokenCount + "t)";
          seg.setAttribute("aria-label", "Jump to " + s.heading + " (" + s.tokenCount + " tokens)");
          seg.addEventListener("click", () => scrollToDocSection(idx, s.heading));
          bar.append(seg);

          const pill = document.createElement("button");
          pill.type = "button";
          pill.className = "toc-pill";
          pill.textContent = s.heading + " · " + s.tokenCount + "t";
          pill.addEventListener("click", () => scrollToDocSection(idx, s.heading));
          pills.append(pill);
        });

        tokBlock.append(tl, bar, pills);
        article.append(tokBlock);
      }

      article.append(renderMarkdownSafe(data.body));

      // Visual Media <figure> cards -> click opens #mediaDialog lightbox
      if (data.media && data.media.length) {
        const mBlk = document.createElement("div");
        mBlk.className = "links-block";
        const mHd = document.createElement("div");
        mHd.className = "tok-label";
        mHd.textContent = "VISUAL REFERENCES (" + data.media.length + ")";
        const mGrid = document.createElement("div");
        mGrid.className = "media-grid";

        for (const m of data.media) {
          const fig = document.createElement("figure");
          fig.className = "media-card";
          fig.tabIndex = 0;
          fig.setAttribute("role", "button");
          fig.setAttribute("aria-label", "Open visual reference: " + (m.title || "media"));

          const img = document.createElement("img");
          img.className = "media-thumb";
          img.src = m.apiUrl + (state.token ? "?token=" + encodeURIComponent(state.token) : "");
          img.alt = m.caption || m.title || "";
          img.loading = "lazy";

          const cap = document.createElement("figcaption");
          cap.className = "media-cap";
          cap.textContent =
            m.title +
            " · " +
            (m.mimeType || "").replace("image/", "") +
            (m.commitSha ? " · @" + m.commitSha.slice(0, 7) : "") +
            (m.caption ? " — " + m.caption : "");

          fig.append(img, cap);
          fig.addEventListener("click", () => openMediaLightbox(m));
          fig.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              openMediaLightbox(m);
            }
          });
          mGrid.append(fig);
        }
        mBlk.append(mHd, mGrid);
        article.append(mBlk);
      }

      // Connected links & synapses (deduplicated per target note ID)
      const connMap = new Map();
      const upsertConn = (targetId) => {
        const cleanId = String(targetId || "").trim();
        if (!cleanId) return null;
        let entry = connMap.get(cleanId);
        if (!entry) {
          entry = { id: cleanId, hasOut: false, hasIn: false, weight: null };
          connMap.set(cleanId, entry);
        }
        return entry;
      };
      for (const l of data.linksOut || []) {
        const entry = upsertConn(l.targetId || l.targetRef);
        if (entry) entry.hasOut = true;
      }
      for (const l of data.linksIn || []) {
        const entry = upsertConn(l.sourceId);
        if (entry) entry.hasIn = true;
      }
      for (const s of data.synapses || []) {
        const entry = upsertConn(s.otherId);
        if (entry) {
          const w = Number(s.weight);
          if (Number.isFinite(w)) {
            entry.weight = entry.weight === null ? w : Math.max(entry.weight, w);
          }
        }
      }
      const conns = Array.from(connMap.values());
      if (conns.length) {
        const blk = document.createElement("div");
        blk.className = "links-block";
        const hd = document.createElement("div");
        hd.className = "tok-label";
        hd.textContent = "CONNECTED (" + conns.length + ")";
        const grid = document.createElement("div");
        grid.className = "links-grid";
        for (const c of conns) {
          const dir = c.hasOut && c.hasIn ? "↔ " : c.hasOut ? "→ " : c.hasIn ? "← " : "";
          const weightSuffix = c.weight !== null ? " · w " + c.weight.toFixed(2) : "";
          const b = document.createElement("button");
          b.type = "button";
          b.className = "link-chip";
          b.textContent = dir + c.id + weightSuffix;
          b.addEventListener("click", () => {
            flyTo(c.id);
            void openNote(c.id);
          });
          grid.append(b);
        }
        blk.append(hd, grid);
        article.append(blk);
      }

      body.append(article);
    } catch {
      if (request === noteRequest && body) {
        body.textContent = "Unable to load note.";
      }
    }
  }

  // ── Overview Refresh ───────────────────────────────────────────────────────
  let overviewRequest = 0;
  async function refresh() {
    const request = ++overviewRequest;
    try {
      const res = await apiFetch("/api/overview");
      if (!res.ok) return false;
      const data = await res.json();
      if (request !== overviewRequest) return false;

      state.stats = data.stats;
      state.evolution = data.evolution || null;
      state.codeStats = data.codeStats || null;
      state.verification = data.verification || null;
      state.collab = data.collab || null;
      state.workbench = data.workbench || null;
      state.media = data.media || [];
      state.refreshRequests = data.refreshRequests || [];
      state.tasks = data.tasks || [];
      state.issuesByNote = data.issuesByNote || {};
      state.facts = data.facts || [];
      if (data.recentActivity && data.recentActivity.length && !state.activity.length) {
        state.activity = data.recentActivity;
      }

      syncGraphData(data.nodes || [], data.edges || [], data.synapses || []);
      renderTopStats(data.stats, data.evolution);
      renderFilters();
      renderRail();
      updateViewportHud();
      if (state.viewMode === "table") renderTableView();
      return true;
    } catch {
      return false;
    }
  }

  // ── Live SSE & Agent Gaze Telemetry ────────────────────────────────────────
  function setLiveConnectionUI(connected) {
    const status = $("liveStatus");
    const dot = $("liveDot");
    const label = $("liveLabel");
    if (status) status.classList.toggle("off", !connected);
    if (dot) dot.classList.toggle("off", !connected);
    if (label) label.textContent = connected ? "Live" : "Offline";
  }

  function verbForAction(action) {
    if (action.includes("read")) return "READING";
    if (action.includes("write") || action.includes("checkpoint") || action.includes("stash")) return "WRITING";
    if (action.includes("patch") || action.includes("merge")) return "PATCHING";
    if (action.includes("search") || action.includes("related")) return "SEARCHING";
    if (action.includes("brief")) return "HYDRATING";
    if (action.includes("graph") || action.includes("path")) return "TRACING";
    if (action.includes("pin")) return "PINNING";
    if (action.includes("fact")) return "FACT";
    if (action.includes("task")) return "TASK";
    if (action.includes("diff")) return "DIFFING";
    if (action.includes("code")) return "CODE";
    if (action.includes("verify")) return "VERIFYING";
    if (action.includes("collab")) return "SWARM";
    if (action.includes("crawl")) return "CRAWLING";
    if (action.includes("workbench")) return "WORKBENCH";
    if (action === "refresh_request") return "REFRESH REQ";
    if (action === "fs_sync") return "SYNCED";
    return action.replace(/^vault_/, "").toUpperCase();
  }

  function showAgentBanner(ev, verb) {
    const banner = $("agentBanner");
    if (!banner) return;
    const vEl = $("abVerb");
    const tEl = $("abText");
    const mEl = $("abMs");
    if (vEl) vEl.textContent = "AGENT " + verb;
    if (tEl) tEl.textContent = ev.detail || ev.result || "";
    if (mEl) mEl.textContent = ev.latencyMs != null ? Number(ev.latencyMs).toFixed(1) + "ms" : "";
    banner.classList.add("live");
    clearTimeout(state.bannerTimer);
    state.bannerTimer = setTimeout(() => banner.classList.remove("live"), 8000);
  }

  let sse = null;
  function connectSse() {
    if (sse) sse.close();
    const q = state.token ? "?token=" + encodeURIComponent(state.token) : "";
    sse = new EventSource("/api/events" + q);
    sse.addEventListener("ready", () => setLiveConnectionUI(true));
    sse.addEventListener("activity", (msg) => {
      try {
        const ev = JSON.parse(msg.data);
        state.activity.unshift(ev);
        if (state.activity.length > 60) state.activity.pop();
        updateTabCounts();
        if (state.tab === "stream") renderRail();

        const verb = verbForAction(ev.action || "");
        if (ev.kind === "tool" || ev.kind === "sync") {
          showAgentBanner(ev, verb);
        }

        const ids = Array.isArray(ev.touchedIds) ? ev.touchedIds : [];
        if (ev.crawl && Array.isArray(ev.crawl.steps) && ev.crawl.steps.length > 0) {
          startCrawlAnimation(ev.crawl);
        } else {
          const now = Date.now();
          for (const id of ids) {
            state.agentFocus.set(id, { verb, ts: now });
            state.agentTrail = [id, ...state.agentTrail.filter((x) => x !== id)].slice(0, 6);
            fireSignal(id);
          }
        }

        const mutating = /write|patch|fact|checkpoint|stash|pin|merge|task|diff|code|verify|collab|workbench|refresh_request|fs_sync|maintain|evolve/.test(
          ev.action || ""
        );
        const noteAtEvent = noteRequest;
        const afterRefresh = (ready) => {
          if (ready === false || noteAtEvent !== noteRequest) return;
          if (!ev.crawl) {
            if (ids.length) {
              if (mutating) {
                for (const id of ids) {
                  if (hasGraphNode(id)) fireSignal(id);
                }
              }
              if (state.followAgent && hasGraphNode(ids[0])) {
                flyTo(ids[0]);
                if (ev.action === "vault_read" || ev.action === "vault_write" || ev.action === "vault_patch") {
                  void openNote(ids[0]);
                }
              }
            } else if (/evolve|maintain|verify/.test(ev.action || "")) {
              state.nodes.slice(0, 16).forEach((n, idx) => {
                setTimeout(() => fireSignal(n.id), idx * 45);
              });
            }
          }
        };

        if (mutating) {
          void refresh().then(afterRefresh);
        } else {
          afterRefresh(true);
        }
      } catch {}
    });
    sse.onerror = () => setLiveConnectionUI(false);
  }

  // ── Actions: Audit, Verify Note, Crawl, Sleep, Edit Note ───────────────────
  async function runVaultAudit() {
    const btn = $("auditBtn");
    if (btn) btn.disabled = true;
    try {
      const res = await apiFetch("/api/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: state.project || undefined }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast(err.error || "Verification audit failed", "err");
        return;
      }
      const out = await res.json();
      const issuesTotal = (out.driftedCount || 0) + (out.staleCount || 0) + (out.contradictedCount || 0);
      showToast(
        "Audit: " +
          (out.verifiedCount || 0) +
          " verified · " +
          (out.driftedCount || 0) +
          " drifted · " +
          (out.staleCount || 0) +
          " stale · " +
          (out.contradictedCount || 0) +
          " contradicted",
        issuesTotal > 0 ? "warn" : "ok"
      );
      await refresh();
    } catch {
      showToast("Verification audit failed", "err");
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function verifySelectedNote() {
    if (!state.selectedId) return;
    const btn = $("verifyNoteBtn");
    if (btn) btn.disabled = true;
    try {
      const res = await apiFetch("/api/verify-note", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: state.selectedId }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(out.error || "Note verification failed", "err");
        return;
      }
      const count = Array.isArray(out.findings) ? out.findings.length : 0;
      showToast(
        "Verified " + (out.noteId || state.selectedId) + ": " + out.status + " (" + count + " findings)",
        out.status === "verified" ? "ok" : "warn"
      );
      await refresh();
      if (state.selectedId === out.noteId) {
        void openNote(out.noteId);
      }
    } catch {
      showToast("Note verification failed", "err");
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function triggerStudioCrawl(seedId) {
    try {
      const q = searchInput ? searchInput.value.trim() : "";
      const res = await apiFetch("/api/crawl", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          seedId: seedId || state.selectedId || undefined,
          query: q || undefined,
          project: state.project || undefined,
          strategy: "best_first",
          maxDepth: 4,
          maxNodes: 14,
          agentId: "studio-crawler",
        }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.trace) startCrawlAnimation(data.trace);
        const visitedN = Array.isArray(data.visited) ? data.visited.length : 0;
        showToast("Graph crawl started (" + visitedN + " notes)", "info");
      }
    } catch {
      showToast("Graph crawl failed", "err");
    }
  }

  async function runSleepCycle() {
    const btn = $("sleepBtn");
    if (btn) btn.disabled = true;
    try {
      const res = await apiFetch("/api/evolve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      if (res.ok) {
        const out = await res.json();
        await refresh();
        state.nodes.forEach((n, idx) => setTimeout(() => fireSignal(n.id), idx * 45));
        showToast("Sleep cycle gen " + (out.generation ?? "?") + " complete", "ok");
      }
    } catch {
      showToast("Sleep cycle failed", "err");
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // ── Note Dialog (Create & Edit Modes) ──────────────────────────────────────
  function setFormField(form, name, val) {
    const el = form.elements.namedItem(name);
    if (el && "value" in el) el.value = val;
  }

  function openCreateNoteDialog() {
    const dlg = $("noteDialog");
    const form = $("noteForm");
    if (!dlg || !form) return;
    form.reset();
    delete form.dataset.editId;
    delete form.dataset.expectedRev;
    setFormField(form, "editId", "");
    setFormField(form, "expectedRev", "");
    setFormField(form, "status", "active");
    if (state.project) setFormField(form, "project", state.project);
    const titleEl = $("noteDlgTitle");
    const submitEl = $("noteSubmitBtn");
    const errEl = $("noteErr");
    if (titleEl) titleEl.textContent = "New Note";
    if (submitEl) submitEl.textContent = "Save Note";
    if (errEl) errEl.textContent = "";
    dlg.showModal();
  }

  function openEditNoteDialog() {
    const dlg = $("noteDialog");
    const form = $("noteForm");
    const data = state.currentNoteData;
    if (!dlg || !form || !data || !data.note) return;
    const n = data.note;
    form.reset();
    form.dataset.editId = n.id;
    form.dataset.expectedRev = String(n.rev);
    setFormField(form, "editId", n.id);
    setFormField(form, "expectedRev", String(n.rev));
    setFormField(form, "title", n.title || "");
    setFormField(form, "type", n.type || "note");
    setFormField(form, "status", n.status || "active");
    setFormField(form, "project", n.project || "");
    setFormField(form, "tags", (n.tags || []).join(", "));
    setFormField(form, "tldr", n.tldr || "");
    setFormField(form, "body", stripNoteHeader(data.body));

    const titleEl = $("noteDlgTitle");
    const submitEl = $("noteSubmitBtn");
    const errEl = $("noteErr");
    if (titleEl) titleEl.textContent = "Edit Note";
    if (submitEl) submitEl.textContent = "Update Note";
    if (errEl) errEl.textContent = "";
    dlg.showModal();
  }

  // ── 5. Command Palette (Ctrl+K / Cmd+K or #cmdBtn) ─────────────────────────
  const cmdDlg = $("cmdDialog");
  const cmdInput = $("cmdInput");
  const cmdList = $("cmdList");
  let cmdItems = [];
  let cmdActiveIdx = 0;

  function buildCommandCatalog() {
    const actions = [
      { group: "Quick Actions", id: "act:new-note", label: "New Note", meta: "Action", run: openCreateNoteDialog },
      { group: "Quick Actions", id: "act:new-fact", label: "New Atomic Fact", meta: "Action", run: () => { const f = $("factDialog"); if (f) { const err = $("factErr"); if (err) err.textContent = ""; f.showModal(); } } },
      { group: "Quick Actions", id: "act:audit", label: "Run Verification Audit", meta: "Audit", run: () => { void runVaultAudit(); } },
      { group: "Quick Actions", id: "act:crawl", label: "Start Graph Crawl", meta: "Crawl", run: () => { void triggerStudioCrawl(); } },
      { group: "Quick Actions", id: "act:sleep", label: "Run Sleep Consolidation", meta: "Evolve", run: () => { void runSleepCycle(); } },
      { group: "Quick Actions", id: "act:fit-view", label: "Fit Canvas to View", meta: "Canvas", run: () => { if (state.viewMode === "table") setViewMode("graph"); fitView(); } },
      { group: "Quick Actions", id: "act:auto-layout", label: "Auto-Arrange Canvas Layout", meta: "Canvas", run: () => { if (state.viewMode === "table") setViewMode("graph"); autoLayout(); } },
      { group: "Quick Actions", id: "act:view-graph", label: "Switch to Graph View", meta: "Layout", run: () => setViewMode("graph") },
      { group: "Quick Actions", id: "act:view-split", label: "Switch to Split View", meta: "Layout", run: () => setViewMode("split") },
      { group: "Quick Actions", id: "act:view-table", label: "Switch to Table View", meta: "Layout", run: () => setViewMode("table") },
      { group: "Quick Actions", id: "act:theme", label: "Toggle Light / Dark Theme", meta: "Theme", run: toggleTheme },
    ];

    const notes = state.nodes.map((n) => ({
      group: "Notes",
      id: "note:" + n.id,
      label: n.title,
      meta: n.id + " · " + n.type + (n.project ? " · " + n.project : ""),
      hay: [n.title, n.id, n.type, n.project || "", (n.tags || []).join(" "), n.tldr || ""].join(" ").toLowerCase(),
      run: () => {
        flyTo(n.id);
        void openNote(n.id);
      },
    }));

    const facts = (state.facts || []).map((f) => ({
      group: "Facts",
      id: "fact:" + f.id,
      label: f.entity + ": " + f.fact,
      meta: (f.project || "global") + (f.stage && f.stage !== "general" ? " · " + f.stage : ""),
      hay: [f.entity, f.fact, f.project || "", f.stage || "", f.commitSha || "", f.sourceNote || ""].join(" ").toLowerCase(),
      run: () => {
        if (f.sourceNote) {
          flyTo(f.sourceNote);
          void openNote(f.sourceNote);
        } else {
          selectRailTab("facts", false);
          showToast(f.entity + ": " + f.fact, "info");
        }
      },
    }));

    for (const a of actions) {
      a.hay = (a.label + " " + a.meta + " action").toLowerCase();
    }
    return { actions, notes, facts };
  }

  function filterCommandItems(rawQuery) {
    const q = String(rawQuery || "").trim().toLowerCase();
    const { actions, notes, facts } = buildCommandCatalog();
    if (!q) {
      return [...actions, ...notes.slice(0, 8)];
    }
    const tokens = q.split(/\s+/).filter(Boolean);
    const matchGroup = (arr) => {
      const scored = [];
      for (const item of arr) {
        if (!tokens.every((t) => item.hay.includes(t))) continue;
        const lbl = item.label.toLowerCase();
        let score = 1;
        if (lbl.startsWith(q)) score += 10;
        else if (lbl.includes(q)) score += 5;
        scored.push({ item, score });
      }
      scored.sort((a, b) => b.score - a.score);
      return scored.map((s) => s.item);
    };
    return [
      ...matchGroup(actions),
      ...matchGroup(notes).slice(0, 16),
      ...matchGroup(facts).slice(0, 10),
    ];
  }

  function renderCommandList() {
    if (!cmdList) return;
    cmdList.replaceChildren();
    if (!cmdItems.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "No matching actions, notes, or facts.";
      cmdList.append(empty);
      if (cmdInput) cmdInput.removeAttribute("aria-activedescendant");
      return;
    }
    cmdActiveIdx = Math.max(0, Math.min(cmdActiveIdx, cmdItems.length - 1));

    let lastGroup = "";
    cmdItems.forEach((item, idx) => {
      if (item.group !== lastGroup) {
        lastGroup = item.group;
        const grpEl = document.createElement("div");
        grpEl.className = "cmd-group";
        grpEl.textContent = item.group;
        cmdList.append(grpEl);
      }

      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = "cmd-opt-" + idx;
      btn.setAttribute("role", "option");
      const active = idx === cmdActiveIdx;
      btn.className = "cmd-item" + (active ? " active" : "");
      btn.setAttribute("aria-selected", String(active));

      const lbl = document.createElement("span");
      lbl.className = "cmd-item-title";
      lbl.textContent = item.label;

      const meta = document.createElement("span");
      meta.className = "cmd-item-meta";
      meta.textContent = item.meta;

      btn.append(lbl, meta);
      btn.addEventListener("mouseenter", () => {
        if (cmdActiveIdx !== idx) {
          cmdActiveIdx = idx;
          syncCommandHighlight();
        }
      });
      btn.addEventListener("click", () => executeCommandItem(item));
      cmdList.append(btn);
    });

    if (cmdInput) cmdInput.setAttribute("aria-activedescendant", "cmd-opt-" + cmdActiveIdx);
  }

  function syncCommandHighlight() {
    if (!cmdList) return;
    const btns = Array.from(cmdList.querySelectorAll(".cmd-item"));
    btns.forEach((btn, idx) => {
      const active = idx === cmdActiveIdx;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
      if (active) {
        btn.scrollIntoView({ block: "nearest" });
        if (cmdInput) cmdInput.setAttribute("aria-activedescendant", btn.id);
      }
    });
  }

  function executeCommandItem(item) {
    if (!item) return;
    if (cmdDlg && cmdDlg.open) cmdDlg.close();
    item.run();
  }

  function openCommandPalette() {
    if (!cmdDlg) return;
    if (cmdInput) cmdInput.value = "";
    cmdActiveIdx = 0;
    cmdItems = filterCommandItems("");
    renderCommandList();
    if (!cmdDlg.open) cmdDlg.showModal();
    if (cmdInput) cmdInput.focus();
  }

  if (cmdInput) {
    cmdInput.addEventListener("input", () => {
      cmdActiveIdx = 0;
      cmdItems = filterCommandItems(cmdInput.value);
      renderCommandList();
    });
    cmdInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (cmdDlg && cmdDlg.open) cmdDlg.close();
        return;
      }
      if (!cmdItems.length) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        cmdActiveIdx = (cmdActiveIdx + 1) % cmdItems.length;
        syncCommandHighlight();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        cmdActiveIdx = (cmdActiveIdx - 1 + cmdItems.length) % cmdItems.length;
        syncCommandHighlight();
      } else if (e.key === "Enter") {
        e.preventDefault();
        executeCommandItem(cmdItems[cmdActiveIdx]);
      }
    });
  }

  // ── Search & Global Keybindings ────────────────────────────────────────────
  let searchTimer = null;
  let searchRequest = 0;
  const searchInput = $("searchInput");

  function scheduleSearch() {
    clearTimeout(searchTimer);
    const request = ++searchRequest;
    const q = searchInput ? searchInput.value.trim() : "";
    if (!q) {
      state.matchedIds = null;
      renderRail();
      updateViewportHud();
      if (state.viewMode === "table") renderTableView();
      return;
    }
    searchTimer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q });
        if (state.project) params.set("project", state.project);
        const res = await apiFetch("/api/search?" + params);
        if (!res.ok) return;
        const data = await res.json();
        if (request !== searchRequest) return;
        state.matchedIds = new Set((data.hits || []).map((h) => h.id));
        for (const id of state.matchedIds) fireSignal(id);
        renderRail();
        updateViewportHud();
        if (state.viewMode === "table") renderTableView();
      } catch {}
    }, 140);
  }

  if (searchInput) searchInput.addEventListener("input", scheduleSearch);

  const sortSelect = $("sortSelect");
  if (sortSelect) {
    sortSelect.addEventListener("change", () => {
      state.sortBy = sortSelect.value || "updated";
      renderRail();
    });
  }

  window.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      openCommandPalette();
      return;
    }
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (e.key === "/" && searchInput) {
      e.preventDefault();
      searchInput.focus();
    } else if (e.key === "[") {
      const appEl = $("app");
      if (appEl) {
        const collapsed = appEl.classList.toggle("rail-collapsed");
        const tb = $("toggleRail");
        if (tb) tb.setAttribute("aria-expanded", String(!collapsed));
        requestAnimationFrame(resizeGraph);
      }
    }
  });

  // ── Shell, Viewport & Drawer Event Bindings ────────────────────────────────
  const onClick = (id, fn) => {
    const el = $(id);
    if (el) el.addEventListener("click", fn);
  };

  onClick("toggleRail", () => {
    const appEl = $("app");
    if (!appEl) return;
    const collapsed = appEl.classList.toggle("rail-collapsed");
    const tb = $("toggleRail");
    if (tb) tb.setAttribute("aria-expanded", String(!collapsed));
    requestAnimationFrame(resizeGraph);
  });

  onClick("cmdBtn", openCommandPalette);
  onClick("closeCmdBtn", () => { if (cmdDlg) cmdDlg.close(); });
  onClick("closeMediaBtn", () => { const m = $("mediaDialog"); if (m) m.close(); });
  onClick("themeToggleBtn", toggleTheme);
  onClick("alertsMetricBtn", openOpsTab);

  onClick("viewGraphBtn", () => setViewMode("graph"));
  onClick("viewSplitBtn", () => setViewMode("split"));
  onClick("viewTableBtn", () => setViewMode("table"));

  onClick("followBtn", () => {
    state.followAgent = !state.followAgent;
    syncToggleBtn("followBtn", state.followAgent);
  });
  onClick("synBtn", () => {
    state.showSynapses = !state.showSynapses;
    syncToggleBtn("synBtn", state.showSynapses);
  });
  onClick("clustersBtn", () => {
    state.showClusters = !state.showClusters;
    syncToggleBtn("clustersBtn", state.showClusters);
  });
  onClick("gridBtn", () => {
    state.showGrid = !state.showGrid;
    syncToggleBtn("gridBtn", state.showGrid);
  });
  onClick("layoutBtn", autoLayout);

  onClick("zoomInBtn", () => zoomGraphBy(1.22));
  onClick("zoomOutBtn", () => zoomGraphBy(0.82));
  onClick("fitBtn", fitView);
  onClick("resetBtn", () => {
    state.project = "";
    state.typeFilter = "";
    state.matchedIds = null;
    if (state.crawlers instanceof Map) state.crawlers.clear();
    if (state.agentFocus instanceof Map) state.agentFocus.clear();
    state.agentTrail = [];
    const banner = $("agentBanner");
    if (banner) banner.classList.remove("live");
    if (searchInput) searchInput.value = "";
    renderFilters();
    renderRail();
    renderTableView();
    updateViewportHud();
    resetGraphCamera();
  });

  for (const legendBtn of document.querySelectorAll("#vpLegend button[data-legend-type]")) {
    legendBtn.addEventListener("click", () => {
      const legendType = legendBtn.dataset.legendType || "";
      if (!legendType) return;
      if (legendType === "alert") {
        openOpsTab();
        syncLegendState();
        return;
      }
      state.typeFilter = state.typeFilter === legendType ? "" : legendType;
      renderFilters();
      renderRail();
      renderTableView();
      syncLegendState();
      updateViewportHud();
      fitView();
    });
  }

  onClick("crawlBtn", () => { void triggerStudioCrawl(); });
  onClick("auditBtn", () => { void runVaultAudit(); });
  onClick("sleepBtn", () => { void runSleepCycle(); });

  // Reader Action Bar
  onClick("copyIdBtn", async () => {
    if (!state.selectedId) return;
    const ok = await copyText(state.selectedId);
    showToast(ok ? "Copied " + state.selectedId : "Unable to copy ID", ok ? "ok" : "err");
  });

  onClick("editNoteBtn", openEditNoteDialog);
  onClick("verifyNoteBtn", () => { void verifySelectedNote(); });
  onClick("crawlFromNoteBtn", () => {
    if (state.selectedId) void triggerStudioCrawl(state.selectedId);
  });

  onClick("reqRefreshBtn", async () => {
    if (!state.selectedId) return;
    try {
      const res = await apiFetch("/api/refresh-request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          targetType: "note",
          targetId: state.selectedId,
          reason: "Flagged for refresh in Studio UI",
        }),
      });
      if (res.ok) {
        fireSignal(state.selectedId);
        showToast("Queued refresh request for " + state.selectedId, "ok");
        await refresh();
      } else {
        showToast("Failed to queue refresh request", "err");
      }
    } catch {
      showToast("Failed to queue refresh request", "err");
    }
  });

  onClick("wideBtn", () => {
    const drawer = $("drawer");
    const wideBtn = $("wideBtn");
    if (!drawer) return;
    const wide = drawer.classList.toggle("wide");
    if (wideBtn) {
      wideBtn.textContent = wide ? "Split" : "Expand";
      wideBtn.setAttribute("aria-pressed", String(wide));
    }
  });

  onClick("closeDrawer", () => {
    ++noteRequest;
    state.selectedId = null;
    state.currentNoteData = null;
    const drawer = $("drawer");
    if (drawer) {
      drawer.classList.add("closed");
      drawer.classList.remove("wide");
    }
    const wideBtn = $("wideBtn");
    if (wideBtn) {
      wideBtn.textContent = "Expand";
      wideBtn.setAttribute("aria-pressed", "false");
    }
    if (state.viewMode === "split") {
      setViewMode("graph");
    } else if (state.viewMode === "graph") {
      setTimeout(() => {
        resizeGraph();
        fitView();
      }, 180);
    }
    renderRail();
    if (state.viewMode === "table") renderTableView();
  });

  // Dialog Open / Close Bindings
  const noteDlg = $("noteDialog");
  const factDlg = $("factDialog");
  const authDlg = $("authDialog");

  onClick("newNoteBtn", openCreateNoteDialog);
  onClick("cancelNoteBtn", () => { if (noteDlg) noteDlg.close(); });
  onClick("cancelNoteX", () => { if (noteDlg) noteDlg.close(); });
  onClick("newFactBtn", () => {
    const err = $("factErr");
    if (err) err.textContent = "";
    if (factDlg) factDlg.showModal();
  });
  onClick("cancelFactBtn", () => { if (factDlg) factDlg.close(); });
  onClick("cancelFactX", () => { if (factDlg) factDlg.close(); });

  // Note Form Submit (Create POST /api/note or Edit PATCH /api/note/:id)
  const noteForm = $("noteForm");
  if (noteForm) {
    noteForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = $("noteErr");
      if (errEl) errEl.textContent = "";
      const fd = new FormData(noteForm);
      const editId = String(fd.get("editId") || noteForm.dataset.editId || "").trim();
      const tags = String(fd.get("tags") || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      try {
        if (editId) {
          const expRaw = fd.get("expectedRev") || noteForm.dataset.expectedRev;
          const expNum = expRaw ? Number(expRaw) : undefined;
          const statusRaw = fd.get("status");
          const payload = {
            title: String(fd.get("title") || "").trim(),
            type: fd.get("type") || undefined,
            status: statusRaw ? String(statusRaw) : undefined,
            project: String(fd.get("project") ?? "").trim(),
            tags,
            tldr: String(fd.get("tldr") || "").trim() || undefined,
            body: String(fd.get("body") || ""),
            expectedRev: Number.isInteger(expNum) && expNum >= 1 ? expNum : undefined,
          };
          const res = await apiFetch("/api/note/" + encodeURIComponent(editId), {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          });
          const out = await res.json().catch(() => ({}));
          if (res.status === 409) {
            if (errEl) {
              errEl.textContent =
                "Revision conflict (server is at rev " +
                (out.currentRev ?? "?") +
                "). Reload note and retry.";
            }
            return;
          }
          if (!res.ok) {
            if (errEl) errEl.textContent = out.error || "Update failed";
            return;
          }
          noteForm.reset();
          delete noteForm.dataset.editId;
          delete noteForm.dataset.expectedRev;
          if (noteDlg) noteDlg.close();
          showToast("Updated " + out.id + " (rev " + out.rev + ")", "ok");
          await refresh();
          flyTo(out.id);
          void openNote(out.id);
        } else {
          const res = await apiFetch("/api/note", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              title: fd.get("title"),
              type: fd.get("type"),
              project: fd.get("project") || undefined,
              tags,
              tldr: fd.get("tldr") || undefined,
              body: fd.get("body"),
            }),
          });
          const out = await res.json().catch(() => ({}));
          if (!res.ok) {
            if (errEl) errEl.textContent = out.error || "Save failed";
            return;
          }
          noteForm.reset();
          if (noteDlg) noteDlg.close();
          showToast("Created " + out.id + " (rev " + out.rev + ")", "ok");
          await refresh();
          flyTo(out.id);
          void openNote(out.id);
        }
      } catch {
        if (errEl) errEl.textContent = "Network error while saving note.";
      }
    });
  }

  // Fact Form Submit
  const factForm = $("factForm");
  if (factForm) {
    factForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = $("factErr");
      if (errEl) errEl.textContent = "";
      const fd = new FormData(factForm);
      try {
        const res = await apiFetch("/api/fact", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            entity: fd.get("entity"),
            project: fd.get("project"),
            fact: fd.get("fact"),
          }),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (errEl) errEl.textContent = out.error || "Save failed";
          return;
        }
        factForm.reset();
        if (factDlg) factDlg.close();
        showToast("Saved fact for " + (out.record?.entity || "entity"), "ok");
        await refresh();
      } catch {
        if (errEl) errEl.textContent = "Network error while saving fact.";
      }
    });
  }

  // Auth Form Submit
  const authForm = $("authForm");
  if (authForm) {
    authForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = $("authErr");
      const fd = new FormData(authForm);
      const token = String(fd.get("token") || "").trim();
      try {
        const res = await fetch("/api/overview", { headers: { Authorization: "Bearer " + token } });
        if (!res.ok) {
          if (errEl) errEl.textContent = "Invalid API key.";
          return;
        }
        state.token = token;
        writeSessionToken(token);
        if (errEl) errEl.textContent = "";
        if (authDlg) authDlg.close();
        await refresh();
        connectSse();
      } catch {
        if (errEl) errEl.textContent = "Unable to connect.";
      }
    });
  }

  // ── Initial Sync & Boot ────────────────────────────────────────────────────
  syncToggleBtn("followBtn", state.followAgent);
  syncToggleBtn("synBtn", state.showSynapses);
  syncToggleBtn("clustersBtn", state.showClusters);
  syncToggleBtn("gridBtn", state.showGrid);
  syncLegendState();
  syncRailFiltersVisibility();
  setViewMode("graph");
  updateViewportHud();

  refresh().then((ready) => {
    if (ready) connectSse();
  });
})();
`;
