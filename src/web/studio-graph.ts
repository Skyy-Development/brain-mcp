/**
 * Structured Node-Card Architecture Canvas engine for AI Brain Spatial Vault Studio.
 * Pure HTML5 Canvas 2D renderer inspired by Railway / Obsidian Canvas / Linear:
 * strict monochrome neutral palette (dark obsidian zinc & light architectural paper),
 * flat matte surfaces, crisp world-space dot grid, structured tier auto-layout,
 * dynamic project group frames, smooth cubic Bezier cables with port handles,
 * readable wrapped node cards with semantic LOD, drag-and-drop card positioning,
 * cursor-centered zoom, and clean live agent traversal along cables.
 * Embedded inside the studio IIFE immediately before STUDIO_UI_JS.
 */
export const STUDIO_GRAPH_JS: string = String.raw`
function createSpatialGraph(canvas, state, hooks) {
  const cb = hooks || {};
  const onSelectNode =
    typeof cb.onSelectNode === "function"
      ? cb.onSelectNode
      : typeof cb.onSelect === "function"
        ? cb.onSelect
        : function () {};
  const onHoverChange = typeof cb.onHoverChange === "function" ? cb.onHoverChange : null;
  const onOrbitChange = typeof cb.onOrbitChange === "function" ? cb.onOrbitChange : null;
  const matchesFilter =
    typeof cb.matchesFilter === "function"
      ? cb.matchesFilter
      : function (n) {
          if (state.project && n.project !== state.project) return false;
          if (state.typeFilter && n.type !== state.typeFilter) return false;
          if (state.nodeTypes && state.nodeTypes.size > 0 && !state.nodeTypes.has(n.type)) return false;
          if (state.matchedIds && !state.matchedIds.has(n.id)) return false;
          return true;
        };

  // ── Layout & Viewport Geometry Constants ──────────────────────────────────
  const CARD_W = 244;
  const CARD_H = 114;
  const CARD_R = 8;
  const CARD_HEADER_H = 28;
  const COL_GAP = 40;
  const ROW_GAP = 46;
  const GROUP_PAD_X = 28;
  const GROUP_PAD_TOP = 46;
  const GROUP_PAD_BOTTOM = 28;
  const GROUP_GAP = 64;
  const GROUP_MIN_GAP = 32;
  const GROUP_HEADER_H = 34;
  const CARD_MIN_GAP = 20;
  const MAX_COLS_PER_ROW = 3;

  const MIN_ZOOM = 0.28;
  const MAX_ZOOM = 2.2;
  const FIT_MAX_ZOOM = 1.08;
  const HOVER_CARD_ZOOM_THRESHOLD = 0.72;
  const COMPACT_LOD_ZOOM = 0.66;

  const FONT_SANS = 'system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
  const FONT_MONO = 'ui-monospace, "JetBrains Mono", "Cascadia Code", "SFMono-Regular", Consolas, monospace';

  // ── Strict Monochrome Neutral Palettes (Dark & Light) ─────────────────────
  const PALETTES = {
    dark: {
      isDark: true,
      bg: "#0f0f11",
      dotGrid: "rgba(255, 255, 255, 0.085)",
      groupBg: "rgba(255, 255, 255, 0.022)",
      groupBorder: "#26262a",
      groupHeaderLine: "rgba(255, 255, 255, 0.055)",
      groupTitle: "#71717a",
      cardBg: "#161619",
      cardHeaderBg: "#1b1b1f",
      cardBorder: "#2a2a2f",
      cardBorderHover: "#52525b",
      cardBorderActive: "#f4f4f5",
      cardShadow: "rgba(0, 0, 0, 0.36)",
      title: "#f4f4f5",
      tldr: "#a1a1aa",
      meta: "#71717a",
      typeBadgeBg: "#222226",
      typeBadgeBorder: "#323238",
      typeBadgeText: "#a1a1aa",
      portFill: "#161619",
      portStroke: "#52525b",
      portActive: "#f4f4f5",
      edgeNormal: "#3a3a42",
      edgeSupersedes: "#52525b",
      edgeSynapse: "rgba(161, 161, 170, 0.36)",
      edgeActive: "#e4e4e7",
      edgeDim: "rgba(63, 63, 70, 0.28)",
      edgeLabelBg: "#161619",
      edgeLabelBorder: "#323238",
      edgeLabelText: "#d4d4d8",
      crawlLine: "#f4f4f5",
      crawlBadgeBg: "#f4f4f5",
      crawlBadgeText: "#09090b",
      agentBorder: "#f4f4f5",
      agentPillBg: "#f4f4f5",
      agentPillText: "#09090b",
      ok: "#4ade80",
      warn: "#fbbf24",
      warnBg: "rgba(251, 191, 36, 0.12)",
      warnBorder: "rgba(251, 191, 36, 0.35)",
      err: "#f87171",
      errBg: "rgba(248, 113, 113, 0.12)",
      errBorder: "rgba(248, 113, 113, 0.35)",
    },
    light: {
      isDark: false,
      bg: "#f8f8f9",
      dotGrid: "rgba(24, 24, 27, 0.14)",
      groupBg: "rgba(24, 24, 27, 0.025)",
      groupBorder: "#e0e0e5",
      groupHeaderLine: "rgba(24, 24, 27, 0.07)",
      groupTitle: "#71717a",
      cardBg: "#ffffff",
      cardHeaderBg: "#fafafa",
      cardBorder: "#e4e4e7",
      cardBorderHover: "#a1a1aa",
      cardBorderActive: "#111113",
      cardShadow: "rgba(17, 17, 19, 0.07)",
      title: "#111113",
      tldr: "#52525b",
      meta: "#71717a",
      typeBadgeBg: "#f4f4f5",
      typeBadgeBorder: "#e4e4e7",
      typeBadgeText: "#52525b",
      portFill: "#ffffff",
      portStroke: "#a1a1aa",
      portActive: "#111113",
      edgeNormal: "#c4c4cc",
      edgeSupersedes: "#a1a1aa",
      edgeSynapse: "rgba(113, 113, 122, 0.35)",
      edgeActive: "#111113",
      edgeDim: "rgba(212, 212, 216, 0.45)",
      edgeLabelBg: "#ffffff",
      edgeLabelBorder: "#d4d4d8",
      edgeLabelText: "#27272a",
      crawlLine: "#111113",
      crawlBadgeBg: "#111113",
      crawlBadgeText: "#ffffff",
      agentBorder: "#111113",
      agentPillBg: "#111113",
      agentPillText: "#ffffff",
      ok: "#16a34a",
      warn: "#b45309",
      warnBg: "rgba(180, 83, 9, 0.10)",
      warnBorder: "rgba(180, 83, 9, 0.32)",
      err: "#b91c1c",
      errBg: "rgba(185, 28, 28, 0.10)",
      errBorder: "rgba(185, 28, 28, 0.32)",
    },
  };

  // ── Theme & Motion Media Queries ──────────────────────────────────────────
  const darkMq = window.matchMedia("(prefers-color-scheme: dark)");
  const motionMq = window.matchMedia("(prefers-reduced-motion: reduce)");
  let reducedMotion = motionMq.matches;
  let pal = PALETTES.dark;

  if (state.autoOrbit) {
    state.autoOrbit = false;
    if (onOrbitChange) onOrbitChange(false);
  }

  function detectIsDark() {
    const meta = document.querySelector('meta[name="color-scheme"]');
    const raw = meta && typeof meta.content === "string" ? meta.content.trim().toLowerCase() : "";
    if (raw === "dark") return true;
    if (raw === "light") return false;
    try {
      const cs = getComputedStyle(document.documentElement).colorScheme;
      if (cs) {
        const norm = cs.trim().toLowerCase();
        if (norm === "dark") return true;
        if (norm === "light") return false;
      }
    } catch {}
    return darkMq.matches;
  }

  let lastCardNodeId = null;
  let lastCardIssue = null;
  let lastCardThemeDark = null;

  function refreshThemePalette() {
    pal = detectIsDark() ? PALETTES.dark : PALETTES.light;
    if (state.hoveredId && cam.zoom < HOVER_CARD_ZOOM_THRESHOLD) {
      const hNode = sim.get(state.hoveredId);
      if (hNode) renderHoverCardContent(hNode);
    }
    return pal;
  }

  if (typeof darkMq.addEventListener === "function") {
    darkMq.addEventListener("change", refreshThemePalette);
  } else if (typeof darkMq.addListener === "function") {
    darkMq.addListener(refreshThemePalette);
  }

  function onMotionChange() {
    reducedMotion = motionMq.matches;
  }
  if (typeof motionMq.addEventListener === "function") {
    motionMq.addEventListener("change", onMotionChange);
  } else if (typeof motionMq.addListener === "function") {
    motionMq.addListener(onMotionChange);
  }

  const schemeMeta = document.querySelector('meta[name="color-scheme"]');
  if (schemeMeta && typeof MutationObserver === "function") {
    new MutationObserver(refreshThemePalette).observe(schemeMeta, {
      attributes: true,
      attributeFilter: ["content"],
    });
  }

  // ── Canvas & Viewport Sizing ──────────────────────────────────────────────
  const vp = canvas.parentElement || canvas;
  const ctx = canvas.getContext("2d");
  let W = 1;
  let H = 1;
  let dpr = 1;
  let lastViewMode = state.viewMode || "graph";
  let hasAutoFramed = false;
  let userInteracted = false;
  let cameraPreset = "iso";

  const sim = new Map();
  const signals = [];
  const cardRipples = [];
  const wrapCache = new Map();

  const cam = {
    panX: 0,
    panY: 0,
    zoom: 1.0,
    centerShift: 0,
    targetPanX: null,
    targetPanY: null,
    targetZoom: 1.0,
  };

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function hash32(str) {
    let h = 2166136261;
    if (!str) return 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function getDesiredCenterShift() {
    const appEl = document.getElementById("app");
    const dr = document.getElementById("drawer");
    const isSplit = Boolean(appEl && appEl.classList.contains("view-split"));
    return !isSplit && dr && !dr.classList.contains("closed") && !dr.classList.contains("wide")
      ? dr.offsetWidth * 0.5
      : 0;
  }

  function resize() {
    const prevW = W;
    const prevH = H;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cr = canvas.getBoundingClientRect();
    const r = cr.width > 1 && cr.height > 1 ? cr : vp.getBoundingClientRect();
    W = Math.max(1, r.width);
    H = Math.max(1, r.height);
    canvas.width = Math.floor(W * dpr);
    canvas.height = Math.floor(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const curView = state.viewMode || "graph";
    const viewChanged = curView !== lastViewMode;
    lastViewMode = curView;

    if (W >= 40 && H >= 40 && state.nodes.length > 0) {
      if (!hasAutoFramed) {
        fitView({ immediate: true });
        hasAutoFramed = true;
      } else if (viewChanged && curView !== "table") {
        fitView({ immediate: false });
      } else if (
        !userInteracted &&
        (Math.abs(W - prevW) > 64 || Math.abs(H - prevH) > 64)
      ) {
        fitView({ immediate: false });
      }
    }
  }

  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    if (vp !== canvas) ro.observe(vp);
  }
  window.addEventListener("resize", resize);

  const appElObserverTarget = document.getElementById("app");
  if (appElObserverTarget && typeof MutationObserver === "function") {
    new MutationObserver(function () {
      const nextMode = appElObserverTarget.classList.contains("view-split")
        ? "split"
        : appElObserverTarget.classList.contains("view-table")
          ? "table"
          : "graph";
      if (nextMode !== lastViewMode && nextMode !== "table") {
        lastViewMode = nextMode;
        requestAnimationFrame(function () {
          resize();
          if (state.nodes.length > 0) fitView({ immediate: false });
        });
      }
    }).observe(appElObserverTarget, {
      attributes: true,
      attributeFilter: ["class"],
    });
  }

  resize();

  // ── Coordinate Transforms ─────────────────────────────────────────────────
  function getOriginX() {
    return W * 0.5 - cam.centerShift + cam.panX;
  }

  function getOriginY() {
    return H * 0.5 + cam.panY;
  }

  function screenToWorld(sx, sy) {
    return {
      wx: (sx - getOriginX()) / cam.zoom,
      wy: (sy - getOriginY()) / cam.zoom,
    };
  }

  function worldToScreen(wx, wy) {
    return {
      sx: getOriginX() + wx * cam.zoom,
      sy: getOriginY() + wy * cam.zoom,
    };
  }

  // ── Issue & Status Helpers ────────────────────────────────────────────────
  function getIssueStatus(id) {
    const map = state.issuesByNote;
    if (!map) return null;
    const val = typeof map.get === "function" ? map.get(id) : map[id];
    if (!val) return null;
    return typeof val === "string" ? val : val.status || null;
  }

  function isSevereIssue(status) {
    return status === "drifted" || status === "contradicted" || status === "disputed";
  }

  function issueShortLabel(status) {
    if (status === "contradicted") return "CONFLICT";
    if (status === "drifted") return "DRIFTED";
    if (status === "disputed") return "DISPUTED";
    if (status === "refresh_requested") return "REFRESH";
    if (status === "stale") return "STALE";
    return String(status || "").toUpperCase();
  }

  // ── Rounded Rect & Text Wrapping Helpers ──────────────────────────────────
  function roundRectPath(c, x, y, w, h, r) {
    const rad = Math.min(r, w * 0.5, h * 0.5);
    c.beginPath();
    c.moveTo(x + rad, y);
    c.lineTo(x + w - rad, y);
    c.quadraticCurveTo(x + w, y, x + w, y + rad);
    c.lineTo(x + w, y + h - rad);
    c.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    c.lineTo(x + rad, y + h);
    c.quadraticCurveTo(x, y + h, x, y + h - rad);
    c.lineTo(x, y + rad);
    c.quadraticCurveTo(x, y, x + rad, y);
    c.closePath();
  }

  function truncateToWidth(c, text, maxW) {
    if (c.measureText(text).width <= maxW) return text;
    const ellipsis = "…";
    const ellW = c.measureText(ellipsis).width;
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (c.measureText(text.slice(0, mid)).width + ellW <= maxW) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return text.slice(0, Math.max(1, lo)).replace(/\s+$/, "") + ellipsis;
  }

  function wrapLines(c, text, maxW, maxLines) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean || maxLines <= 0) return [];
    const cacheKey = c.font + "|" + Math.round(maxW) + "|" + maxLines + "|" + clean;
    const cached = wrapCache.get(cacheKey);
    if (cached) return cached;

    const words = clean.split(" ");
    const lines = [];
    let current = "";
    let idx = 0;

    while (idx < words.length && lines.length < maxLines) {
      const word = words[idx];
      const isLastLine = lines.length === maxLines - 1;
      const candidate = current ? current + " " + word : word;

      if (c.measureText(candidate).width <= maxW) {
        current = candidate;
        idx++;
      } else if (!current) {
        // Single long word exceeds line width
        lines.push(truncateToWidth(c, word, maxW));
        idx++;
      } else if (isLastLine) {
        lines.push(truncateToWidth(c, candidate + (idx + 1 < words.length ? " " + words[idx + 1] : ""), maxW));
        current = "";
        idx = words.length;
      } else {
        lines.push(current);
        current = "";
      }
    }

    if (current && lines.length < maxLines) {
      if (idx < words.length) {
        lines.push(truncateToWidth(c, current + " " + words[idx], maxW));
      } else {
        lines.push(current);
      }
    }

    if (wrapCache.size > 2400) {
      wrapCache.clear();
    }
    wrapCache.set(cacheKey, lines);
    return lines;
  }

  // ── Structured Architecture Auto-Layout ───────────────────────────────────
  function getProjectKey(n) {
    const raw = typeof n.project === "string" ? n.project.trim() : "";
    return raw || "unscoped";
  }

  function getTypeTier(type) {
    if (type === "project" || type === "summary") return 0;
    if (type === "decision" || type === "concept") return 1;
    return 2;
  }

  function getTypeRankInTier(type) {
    if (type === "project") return 0;
    if (type === "summary") return 1;
    if (type === "decision") return 0;
    if (type === "concept") return 1;
    if (type === "checkpoint") return 0;
    if (type === "note") return 1;
    if (type === "log") return 2;
    return 3;
  }

  function splitBalancedRows(items, maxCols) {
    if (items.length === 0) return [];
    if (items.length <= maxCols) return [items];
    const rowCount = Math.ceil(items.length / maxCols);
    const perRow = Math.ceil(items.length / rowCount);
    const rows = [];
    for (let i = 0; i < items.length; i += perRow) {
      rows.push(items.slice(i, i + perRow));
    }
    return rows;
  }

  function computeAutoLayout(nodesList) {
    const list = Array.isArray(nodesList) ? nodesList : state.nodes;
    if (!list.length) return;

    const groupsMap = new Map();
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      const key = getProjectKey(n);
      let arr = groupsMap.get(key);
      if (!arr) {
        arr = [];
        groupsMap.set(key, arr);
      }
      arr.push(n);
    }

    // Deterministic project order, with "unscoped" placed last
    const groupNames = Array.from(groupsMap.keys()).sort(function (a, b) {
      if (a === "unscoped" && b !== "unscoped") return 1;
      if (b === "unscoped" && a !== "unscoped") return -1;
      return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
    });

    const builtGroups = [];
    for (let g = 0; g < groupNames.length; g++) {
      const name = groupNames[g];
      const members = groupsMap.get(name);
      const tiers = [[], [], []];
      for (let i = 0; i < members.length; i++) {
        tiers[getTypeTier(members[i].type)].push(members[i]);
      }

      const rows = [];
      for (let t = 0; t < tiers.length; t++) {
        const tierNodes = tiers[t];
        if (!tierNodes.length) continue;
        tierNodes.sort(function (a, b) {
          const rDiff = getTypeRankInTier(a.type) - getTypeRankInTier(b.type);
          if (rDiff !== 0) return rDiff;
          const degDiff = (b.degree || 0) - (a.degree || 0);
          if (degDiff !== 0) return degDiff;
          return String(a.title || a.id).localeCompare(String(b.title || b.id), undefined, {
            numeric: true,
            sensitivity: "base",
          });
        });
        const tierRows = splitBalancedRows(tierNodes, MAX_COLS_PER_ROW);
        for (let r = 0; r < tierRows.length; r++) {
          rows.push(tierRows[r]);
        }
      }

      let maxCols = 1;
      for (let r = 0; r < rows.length; r++) {
        if (rows[r].length > maxCols) maxCols = rows[r].length;
      }

      const innerW = maxCols * CARD_W + (maxCols - 1) * COL_GAP;
      const innerH = rows.length * CARD_H + Math.max(0, rows.length - 1) * ROW_GAP;
      const groupW = innerW + GROUP_PAD_X * 2;
      const groupH = GROUP_PAD_TOP + innerH + GROUP_PAD_BOTTOM;

      const placements = [];
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        const rowW = row.length * CARD_W + (row.length - 1) * COL_GAP;
        const startX = GROUP_PAD_X + (innerW - rowW) * 0.5;
        const posY = GROUP_PAD_TOP + r * (CARD_H + ROW_GAP);
        for (let c = 0; c < row.length; c++) {
          placements.push({
            node: row[c],
            lx: startX + c * (CARD_W + COL_GAP),
            ly: posY,
          });
        }
      }

      builtGroups.push({
        name: name,
        w: groupW,
        h: groupH,
        placements: placements,
      });
    }

    // Place groups side-by-side horizontally (<= 2 groups) or wrap into a 2-column grid (> 2 groups)
    const gridCols = builtGroups.length <= 2 ? Math.max(1, builtGroups.length) : 2;
    const colWidths = [];
    for (let c = 0; c < gridCols; c++) colWidths.push(0);
    for (let i = 0; i < builtGroups.length; i++) {
      const col = i % gridCols;
      if (builtGroups[i].w > colWidths[col]) colWidths[col] = builtGroups[i].w;
    }

    const rowCount = Math.ceil(builtGroups.length / gridCols);
    const rowHeights = [];
    for (let r = 0; r < rowCount; r++) rowHeights.push(0);
    for (let i = 0; i < builtGroups.length; i++) {
      const row = Math.floor(i / gridCols);
      if (builtGroups[i].h > rowHeights[row]) rowHeights[row] = builtGroups[i].h;
    }

    const colOffsets = [];
    let accX = 0;
    for (let c = 0; c < gridCols; c++) {
      colOffsets.push(accX);
      accX += colWidths[c] + (c + 1 < gridCols ? GROUP_GAP : 0);
    }
    const totalW = accX;

    const rowOffsets = [];
    let accY = 0;
    for (let r = 0; r < rowCount; r++) {
      rowOffsets.push(accY);
      accY += rowHeights[r] + (r + 1 < rowCount ? GROUP_GAP : 0);
    }
    const totalH = accY;

    const shiftX = -totalW * 0.5;
    const shiftY = -totalH * 0.5;

    for (let i = 0; i < builtGroups.length; i++) {
      const bg = builtGroups[i];
      const col = i % gridCols;
      const row = Math.floor(i / gridCols);
      // Center narrower group horizontally inside its column slot for visual balance
      const gx = shiftX + colOffsets[col] + (colWidths[col] - bg.w) * 0.5;
      const gy = shiftY + rowOffsets[row];
      for (let p = 0; p < bg.placements.length; p++) {
        const pl = bg.placements[p];
        pl.node.layoutX = Math.round(gx + pl.lx);
        pl.node.layoutY = Math.round(gy + pl.ly);
      }
    }
  }

  // ── Data Synchronization ──────────────────────────────────────────────────
  function syncPhysics(rawNodes, rawEdges, rawSynapses) {
    const hadZero = sim.size === 0;
    const list = Array.isArray(rawNodes) ? rawNodes : [];
    const valid = new Set();
    for (let i = 0; i < list.length; i++) valid.add(list[i].id);

    for (const id of sim.keys()) {
      if (!valid.has(id)) sim.delete(id);
    }

    const addedIds = new Set();
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      const cur = sim.get(n.id);
      if (cur) {
        Object.assign(cur, n);
      } else {
        addedIds.add(n.id);
        sim.set(n.id, {
          ...n,
          x: 0,
          y: 0,
          layoutX: 0,
          layoutY: 0,
          targetX: null,
          targetY: null,
          pinned: false,
          pulse: 0,
        });
      }
    }

    state.nodes = Array.from(sim.values());
    state.edges = (Array.isArray(rawEdges) ? rawEdges : []).filter(function (e) {
      return e && e.source !== e.target && sim.has(e.source) && sim.has(e.target);
    });
    state.synapses = (Array.isArray(rawSynapses) ? rawSynapses : []).filter(function (s) {
      return s && s.source !== s.target && sim.has(s.source) && sim.has(s.target);
    });

    computeAutoLayout(state.nodes);

    for (let i = 0; i < state.nodes.length; i++) {
      const n = state.nodes[i];
      if (hadZero || addedIds.has(n.id) || reducedMotion) {
        if (!n.pinned) {
          n.x = n.layoutX;
          n.y = n.layoutY;
          n.targetX = null;
          n.targetY = null;
        }
      } else if (!n.pinned) {
        if (Math.abs(n.x - n.layoutX) > 0.5 || Math.abs(n.y - n.layoutY) > 0.5) {
          n.targetX = n.layoutX;
          n.targetY = n.layoutY;
        }
      }
    }

    if (addedIds.size > 0 && !hadZero) {
      resolveGroupCollisions(null);
    }

    lastCardNodeId = null;

    if (hadZero && state.nodes.length > 0 && !hasAutoFramed && !userInteracted) {
      if (W < 40 || H < 40) resize();
      if (W >= 40 && H >= 40) {
        fitView({ immediate: true });
        hasAutoFramed = true;
      }
    }
  }

  // ── Camera Actions: fitView, flyTo, zoomBy, resetCamera, autoLayout ───────
  function fitView(opts) {
    if (W < 40 || H < 40) resize();
    const o = opts || {};
    const immediate = Boolean(o.immediate) || reducedMotion;
    const useTargets = Boolean(o.useTargets);
    const allNodes = Boolean(o.allNodes);

    let subset = [];
    if (allNodes) {
      subset = state.nodes;
    } else {
      for (let i = 0; i < state.nodes.length; i++) {
        if (matchesFilter(state.nodes[i])) subset.push(state.nodes[i]);
      }
      if (subset.length === 0) subset = state.nodes;
    }

    if (subset.length === 0) {
      if (immediate) {
        cam.zoom = 1.0;
        cam.targetZoom = 1.0;
        cam.panX = 0;
        cam.panY = 0;
        cam.targetPanX = null;
        cam.targetPanY = null;
      } else {
        cam.targetZoom = 1.0;
        cam.targetPanX = 0;
        cam.targetPanY = 0;
      }
      return;
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    for (let i = 0; i < subset.length; i++) {
      const n = subset[i];
      const nx = useTargets && n.targetX !== null ? n.targetX : n.x;
      const ny = useTargets && n.targetY !== null ? n.targetY : n.y;
      if (nx < minX) minX = nx;
      if (nx + CARD_W > maxX) maxX = nx + CARD_W;
      if (ny < minY) minY = ny;
      if (ny + CARD_H > maxY) maxY = ny + CARD_H;
    }

    if (state.showClusters !== false) {
      minX -= GROUP_PAD_X;
      maxX += GROUP_PAD_X;
      minY -= GROUP_PAD_TOP;
      maxY += GROUP_PAD_BOTTOM;
    }

    const padTop = 64;
    const padBottom = 68;
    const padSide = 44;
    const shift = getDesiredCenterShift();
    const usableW = Math.max(220, W - shift * 2 - padSide * 2);
    const usableH = Math.max(180, H - padTop - padBottom);

    const worldW = Math.max(CARD_W, maxX - minX);
    const worldH = Math.max(CARD_H, maxY - minY);

    const optZoom = clamp(Math.min(usableW / worldW, usableH / worldH), MIN_ZOOM, FIT_MAX_ZOOM);
    const midX = (minX + maxX) * 0.5;
    const midY = (minY + maxY) * 0.5;
    const safeCenterY = padTop + usableH * 0.5;
    const nextPanX = -midX * optZoom;
    const nextPanY = safeCenterY - H * 0.5 - midY * optZoom;

    if (immediate) {
      cam.centerShift = shift;
      cam.zoom = optZoom;
      cam.targetZoom = optZoom;
      cam.panX = nextPanX;
      cam.panY = nextPanY;
      cam.targetPanX = null;
      cam.targetPanY = null;
    } else {
      cam.targetZoom = optZoom;
      cam.targetPanX = nextPanX;
      cam.targetPanY = nextPanY;
    }
  }

  function autoLayout() {
    for (let i = 0; i < state.nodes.length; i++) {
      state.nodes[i].pinned = false;
    }
    computeAutoLayout(state.nodes);
    for (let i = 0; i < state.nodes.length; i++) {
      const n = state.nodes[i];
      if (reducedMotion) {
        n.x = n.layoutX;
        n.y = n.layoutY;
        n.targetX = null;
        n.targetY = null;
      } else {
        n.targetX = n.layoutX;
        n.targetY = n.layoutY;
      }
    }
    fitView({ immediate: reducedMotion, useTargets: true });
  }

  function flyTo(id) {
    const n = sim.get(id);
    if (!n) return;
    userInteracted = true;
    const cx = (n.targetX !== null ? n.targetX : n.x) + CARD_W * 0.5;
    const cy = (n.targetY !== null ? n.targetY : n.y) + CARD_H * 0.5;
    const nextZoom = 1.05;
    const nextPanX = -cx * nextZoom;
    const nextPanY = -cy * nextZoom;
    n.pulse = Math.max(n.pulse || 0, 0.85);

    if (reducedMotion) {
      cam.zoom = nextZoom;
      cam.targetZoom = nextZoom;
      cam.panX = nextPanX;
      cam.panY = nextPanY;
      cam.targetPanX = null;
      cam.targetPanY = null;
    } else {
      cam.targetZoom = nextZoom;
      cam.targetPanX = nextPanX;
      cam.targetPanY = nextPanY;
    }
  }

  function zoomAroundPoint(factor, screenX, screenY) {
    const cx = W * 0.5 - cam.centerShift;
    const cy = H * 0.5;
    const curZ = cam.targetZoom;
    const curPX = cam.targetPanX !== null ? cam.targetPanX : cam.panX;
    const curPY = cam.targetPanY !== null ? cam.targetPanY : cam.panY;
    const nextZ = clamp(curZ * factor, MIN_ZOOM, MAX_ZOOM);
    if (Math.abs(nextZ - curZ) < 0.0001) return;

    const wx = (screenX - cx - curPX) / curZ;
    const wy = (screenY - cy - curPY) / curZ;
    const nextPX = screenX - cx - wx * nextZ;
    const nextPY = screenY - cy - wy * nextZ;

    if (reducedMotion) {
      cam.zoom = nextZ;
      cam.targetZoom = nextZ;
      cam.panX = nextPX;
      cam.panY = nextPY;
      cam.targetPanX = null;
      cam.targetPanY = null;
    } else {
      cam.targetZoom = nextZ;
      cam.targetPanX = nextPX;
      cam.targetPanY = nextPY;
    }
  }

  function zoomBy(factor) {
    userInteracted = true;
    zoomAroundPoint(factor, W * 0.5 - cam.centerShift, H * 0.5);
  }

  function resetCamera() {
    cameraPreset = "iso";
    userInteracted = false;
    cardRipples.length = 0;
    signals.length = 0;
    fitView({ allNodes: true });
    // Re-fit after caller clears filters on the same synchronous tick
    if (typeof queueMicrotask === "function") {
      queueMicrotask(function () {
        fitView();
      });
    }
  }

  function setCameraPreset(preset) {
    const next = preset === "top" ? "top" : "iso";
    cameraPreset = next;
    fitView();
    return cameraPreset;
  }

  function getCameraPreset() {
    return cameraPreset;
  }

  function getNode(id) {
    return sim.get(id) || null;
  }

  // ── Signal Pulse & Crawl Orchestration ────────────────────────────────────
  function fireSignal(id) {
    const n = sim.get(id);
    if (!n) return;
    n.pulse = 1.0;
    if (reducedMotion) return;

    cardRipples.push({ id: id, startMs: Date.now(), dur: 680 });
    if (cardRipples.length > 32) {
      cardRipples.splice(0, cardRipples.length - 32);
    }

    let count = 0;
    for (let i = 0; i < state.edges.length && count < 6; i++) {
      const e = state.edges[i];
      if (e.source === id) {
        signals.push({ from: e.source, to: e.target, t: 0, speed: 0.022, isSyn: false });
        count++;
      } else if (e.target === id) {
        signals.push({ from: e.target, to: e.source, t: 0, speed: 0.022, isSyn: false });
        count++;
      }
    }
    if (state.showSynapses !== false && count < 6) {
      for (let i = 0; i < state.synapses.length && count < 6; i++) {
        const s = state.synapses[i];
        if (s.source === id) {
          signals.push({ from: s.source, to: s.target, t: 0, speed: 0.020, isSyn: true });
          count++;
        } else if (s.target === id) {
          signals.push({ from: s.target, to: s.source, t: 0, speed: 0.020, isSyn: true });
          count++;
        }
      }
    }
    if (signals.length > 48) {
      signals.splice(0, signals.length - 48);
    }
  }

  function startCrawlAnimation(trace) {
    if (!trace || !Array.isArray(trace.steps) || trace.steps.length === 0) return;
    if (!(state.crawlers instanceof Map)) {
      state.crawlers = new Map();
    }
    const key = String(trace.agentId || "agent");
    state.crawlers.set(key, {
      agentId: key,
      goal: trace.goal || "",
      steps: trace.steps,
      visited: Array.isArray(trace.visitedIds) ? trace.visitedIds : [],
      frontier: Array.isArray(trace.frontierIds) ? trace.frontierIds : [],
      startMs: Date.now(),
      msPerHop: 520,
      holdMs: 9500,
      lastReachedIdx: -1,
    });
    if (Array.isArray(trace.visitedIds) && trace.visitedIds.length > 0) {
      state.agentTrail = trace.visitedIds.slice(0, 12);
    }
    const first = trace.steps[0];
    if (first && first.to && state.followAgent && sim.has(first.to)) {
      flyTo(first.to);
    }
  }

  // ── Cubic Bezier Cable Math ───────────────────────────────────────────────
  function computeCable(a, b, bowOffset) {
    const ax = a.x + CARD_W * 0.5;
    const ay = a.y + CARD_H * 0.5;
    const bx = b.x + CARD_W * 0.5;
    const by = b.y + CARD_H * 0.5;
    const dx = bx - ax;
    const dy = by - ay;
    const vertical = Math.abs(dy) >= Math.abs(dx) * 0.65;

    let p0;
    let p1;
    let p2;
    let p3;

    if (vertical) {
      const h = clamp(Math.abs(dy) * 0.45, 34, 140);
      if (dy >= 0) {
        p0 = { x: ax, y: a.y + CARD_H };
        p3 = { x: bx, y: b.y };
        p1 = { x: ax + (bowOffset || 0), y: p0.y + h };
        p2 = { x: bx + (bowOffset || 0), y: p3.y - h };
      } else {
        p0 = { x: ax, y: a.y };
        p3 = { x: bx, y: b.y + CARD_H };
        p1 = { x: ax + (bowOffset || 0), y: p0.y - h };
        p2 = { x: bx + (bowOffset || 0), y: p3.y + h };
      }
    } else {
      const h = clamp(Math.abs(dx) * 0.45, 34, 140);
      if (dx >= 0) {
        p0 = { x: a.x + CARD_W, y: ay };
        p3 = { x: b.x, y: by };
        p1 = { x: p0.x + h, y: ay + (bowOffset || 0) };
        p2 = { x: p3.x - h, y: by + (bowOffset || 0) };
      } else {
        p0 = { x: a.x, y: ay };
        p3 = { x: b.x + CARD_W, y: by };
        p1 = { x: p0.x - h, y: ay + (bowOffset || 0) };
        p2 = { x: p3.x + h, y: by + (bowOffset || 0) };
      }
    }

    return { p0: p0, p1: p1, p2: p2, p3: p3 };
  }

  function evalCubic(p0, p1, p2, p3, t) {
    const u = 1 - t;
    const uu = u * u;
    const tt = t * t;
    return {
      x: uu * u * p0.x + 3 * uu * t * p1.x + 3 * u * tt * p2.x + tt * t * p3.x,
      y: uu * u * p0.y + 3 * uu * t * p1.y + 3 * u * tt * p2.y + tt * t * p3.y,
    };
  }

  function evalCubicAngle(p0, p1, p2, p3, t) {
    const u = 1 - t;
    const tx =
      3 * u * u * (p1.x - p0.x) +
      6 * u * t * (p2.x - p1.x) +
      3 * t * t * (p3.x - p2.x);
    const ty =
      3 * u * u * (p1.y - p0.y) +
      6 * u * t * (p2.y - p1.y) +
      3 * t * t * (p3.y - p2.y);
    return Math.atan2(ty, tx);
  }

  function subdivideCubic(p0, p1, p2, p3, t) {
    const q0x = p0.x + (p1.x - p0.x) * t;
    const q0y = p0.y + (p1.y - p0.y) * t;
    const q1x = p1.x + (p2.x - p1.x) * t;
    const q1y = p1.y + (p2.y - p1.y) * t;
    const q2x = p2.x + (p3.x - p2.x) * t;
    const q2y = p2.y + (p3.y - p2.y) * t;

    const r0x = q0x + (q1x - q0x) * t;
    const r0y = q0y + (q1y - q0y) * t;
    const r1x = q1x + (q2x - q1x) * t;
    const r1y = q1y + (q2y - q1y) * t;

    const sx = r0x + (r1x - r0x) * t;
    const sy = r0y + (r1y - r0y) * t;

    return {
      p0: p0,
      p1: { x: q0x, y: q0y },
      p2: { x: r0x, y: r0y },
      p3: { x: sx, y: sy },
    };
  }

  function drawArrowhead(tipX, tipY, angle, size, color) {
    ctx.save();
    ctx.translate(tipX, tipY);
    ctx.rotate(angle);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(-size, -size * 0.56);
    ctx.lineTo(-size * 0.82, 0);
    ctx.lineTo(-size, size * 0.56);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // ── 1. Crisp Architectural Dot Grid ───────────────────────────────────────
  function drawDotGrid() {
    if (state.showGrid === false) return;
    const step = cam.zoom < 0.45 ? 48 : 24;
    const ox = getOriginX();
    const oy = getOriginY();
    const worldLeft = -ox / cam.zoom;
    const worldRight = (W - ox) / cam.zoom;
    const worldTop = -oy / cam.zoom;
    const worldBottom = (H - oy) / cam.zoom;

    const startX = Math.floor(worldLeft / step) * step;
    const startY = Math.floor(worldTop / step) * step;
    const dotR = 1.15;

    ctx.fillStyle = pal.dotGrid;
    ctx.beginPath();
    for (let wx = startX; wx <= worldRight + step; wx += step) {
      const sx = ox + wx * cam.zoom;
      if (sx < -2 || sx > W + 2) continue;
      for (let wy = startY; wy <= worldBottom + step; wy += step) {
        const sy = oy + wy * cam.zoom;
        if (sy < -2 || sy > H + 2) continue;
        ctx.moveTo(sx + dotR, sy);
        ctx.arc(sx, sy, dotR, 0, Math.PI * 2);
      }
    }
    ctx.fill();
  }

  // ── 2. Dynamic Project Group Frames & Non-Clipping Collision Solver ───────
  function computeGroupFrames(useTargets, anchorGroupName) {
    const map = new Map();
    for (let i = 0; i < state.nodes.length; i++) {
      const n = state.nodes[i];
      if (!matchesFilter(n)) continue;
      const key = getProjectKey(n);
      let g = map.get(key);
      if (!g) {
        g = {
          name: key,
          count: 0,
          nodes: [],
          minX: Infinity,
          minY: Infinity,
          maxX: -Infinity,
          maxY: -Infinity,
        };
        map.set(key, g);
      }
      const nx =
        useTargets && key !== anchorGroupName && n.targetX !== null ? n.targetX : n.x;
      const ny =
        useTargets && key !== anchorGroupName && n.targetY !== null ? n.targetY : n.y;
      g.count++;
      g.nodes.push(n);
      if (nx < g.minX) g.minX = nx;
      if (ny < g.minY) g.minY = ny;
      if (nx + CARD_W > g.maxX) g.maxX = nx + CARD_W;
      if (ny + CARD_H > g.maxY) g.maxY = ny + CARD_H;
    }

    const frames = [];
    for (const g of map.values()) {
      g.fx = g.minX - GROUP_PAD_X;
      g.fy = g.minY - GROUP_PAD_TOP;
      g.fw = g.maxX - g.minX + GROUP_PAD_X * 2;
      g.fh = g.maxY - g.minY + GROUP_PAD_TOP + GROUP_PAD_BOTTOM;
      frames.push(g);
    }
    return frames;
  }

  function shiftGroupNodes(grp, dx, dy) {
    if (Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05) return;
    for (let i = 0; i < grp.nodes.length; i++) {
      const n = grp.nodes[i];
      const baseX = n.targetX !== null ? n.targetX : n.x;
      const baseY = n.targetY !== null ? n.targetY : n.y;
      const nextX = baseX + dx;
      const nextY = baseY + dy;
      n.pinned = true;
      if (reducedMotion) {
        n.x = nextX;
        n.y = nextY;
        n.targetX = null;
        n.targetY = null;
      } else {
        n.targetX = nextX;
        n.targetY = nextY;
      }
    }
    grp.fx += dx;
    grp.fy += dy;
    grp.minX += dx;
    grp.minY += dy;
    grp.maxX += dx;
    grp.maxY += dy;
  }

  function resolveCardCollisions(anchorNode) {
    if (!anchorNode) return;
    const anchorKey = getProjectKey(anchorNode);
    const siblings = [];
    for (let i = 0; i < state.nodes.length; i++) {
      const n = state.nodes[i];
      if (!matchesFilter(n)) continue;
      if (getProjectKey(n) !== anchorKey) continue;
      siblings.push(n);
    }
    if (siblings.length < 2) return;

    const gap = CARD_MIN_GAP;
    for (let iter = 0; iter < 6; iter++) {
      let movedAny = false;
      for (let i = 0; i < siblings.length; i++) {
        const a = siblings[i];
        const ax = a === anchorNode || a.targetX === null ? a.x : a.targetX;
        const ay = a === anchorNode || a.targetY === null ? a.y : a.targetY;
        for (let j = i + 1; j < siblings.length; j++) {
          const b = siblings[j];
          const bx = b === anchorNode || b.targetX === null ? b.x : b.targetX;
          const by = b === anchorNode || b.targetY === null ? b.y : b.targetY;

          const overlapX = Math.min(ax + CARD_W, bx + CARD_W) - Math.max(ax, bx) + gap;
          const overlapY = Math.min(ay + CARD_H, by + CARD_H) - Math.max(ay, by) + gap;
          if (overlapX <= 0 || overlapY <= 0) continue;

          movedAny = true;
          let pushX = 0;
          let pushY = 0;
          if (overlapX <= overlapY) {
            const dir = ax + CARD_W * 0.5 <= bx + CARD_W * 0.5 ? 1 : -1;
            pushX = dir * overlapX;
          } else {
            const dir = ay + CARD_H * 0.5 <= by + CARD_H * 0.5 ? 1 : -1;
            pushY = dir * overlapY;
          }

          const applyCardShift = function (node, sx, sy) {
            const curX = node.targetX !== null ? node.targetX : node.x;
            const curY = node.targetY !== null ? node.targetY : node.y;
            node.pinned = true;
            if (reducedMotion) {
              node.x = curX + sx;
              node.y = curY + sy;
              node.targetX = null;
              node.targetY = null;
            } else {
              node.targetX = curX + sx;
              node.targetY = curY + sy;
            }
          };

          if (a === anchorNode) {
            applyCardShift(b, pushX, pushY);
          } else if (b === anchorNode) {
            applyCardShift(a, -pushX, -pushY);
          } else {
            applyCardShift(a, -pushX * 0.5, -pushY * 0.5);
            applyCardShift(b, pushX * 0.5, pushY * 0.5);
          }
        }
      }
      if (!movedAny) break;
    }
  }

  function resolveGroupCollisions(anchorGroupName) {
    if (state.showClusters === false) return;
    const frames = computeGroupFrames(true, anchorGroupName || null);
    if (frames.length < 2) return;

    const gap = GROUP_MIN_GAP;
    for (let iter = 0; iter < 12; iter++) {
      let movedAny = false;
      for (let i = 0; i < frames.length; i++) {
        const a = frames[i];
        for (let j = i + 1; j < frames.length; j++) {
          const b = frames[j];
          const overlapX = Math.min(a.fx + a.fw, b.fx + b.fw) - Math.max(a.fx, b.fx) + gap;
          const overlapY = Math.min(a.fy + a.fh, b.fy + b.fh) - Math.max(a.fy, b.fy) + gap;
          if (overlapX <= 0 || overlapY <= 0) continue;

          movedAny = true;
          const aCx = a.fx + a.fw * 0.5;
          const aCy = a.fy + a.fh * 0.5;
          const bCx = b.fx + b.fw * 0.5;
          const bCy = b.fy + b.fh * 0.5;

          let pushX = 0;
          let pushY = 0;
          if (overlapX <= overlapY) {
            const dir = aCx <= bCx ? 1 : -1;
            pushX = dir * overlapX;
          } else {
            const dir = aCy <= bCy ? 1 : -1;
            pushY = dir * overlapY;
          }

          if (anchorGroupName && a.name === anchorGroupName) {
            shiftGroupNodes(b, pushX, pushY);
          } else if (anchorGroupName && b.name === anchorGroupName) {
            shiftGroupNodes(a, -pushX, -pushY);
          } else {
            shiftGroupNodes(a, -pushX * 0.5, -pushY * 0.5);
            shiftGroupNodes(b, pushX * 0.5, pushY * 0.5);
          }
        }
      }
      if (!movedAny) break;
    }
  }

  function fitGroup(groupName) {
    const frames = computeGroupFrames(false, null);
    let target = null;
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].name === groupName) {
        target = frames[i];
        break;
      }
    }
    if (!target) return;
    userInteracted = true;
    const padTop = 64;
    const padBottom = 68;
    const padSide = 44;
    const shift = getDesiredCenterShift();
    const usableW = Math.max(220, W - shift * 2 - padSide * 2);
    const usableH = Math.max(180, H - padTop - padBottom);
    const optZoom = clamp(Math.min(usableW / target.fw, usableH / target.fh), MIN_ZOOM, FIT_MAX_ZOOM);
    const midX = target.fx + target.fw * 0.5;
    const midY = target.fy + target.fh * 0.5;
    const safeCenterY = padTop + usableH * 0.5;
    const nextPanX = -midX * optZoom;
    const nextPanY = safeCenterY - H * 0.5 - midY * optZoom;

    if (reducedMotion) {
      cam.zoom = optZoom;
      cam.targetZoom = optZoom;
      cam.panX = nextPanX;
      cam.panY = nextPanY;
      cam.targetPanX = null;
      cam.targetPanY = null;
    } else {
      cam.targetZoom = optZoom;
      cam.targetPanX = nextPanX;
      cam.targetPanY = nextPanY;
    }
  }

  function drawProjectFrames() {
    if (state.showClusters === false) return;
    const frames = computeGroupFrames(false, null);
    // Draw dragged group last so its crisp border stays cleanly visible
    frames.sort(function (a, b) {
      const pa = a.name === dragGroupName ? 2 : a.name === hoveredGroupName ? 1 : 0;
      const pb = b.name === dragGroupName ? 2 : b.name === hoveredGroupName ? 1 : 0;
      return pa - pb;
    });

    const strokeW = 1 / Math.min(1, Math.max(0.5, cam.zoom));
    const headerScale = cam.zoom < 0.65 ? clamp(0.65 / cam.zoom, 1, 1.45) : 1;

    for (let i = 0; i < frames.length; i++) {
      const g = frames[i];
      const fx = g.fx;
      const fy = g.fy;
      const fw = g.fw;
      const fh = g.fh;
      const isDragged = dragGroupName === g.name;
      const isHovered = hoveredGroupName === g.name;

      // Subtle flat matte architectural container
      roundRectPath(ctx, fx, fy, fw, fh, 10);
      ctx.save();
      if (isDragged) {
        ctx.shadowColor = pal.cardShadow;
        ctx.shadowBlur = 16;
        ctx.shadowOffsetY = 4;
      }
      ctx.fillStyle = pal.groupBg;
      ctx.fill();
      ctx.restore();

      ctx.strokeStyle = isDragged
        ? pal.cardBorderActive
        : isHovered
          ? pal.cardBorderHover
          : pal.groupBorder;
      ctx.lineWidth = isDragged ? strokeW * 1.4 : strokeW;
      ctx.stroke();

      // Subtle inner header hairline
      const headerBottomY = fy + 32;
      ctx.strokeStyle = pal.groupHeaderLine;
      ctx.lineWidth = strokeW;
      ctx.beginPath();
      ctx.moveTo(fx + 10, headerBottomY);
      ctx.lineTo(fx + fw - 10, headerBottomY);
      ctx.stroke();

      // Refined top-left uppercase monospace project title + note count
      const titleFontPx = Math.round(11 * headerScale * 10) / 10;
      const countFontPx = Math.round(10.5 * headerScale * 10) / 10;
      const labelText = g.name.toUpperCase();
      const countText = g.count + (g.count === 1 ? " note" : " notes");

      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.font = "600 " + titleFontPx + "px " + FONT_MONO;
      ctx.fillStyle = isDragged || isHovered ? pal.title : pal.groupTitle;
      const tx = fx + 14;
      const ty = fy + 16;
      ctx.fillText(labelText, tx, ty);

      const titleW = ctx.measureText(labelText).width;
      ctx.font = "400 " + countFontPx + "px " + FONT_MONO;
      ctx.fillStyle = pal.meta;
      ctx.fillText(countText, tx + titleW + 10, ty);

      // Subtle 6-dot drag grip handle at top-right of group header
      const gx0 = fx + fw - 22;
      const gy0 = fy + 13;
      ctx.fillStyle = isDragged ? pal.title : isHovered ? pal.tldr : pal.groupBorder;
      for (let col = 0; col < 3; col++) {
        for (let row = 0; row < 2; row++) {
          ctx.beginPath();
          ctx.arc(gx0 + col * 4.5, gy0 + row * 4.5, 1.15, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    ctx.textBaseline = "alphabetic";
  }

  // ── 3. Monochrome Geometric Card Type Glyphs (11px) ───────────────────────
  function drawTypeGlyph(type, cx, cy, color) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1.25;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (type === "project") {
      // Crisp 11px diamond
      const r = 4.6;
      ctx.beginPath();
      ctx.moveTo(cx, cy - r);
      ctx.lineTo(cx + r, cy);
      ctx.lineTo(cx, cy + r);
      ctx.lineTo(cx - r, cy);
      ctx.closePath();
      ctx.stroke();
    } else if (type === "decision") {
      // Crisp square
      const s = 4;
      ctx.strokeRect(cx - s, cy - s, s * 2, s * 2);
    } else if (type === "concept") {
      // Crisp circle
      ctx.beginPath();
      ctx.arc(cx, cy, 4.1, 0, Math.PI * 2);
      ctx.stroke();
    } else if (type === "checkpoint") {
      // Crisp upward triangle
      ctx.beginPath();
      ctx.moveTo(cx, cy - 4.4);
      ctx.lineTo(cx + 4.4, cy + 3.6);
      ctx.lineTo(cx - 4.4, cy + 3.6);
      ctx.closePath();
      ctx.stroke();
    } else if (type === "summary") {
      // Stacked horizontal bars
      ctx.beginPath();
      ctx.moveTo(cx - 4.5, cy - 3);
      ctx.lineTo(cx + 4.5, cy - 3);
      ctx.moveTo(cx - 4.5, cy);
      ctx.lineTo(cx + 4.5, cy);
      ctx.moveTo(cx - 4.5, cy + 3);
      ctx.lineTo(cx + 2, cy + 3);
      ctx.stroke();
    } else {
      // Document icon (note / log)
      ctx.beginPath();
      ctx.moveTo(cx - 3.6, cy - 4.6);
      ctx.lineTo(cx + 1.4, cy - 4.6);
      ctx.lineTo(cx + 3.8, cy - 2.2);
      ctx.lineTo(cx + 3.8, cy + 4.6);
      ctx.lineTo(cx - 3.6, cy + 4.6);
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx - 1.8, cy + 0.2);
      ctx.lineTo(cx + 2.0, cy + 0.2);
      ctx.moveTo(cx - 1.8, cy + 2.5);
      ctx.lineTo(cx + 1.2, cy + 2.5);
      ctx.stroke();
    }
    ctx.restore();
  }

  // ── 4. Smooth React-Flow / Railway Bezier Cables ──────────────────────────
  function drawCables(focusId, edgePairs, activePorts) {
    const labelQueue = [];

    // Helper to register port circle on connected endpoints
    function recordPort(nodeId, pt, isActive) {
      let list = activePorts.get(nodeId);
      if (!list) {
        list = [];
        activePorts.set(nodeId, list);
      }
      // Deduplicate identical port positions, upgrading active flag
      for (let i = 0; i < list.length; i++) {
        if (Math.abs(list[i].x - pt.x) < 1 && Math.abs(list[i].y - pt.y) < 1) {
          if (isActive) list[i].active = true;
          return;
        }
      }
      list.push({ x: pt.x, y: pt.y, active: isActive });
    }

    // 4a. Learned Hebbian Synapses (drawn first, underneath structural cables)
    if (state.showSynapses !== false) {
      for (let i = 0; i < state.synapses.length; i++) {
        const s = state.synapses[i];
        const a = sim.get(s.source);
        const b = sim.get(s.target);
        if (!a || !b) continue;
        const visA = matchesFilter(a);
        const visB = matchesFilter(b);
        if (!visA && !visB) continue;

        const pairKey = s.source < s.target ? s.source + "|" + s.target : s.target + "|" + s.source;
        const overlaps = edgePairs.has(pairKey);
        const bow = overlaps ? ((hash32("syn|" + pairKey) & 1) === 0 ? 24 : -24) : 0;
        const cable = computeCable(a, b, bow);
        const isDirect = Boolean(focusId && (s.source === focusId || s.target === focusId));

        ctx.save();
        ctx.setLineDash([3, 4]);
        ctx.lineCap = "round";
        if (isDirect) {
          ctx.strokeStyle = pal.edgeActive;
          ctx.lineWidth = 1.6;
        } else if (focusId) {
          ctx.strokeStyle = pal.edgeDim;
          ctx.lineWidth = 1.0;
        } else {
          ctx.strokeStyle = pal.edgeSynapse;
          ctx.lineWidth = 1.1;
        }
        if (!visA || !visB) ctx.globalAlpha = 0.3;

        ctx.beginPath();
        ctx.moveTo(cable.p0.x, cable.p0.y);
        ctx.bezierCurveTo(
          cable.p1.x,
          cable.p1.y,
          cable.p2.x,
          cable.p2.y,
          cable.p3.x,
          cable.p3.y
        );
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.restore();

        if (isDirect) {
          recordPort(s.source, cable.p0, true);
          recordPort(s.target, cable.p3, true);
          const mid = evalCubic(cable.p0, cable.p1, cable.p2, cable.p3, 0.5);
          const wVal = typeof s.weight === "number" ? s.weight.toFixed(2) : "0.00";
          labelQueue.push({ x: mid.x, y: mid.y, text: "syn " + wVal });
        }
      }
    }

    // 4b. Structural Wikilink Cables
    const pairSeen = new Map();
    const activeEdges = [];

    for (let i = 0; i < state.edges.length; i++) {
      const e = state.edges[i];
      const a = sim.get(e.source);
      const b = sim.get(e.target);
      if (!a || !b) continue;
      const visA = matchesFilter(a);
      const visB = matchesFilter(b);
      if (!visA && !visB) continue;

      const pairKey = e.source < e.target ? e.source + "|" + e.target : e.target + "|" + e.source;
      const seenCount = pairSeen.get(pairKey) || 0;
      pairSeen.set(pairKey, seenCount + 1);
      const bow = seenCount === 0 ? 0 : (seenCount % 2 === 1 ? 18 : -18) * Math.ceil(seenCount / 2);

      const cable = computeCable(a, b, bow);
      const isDirect = Boolean(focusId && (e.source === focusId || e.target === focusId));
      const isSupersedes = e.relation === "supersedes";

      if (isDirect) {
        activeEdges.push({ edge: e, cable: cable, isSupersedes: isSupersedes, visA: visA, visB: visB });
        continue;
      }

      ctx.save();
      if (isSupersedes) ctx.setLineDash([5, 4]);
      ctx.lineCap = "round";
      ctx.strokeStyle = focusId ? pal.edgeDim : isSupersedes ? pal.edgeSupersedes : pal.edgeNormal;
      ctx.lineWidth = 1.25;
      if (!visA || !visB) ctx.globalAlpha = 0.25;

      ctx.beginPath();
      ctx.moveTo(cable.p0.x, cable.p0.y);
      ctx.bezierCurveTo(
        cable.p1.x,
        cable.p1.y,
        cable.p2.x,
        cable.p2.y,
        cable.p3.x,
        cable.p3.y
      );
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();

      if (!focusId && visA && visB) {
        recordPort(e.source, cable.p0, false);
        recordPort(e.target, cable.p3, false);
      }
    }

    // Draw focused/highlighted cables on top of dimmed cables
    for (let i = 0; i < activeEdges.length; i++) {
      const item = activeEdges[i];
      const e = item.edge;
      const cable = item.cable;

      ctx.save();
      if (item.isSupersedes) ctx.setLineDash([5, 4]);
      ctx.lineCap = "round";
      ctx.strokeStyle = pal.edgeActive;
      ctx.lineWidth = 1.75;
      ctx.beginPath();
      ctx.moveTo(cable.p0.x, cable.p0.y);
      ctx.bezierCurveTo(
        cable.p1.x,
        cable.p1.y,
        cable.p2.x,
        cable.p2.y,
        cable.p3.x,
        cable.p3.y
      );
      ctx.stroke();
      ctx.setLineDash([]);

      // Clean filled directional arrowhead touching target port
      const endAng = evalCubicAngle(cable.p0, cable.p1, cable.p2, cable.p3, 0.985);
      const tipX = cable.p3.x - Math.cos(endAng) * 4.5;
      const tipY = cable.p3.y - Math.sin(endAng) * 4.5;
      drawArrowhead(tipX, tipY, endAng, 7.5, pal.edgeActive);
      ctx.restore();

      recordPort(e.source, cable.p0, true);
      recordPort(e.target, cable.p3, true);

      if (e.relation && e.relation !== "links" && e.relation !== "wikilink") {
        const mid = evalCubic(cable.p0, cable.p1, cable.p2, cable.p3, 0.5);
        labelQueue.push({ x: mid.x, y: mid.y, text: String(e.relation) });
      }
    }

    // Draw tiny matte midpoint relation pills when focused (only if zoom is readable)
    if (labelQueue.length > 0 && cam.zoom >= 0.45) {
      ctx.save();
      ctx.font = "500 9.5px " + FONT_MONO;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (let i = 0; i < labelQueue.length; i++) {
        const lbl = labelQueue[i];
        const tw = Math.ceil(ctx.measureText(lbl.text).width + 10);
        const th = 16;
        const rx = lbl.x - tw * 0.5;
        const ry = lbl.y - th * 0.5;
        roundRectPath(ctx, rx, ry, tw, th, 4);
        ctx.fillStyle = pal.edgeLabelBg;
        ctx.fill();
        ctx.strokeStyle = pal.edgeLabelBorder;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = pal.edgeLabelText;
        ctx.fillText(lbl.text, lbl.x, lbl.y + 0.5);
      }
      ctx.restore();
    }
  }

  // ── 5. Structured Node Cards ──────────────────────────────────────────────
  function drawNodeCard(n, meta) {
    const x = n.x;
    const y = n.y;
    const w = CARD_W;
    const h = CARD_H;
    const isElevated = meta.isSelected || meta.isHovered || meta.isDragged || meta.agentHot;

    ctx.save();
    if (!meta.vis) {
      ctx.globalAlpha = 0.22;
    } else if (meta.dimmed) {
      ctx.globalAlpha = 0.56;
    }

    // Pulse outline ring on live fireSignal
    if (n.pulse > 0.02) {
      const expand = (1 - n.pulse) * 6;
      roundRectPath(ctx, x - expand, y - expand, w + expand * 2, h + expand * 2, CARD_R + expand * 0.5);
      ctx.strokeStyle = pal.cardBorderActive;
      ctx.globalAlpha = Math.min(1, n.pulse * 0.72) * (meta.vis ? 1 : 0.25);
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.globalAlpha = !meta.vis ? 0.22 : meta.dimmed ? 0.56 : 1;
    }

    // Card flat body with subtle elevation shadow
    roundRectPath(ctx, x, y, w, h, CARD_R);
    ctx.save();
    ctx.shadowColor = pal.cardShadow;
    ctx.shadowBlur = isElevated ? 14 : 7;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = isElevated ? 4 : 2;
    ctx.fillStyle = pal.cardBg;
    ctx.fill();
    ctx.restore();

    // Clipped inner card surfaces (header strip + optional alert left accent stripe)
    ctx.save();
    roundRectPath(ctx, x, y, w, h, CARD_R);
    ctx.clip();

    // Card header band
    ctx.fillStyle = pal.cardHeaderBg;
    ctx.fillRect(x, y, w, CARD_HEADER_H);

    // Header bottom hairline
    ctx.strokeStyle = pal.cardBorder;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, y + CARD_HEADER_H + 0.5);
    ctx.lineTo(x + w, y + CARD_HEADER_H + 0.5);
    ctx.stroke();

    // Subtle 2.5px left bar ONLY for real verification alerts
    if (meta.issueStatus) {
      ctx.fillStyle = isSevereIssue(meta.issueStatus) ? pal.err : pal.warn;
      ctx.fillRect(x, y, 2.5, h);
    }
    ctx.restore();

    // Crisp outer card border
    roundRectPath(ctx, x, y, w, h, CARD_R);
    if (meta.agentHot) {
      ctx.strokeStyle = pal.agentBorder;
      ctx.lineWidth = 1.5;
    } else if (meta.isSelected || meta.isDragged) {
      ctx.strokeStyle = pal.cardBorderActive;
      ctx.lineWidth = 1.5;
    } else if (meta.isHovered) {
      ctx.strokeStyle = pal.cardBorderHover;
      ctx.lineWidth = 1.25;
    } else {
      ctx.strokeStyle = pal.cardBorder;
      ctx.lineWidth = 1;
    }
    ctx.stroke();

    // ── Header Content (28px tall) ──
    const headerMidY = y + CARD_HEADER_H * 0.5;
    const typeStr = String(n.type || "note").toUpperCase();
    const glyphColor = meta.isSelected || meta.agentHot ? pal.title : pal.meta;
    drawTypeGlyph(n.type || "note", x + 14, headerMidY, glyphColor);

    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.font = "600 9.5px " + FONT_MONO;
    ctx.fillStyle = meta.isSelected || meta.agentHot ? pal.title : pal.meta;
    ctx.fillText(typeStr, x + 24, headerMidY + 0.5);

    // Header right slot: active agent badge > verification issue badge > subtle rN · Nt meta
    const rightX = x + w - 10;
    if (meta.agentInfo) {
      const badgeText = String(meta.agentInfo.verb || "ACTIVE").slice(0, 14);
      ctx.font = "700 9px " + FONT_MONO;
      const textW = ctx.measureText(badgeText).width;
      const bw = Math.ceil(textW + 18);
      const bh = 16;
      const bx = rightX - bw;
      const by = headerMidY - bh * 0.5;
      roundRectPath(ctx, bx, by, bw, bh, 4);
      ctx.fillStyle = pal.agentPillBg;
      ctx.fill();

      // Subtle live breathing dot inside active tool-call badge
      const breath = reducedMotion ? 1 : 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(Date.now() * 0.008));
      ctx.save();
      ctx.globalAlpha *= breath;
      ctx.beginPath();
      ctx.arc(bx + 7, headerMidY, 2.2, 0, Math.PI * 2);
      ctx.fillStyle = pal.agentPillText;
      ctx.fill();
      ctx.restore();

      ctx.fillStyle = pal.agentPillText;
      ctx.textAlign = "left";
      ctx.fillText(badgeText, bx + 12.5, headerMidY + 0.5);
    } else if (meta.issueStatus) {
      const severe = isSevereIssue(meta.issueStatus);
      const badgeText = issueShortLabel(meta.issueStatus);
      ctx.font = "700 9px " + FONT_MONO;
      const bw = Math.ceil(ctx.measureText(badgeText).width + 10);
      const bh = 16;
      const bx = rightX - bw;
      const by = headerMidY - bh * 0.5;
      roundRectPath(ctx, bx, by, bw, bh, 4);
      ctx.fillStyle = severe ? pal.errBg : pal.warnBg;
      ctx.fill();
      ctx.strokeStyle = severe ? pal.errBorder : pal.warnBorder;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = severe ? pal.err : pal.warn;
      ctx.textAlign = "center";
      ctx.fillText(badgeText, bx + bw * 0.5, headerMidY + 0.5);
    } else {
      const metaText = "r" + (n.rev != null ? n.rev : 1) + " · " + (n.tokenCount != null ? n.tokenCount : 0) + "t";
      ctx.font = "500 9.5px " + FONT_MONO;
      ctx.fillStyle = pal.meta;
      ctx.textAlign = "right";
      ctx.fillText(metaText, rightX, headerMidY + 0.5);
    }

    // ── Card Body Content ──
    const bodyX = x + 12;
    const bodyMaxW = w - 24;
    const bodyTop = y + CARD_HEADER_H;
    const bodyH = h - CARD_HEADER_H;
    const titleStr = String(n.title || n.id || "Untitled");

    ctx.textAlign = "left";
    ctx.textBaseline = "top";

    if (cam.zoom < COMPACT_LOD_ZOOM) {
      // Semantic LOD: hide TL;DR cleanly and center a bold readable title
      ctx.font = "600 14.5px " + FONT_SANS;
      ctx.fillStyle = pal.title;
      const lines = wrapLines(ctx, titleStr, bodyMaxW, 2);
      const lineH = 18.5;
      const totalTextH = lines.length * lineH;
      const startY = bodyTop + Math.max(8, (bodyH - totalTextH) * 0.5);
      for (let i = 0; i < lines.length; i++) {
        ctx.fillText(lines[i], bodyX, startY + i * lineH);
      }
    } else {
      // Full card: crisp title (up to 2 lines) + TL;DR snippet below
      ctx.font = "600 13px " + FONT_SANS;
      ctx.fillStyle = pal.title;
      const titleLines = wrapLines(ctx, titleStr, bodyMaxW, 2);
      const titleLineH = 16.5;
      let curY = bodyTop + 10;
      for (let i = 0; i < titleLines.length; i++) {
        ctx.fillText(titleLines[i], bodyX, curY);
        curY += titleLineH;
      }

      const tldrMaxLines = 2;
      const snippet = n.tldr
        ? String(n.tldr)
        : Array.isArray(n.tags) && n.tags.length > 0
          ? n.tags.map(function (t) { return "#" + t; }).join(" ")
          : String(n.id || "");

      if (snippet) {
        curY += 4;
        ctx.font = "400 11.5px " + FONT_SANS;
        ctx.fillStyle = n.tldr ? pal.tldr : pal.meta;
        const tldrLines = wrapLines(ctx, snippet, bodyMaxW, tldrMaxLines);
        const tldrLineH = 15;
        for (let i = 0; i < tldrLines.length; i++) {
          ctx.fillText(tldrLines[i], bodyX, curY + i * tldrLineH);
        }
      }
    }

    ctx.restore();
  }

  // ── 6. Port Circles on Connected / Active Cards ───────────────────────────
  function drawPorts(activePorts) {
    if (activePorts.size === 0) return;
    ctx.save();
    for (const pts of activePorts.values()) {
      for (let i = 0; i < pts.length; i++) {
        const pt = pts[i];
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 3.5, 0, Math.PI * 2);
        ctx.fillStyle = pal.portFill;
        ctx.fill();
        ctx.strokeStyle = pt.active ? pal.portActive : pal.portStroke;
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // ── 7. Travelling Signal Dots, Card Ripples & Agent Attention Trail ───────
  function drawCardRipples(now) {
    if (cardRipples.length === 0) return;
    ctx.save();
    for (let i = cardRipples.length - 1; i >= 0; i--) {
      const rp = cardRipples[i];
      const elapsed = now - rp.startMs;
      if (elapsed >= rp.dur) {
        cardRipples.splice(i, 1);
        continue;
      }
      const n = sim.get(rp.id);
      if (!n) {
        cardRipples.splice(i, 1);
        continue;
      }
      const p = elapsed / rp.dur;
      const easeOut = 1 - Math.pow(1 - p, 3);
      const expand = easeOut * 14;
      const alpha = (1 - p) * 0.72;
      roundRectPath(
        ctx,
        n.x - expand,
        n.y - expand,
        CARD_W + expand * 2,
        CARD_H + expand * 2,
        CARD_R + expand * 0.45
      );
      ctx.strokeStyle = pal.cardBorderActive;
      ctx.globalAlpha = alpha;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawAgentTrail(now) {
    const agentFocus = state.agentFocus instanceof Map ? state.agentFocus : null;
    if (!agentFocus || !Array.isArray(state.agentTrail) || state.agentTrail.length < 2) return;
    const activeNodes = [];
    for (let i = 0; i < state.agentTrail.length; i++) {
      const tid = state.agentTrail[i];
      const af = agentFocus.get(tid);
      if (!af || now - af.ts >= 14000) continue;
      const node = sim.get(tid);
      if (node) activeNodes.push(node);
    }
    if (activeNodes.length < 2) return;

    ctx.save();
    ctx.strokeStyle = pal.edgeActive;
    ctx.globalAlpha = 0.65;
    ctx.lineWidth = 1.65;
    ctx.setLineDash([6, 5]);
    if (!reducedMotion) {
      ctx.lineDashOffset = -(now * 0.028) % 11;
    }
    for (let i = 0; i < activeNodes.length - 1; i++) {
      const cable = computeCable(activeNodes[i + 1], activeNodes[i], 0);
      ctx.beginPath();
      ctx.moveTo(cable.p0.x, cable.p0.y);
      ctx.bezierCurveTo(
        cable.p1.x,
        cable.p1.y,
        cable.p2.x,
        cable.p2.y,
        cable.p3.x,
        cable.p3.y
      );
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.restore();
  }

  function drawSignals(edgePairs) {
    if (signals.length === 0) return;
    ctx.save();
    for (let i = signals.length - 1; i >= 0; i--) {
      const sg = signals[i];
      sg.t += sg.speed;
      if (sg.t >= 1) {
        signals.splice(i, 1);
        continue;
      }
      const a = sim.get(sg.from);
      const b = sim.get(sg.to);
      if (!a || !b) {
        signals.splice(i, 1);
        continue;
      }
      const pairKey = sg.from < sg.to ? sg.from + "|" + sg.to : sg.to + "|" + sg.from;
      const bow = sg.isSyn && edgePairs.has(pairKey) ? ((hash32("syn|" + pairKey) & 1) === 0 ? 24 : -24) : 0;
      const cable = computeCable(a, b, bow);
      const pt = evalCubic(cable.p0, cable.p1, cable.p2, cable.p3, sg.t);

      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 3.2, 0, Math.PI * 2);
      ctx.fillStyle = pal.crawlLine;
      ctx.fill();
      ctx.strokeStyle = pal.bg;
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
    ctx.restore();
  }

  function advanceCrawlers(now) {
    const crawlers = state.crawlers instanceof Map ? state.crawlers : null;
    const crawledIds = new Set();
    if (!crawlers || crawlers.size === 0) return crawledIds;

    for (const [agentKey, cr] of crawlers.entries()) {
      const totalSteps = Array.isArray(cr.steps) ? cr.steps.length : 0;
      if (totalSteps === 0) {
        crawlers.delete(agentKey);
        continue;
      }
      const msPerHop = reducedMotion ? 1 : cr.msPerHop || 520;
      const totalTravelMs = Math.max(1, totalSteps * msPerHop);
      const elapsed = now - cr.startMs;
      const holdMs = cr.holdMs || 9500;
      const fadeStart = totalTravelMs + holdMs;
      if (elapsed > fadeStart + 2200) {
        crawlers.delete(agentKey);
        continue;
      }

      const exactPos = Math.min(totalSteps, elapsed / msPerHop);
      const activeIdx = Math.min(totalSteps - 1, Math.floor(exactPos));
      for (let k = 0; k <= activeIdx; k++) {
        const st = cr.steps[k];
        if (st && st.to) crawledIds.add(st.to);
      }
      if (activeIdx > cr.lastReachedIdx) {
        for (let k = cr.lastReachedIdx + 1; k <= activeIdx; k++) {
          const reached = cr.steps[k];
          if (reached && sim.has(reached.to)) {
            fireSignal(reached.to);
          }
        }
        cr.lastReachedIdx = activeIdx;
        const headStep = cr.steps[activeIdx];
        if (headStep && state.followAgent && sim.has(headStep.to)) {
          flyTo(headStep.to);
        }
      }
    }
    return crawledIds;
  }

  // ── 8. Live Agent Crawl & Execution Flow (Cables behind cards, Badges above) ──
  function drawCrawlCables(edgePairs, now) {
    const crawlers = state.crawlers instanceof Map ? state.crawlers : null;
    if (!crawlers || crawlers.size === 0) return;

    for (const cr of crawlers.values()) {
      const totalSteps = Array.isArray(cr.steps) ? cr.steps.length : 0;
      if (totalSteps === 0) continue;
      const msPerHop = reducedMotion ? 1 : cr.msPerHop || 520;
      const totalTravelMs = Math.max(1, totalSteps * msPerHop);
      const elapsed = now - cr.startMs;
      const holdMs = cr.holdMs || 9500;
      const fadeStart = totalTravelMs + holdMs;
      const crawlAlpha = elapsed <= fadeStart ? 1 : Math.max(0, 1 - (elapsed - fadeStart) / 2200);
      const exactPos = Math.min(totalSteps, elapsed / msPerHop);
      const activeIdx = Math.min(totalSteps - 1, Math.floor(exactPos));
      const hopT = exactPos >= totalSteps ? 1 : exactPos - activeIdx;

      ctx.save();
      ctx.globalAlpha = crawlAlpha;

      // 8a. Crisp 2.25px monochrome traversal strokes along exact Bezier cables
      for (let i = 0; i <= activeIdx; i++) {
        const stp = cr.steps[i];
        if (!stp || !stp.from || stp.from === stp.to) continue;
        const a = sim.get(stp.from);
        const b = sim.get(stp.to);
        if (!a || !b) continue;

        const segT = i === activeIdx ? hopT : 1;
        const pairKey = stp.from < stp.to ? stp.from + "|" + stp.to : stp.to + "|" + stp.from;
        const isSyn = stp.via === "synapse";
        const bow = isSyn && edgePairs.has(pairKey) ? ((hash32("syn|" + pairKey) & 1) === 0 ? 24 : -24) : 0;
        const cable = computeCable(a, b, bow);
        const sub = subdivideCubic(cable.p0, cable.p1, cable.p2, cable.p3, segT);

        ctx.save();
        if (isSyn) ctx.setLineDash([4, 4]);
        ctx.lineCap = "round";
        ctx.strokeStyle = pal.crawlLine;
        ctx.lineWidth = 2.25;
        ctx.beginPath();
        ctx.moveTo(sub.p0.x, sub.p0.y);
        ctx.bezierCurveTo(sub.p1.x, sub.p1.y, sub.p2.x, sub.p2.y, sub.p3.x, sub.p3.y);
        ctx.stroke();
        ctx.setLineDash([]);

        if (segT >= 0.98) {
          const endAng = evalCubicAngle(cable.p0, cable.p1, cable.p2, cable.p3, 0.985);
          const tipX = cable.p3.x - Math.cos(endAng) * 4.5;
          const tipY = cable.p3.y - Math.sin(endAng) * 4.5;
          drawArrowhead(tipX, tipY, endAng, 8, pal.crawlLine);
        }
        ctx.restore();

        // Moving solid circular pulse dot (4px) gliding along the active cable
        if (i === activeIdx && segT < 1) {
          const dotPt = sub.p3;
          ctx.beginPath();
          ctx.arc(dotPt.x, dotPt.y, 4, 0, Math.PI * 2);
          ctx.fillStyle = pal.crawlLine;
          ctx.fill();
          ctx.strokeStyle = pal.bg;
          ctx.lineWidth = 1.6;
          ctx.stroke();
        }
      }

      // 8a-ii. Subtle dashed frontier preview tethers once crawl nears completion
      if (exactPos >= totalSteps * 0.85 && Array.isArray(cr.frontier) && cr.frontier.length > 0) {
        const lastNode = sim.get(cr.steps[activeIdx].to);
        if (lastNode) {
          ctx.save();
          ctx.strokeStyle = pal.edgeActive;
          ctx.globalAlpha = crawlAlpha * 0.32;
          ctx.lineWidth = 1.25;
          ctx.setLineDash([4, 4]);
          for (let f = 0; f < cr.frontier.length; f++) {
            const fn = sim.get(cr.frontier[f]);
            if (!fn || fn.id === lastNode.id) continue;
            const fc = computeCable(lastNode, fn, 0);
            ctx.beginPath();
            ctx.moveTo(fc.p0.x, fc.p0.y);
            ctx.bezierCurveTo(fc.p1.x, fc.p1.y, fc.p2.x, fc.p2.y, fc.p3.x, fc.p3.y);
            ctx.stroke();
          }
          ctx.setLineDash([]);
          ctx.restore();
        }
      }
      ctx.restore();
    }
  }

  function drawCrawlBadges(now) {
    const crawlers = state.crawlers instanceof Map ? state.crawlers : null;
    if (!crawlers || crawlers.size === 0) return;

    for (const cr of crawlers.values()) {
      const totalSteps = Array.isArray(cr.steps) ? cr.steps.length : 0;
      if (totalSteps === 0) continue;
      const msPerHop = reducedMotion ? 1 : cr.msPerHop || 520;
      const totalTravelMs = Math.max(1, totalSteps * msPerHop);
      const elapsed = now - cr.startMs;
      const holdMs = cr.holdMs || 9500;
      const fadeStart = totalTravelMs + holdMs;
      const crawlAlpha = elapsed <= fadeStart ? 1 : Math.max(0, 1 - (elapsed - fadeStart) / 2200);
      const exactPos = Math.min(totalSteps, elapsed / msPerHop);
      const activeIdx = Math.min(totalSteps - 1, Math.floor(exactPos));

      ctx.save();
      ctx.globalAlpha = crawlAlpha;

      // 8b. Crisp circular numbered step badges (1, 2, 3...) at top-right corner of each visited card
      const stamped = new Set();
      ctx.font = "700 10px " + FONT_MONO;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (let i = 0; i <= activeIdx; i++) {
        const stp = cr.steps[i];
        const node = stp ? sim.get(stp.to) : null;
        if (!node || stamped.has(node.id)) continue;
        stamped.add(node.id);
        const bx = node.x + CARD_W - 2;
        const by = node.y - 2;
        ctx.beginPath();
        ctx.arc(bx, by, 9.5, 0, Math.PI * 2);
        ctx.fillStyle = pal.crawlBadgeBg;
        ctx.fill();
        ctx.strokeStyle = pal.bg;
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.fillStyle = pal.crawlBadgeText;
        ctx.fillText(String(i + 1), bx, by + 0.5);
      }
      ctx.textBaseline = "alphabetic";
      ctx.restore();
    }
  }

  // ── Main Render Loop ──────────────────────────────────────────────────────
  function renderFrame() {
    const now = Date.now();
    const crawledIds = advanceCrawlers(now);

    // Smooth camera easing
    const desiredShift = getDesiredCenterShift();
    cam.centerShift += (desiredShift - cam.centerShift) * (reducedMotion ? 1 : 0.22);

    const ease = reducedMotion ? 1 : 0.22;
    if (Math.abs(cam.targetZoom - cam.zoom) > 0.0005) {
      cam.zoom += (cam.targetZoom - cam.zoom) * ease;
    } else {
      cam.zoom = cam.targetZoom;
    }

    if (cam.targetPanX !== null) {
      if (Math.abs(cam.targetPanX - cam.panX) > 0.25) {
        cam.panX += (cam.targetPanX - cam.panX) * ease;
      } else {
        cam.panX = cam.targetPanX;
        cam.targetPanX = null;
      }
    }

    if (cam.targetPanY !== null) {
      if (Math.abs(cam.targetPanY - cam.panY) > 0.25) {
        cam.panY += (cam.targetPanY - cam.panY) * ease;
      } else {
        cam.panY = cam.targetPanY;
        cam.targetPanY = null;
      }
    }

    // Smooth autoLayout card transitions & pulse decay
    for (let i = 0; i < state.nodes.length; i++) {
      const n = state.nodes[i];
      if (n.targetX !== null) {
        if (Math.abs(n.targetX - n.x) > 0.3) {
          n.x += (n.targetX - n.x) * ease;
        } else {
          n.x = n.targetX;
          n.targetX = null;
        }
      }
      if (n.targetY !== null) {
        if (Math.abs(n.targetY - n.y) > 0.3) {
          n.y += (n.targetY - n.y) * ease;
        } else {
          n.y = n.targetY;
          n.targetY = null;
        }
      }
      if (n.pulse > 0.015) {
        n.pulse *= 0.92;
      } else {
        n.pulse = 0;
      }
    }

    // Skip expensive drawing while hidden behind Table View
    if (state.viewMode === "table") {
      requestAnimationFrame(renderFrame);
      return;
    }

    // 1. Flat Matte Neutral Background (ZERO gradients, ZERO glow)
    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, W, H);

    // 2. Crisp Screen-Aligned World-Space Dot Grid
    drawDotGrid();

    // Precompute neighbor & agent focus state for this frame
    const focusId = state.hoveredId || state.selectedId || null;
    const neighbors = new Set();
    const edgePairs = new Set();
    if (focusId) neighbors.add(focusId);

    for (let i = 0; i < state.edges.length; i++) {
      const e = state.edges[i];
      const pk = e.source < e.target ? e.source + "|" + e.target : e.target + "|" + e.source;
      edgePairs.add(pk);
      if (focusId) {
        if (e.source === focusId) neighbors.add(e.target);
        else if (e.target === focusId) neighbors.add(e.source);
      }
    }
    if (focusId && state.showSynapses !== false) {
      for (let i = 0; i < state.synapses.length; i++) {
        const s = state.synapses[i];
        if (s.source === focusId) neighbors.add(s.target);
        else if (s.target === focusId) neighbors.add(s.source);
      }
    }

    const agentFocus = state.agentFocus instanceof Map ? state.agentFocus : null;
    const activePorts = new Map();

    // World-space architectural canvas layer
    ctx.save();
    ctx.translate(getOriginX(), getOriginY());
    ctx.scale(cam.zoom, cam.zoom);

    // 3. Dynamic Project Group Frames
    drawProjectFrames();

    // 4. Smooth Bezier Cables, Attention Trail, Signals & Crawl Cables (drawn cleanly behind cards)
    drawCables(focusId, edgePairs, activePorts);
    drawAgentTrail(now);
    drawSignals(edgePairs);
    drawCrawlCables(edgePairs, now);
    drawCardRipples(now);

    // 5. Structured Node Cards (draw inactive first, focused/dragged on top)
    const drawOrder = state.nodes.slice().sort(function (a, b) {
      const pa =
        a === dragNode ? 4 : a.id === state.hoveredId ? 3 : a.id === state.selectedId ? 2 : 0;
      const pb =
        b === dragNode ? 4 : b.id === state.hoveredId ? 3 : b.id === state.selectedId ? 2 : 0;
      return pa - pb;
    });

    for (let i = 0; i < drawOrder.length; i++) {
      const n = drawOrder[i];
      const vis = matchesFilter(n);
      let agentInfo = null;
      if (agentFocus) {
        const af = agentFocus.get(n.id);
        if (af && now - af.ts < 14000) {
          agentInfo = af;
        }
      }
      const isCrawled = crawledIds.has(n.id);
      const isSelected = state.selectedId === n.id;
      const isHovered = state.hoveredId === n.id;
      const isDragged = dragNode === n;
      const isSearchHit = Boolean(state.matchedIds && state.matchedIds.has(n.id));
      const dimmed = Boolean(
        focusId && !neighbors.has(n.id) && !agentInfo && !isCrawled && !isSearchHit
      );

      drawNodeCard(n, {
        vis: vis,
        isSelected: isSelected,
        isHovered: isHovered,
        isDragged: isDragged,
        agentInfo: agentInfo,
        agentHot: Boolean(agentInfo) || isCrawled,
        issueStatus: getIssueStatus(n.id),
        dimmed: dimmed,
      });
    }

    // 6. Port Circles on Connected / Active Card Borders
    drawPorts(activePorts);

    // 7. Numbered Step Badges on Crawled Card Corners
    drawCrawlBadges(now);

    ctx.restore();

    requestAnimationFrame(renderFrame);
  }

  // ── Pure-DOM Monochrome Hover Card (#hoverCard, zoomed-out only) ──────────
  function renderHoverCardContent(hit) {
    const card = document.getElementById("hoverCard");
    if (!card) return;
    const issueStatus = getIssueStatus(hit.id);
    if (
      lastCardNodeId === hit.id &&
      lastCardIssue === issueStatus &&
      lastCardThemeDark === pal.isDark
    ) {
      return;
    }
    lastCardNodeId = hit.id;
    lastCardIssue = issueStatus;
    lastCardThemeDark = pal.isDark;

    const head = document.createElement("div");
    head.style.cssText = "display:flex;align-items:flex-start;justify-content:space-between;gap:8px;";

    const title = document.createElement("div");
    title.className = "ht";
    title.style.color = pal.title;
    title.textContent = hit.title || hit.id;

    const chip = document.createElement("span");
    chip.style.cssText =
      "font-family:" +
      FONT_MONO +
      ";font-size:10px;line-height:1.4;padding:1px 6px;border-radius:4px;border:1px solid " +
      pal.typeBadgeBorder +
      ";background:" +
      pal.typeBadgeBg +
      ";color:" +
      pal.typeBadgeText +
      ";flex-shrink:0;text-transform:uppercase;font-weight:600;";
    chip.textContent = hit.type || "note";

    head.append(title, chip);

    const children = [head];

    if (hit.tldr) {
      const desc = document.createElement("div");
      desc.className = "hd";
      desc.style.cssText = "margin-top:5px;line-height:1.42;color:" + pal.tldr + ";";
      desc.textContent = hit.tldr;
      children.push(desc);
    }

    if (Array.isArray(hit.tags) && hit.tags.length > 0) {
      const tagRow = document.createElement("div");
      tagRow.style.cssText = "display:flex;flex-wrap:wrap;gap:4px;margin-top:6px;";
      const maxTags = Math.min(hit.tags.length, 5);
      for (let i = 0; i < maxTags; i++) {
        const tg = document.createElement("span");
        tg.style.cssText =
          "font-family:" +
          FONT_MONO +
          ";font-size:10px;padding:1px 5px;border-radius:3px;border:1px solid " +
          pal.typeBadgeBorder +
          ";background:" +
          pal.typeBadgeBg +
          ";color:" +
          pal.meta +
          ";";
        tg.textContent = "#" + hit.tags[i];
        tagRow.append(tg);
      }
      children.push(tagRow);
    }

    const foot = document.createElement("div");
    foot.style.cssText =
      "display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px;" +
      "margin-top:7px;padding-top:6px;border-top:1px solid " +
      pal.cardBorder +
      ";";

    const meta = document.createElement("div");
    meta.className = "hm";
    meta.style.cssText = "margin-top:0;color:" + pal.meta + ";";
    const metaParts = [
      hit.id,
      hit.project || "unscoped",
      "~" + (hit.tokenCount != null ? hit.tokenCount : 0) + "t",
      "r" + (hit.rev != null ? hit.rev : 1),
      Math.round((hit.retention != null ? hit.retention : 1) * 100) + "%",
    ];
    meta.textContent = metaParts.join(" · ");
    foot.append(meta);

    if (issueStatus) {
      const severe = isSevereIssue(issueStatus);
      const badge = document.createElement("span");
      badge.style.cssText =
        "font-family:" +
        FONT_MONO +
        ";font-size:10px;font-weight:600;padding:1px 6px;border-radius:4px;border:1px solid " +
        (severe ? pal.errBorder : pal.warnBorder) +
        ";background:" +
        (severe ? pal.errBg : pal.warnBg) +
        ";color:" +
        (severe ? pal.err : pal.warn) +
        ";text-transform:uppercase;";
      badge.textContent = issueShortLabel(issueStatus);
      foot.append(badge);
    }

    children.push(foot);
    card.replaceChildren(...children);
  }

  function showHoverCard(hit, clientX, clientY) {
    if (cam.zoom >= HOVER_CARD_ZOOM_THRESHOLD) {
      hideHoverCard();
      return;
    }
    const card = document.getElementById("hoverCard");
    if (!card) return;
    renderHoverCardContent(hit);
    card.style.display = "block";
    card.classList.add("visible");
    card.setAttribute("aria-hidden", "false");
    const pad = 12;
    const cw = card.offsetWidth || 280;
    const ch = card.offsetHeight || 110;
    let left = clientX + 16;
    let top = clientY + 16;
    if (left + cw + pad > window.innerWidth) {
      left = Math.max(pad, clientX - cw - 16);
    }
    if (top + ch + pad > window.innerHeight) {
      top = Math.max(pad, clientY - ch - 16);
    }
    left = clamp(left, pad, Math.max(pad, window.innerWidth - cw - pad));
    top = clamp(top, pad, Math.max(pad, window.innerHeight - ch - pad));
    card.style.left = Math.round(left) + "px";
    card.style.top = Math.round(top) + "px";
  }

  function hideHoverCard() {
    const card = document.getElementById("hoverCard");
    if (card) {
      card.style.display = "none";
      card.classList.remove("visible");
      card.setAttribute("aria-hidden", "true");
    }
  }

  // ── Pointer Hit-Test, Card Drag, Canvas Pan & Wheel Zoom ──────────────────
  function pickCard(mx, my) {
    const pt = screenToWorld(mx, my);
    const wx = pt.wx;
    const wy = pt.wy;

    // Test front-most cards first (matching draw order)
    let fallbackHit = null;
    for (let i = state.nodes.length - 1; i >= 0; i--) {
      const n = state.nodes[i];
      if (wx >= n.x && wx <= n.x + CARD_W && wy >= n.y && wy <= n.y + CARD_H) {
        if (n.id === state.selectedId || n.id === state.hoveredId) return n;
        if (matchesFilter(n)) return n;
        if (!fallbackHit) fallbackHit = n;
      }
    }
    return fallbackHit;
  }

  function pickGroup(mx, my) {
    if (state.showClusters === false) return null;
    const pt = screenToWorld(mx, my);
    const wx = pt.wx;
    const wy = pt.wy;
    const frames = computeGroupFrames(false, null);
    // Prioritize group header bar hits first, then interior container hits
    for (let i = frames.length - 1; i >= 0; i--) {
      const g = frames[i];
      if (wx >= g.fx && wx <= g.fx + g.fw && wy >= g.fy && wy <= g.fy + GROUP_HEADER_H) {
        return g;
      }
    }
    for (let i = frames.length - 1; i >= 0; i--) {
      const g = frames[i];
      if (wx >= g.fx && wx <= g.fx + g.fw && wy >= g.fy && wy <= g.fy + g.fh) {
        return g;
      }
    }
    return null;
  }

  function setHovered(hit) {
    const nextId = hit ? hit.id : null;
    if (state.hoveredId !== nextId) {
      state.hoveredId = nextId;
      if (onHoverChange) onHoverChange(hit || null);
    }
  }

  let dragMode = null;
  let dragNode = null;
  let dragOffsetX = 0;
  let dragOffsetY = 0;
  let hoveredGroupName = null;
  let dragGroupName = null;
  let dragGroupNodes = null;
  let dragGroupOriginW = null;
  let dragGroupStarts = null;
  let downX = 0;
  let downY = 0;
  let lastX = 0;
  let lastY = 0;
  let moved = false;
  let activePointerId = null;

  canvas.addEventListener("contextmenu", function (e) {
    e.preventDefault();
  });

  canvas.addEventListener("pointerdown", function (e) {
    if (state.viewMode === "table") return;
    userInteracted = true;
    const r = canvas.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const my = e.clientY - r.top;
    const canPickItem = e.button === 0 && !e.shiftKey;
    const hit = canPickItem ? pickCard(mx, my) : null;
    const grpHit = !hit && canPickItem ? pickGroup(mx, my) : null;

    downX = e.clientX;
    downY = e.clientY;
    lastX = e.clientX;
    lastY = e.clientY;
    moved = false;
    activePointerId = e.pointerId;

    if (hit) {
      dragMode = "card";
      dragNode = hit;
      dragGroupName = null;
      dragGroupNodes = null;
      const wpt = screenToWorld(mx, my);
      dragOffsetX = wpt.wx - hit.x;
      dragOffsetY = wpt.wy - hit.y;
      hit.targetX = null;
      hit.targetY = null;
    } else if (grpHit) {
      dragMode = "group";
      dragNode = null;
      dragGroupName = grpHit.name;
      dragGroupNodes = grpHit.nodes.slice();
      dragGroupOriginW = screenToWorld(mx, my);
      dragGroupStarts = dragGroupNodes.map(function (n) {
        n.targetX = null;
        n.targetY = null;
        return { x: n.x, y: n.y };
      });
    } else {
      dragMode = "pan";
      dragNode = null;
      dragGroupName = null;
      dragGroupNodes = null;
      cam.targetPanX = null;
      cam.targetPanY = null;
    }

    canvas.style.cursor = "grabbing";
    hideHoverCard();
    if (typeof canvas.setPointerCapture === "function") {
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {}
    }
  });

  function endDrag(e) {
    if (!dragMode && activePointerId === null) return;
    if (dragMode === "card" && dragNode && moved) {
      resolveCardCollisions(dragNode);
      resolveGroupCollisions(getProjectKey(dragNode));
    } else if (dragMode === "group" && dragGroupName && moved) {
      resolveGroupCollisions(dragGroupName);
    }
    if (activePointerId !== null && typeof canvas.releasePointerCapture === "function") {
      try {
        canvas.releasePointerCapture(activePointerId);
      } catch {}
    }
    activePointerId = null;
    dragMode = null;
    dragNode = null;
    dragGroupName = null;
    dragGroupNodes = null;
    dragGroupOriginW = null;
    dragGroupStarts = null;
    if (e && typeof e.clientX === "number") {
      const r = canvas.getBoundingClientRect();
      const mx = e.clientX - r.left;
      const my = e.clientY - r.top;
      const hit = pickCard(mx, my);
      const grpHit = !hit ? pickGroup(mx, my) : null;
      hoveredGroupName = grpHit ? grpHit.name : null;
      canvas.style.cursor = hit ? "pointer" : "grab";
    } else {
      hoveredGroupName = null;
      canvas.style.cursor = "grab";
    }
  }

  window.addEventListener("pointerup", endDrag);
  window.addEventListener("pointercancel", endDrag);

  window.addEventListener("pointermove", function (e) {
    const r = canvas.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const my = e.clientY - r.top;

    if (dragMode === "card" && dragNode) {
      if (!moved && Math.hypot(e.clientX - downX, e.clientY - downY) > 4) {
        moved = true;
      }
      if (moved) {
        const wpt = screenToWorld(mx, my);
        dragNode.pinned = true;
        dragNode.x = wpt.wx - dragOffsetX;
        dragNode.y = wpt.wy - dragOffsetY;
        resolveCardCollisions(dragNode);
        resolveGroupCollisions(getProjectKey(dragNode));
      }
      return;
    }

    if (dragMode === "group" && dragGroupNodes && dragGroupOriginW && dragGroupStarts) {
      if (!moved && Math.hypot(e.clientX - downX, e.clientY - downY) > 4) {
        moved = true;
      }
      if (moved) {
        const wpt = screenToWorld(mx, my);
        const dx = wpt.wx - dragGroupOriginW.wx;
        const dy = wpt.wy - dragGroupOriginW.wy;
        for (let i = 0; i < dragGroupNodes.length; i++) {
          const n = dragGroupNodes[i];
          n.pinned = true;
          n.targetX = null;
          n.targetY = null;
          n.x = dragGroupStarts[i].x + dx;
          n.y = dragGroupStarts[i].y + dy;
        }
        resolveGroupCollisions(dragGroupName);
      }
      return;
    }

    if (dragMode === "pan") {
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      if (!moved && Math.hypot(e.clientX - downX, e.clientY - downY) > 4) {
        moved = true;
      }
      cam.panX += dx;
      cam.panY += dy;
      lastX = e.clientX;
      lastY = e.clientY;
      return;
    }

    const overCanvas = !e.target || e.target === canvas;
    const inside =
      state.viewMode !== "table" &&
      overCanvas &&
      mx >= 0 &&
      my >= 0 &&
      mx <= W &&
      my <= H;
    const hit = inside ? pickCard(mx, my) : null;
    const grpHit = !hit && inside ? pickGroup(mx, my) : null;
    hoveredGroupName = grpHit ? grpHit.name : null;
    setHovered(hit);
    canvas.style.cursor = hit ? "pointer" : "grab";
    if (hit) {
      showHoverCard(hit, e.clientX, e.clientY);
    } else {
      hideHoverCard();
    }
  });

  canvas.addEventListener("pointerleave", function () {
    if (!dragMode) {
      hoveredGroupName = null;
      setHovered(null);
      hideHoverCard();
    }
  });

  canvas.addEventListener("click", function (e) {
    if (moved) return;
    const r = canvas.getBoundingClientRect();
    const hit = pickCard(e.clientX - r.left, e.clientY - r.top);
    if (hit) {
      hideHoverCard();
      onSelectNode(hit.id);
    }
  });

  canvas.addEventListener("dblclick", function (e) {
    const r = canvas.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const my = e.clientY - r.top;
    const hit = pickCard(mx, my);
    if (hit) {
      flyTo(hit.id);
    } else {
      const grpHit = pickGroup(mx, my);
      if (grpHit) {
        fitGroup(grpHit.name);
      } else {
        fitView();
      }
    }
  });

  canvas.addEventListener(
    "wheel",
    function (e) {
      e.preventDefault();
      userInteracted = true;
      const r = canvas.getBoundingClientRect();
      const mx = e.clientX - r.left;
      const my = e.clientY - r.top;
      const rawDelta = e.deltaMode === 1 ? e.deltaY * 24 : e.deltaY;
      const clamped = clamp(rawDelta, -220, 220);
      const factor = Math.exp(-clamped * 0.0014);
      zoomAroundPoint(factor, mx, my);
      if (cam.targetZoom >= HOVER_CARD_ZOOM_THRESHOLD) {
        hideHoverCard();
      }
    },
    { passive: false }
  );

  // Initialize theme palette and start render loop
  refreshThemePalette();
  requestAnimationFrame(renderFrame);

  return {
    syncPhysics: syncPhysics,
    fireSignal: fireSignal,
    flyTo: flyTo,
    startCrawlAnimation: startCrawlAnimation,
    zoomBy: zoomBy,
    resetCamera: resetCamera,
    resetView: resetCamera,
    reset: resetCamera,
    fitView: fitView,
    fitGroup: fitGroup,
    autoLayout: autoLayout,
    resolveGroupCollisions: resolveGroupCollisions,
    getGroupFrames: function () {
      return computeGroupFrames(false, null);
    },
    worldToScreen: worldToScreen,
    setCameraPreset: setCameraPreset,
    getCameraPreset: getCameraPreset,
    refreshThemePalette: refreshThemePalette,
    resize: resize,
    getNode: getNode,
    hasNode: function (id) {
      return sim.has(id);
    },
  };
}
`;
