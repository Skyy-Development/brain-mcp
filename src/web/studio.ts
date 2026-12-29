/**
 * Self-contained 3D Spatial Knowledge Studio — matte obsidian precision UI.
 * Served directly by start.js / mcp-http at GET / with real-time SSE sync.
 */
export const STUDIO_HTML = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>AI Brain — Spatial Vault</title>
<style>
:root {
  color-scheme: dark;
  --bg: #09090b;
  --surface: #111113;
  --elev: #18181b;
  --line: #27272a;
  --line-strong: #3f3f46;
  --text: #fafafa;
  --text-2: #a1a1aa;
  --text-3: #71717a;
  --accent: #ff5c00;
  --accent-soft: rgba(255, 92, 0, 0.14);
  --ok: #22c55e;
  --mono: ui-monospace, "Cascadia Code", "JetBrains Mono", Menlo, Consolas, monospace;
  --sans: "Inter", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  scrollbar-color: #3f3f46 transparent;
  accent-color: var(--accent);
}
@supports not (scrollbar-color: auto) {
  ::-webkit-scrollbar { width: 6px; height: 6px; }
  ::-webkit-scrollbar-thumb { background: #3f3f46; border-radius: 3px; }
  ::-webkit-scrollbar-track { background: transparent; }
}
* { box-sizing: border-box; }
html, body {
  margin: 0; height: 100%; overflow: hidden;
  background: var(--bg); color: var(--text);
  font-family: var(--sans); font-size: 13px;
  -webkit-font-smoothing: antialiased;
}

/* App Shell */
.app {
  display: grid;
  grid-template-rows: 46px 1fr;
  grid-template-columns: 272px 1fr;
  height: 100vh; width: 100vw;
}
.app.rail-collapsed { grid-template-columns: 0px 1fr; }

/* Top Bar */
.topbar {
  grid-column: 1 / -1;
  display: flex; align-items: center; gap: 12px;
  padding: 0 14px;
  background: var(--surface);
  border-bottom: 1px solid var(--line);
  z-index: 20;
}
.wordmark {
  display: flex; align-items: center; gap: 8px;
  font-weight: 600; font-size: 13px; letter-spacing: -0.01em;
  white-space: nowrap;
}
.live-pip {
  width: 7px; height: 7px; border-radius: 50%;
  background: var(--ok); flex-shrink: 0;
}
.live-pip.off { background: #ef4444; }
.sep { width: 1px; height: 16px; background: var(--line); flex-shrink: 0; }

.stat-strip {
  display: flex; align-items: center; gap: 14px;
  font-family: var(--mono); font-size: 11px; color: var(--text-3);
  white-space: nowrap;
}
.stat-strip b { color: var(--text-2); font-weight: 500; }
.stat-strip b.hi { color: var(--text); }

.search-box {
  margin-left: auto; position: relative; width: min(320px, 34vw);
}
.search-box input {
  width: 100%; height: 30px; padding: 0 30px 0 10px;
  background: var(--bg); color: var(--text);
  border: 1px solid var(--line); border-radius: 6px;
  font-family: var(--sans); font-size: 12px; outline: none;
  transition: border-color .12s;
}
.search-box input::placeholder { color: var(--text-3); }
.search-box input:focus { border-color: var(--line-strong); }
.search-box kbd {
  position: absolute; right: 7px; top: 50%; transform: translateY(-50%);
  font-family: var(--mono); font-size: 10px; color: var(--text-3);
  border: 1px solid var(--line); border-radius: 3px; padding: 0 4px; line-height: 16px;
}

.actions { display: flex; align-items: center; gap: 6px; }
.btn {
  height: 30px; padding: 0 10px; border-radius: 6px;
  border: 1px solid var(--line); background: transparent; color: var(--text-2);
  font-family: var(--sans); font-size: 12px; font-weight: 500;
  cursor: pointer; white-space: nowrap; transition: background .12s, color .12s, border-color .12s;
}
.btn:hover { background: var(--elev); color: var(--text); border-color: var(--line-strong); }
.btn.active { background: var(--elev); color: var(--text); border-color: var(--line-strong); }
.btn.accent {
  background: var(--text); color: var(--bg); border-color: var(--text); font-weight: 600;
}
.btn.accent:hover { background: #e4e4e7; border-color: #e4e4e7; }
.icon-btn { width: 30px; padding: 0; display: grid; place-items: center; font-family: var(--mono); }

/* Left Index Sidebar */
.rail {
  grid-column: 1; grid-row: 2;
  display: flex; flex-direction: column; min-height: 0; overflow: hidden;
  background: var(--surface); border-right: 1px solid var(--line);
}
.rail-tabs {
  display: flex; padding: 8px 10px 0; gap: 2px;
  border-bottom: 1px solid var(--line);
}
.rail-tab {
  padding: 6px 10px 8px; border: 0; background: transparent;
  color: var(--text-3); font-size: 12px; font-weight: 500; cursor: pointer;
  border-bottom: 2px solid transparent; margin-bottom: -1px;
  transition: color .12s;
}
.rail-tab:hover { color: var(--text-2); }
.rail-tab.active { color: var(--text); border-bottom-color: var(--accent); }

.filter-row {
  display: flex; gap: 4px; padding: 8px 10px; overflow-x: auto;
  border-bottom: 1px solid var(--line);
}
.ftag {
  padding: 2px 8px; border-radius: 4px; border: 1px solid var(--line);
  background: transparent; color: var(--text-3);
  font-family: var(--mono); font-size: 11px; cursor: pointer; white-space: nowrap;
}
.ftag:hover { color: var(--text-2); border-color: var(--line-strong); }
.ftag.active { color: var(--text); background: var(--elev); border-color: var(--line-strong); }

.rail-list { flex: 1; overflow-y: auto; padding: 6px; }
.row {
  padding: 7px 8px; border-radius: 6px; cursor: pointer;
  transition: background .1s; margin-bottom: 1px;
}
.row:hover { background: var(--elev); }
.row.selected { background: var(--elev); box-shadow: inset 2px 0 0 var(--accent); }
.row-head {
  display: flex; align-items: center; justify-content: space-between; gap: 6px;
}
.row-title {
  font-size: 12.5px; font-weight: 500; color: var(--text);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.row-kind {
  font-family: var(--mono); font-size: 10px; color: var(--text-3); flex-shrink: 0;
}
.row-sub {
  font-size: 11.5px; color: var(--text-3); margin-top: 2px; line-height: 1.35;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
.row-meta {
  display: flex; gap: 8px; margin-top: 3px;
  font-family: var(--mono); font-size: 10px; color: var(--text-3);
}
.ev-ok { color: var(--ok); } .ev-err { color: #ef4444; } .ev-sig { color: var(--accent); }

/* Center 3D Viewport */
.viewport {
  grid-column: 2; grid-row: 2;
  position: relative; overflow: hidden; background: var(--bg);
}
#stage { position: absolute; inset: 0; width: 100%; height: 100%; display: block; cursor: grab; }
#stage:active { cursor: grabbing; }

.vp-controls {
  position: absolute; left: 14px; bottom: 14px; z-index: 10;
  display: flex; gap: 4px; padding: 4px;
  background: var(--surface); border: 1px solid var(--line); border-radius: 8px;
}
.vp-controls .btn { height: 26px; padding: 0 9px; font-size: 11px; border-color: transparent; }
.vp-controls .btn.active { background: var(--elev); border-color: var(--line); color: var(--text); }

.vp-hint {
  position: absolute; left: 14px; top: 12px; z-index: 10;
  display: flex; align-items: center; gap: 12px;
  font-family: var(--mono); font-size: 10.5px; color: var(--text-3);
  pointer-events: none;
}
.shape-key { display: inline-flex; align-items: center; gap: 4px; }

/* Live Agent Gaze Telemetry Pill */
.agent-banner {
  position: absolute; left: 50%; top: 12px; transform: translateX(-50%);
  z-index: 12; display: flex; align-items: center; gap: 8px;
  max-width: min(560px, 76%); padding: 5px 11px;
  background: var(--surface); border: 1px solid var(--line-strong); border-radius: 6px;
  font-family: var(--mono); font-size: 11px; color: var(--text-2);
  opacity: 0; pointer-events: none; transition: opacity .2s ease;
  box-shadow: 0 8px 24px rgba(0,0,0,0.5);
}
.agent-banner.live { opacity: 1; pointer-events: auto; border-color: rgba(255,92,0,0.55); }
.agent-banner .ab-dot {
  width: 7px; height: 7px; border-radius: 50%; background: var(--accent); flex-shrink: 0;
}
.agent-banner .ab-verb { color: var(--accent); font-weight: 600; flex-shrink: 0; }
.agent-banner .ab-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); }
.agent-banner .ab-ms { color: var(--text-3); flex-shrink: 0; }

/* Hover Tag */
#hoverCard {
  position: fixed; z-index: 30; pointer-events: none; display: none;
  max-width: 280px; padding: 8px 10px;
  background: var(--surface); border: 1px solid var(--line-strong); border-radius: 6px;
  box-shadow: 0 12px 32px rgba(0,0,0,0.65);
}
#hoverCard .ht { font-weight: 600; font-size: 12.5px; color: var(--text); }
#hoverCard .hm { font-family: var(--mono); font-size: 10px; color: var(--text-3); margin-top: 2px; }
#hoverCard .hd { font-size: 11.5px; color: var(--text-2); margin-top: 5px; line-height: 1.4; }

/* Right Editorial Reader Drawer */
.drawer {
  position: absolute; top: 0; right: 0; bottom: 0; width: min(460px, 92%);
  background: var(--surface); border-left: 1px solid var(--line);
  display: flex; flex-direction: column; z-index: 15;
  transform: translateX(0); transition: transform .18s ease, opacity .15s;
}
.drawer.closed { transform: translateX(100%); pointer-events: none; opacity: 0; }
.drawer.wide { width: 100%; border-left: 0; }

.drawer-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 10px 16px; border-bottom: 1px solid var(--line);
}
.drawer-id { font-family: var(--mono); font-size: 11px; color: var(--text-3); }
.drawer-body {
  flex: 1; overflow-y: auto; padding: 20px 22px 36px;
}
.drawer.wide .drawer-body { max-width: 760px; margin: 0 auto; width: 100%; }

.doc-title {
  margin: 0 0 8px; font-size: 20px; font-weight: 650; letter-spacing: -0.025em; line-height: 1.25;
}
.doc-meta {
  display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 14px;
  font-family: var(--mono); font-size: 11px; color: var(--text-3);
}
.doc-meta span { padding: 1px 6px; border-radius: 4px; background: var(--elev); border: 1px solid var(--line); }
.doc-tldr {
  padding: 10px 12px; margin-bottom: 16px;
  border-left: 2px solid var(--accent); background: rgba(255,255,255,0.02);
  color: var(--text-2); font-size: 13px; line-height: 1.5;
}

/* Token Distribution Bar */
.tok-label {
  display: flex; justify-content: space-between; font-family: var(--mono);
  font-size: 10.5px; color: var(--text-3); margin-bottom: 6px;
}
.tok-bar {
  display: flex; height: 6px; gap: 2px; border-radius: 3px; overflow: hidden;
  margin-bottom: 10px; background: var(--elev);
}
.tok-seg { background: #52525b; transition: background .12s; cursor: pointer; }
.tok-seg:hover { background: var(--accent); }
.toc-list { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 18px; }
.toc-pill {
  font-family: var(--mono); font-size: 10.5px; color: var(--text-2);
  padding: 2px 7px; border-radius: 4px; border: 1px solid var(--line);
  background: var(--bg);
}

/* Rendered Markdown Typography */
.md h1, .md h2, .md h3 {
  margin: 18px 0 8px; font-weight: 600; letter-spacing: -0.015em; color: var(--text);
}
.md h2 { font-size: 14.5px; padding-bottom: 5px; border-bottom: 1px solid var(--line); }
.md h3 { font-size: 13px; color: var(--text-2); }
.md p { margin: 0 0 10px; line-height: 1.62; color: #d4d4d8; }
.md ul { margin: 0 0 12px; padding-left: 18px; color: #d4d4d8; line-height: 1.6; }
.md li { margin-bottom: 4px; }
.md code {
  font-family: var(--mono); font-size: 11.5px; padding: 1px 5px;
  background: var(--elev); border: 1px solid var(--line); border-radius: 4px; color: #e4e4e7;
}
.md pre {
  margin: 10px 0 14px; padding: 12px; overflow-x: auto;
  background: var(--bg); border: 1px solid var(--line); border-radius: 6px;
  font-family: var(--mono); font-size: 11.5px; line-height: 1.5; color: #d4d4d8;
}
.md pre code { background: none; border: 0; padding: 0; }
.wikilink {
  display: inline; padding: 1px 5px; border-radius: 4px;
  font-family: var(--mono); font-size: 11.5px;
  color: var(--text); background: var(--accent-soft); border: 1px solid rgba(255,92,0,0.35);
  cursor: pointer;
}
.wikilink:hover { background: rgba(255,92,0,0.28); }

.links-block {
  margin-top: 22px; padding-top: 14px; border-top: 1px solid var(--line);
}
.links-grid { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.link-chip {
  font-family: var(--mono); font-size: 11px; color: var(--text-2);
  padding: 3px 8px; border-radius: 5px; border: 1px solid var(--line);
  background: var(--bg); cursor: pointer;
}
.link-chip:hover { color: var(--text); border-color: var(--accent); }

/* Native Modal Dialogs */
dialog {
  border: 1px solid var(--line-strong); border-radius: 10px; padding: 0;
  background: var(--surface); color: var(--text); width: min(460px, 92vw);
  box-shadow: 0 24px 64px rgba(0,0,0,0.75);
}
dialog:modal { overscroll-behavior: contain; }
dialog::backdrop {
  background: rgba(0, 0, 0, 0.72);
  overflow: hidden; overscroll-behavior: contain;
}
.dlg-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 12px 16px; border-bottom: 1px solid var(--line);
}
.dlg-head h1 { margin: 0; font-size: 14px; font-weight: 600; }
.dlg-body { padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
.dlg-body label { display: flex; flex-direction: column; gap: 4px; font-size: 11.5px; color: var(--text-2); }
.dlg-body input, .dlg-body select, .dlg-body textarea {
  padding: 8px 10px; border-radius: 6px; border: 1px solid var(--line);
  background: var(--bg); color: var(--text); font-family: var(--sans); font-size: 12.5px;
}
.dlg-body textarea { font-family: var(--mono); font-size: 12px; }
.dlg-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 16px; border-top: 1px solid var(--line); }
.err { color: #ef4444; font-family: var(--mono); font-size: 11px; }

@media (max-width: 860px) {
  .stat-strip { display: none; }
  .app { grid-template-columns: 0px 1fr; }
}
</style>
</head>
<body>
<div id="app" class="app">
  <header class="topbar">
    <button id="toggleRail" class="btn icon-btn" type="button" title="Toggle sidebar ([)">☰</button>
    <div class="wordmark">
      <span id="liveDot" class="live-pip"></span>
      <span>AI Brain</span>
    </div>
    <span class="sep"></span>
    <div class="stat-strip">
      <span><b id="sNotes" class="hi">0</b> notes</span>
      <span><b id="sEdges">0</b> links</span>
      <span><b id="sSyn">0</b> synapses</span>
      <span><b id="sCode">0</b> sym</span>
      <span><b id="sRefresh">0</b> refresh</span>
      <span>gen <b id="sGen" class="hi">0</b></span>
      <span><b id="sSaved" class="hi">0%</b> saved</span>
    </div>
    <div class="search-box">
      <input id="searchInput" type="search" placeholder="Search notes, tags, decisions..." aria-label="Search vault">
      <kbd>/</kbd>
    </div>
    <div class="actions">
      <button id="newFactBtn" class="btn" type="button">+ Fact</button>
      <button id="newNoteBtn" class="btn accent" type="button">+ Note</button>
    </div>
  </header>

  <aside class="rail">
    <div class="rail-tabs" role="tablist">
      <button class="rail-tab active" data-tab="notes" type="button">Notes</button>
      <button class="rail-tab" data-tab="facts" type="button">Facts</button>
      <button class="rail-tab" data-tab="swarm" type="button">Swarm</button>
      <button class="rail-tab" data-tab="stream" type="button">Live</button>
    </div>
    <div id="projectRow" class="filter-row"></div>
    <div id="railList" class="rail-list"></div>
  </aside>

  <main class="viewport">
    <canvas id="stage" aria-label="Interactive 3D spatial knowledge graph"></canvas>
    <div class="vp-hint">
      <span class="shape-key">◇ Project</span>
      <span class="shape-key">□ Decision</span>
      <span class="shape-key">○ Concept</span>
      <span class="shape-key">△ Checkpoint</span>
    </div>
    <div id="agentBanner" class="agent-banner" aria-live="polite">
      <span class="ab-dot"></span>
      <span id="abVerb" class="ab-verb">AGENT</span>
      <span id="abText" class="ab-text"></span>
      <span id="abMs" class="ab-ms"></span>
    </div>
    <div class="vp-controls">
      <button id="followBtn" class="btn active" type="button" title="Auto-follow live agent focus">Follow Agent</button>
      <button id="synBtn" class="btn active" type="button" title="Show learned Hebbian synapses">Synapses</button>
      <button id="orbitBtn" class="btn active" type="button">Auto-Orbit</button>
      <button id="gridBtn" class="btn active" type="button">Grid</button>
      <button id="stemsBtn" class="btn active" type="button">Stems</button>
      <button id="crawlBtn" class="btn" type="button" title="Crawl across the brain graph from selected note or search query">Crawl</button>
      <button id="sleepBtn" class="btn" type="button" title="Run sleep consolidation cycle">Sleep Cycle</button>
      <button id="resetBtn" class="btn" type="button">Reset</button>
    </div>
    <section id="drawer" class="drawer closed" aria-label="Note reader">
      <div class="drawer-head">
        <span id="drawerId" class="drawer-id"></span>
        <div style="display:flex;gap:6px">
          <button id="crawlFromNoteBtn" class="btn" type="button" style="height:24px;padding:0 8px;font-size:11px" title="Launch a live 3D graph crawl starting from this note">Crawl</button>
          <button id="reqRefreshBtn" class="btn" type="button" style="height:24px;padding:0 8px;font-size:11px" title="Ask the next connecting/talking agent to refresh this note">Request Refresh</button>
          <button id="wideBtn" class="btn" type="button" style="height:24px;padding:0 8px;font-size:11px">Expand</button>
          <button id="closeDrawer" class="btn icon-btn" type="button" style="height:24px;width:24px">✕</button>
        </div>
      </div>
      <div id="drawerBody" class="drawer-body"></div>
    </section>
  </main>
</div>

<div id="hoverCard"></div>

<dialog id="noteDialog" closedby="any" aria-labelledby="noteDlgTitle">
  <div class="dlg-head">
    <h1 id="noteDlgTitle">New Note</h1>
    <button type="button" class="btn icon-btn" id="cancelNoteX">✕</button>
  </div>
  <form id="noteForm" method="dialog">
    <div class="dlg-body">
      <label>Title <input name="title" required autofocus placeholder="e.g. Postgres Connection Pool Limits"></label>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
        <label>Type
          <select name="type">
            <option value="note">note</option><option value="concept">concept</option>
            <option value="decision">decision</option><option value="project">project</option>
            <option value="checkpoint">checkpoint</option><option value="summary">summary</option>
          </select>
        </label>
        <label>Project <input name="project" placeholder="e.g. ai-brain"></label>
      </div>
      <label>Tags <input name="tags" placeholder="postgres, infra"></label>
      <label>TL;DR (optional) <input name="tldr" maxlength="200" placeholder="1-line summary"></label>
      <label>Body (Markdown + [[wikilinks]]) <textarea name="body" rows="7" required placeholder="## Summary&#10;- Key finding&#10;&#10;Related: [[prj-ai-brain]]"></textarea></label>
      <div id="noteErr" class="err"></div>
    </div>
    <div class="dlg-foot">
      <button type="button" class="btn" id="cancelNoteBtn">Cancel</button>
      <button type="submit" class="btn accent">Save Note</button>
    </div>
  </form>
</dialog>

<dialog id="factDialog" closedby="any" aria-labelledby="factDlgTitle">
  <div class="dlg-head">
    <h1 id="factDlgTitle">New Atomic Fact</h1>
    <button type="button" class="btn icon-btn" id="cancelFactX">✕</button>
  </div>
  <form id="factForm" method="dialog">
    <div class="dlg-body">
      <label>Entity <input name="entity" required autofocus placeholder="e.g. database, api, auth"></label>
      <label>Project (optional) <input name="project" placeholder="e.g. ai-brain"></label>
      <label>Fact <textarea name="fact" rows="3" required placeholder="e.g. Production SQLite runs WAL mode with 5000ms busy_timeout"></textarea></label>
      <div id="factErr" class="err"></div>
    </div>
    <div class="dlg-foot">
      <button type="button" class="btn" id="cancelFactBtn">Cancel</button>
      <button type="submit" class="btn accent">Save Fact</button>
    </div>
  </form>
</dialog>

<dialog id="authDialog" aria-labelledby="authDlgTitle">
  <div class="dlg-head"><h1 id="authDlgTitle">Authenticate Vault</h1></div>
  <form id="authForm" method="dialog">
    <div class="dlg-body">
      <label>API Key (VAULT_API_KEY)
        <input name="token" type="password" required autofocus placeholder="Bearer token">
      </label>
      <div id="authErr" class="err"></div>
    </div>
    <div class="dlg-foot"><button type="submit" class="btn accent">Unlock</button></div>
  </form>
</dialog>

<script>
(() => {
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const FLOOR_Y = 170;

  // 3D wireframe unit primitives
  const OCTA_V = [[0,-1,0],[1,0,0],[0,0,1],[-1,0,0],[0,0,-1],[0,1,0]];
  const OCTA_E = [[0,1],[0,2],[0,3],[0,4],[5,1],[5,2],[5,3],[5,4],[1,2],[2,3],[3,4],[4,1]];
  const CUBE_V = [[-1,-1,-1],[1,-1,-1],[1,1,-1],[-1,1,-1],[-1,-1,1],[1,-1,1],[1,1,1],[-1,1,1]];
  const CUBE_E = [[0,1],[1,2],[2,3],[3,0],[4,5],[5,6],[6,7],[7,4],[0,4],[1,5],[2,6],[3,7]];
  const TETRA_V = [[0,-1.15,0],[1,0.7,0.6],[-1,0.7,0.6],[0,0.7,-1.1]];
  const TETRA_E = [[0,1],[0,2],[0,3],[1,2],[2,3],[3,1]];

  const state = {
    token: sessionStorage.getItem("vault_token") || "",
    nodes: [],
    edges: [],
    synapses: [],
    facts: [],
    activity: [],
    stats: null,
    evolution: null,
    codeStats: null,
    verification: null,
    collab: null,
    workbench: null,
    media: [],
    refreshRequests: [],
    tab: "notes",
    project: "",
    matchedIds: null,
    selectedId: null,
    hoveredId: null,
    autoOrbit: !reducedMotion,
    followAgent: true,
    showSynapses: true,
    showGrid: true,
    showStems: true,
    agentFocus: new Map(), // noteId -> { verb, ts }
    agentTrail: [],        // ordered recent noteIds visited by agent
    crawlers: new Map(),   // agentId -> animated multi-hop crawl playback state
    bannerTimer: null,
    rotY: 0.52,
    rotX: 0.34,
    panX: 0,
    panY: 0,
    centerShift: 0,
    targetRotY: null,
    targetRotX: null,
    velY: 0,
    velX: 0,
    zoom: 1.0,
    targetZoom: 1.0,
    spin: 0,
    dragMode: null,
    lastX: 0,
    lastY: 0,
    sparks: [],
    rings: [],
  };

  // Light-dismiss fallback when <dialog closedby> is unsupported
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const outside = (e, d) => {
      const r = d.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const d of document.querySelectorAll('dialog[closedby="any"]')) {
      let downOut = false;
      d.addEventListener("pointerdown", (e) => { downOut = outside(e, d); });
      d.addEventListener("pointerup", (e) => { if (downOut && outside(e, d)) d.close(); });
    }
  }

  function authHeaders(extra = {}) {
    return state.token ? { ...extra, Authorization: "Bearer " + state.token } : extra;
  }

  async function apiFetch(path, opts = {}) {
    const res = await fetch(path, { ...opts, headers: authHeaders(opts.headers || {}) });
    if (res.status === 401) {
      const dlg = document.getElementById("authDialog");
      if (!dlg.open) dlg.showModal();
      throw new Error("Unauthorized");
    }
    return res;
  }

  // ── 3D Viewport & Force Layout ─────────────────────────────────────────────
  const canvas = document.getElementById("stage");
  const vp = canvas.parentElement;
  const ctx = canvas.getContext("2d");
  let W = 0, H = 0, dpr = 1;

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    const r = vp.getBoundingClientRect();
    W = Math.max(1, r.width);
    H = Math.max(1, r.height);
    canvas.width = Math.floor(W * dpr);
    canvas.height = Math.floor(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  new ResizeObserver(resize).observe(vp);
  resize();

  const sim = new Map();

  function syncPhysics(rawNodes, rawEdges, rawSynapses) {
    const valid = new Set(rawNodes.map((n) => n.id));
    for (const id of sim.keys()) if (!valid.has(id)) sim.delete(id);

    rawNodes.forEach((n, idx) => {
      const cur = sim.get(n.id);
      if (cur) {
        Object.assign(cur, n);
      } else {
        const angle = (idx / Math.max(1, rawNodes.length)) * Math.PI * 2 * 1.618;
        const rad = n.type === "project" ? 40 : n.memoryTier === "dormant" ? 270 : 150 + (idx % 4) * 52;
        const elev = n.memoryTier === "long_term" ? -68 : n.memoryTier === "dormant" ? 90 : ((idx % 5) - 2) * 34;
        sim.set(n.id, {
          ...n,
          x: Math.cos(angle) * rad,
          y: elev,
          z: Math.sin(angle) * rad,
          vx: 0, vy: 0, vz: 0,
          pulse: 0,
          sx: 0, sy: 0, scale: 1, depth: 0,
        });
      }
    });

    state.nodes = Array.from(sim.values());
    state.edges = rawEdges.filter((e) => sim.has(e.source) && sim.has(e.target));
    state.synapses = (rawSynapses || []).filter((s) => sim.has(s.source) && sim.has(s.target));
  }

  function stepPhysics() {
    const nodes = state.nodes;
    const len = nodes.length;
    if (!len) return;

    for (let i = 0; i < len; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < len; j++) {
        const b = nodes[j];
        const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
        const d2 = dx * dx + dy * dy + dz * dz + 80;
        const f = 6800 / d2;
        const d = Math.sqrt(d2);
        const fx = (dx / d) * f, fy = (dy / d) * f, fz = (dz / d) * f;
        a.vx += fx; a.vy += fy; a.vz += fz;
        b.vx -= fx; b.vy -= fy; b.vz -= fz;
      }
    }

    for (const e of state.edges) {
      const a = sim.get(e.source), b = sim.get(e.target);
      if (!a || !b) continue;
      const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      const pull = (d - 185) * 0.0065;
      const fx = (dx / d) * pull, fy = (dy / d) * pull, fz = (dz / d) * pull;
      a.vx += fx; a.vy += fy; a.vz += fz;
      b.vx -= fx; b.vy -= fy; b.vz -= fz;
    }

    // Learned Hebbian synaptic attraction (neurons wired by co-use pull closer organically!)
    for (const s of state.synapses) {
      const a = sim.get(s.source), b = sim.get(s.target);
      if (!a || !b) continue;
      const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      const pull = (d - 140) * Math.min(0.012, 0.0025 * s.weight);
      const fx = (dx / d) * pull, fy = (dy / d) * pull, fz = (dz / d) * pull;
      a.vx += fx; a.vy += fy; a.vz += fz;
      b.vx -= fx; b.vy -= fy; b.vz -= fz;
    }

    // Cortical tier elevation & radial organization (long_term rises to core, dormant settles outward)
    for (const n of nodes) {
      const g = n.type === "project" ? 0.011 : n.memoryTier === "long_term" ? 0.007 : 0.004;
      const targetY =
        n.type === "project"
          ? -65
          : n.memoryTier === "long_term"
            ? -45
            : n.memoryTier === "dormant"
              ? 85
              : 5;
      n.vx = (n.vx - n.x * g) * 0.85;
      n.vy = (n.vy - (n.y - targetY) * 0.012) * 0.85;
      n.vz = (n.vz - n.z * g) * 0.85;
      n.x += n.vx;
      n.y = Math.max(-180, Math.min(FLOOR_Y - 26, n.y + n.vy));
      n.z += n.vz;
      if (n.pulse > 0.01) n.pulse *= 0.955;
    }
  }

  function project(x, y, z) {
    const cy = Math.cos(state.rotY), sy = Math.sin(state.rotY);
    const cx = Math.cos(state.rotX), sx = Math.sin(state.rotX);
    const x1 = x * cy - z * sy;
    const z1 = x * sy + z * cy;
    const y2 = y * cx - z1 * sx;
    const z2 = y * sx + z1 * cx;
    const fov = 720 * state.zoom;
    const camZ = 700;
    const denom = Math.max(95, camZ + z2);
    const scale = fov / denom;
    return {
      sx: W * 0.5 - state.centerShift + state.panX + x1 * scale,
      sy: H * 0.48 + state.panY + y2 * scale,
      scale,
      depth: z2,
    };
  }

  function drawWireframe(cx, cy, cz, verts, edges, radius, spinAngle, stroke, fill, lineW) {
    const cs = Math.cos(spinAngle), ss = Math.sin(spinAngle);
    const pts = verts.map(([vx, vy, vz]) => {
      const rx = vx * cs - vz * ss;
      const rz = vx * ss + vz * cs;
      return project(cx + rx * radius, cy + vy * radius, cz + rz * radius);
    });
    if (fill) {
      const center = project(cx, cy, cz);
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.arc(center.sx, center.sy, Math.max(2, radius * 0.48 * center.scale), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineW;
    ctx.beginPath();
    for (const [i, j] of edges) {
      ctx.moveTo(pts[i].sx, pts[i].sy);
      ctx.lineTo(pts[j].sx, pts[j].sy);
    }
    ctx.stroke();
  }

  function fireSignal(id) {
    const n = sim.get(id);
    if (!n) return;
    n.pulse = 1.0;
    state.rings.push({ id, r: 10, a: 0.9 });
    for (const e of state.edges) {
      if (e.source === id || e.target === id) {
        state.sparks.push({
          a: e.source === id ? e.source : e.target,
          b: e.source === id ? e.target : e.source,
          t: 0,
          speed: 0.028,
        });
      }
    }
  }

  function flyTo(id) {
    const n = sim.get(id);
    if (!n) return;
    state.autoOrbit = false;
    document.getElementById("orbitBtn").classList.remove("active");
    state.targetRotY = Math.atan2(n.x, n.z);
    const h = Math.sqrt(n.x * n.x + n.z * n.z) || 1;
    state.targetRotX = Math.max(-0.9, Math.min(0.9, -Math.atan2(n.y, h) * 0.5 + 0.2));
    state.targetZoom = 1.15;
    fireSignal(id);
  }

  function matchesFilter(n) {
    if (state.project && n.project !== state.project) return false;
    if (state.matchedIds && !state.matchedIds.has(n.id)) return false;
    return true;
  }

  function drawFloorGrid() {
    const half = 420, step = 70;
    ctx.lineWidth = 1;
    for (let v = -half; v <= half; v += step) {
      const alpha = v === 0 ? 0.24 : 0.11;
      ctx.strokeStyle = "rgba(113, 113, 122, " + alpha + ")";
      const a1 = project(v, FLOOR_Y, -half);
      const a2 = project(v, FLOOR_Y, half);
      ctx.beginPath(); ctx.moveTo(a1.sx, a1.sy); ctx.lineTo(a2.sx, a2.sy); ctx.stroke();

      const b1 = project(-half, FLOOR_Y, v);
      const b2 = project(half, FLOOR_Y, v);
      ctx.beginPath(); ctx.moveTo(b1.sx, b1.sy); ctx.lineTo(b2.sx, b2.sy); ctx.stroke();
    }
  }

  function renderFrame() {
    stepPhysics();
    if (!reducedMotion) state.spin += 0.008;

    if (state.targetRotY !== null) {
      state.rotY += (state.targetRotY - state.rotY) * 0.09;
      state.rotX += (state.targetRotX - state.rotX) * 0.09;
      if (Math.abs(state.targetRotY - state.rotY) < 0.008) {
        state.targetRotY = null; state.targetRotX = null;
      }
    } else if (!state.dragMode) {
      if (state.autoOrbit) state.rotY += 0.0018;
      state.rotY += state.velY;
      state.rotX = Math.max(-1.1, Math.min(1.15, state.rotX + state.velX));
      state.velY *= 0.91;
      state.velX *= 0.91;
    }
    state.zoom += (state.targetZoom - state.zoom) * 0.12;
    const dr = document.getElementById("drawer");
    const wantShift = dr && !dr.classList.contains("closed") && !dr.classList.contains("wide") ? dr.offsetWidth * 0.5 : 0;
    state.centerShift += (wantShift - state.centerShift) * 0.14;

    ctx.clearRect(0, 0, W, H);

    // 1. Grounded 3D coordinate floor grid
    if (state.showGrid) drawFloorGrid();

    // Project all nodes
    for (const n of state.nodes) {
      const p = project(n.x, n.y, n.z);
      n.sx = p.sx; n.sy = p.sy; n.scale = p.scale; n.depth = p.depth;
    }

    const focusId = state.hoveredId || state.selectedId;
    const neighbors = new Set();
    if (focusId) {
      neighbors.add(focusId);
      for (const e of state.edges) {
        if (e.source === focusId) neighbors.add(e.target);
        if (e.target === focusId) neighbors.add(e.source);
      }
    }

    // 2. Vertical 3D projection stems down to floor plane (instant spatial depth cue)
    if (state.showStems && state.showGrid) {
      for (const n of state.nodes) {
        const vis = matchesFilter(n);
        const hi = n.id === focusId;
        const fp = project(n.x, FLOOR_Y, n.z);
        ctx.strokeStyle = hi
          ? "rgba(255, 92, 0, 0.45)"
          : vis ? "rgba(113, 113, 122, 0.16)" : "rgba(63, 63, 70, 0.06)";
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(n.sx, n.sy);
        ctx.lineTo(fp.sx, fp.sy);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.fillStyle = hi ? "#ff5c00" : vis ? "rgba(161, 161, 170, 0.3)" : "rgba(63, 63, 70, 0.1)";
        ctx.beginPath();
        ctx.arc(fp.sx, fp.sy, hi ? 2.4 : 1.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 3. Hairline architectural edges
    for (const e of state.edges) {
      const a = sim.get(e.source), b = sim.get(e.target);
      if (!a || !b) continue;
      const hi = focusId && (e.source === focusId || e.target === focusId);
      const vis = matchesFilter(a) && matchesFilter(b);
      ctx.strokeStyle = hi
        ? "rgba(255, 92, 0, 0.85)"
        : e.relation === "supersedes"
          ? "rgba(161, 161, 170, 0.18)"
          : vis ? "rgba(161, 161, 170, 0.25)" : "rgba(63, 63, 70, 0.08)";
      ctx.lineWidth = hi ? 1.5 : 1;
      if (e.relation === "supersedes") ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(a.sx, a.sy);
      ctx.lineTo(b.sx, b.sy);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // 3a. Learned Hebbian Synapses (organic pathways that thicken with co-activation!)
    if (state.showSynapses) {
      for (const s of state.synapses) {
        const a = sim.get(s.source), b = sim.get(s.target);
        if (!a || !b) continue;
        const hi = focusId && (s.source === focusId || s.target === focusId);
        const vis = matchesFilter(a) && matchesFilter(b);
        const alpha = hi ? 0.9 : vis ? Math.min(0.68, 0.2 + s.weight * 0.18) : 0.06;
        ctx.strokeStyle = "rgba(245, 158, 11, " + alpha + ")";
        ctx.lineWidth = Math.min(2.6, 0.8 + s.weight * 0.55);
        ctx.setLineDash(s.promoted ? [] : [3, 4]);
        ctx.beginPath();
        ctx.moveTo(a.sx, a.sy);
        ctx.lineTo(b.sx, b.sy);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    // 3b. Live Agent Attention Trail (connects sequential notes the agent hops across!)
    const nowMs = Date.now();
    for (const [id, info] of state.agentFocus.entries()) {
      if (nowMs - info.ts > 14000) state.agentFocus.delete(id);
    }
    if (state.agentTrail.length >= 2) {
      ctx.strokeStyle = "rgba(255, 92, 0, 0.55)";
      ctx.lineWidth = 1.6;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      let started = false;
      for (const tid of state.agentTrail) {
        const tn = sim.get(tid);
        if (!tn || !state.agentFocus.has(tid)) continue;
        if (!started) { ctx.moveTo(tn.sx, tn.sy); started = true; }
        else ctx.lineTo(tn.sx, tn.sy);
      }
      if (started) ctx.stroke();
      ctx.setLineDash([]);
    }

    // 4. Signal sparks fired on live activity
    for (let i = state.sparks.length - 1; i >= 0; i--) {
      const sp = state.sparks[i];
      const a = sim.get(sp.a), b = sim.get(sp.b);
      if (!a || !b) { state.sparks.splice(i, 1); continue; }
      sp.t += sp.speed;
      if (sp.t >= 1) { state.sparks.splice(i, 1); continue; }
      const x = a.sx + (b.sx - a.sx) * sp.t;
      const y = a.sy + (b.sy - a.sy) * sp.t;
      ctx.fillStyle = "#ff5c00";
      ctx.beginPath();
      ctx.arc(x, y, 2.6, 0, Math.PI * 2);
      ctx.fill();
    }

    // 5. Depth-sorted true 3D geometric nodes
    const sorted = [...state.nodes].sort((a, b) => b.depth - a.depth);
    const placedLabels = [];

    for (const n of sorted) {
      const vis = matchesFilter(n);
      const isActive = n.id === state.selectedId || n.id === state.hoveredId;
      const inNbr = !focusId || neighbors.has(n.id);
      const depthFade = Math.max(0.35, Math.min(1, 0.95 - n.depth / 900));
      const alpha = !vis ? 0.14 : (inNbr ? depthFade : depthFade * 0.35);

      const agentInfo = state.agentFocus.get(n.id);
      const agentHot = Boolean(agentInfo);
      const accent = isActive || agentHot || n.pulse > 0.2 || (state.matchedIds && state.matchedIds.has(n.id));
      const stroke = accent ? "#ff5c00" : n.type === "project" ? "#fafafa" : n.type === "decision" ? "#e4e4e7" : "#a1a1aa";
      const fill = accent ? "#ff5c00" : n.type === "project" ? "#fafafa" : "#27272a";

      ctx.globalAlpha = alpha;
      const size = (n.type === "project" ? 17 : 10 + Math.min(5, n.degree * 0.9)) * (isActive ? 1.18 : 1);

      if (n.type === "project") {
        drawWireframe(n.x, n.y, n.z, OCTA_V, OCTA_E, size, state.spin, stroke, accent ? "#ff5c00" : "rgba(250,250,250,0.9)", isActive ? 1.6 : 1.2);
      } else if (n.type === "decision") {
        drawWireframe(n.x, n.y, n.z, CUBE_V, CUBE_E, size * 0.72, -state.spin * 0.7, stroke, accent ? "#ff5c00" : "#18181b", isActive ? 1.5 : 1.1);
      } else if (n.type === "checkpoint") {
        drawWireframe(n.x, n.y, n.z, TETRA_V, TETRA_E, size * 0.85, state.spin * 0.9, stroke, accent ? "#ff5c00" : "#18181b", isActive ? 1.5 : 1.1);
      } else {
        const r = Math.max(3.5, size * 0.56 * n.scale);
        ctx.fillStyle = fill;
        ctx.beginPath(); ctx.arc(n.sx, n.sy, r, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = stroke;
        ctx.lineWidth = isActive ? 1.6 : 1.15;
        ctx.stroke();
        if (n.type === "summary") {
          ctx.beginPath(); ctx.arc(n.sx, n.sy, r + 3.5, 0, Math.PI * 2); ctx.stroke();
        }
      }

      // Crisp CAD targeting brackets around live agent-focused node(s)
      if (agentInfo) {
        const br = Math.max(15, size * n.scale + 9);
        const corner = 5;
        ctx.strokeStyle = "#ff5c00";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        // Top-left, top-right, bottom-left, bottom-right brackets
        ctx.moveTo(n.sx - br, n.sy - br + corner); ctx.lineTo(n.sx - br, n.sy - br); ctx.lineTo(n.sx - br + corner, n.sy - br);
        ctx.moveTo(n.sx + br - corner, n.sy - br); ctx.lineTo(n.sx + br, n.sy - br); ctx.lineTo(n.sx + br, n.sy - br + corner);
        ctx.moveTo(n.sx - br, n.sy + br - corner); ctx.lineTo(n.sx - br, n.sy + br); ctx.lineTo(n.sx - br + corner, n.sy + br);
        ctx.moveTo(n.sx + br - corner, n.sy + br); ctx.lineTo(n.sx + br, n.sy + br); ctx.lineTo(n.sx + br, n.sy + br - corner);
        ctx.stroke();

        ctx.font = "600 9.5px ui-monospace, Consolas, monospace";
        ctx.fillStyle = "#ff5c00";
        ctx.textAlign = "center";
        ctx.fillText(agentInfo.verb, n.sx, n.sy - br - 5);
      }

      // Collision-free typographic labels (never overlap!)
      const wantsLabel = vis && (isActive || agentHot || n.type === "project" || n.scale > 0.92 || (state.matchedIds && state.matchedIds.has(n.id)));
      if (wantsLabel) {
        const text = n.title.length > 26 ? n.title.slice(0, 25) + "…" : n.title;
        ctx.font = (isActive ? "600 11.5px " : "500 10.5px ") + "ui-monospace, Consolas, monospace";
        const tw = ctx.measureText(text).width + 8;
        const lx = n.sx - tw / 2;
        const ly = n.sy + Math.max(12, size * n.scale) + 12;
        const collides = !isActive && placedLabels.some((b) =>
          lx < b.x + b.w && lx + tw > b.x && ly - 12 < b.y + 4 && ly + 4 > b.y - 12
        );
        if (!collides) {
          placedLabels.push({ x: lx, y: ly, w: tw });
          ctx.fillStyle = "rgba(9, 9, 11, 0.78)";
          ctx.fillRect(lx, ly - 11, tw, 15);
          ctx.fillStyle = isActive ? "#fafafa" : "#a1a1aa";
          ctx.textAlign = "center";
          ctx.fillText(text, n.sx, ly);
        }
      }
      ctx.globalAlpha = 1;
    }

    // 6. Crisp expanding signal rings on live SSE events
    for (let i = state.rings.length - 1; i >= 0; i--) {
      const rg = state.rings[i];
      const n = sim.get(rg.id);
      if (!n || rg.a < 0.04) { state.rings.splice(i, 1); continue; }
      rg.r += 1.6;
      rg.a *= 0.93;
      ctx.strokeStyle = "#ff5c00";
      ctx.globalAlpha = rg.a;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.arc(n.sx, n.sy, rg.r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // 7. Live Multi-Hop 3D Agent Crawlers (animated hop-by-hop traversal, ribbons, step badges & frontier)
    const crawlNow = Date.now();
    for (const [agentKey, cr] of state.crawlers.entries()) {
      const totalSteps = cr.steps.length;
      if (totalSteps === 0) { state.crawlers.delete(agentKey); continue; }
      const msPerHop = reducedMotion ? 1 : cr.msPerHop;
      const totalTravelMs = Math.max(1, totalSteps * msPerHop);
      const elapsed = crawlNow - cr.startMs;
      const fadeStart = totalTravelMs + cr.holdMs;
      if (elapsed > fadeStart + 2500) {
        state.crawlers.delete(agentKey);
        continue;
      }
      const crawlAlpha = elapsed <= fadeStart ? 1 : Math.max(0, 1 - (elapsed - fadeStart) / 2500);
      const exactPos = Math.min(totalSteps, elapsed / msPerHop);
      const activeIdx = Math.min(totalSteps - 1, Math.floor(exactPos));
      const hopT = exactPos >= totalSteps ? 1 : exactPos - activeIdx;

      // Trigger signal pulse + gentle camera follow each time the probe reaches a new node
      if (activeIdx > cr.lastReachedIdx) {
        for (let k = cr.lastReachedIdx + 1; k <= activeIdx; k++) {
          const reached = cr.steps[k];
          if (reached && sim.has(reached.to)) {
            fireSignal(reached.to);
            state.agentFocus.set(reached.to, { verb: "CRAWL #" + (k + 1), ts: crawlNow });
          }
        }
        cr.lastReachedIdx = activeIdx;
        const headStep = cr.steps[activeIdx];
        if (headStep && state.followAgent && sim.has(headStep.to)) {
          flyTo(headStep.to);
        }
      }

      ctx.save();
      ctx.globalAlpha = crawlAlpha;

      // 7a. Traversed edge ribbons (completed hops)
      for (let i = 0; i <= activeIdx; i++) {
        const stp = cr.steps[i];
        if (!stp || !stp.from) continue;
        const a = sim.get(stp.from), b = sim.get(stp.to);
        if (!a || !b) continue;
        const segT = i === activeIdx ? hopT : 1;
        const tx = a.x + (b.x - a.x) * segT;
        const ty = a.y + (b.y - a.y) * segT;
        const tz = a.z + (b.z - a.z) * segT;
        const tp = project(tx, ty, tz);

        // Soft orange halo + sharp surgical core line
        ctx.strokeStyle = "rgba(255, 92, 0, 0.24)";
        ctx.lineWidth = 5.5;
        ctx.beginPath(); ctx.moveTo(a.sx, a.sy); ctx.lineTo(tp.sx, tp.sy); ctx.stroke();

        ctx.strokeStyle = stp.via === "synapse" ? "#f59e0b" : "#ff5c00";
        ctx.lineWidth = 2.1;
        ctx.beginPath(); ctx.moveTo(a.sx, a.sy); ctx.lineTo(tp.sx, tp.sy); ctx.stroke();

        // Directional arrowhead chevron on completed edges
        if (segT >= 0.65) {
          const ang = Math.atan2(b.sy - a.sy, b.sx - a.sx);
          const mx = a.sx + (b.sx - a.sx) * 0.56;
          const my = a.sy + (b.sy - a.sy) * 0.56;
          const len = 6.5;
          ctx.beginPath();
          ctx.moveTo(mx - Math.cos(ang - 0.55) * len, my - Math.sin(ang - 0.55) * len);
          ctx.lineTo(mx, my);
          ctx.lineTo(mx - Math.cos(ang + 0.55) * len, my - Math.sin(ang + 0.55) * len);
          ctx.stroke();
        }
      }

      // 7b. Frontier preview rays once crawl finishes or reaches tail
      if (exactPos >= totalSteps * 0.8 && cr.frontier.length > 0) {
        const lastVisited = sim.get(cr.steps[activeIdx].to);
        if (lastVisited) {
          ctx.strokeStyle = "rgba(255, 92, 0, 0.32)";
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 4]);
          for (const fid of cr.frontier) {
            const fn = sim.get(fid);
            if (!fn) continue;
            ctx.beginPath(); ctx.moveTo(lastVisited.sx, lastVisited.sy); ctx.lineTo(fn.sx, fn.sy); ctx.stroke();
            ctx.beginPath(); ctx.arc(fn.sx, fn.sy, 7, 0, Math.PI * 2); ctx.stroke();
          }
          ctx.setLineDash([]);
        }
      }

      // 7c. Ordered step badges (#1, #2, #3...) on visited nodes
      for (let i = 0; i <= activeIdx; i++) {
        const stp = cr.steps[i];
        const node = stp ? sim.get(stp.to) : null;
        if (!node) continue;
        const bx = node.sx + 13;
        const by = node.sy - 13;
        const badge = String(i + 1);
        ctx.fillStyle = "#09090b";
        ctx.strokeStyle = "#ff5c00";
        ctx.lineWidth = 1.25;
        ctx.beginPath(); ctx.arc(bx, by, 8.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.fillStyle = "#fafafa";
        ctx.font = "600 9px ui-monospace, Consolas, monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(badge, bx, by + 0.5);
      }
      ctx.textBaseline = "alphabetic";

      // 7d. Moving 3D crawler probe head + vertical floor tether + telemetry label
      const cur = cr.steps[activeIdx];
      const toN = cur ? sim.get(cur.to) : null;
      const fromN = cur && cur.from ? sim.get(cur.from) : toN;
      if (fromN && toN) {
        const px = fromN.x + (toN.x - fromN.x) * hopT;
        const py = fromN.y + (toN.y - fromN.y) * hopT;
        const pz = fromN.z + (toN.z - fromN.z) * hopT;
        const pp = project(px, py, pz);

        if (state.showGrid) {
          const fp = project(px, FLOOR_Y, pz);
          ctx.strokeStyle = "rgba(255, 92, 0, 0.35)";
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 2]);
          ctx.beginPath(); ctx.moveTo(pp.sx, pp.sy); ctx.lineTo(fp.sx, fp.sy); ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = "#ff5c00";
          ctx.beginPath(); ctx.arc(fp.sx, fp.sy, 2.5, 0, Math.PI * 2); ctx.fill();
        }

        // Crisp rotating diamond probe
        const pr = 9;
        const rot = state.spin * 3;
        ctx.save();
        ctx.translate(pp.sx, pp.sy);
        ctx.rotate(rot);
        ctx.fillStyle = "rgba(255, 92, 0, 0.25)";
        ctx.strokeStyle = "#ff5c00";
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.moveTo(0, -pr); ctx.lineTo(pr, 0); ctx.lineTo(0, pr); ctx.lineTo(-pr, 0);
        ctx.closePath();
        ctx.fill(); ctx.stroke();
        ctx.restore();

        ctx.fillStyle = "#fafafa";
        ctx.beginPath(); ctx.arc(pp.sx, pp.sy, 2.8, 0, Math.PI * 2); ctx.fill();

        const tag = cr.agentId + " · " + (activeIdx + 1) + "/" + totalSteps + (cur.via && cur.via !== "seed" ? " · " + cur.via : "");
        ctx.font = "600 10px ui-monospace, Consolas, monospace";
        const tw = ctx.measureText(tag).width + 12;
        ctx.fillStyle = "rgba(9, 9, 11, 0.92)";
        ctx.strokeStyle = "rgba(255, 92, 0, 0.7)";
        ctx.lineWidth = 1;
        ctx.fillRect(pp.sx - tw / 2, pp.sy - 29, tw, 16);
        ctx.strokeRect(pp.sx - tw / 2, pp.sy - 29, tw, 16);
        ctx.fillStyle = "#ff5c00";
        ctx.textAlign = "center";
        ctx.fillText(tag, pp.sx, pp.sy - 17.5);
      }

      ctx.restore();
    }

    requestAnimationFrame(renderFrame);
  }
  requestAnimationFrame(renderFrame);

  // ── Pointer Orbit / Pan / Zoom / Hit-Test ──────────────────────────────────
  function pickNode(mx, my) {
    let best = null, bestD = Infinity;
    for (const n of state.nodes) {
      const d = Math.hypot(n.sx - mx, n.sy - my);
      const hitR = Math.max(14, (n.type === "project" ? 20 : 14) * n.scale);
      if (d <= hitR && d < bestD) { best = n; bestD = d; }
    }
    return best;
  }

  let moved = false;
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  canvas.addEventListener("pointerdown", (e) => {
    state.dragMode = e.button === 2 || e.shiftKey ? "pan" : "orbit";
    moved = false;
    state.targetRotY = null;
    state.lastX = e.clientX;
    state.lastY = e.clientY;
  });
  window.addEventListener("pointerup", () => { state.dragMode = null; });
  window.addEventListener("pointermove", (e) => {
    const r = canvas.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;

    if (state.dragMode) {
      const dx = e.clientX - state.lastX, dy = e.clientY - state.lastY;
      if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
      if (state.dragMode === "pan") {
        state.panX += dx; state.panY += dy;
      } else {
        state.velY = dx * 0.0052;
        state.velX = dy * 0.0052;
        state.rotY += state.velY;
        state.rotX = Math.max(-1.1, Math.min(1.15, state.rotX + state.velX));
      }
      state.lastX = e.clientX; state.lastY = e.clientY;
      return;
    }

    const hit = mx >= 0 && my >= 0 && mx <= W && my <= H ? pickNode(mx, my) : null;
    state.hoveredId = hit ? hit.id : null;
    canvas.style.cursor = hit ? "pointer" : "grab";
    const card = document.getElementById("hoverCard");
    if (hit) {
      card.replaceChildren();
      const t = document.createElement("div"); t.className = "ht"; t.textContent = hit.title;
      const m = document.createElement("div"); m.className = "hm";
      m.textContent = hit.id + " · " + hit.type + " · " + (hit.memoryTier || "working") + " (" + Math.round((hit.retention ?? 1) * 100) + "%) · ~" + hit.tokenCount + "t";
      const d = document.createElement("div"); d.className = "hd"; d.textContent = hit.tldr;
      card.append(t, m, d);
      card.style.display = "block";
      card.style.left = Math.min(window.innerWidth - 295, e.clientX + 14) + "px";
      card.style.top = Math.min(window.innerHeight - 120, e.clientY + 14) + "px";
    } else {
      card.style.display = "none";
    }
  });

  canvas.addEventListener("click", (e) => {
    if (moved) return;
    const r = canvas.getBoundingClientRect();
    const hit = pickNode(e.clientX - r.left, e.clientY - r.top);
    if (hit) openNote(hit.id);
  });

  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    state.targetZoom = Math.max(0.45, Math.min(2.5, state.targetZoom * (e.deltaY > 0 ? 0.9 : 1.11)));
  }, { passive: false });

  // ── Safe Editorial Markdown Renderer (Zero raw innerHTML!) ─────────────────
  function appendInline(parent, text) {
    const tokenRe = /(\\[\\[[^\\]|]+(?:\\|[^\\]]+)?\\]\\]|\\x60[^\\x60]+\\x60|\\*\\*[^*]+\\*\\*)/g;
    let last = 0, m;
    while ((m = tokenRe.exec(text)) !== null) {
      if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
      const tok = m[0];
      if (tok.startsWith("[[")) {
        const inner = tok.slice(2, -2);
        const [rawId, alias] = inner.split("|");
        const cleanId = rawId.replace(/\\\\+$/, "").trim();
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "wikilink";
        btn.textContent = alias ? alias.trim() : cleanId;
        btn.addEventListener("click", () => { flyTo(cleanId); openNote(cleanId); });
        parent.append(btn);
      } else if (tok.charCodeAt(0) === 96) {
        const c = document.createElement("code");
        c.textContent = tok.slice(1, -1);
        parent.append(c);
      } else if (tok.startsWith("**")) {
        const b = document.createElement("strong");
        b.textContent = tok.slice(2, -2);
        parent.append(b);
      }
      last = m.index + tok.length;
    }
    if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
  }

  function renderMarkdownSafe(rawBody) {
    const frag = document.createElement("div");
    frag.className = "md";
    const nl = String.fromCharCode(10);
    const fence = String.fromCharCode(96, 96, 96);
    const lines = rawBody.replace(/^\\[[^\\]]+\\][^\\n]*\\n(?:tags:[^\\n]*\\n)?\\n?/, "").split(nl);
    let inFence = false, fenceBuf = [], ul = null;

    const flushUl = () => { if (ul) { frag.append(ul); ul = null; } };
    const flushCode = () => {
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = fenceBuf.join(nl);
      pre.append(code);
      frag.append(pre);
      inFence = false;
    };

    for (const line of lines) {
      if (line.trim().startsWith(fence)) {
        flushUl();
        if (!inFence) { inFence = true; fenceBuf = []; }
        else flushCode();
        continue;
      }
      if (inFence) { fenceBuf.push(line); continue; }

      const h = line.match(/^(#{1,3})\\s+(.+)$/);
      if (h) {
        flushUl();
        const el = document.createElement("h" + h[1].length);
        el.textContent = h[2].trim();
        frag.append(el);
        continue;
      }
      const li = line.match(/^\\s*[-*]\\s+(.+)$/);
      if (li) {
        if (!ul) ul = document.createElement("ul");
        const item = document.createElement("li");
        appendInline(item, li[1]);
        ul.append(item);
        continue;
      }
      flushUl();
      if (!line.trim()) continue;
      const p = document.createElement("p");
      appendInline(p, line);
      frag.append(p);
    }
    flushUl();
    if (inFence) flushCode();
    return frag;
  }

  // ── UI Rendering ───────────────────────────────────────────────────────────
  function renderTopStats(stats, evolution) {
    if (!stats) return;
    document.getElementById("sNotes").textContent = String(stats.activeNotes);
    document.getElementById("sEdges").textContent = String(stats.edgeCount);
    document.getElementById("sSyn").textContent = String(evolution?.totalSynapses ?? 0);
    document.getElementById("sCode").textContent = String(state.codeStats?.totalSymbols ?? 0);
    const rEl = document.getElementById("sRefresh");
    const rCount = state.refreshRequests.length;
    rEl.textContent = String(rCount);
    rEl.className = rCount > 0 ? "ev-sig" : "";
    document.getElementById("sGen").textContent = String(evolution?.generation ?? 0);
    document.getElementById("sSaved").textContent = stats.telemetry.savingsPercent.toFixed(0) + "%";
  }

  function renderProjectRow(stats) {
    const row = document.getElementById("projectRow");
    row.replaceChildren();
    const add = (slug, label) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "ftag" + (state.project === slug ? " active" : "");
      b.textContent = label;
      b.addEventListener("click", () => {
        state.project = slug;
        if (searchInput.value.trim()) scheduleSearch();
        renderProjectRow(stats);
        renderRail();
      });
      row.append(b);
    };
    add("", "All");
    for (const p of (stats?.projects || [])) add(p.name, p.name);
  }

  function renderRail() {
    const list = document.getElementById("railList");
    list.replaceChildren();

    if (state.tab === "notes") {
      const items = state.nodes.filter(matchesFilter);
      for (const n of items) {
        const el = document.createElement("div");
        el.className = "row" + (state.selectedId === n.id ? " selected" : "");
        const h = document.createElement("div"); h.className = "row-head";
        const t = document.createElement("span"); t.className = "row-title"; t.textContent = n.title;
        const k = document.createElement("span"); k.className = "row-kind"; k.textContent = n.type;
        h.append(t, k);
        const s = document.createElement("div"); s.className = "row-sub"; s.textContent = n.tldr;
        const m = document.createElement("div"); m.className = "row-meta";
        m.textContent = n.id + " · ~" + n.tokenCount + "t · r" + n.rev;
        el.append(h, s, m);
        el.addEventListener("click", () => { flyTo(n.id); openNote(n.id); });
        list.append(el);
      }
      return;
    }

    if (state.tab === "facts") {
      if (!state.facts.length) {
        const e = document.createElement("div");
        e.className = "row-sub"; e.style.padding = "10px";
        e.textContent = "No active atomic facts yet.";
        list.append(e);
        return;
      }
      for (const f of state.facts) {
        const el = document.createElement("div"); el.className = "row";
        const h = document.createElement("div"); h.className = "row-head";
        const t = document.createElement("span"); t.className = "row-title"; t.textContent = f.entity;
        const k = document.createElement("span"); k.className = "row-kind"; k.textContent = f.project || "global";
        h.append(t, k);
        const s = document.createElement("div"); s.className = "row-sub"; s.textContent = f.fact;
        el.append(h, s);
        if (f.sourceNote) el.addEventListener("click", () => { flyTo(f.sourceNote); openNote(f.sourceNote); });
        list.append(el);
      }
      return;
    }

    if (state.tab === "swarm") {
      const addSection = (label) => {
        const hd = document.createElement("div");
        hd.className = "row-meta";
        hd.style.padding = "8px 8px 4px";
        hd.style.textTransform = "uppercase";
        hd.textContent = label;
        list.append(hd);
      };

      const reqs = state.refreshRequests || [];
      const claims = state.collab?.claims || [];
      const handoffs = state.collab?.handoffs || [];

      addSection("Refresh Queue (" + reqs.length + ")");
      if (!reqs.length) {
        const e = document.createElement("div");
        e.className = "row-sub"; e.style.padding = "4px 8px 8px";
        e.textContent = "All knowledge fresh.";
        list.append(e);
      } else {
        for (const r of reqs) {
          const el = document.createElement("div"); el.className = "row";
          const h = document.createElement("div"); h.className = "row-head";
          const t = document.createElement("span"); t.className = "row-title"; t.textContent = r.targetType + ":" + r.targetId;
          const k = document.createElement("span"); k.className = "row-kind ev-sig"; k.textContent = r.priority;
          h.append(t, k);
          const s = document.createElement("div"); s.className = "row-sub"; s.textContent = r.reason;
          el.append(h, s);
          if (r.targetType === "note") el.addEventListener("click", () => { flyTo(r.targetId); openNote(r.targetId); });
          list.append(el);
        }
      }

      addSection("Work Claims (" + claims.length + ")");
      if (!claims.length) {
        const e = document.createElement("div");
        e.className = "row-sub"; e.style.padding = "4px 8px 8px";
        e.textContent = "No active file/task locks.";
        list.append(e);
      } else {
        for (const c of claims) {
          const el = document.createElement("div"); el.className = "row";
          const h = document.createElement("div"); h.className = "row-head";
          const t = document.createElement("span"); t.className = "row-title"; t.textContent = c.resource;
          const k = document.createElement("span"); k.className = "row-kind"; k.textContent = c.agentId;
          h.append(t, k);
          const s = document.createElement("div"); s.className = "row-sub"; s.textContent = c.intent || c.scopeKind;
          el.append(h, s);
          list.append(el);
        }
      }

      addSection("Open Handoffs (" + handoffs.length + ")");
      for (const ho of handoffs) {
        const el = document.createElement("div"); el.className = "row";
        const h = document.createElement("div"); h.className = "row-head";
        const t = document.createElement("span"); t.className = "row-title"; t.textContent = ho.fromAgent + " -> " + ho.toAgent;
        const k = document.createElement("span"); k.className = "row-kind ev-ok"; k.textContent = ho.status;
        h.append(t, k);
        const s = document.createElement("div"); s.className = "row-sub"; s.textContent = ho.summary;
        el.append(h, s);
        list.append(el);
      }

      const wbItems = state.workbench?.items || [];
      addSection("Agent Workbench (" + wbItems.length + ")");
      if (!wbItems.length) {
        const e = document.createElement("div");
        e.className = "row-sub"; e.style.padding = "4px 8px 8px";
        e.textContent = "No published agent tools yet.";
        list.append(e);
      } else {
        for (const w of wbItems) {
          const el = document.createElement("div"); el.className = "row";
          const h = document.createElement("div"); h.className = "row-head";
          const t = document.createElement("span"); t.className = "row-title"; t.textContent = w.name;
          const k = document.createElement("span"); k.className = "row-kind"; k.textContent = w.kind + " r" + w.rev;
          h.append(t, k);
          const s = document.createElement("div"); s.className = "row-sub"; s.textContent = (w.forAgent !== "any" ? "for:" + w.forAgent + " · " : "") + (w.summary || w.language);
          el.append(h, s);
          list.append(el);
        }
      }
      const mediaList = state.media || [];
      addSection("Visual Media (" + mediaList.length + ")");
      if (!mediaList.length) {
        const e = document.createElement("div");
        e.className = "row-sub"; e.style.padding = "4px 8px 8px";
        e.textContent = "No image/GIF references yet.";
        list.append(e);
      } else {
        for (const m of mediaList) {
          const el = document.createElement("div"); el.className = "row";
          const h = document.createElement("div"); h.className = "row-head";
          const t = document.createElement("span"); t.className = "row-title"; t.textContent = m.title;
          const k = document.createElement("span"); k.className = "row-kind"; k.textContent = m.mimeType.replace("image/", "");
          h.append(t, k);
          const s = document.createElement("div"); s.className = "row-sub"; s.textContent = m.caption || m.relPath;
          el.append(h, s);
          if (m.noteId) el.addEventListener("click", () => { flyTo(m.noteId); openNote(m.noteId); });
          list.append(el);
        }
      }
      return;
    }

    if (!state.activity.length) {
      const e = document.createElement("div");
      e.className = "row-sub"; e.style.padding = "10px";
      e.textContent = "Listening for live MCP agent events...";
      list.append(e);
      return;
    }
    for (const ev of state.activity) {
      const el = document.createElement("div"); el.className = "row";
      const h = document.createElement("div"); h.className = "row-head";
      const t = document.createElement("span"); t.className = "row-title";
      t.style.fontFamily = "var(--mono)"; t.style.fontSize = "11px";
      t.textContent = ev.action.replace("vault_", "");
      const k = document.createElement("span");
      k.className = "row-kind " + (ev.ok ? "ev-ok" : "ev-err");
      k.textContent = (ev.latencyMs != null ? ev.latencyMs.toFixed(1) + "ms" : ev.ok ? "ok" : "err");
      h.append(t, k);
      const s = document.createElement("div"); s.className = "row-sub"; s.textContent = ev.detail;
      const m = document.createElement("div"); m.className = "row-meta";
      m.textContent = (ev.ts || "").slice(11, 19) + (ev.result ? " · " + ev.result : "");
      el.append(h, s, m);
      if (ev.touchedIds?.length) el.addEventListener("click", () => { flyTo(ev.touchedIds[0]); openNote(ev.touchedIds[0]); });
      list.append(el);
    }
  }

  let noteRequest = 0;
  async function openNote(id) {
    const request = ++noteRequest;
    state.selectedId = id;
    renderRail();
    fireSignal(id);
    const drawer = document.getElementById("drawer");
    const body = document.getElementById("drawerBody");
    document.getElementById("drawerId").textContent = id;
    drawer.classList.remove("closed");
    body.textContent = "Loading…";

    try {
      const res = await apiFetch("/api/note/" + encodeURIComponent(id));
      if (request !== noteRequest) return;
      if (!res.ok) { body.textContent = "Note not found."; return; }
      const data = await res.json();
      if (request !== noteRequest) return;
      const n = data.note;
      body.replaceChildren();

      const h1 = document.createElement("h2"); h1.className = "doc-title"; h1.textContent = n.title;
      const meta = document.createElement("div"); meta.className = "doc-meta";
      const addM = (txt) => { const s = document.createElement("span"); s.textContent = txt; meta.append(s); };
      addM(n.type); addM(n.status); addM("~" + n.tokenCount + " tok"); addM("rev " + n.rev);
      if (data.memory) {
        addM(data.memory.memoryTier + " " + Math.round(data.memory.retention * 100) + "%");
        addM("cluster:" + data.memory.clusterId);
      }
      if (n.project) addM(n.project);
      for (const tg of n.tags) addM("#" + tg);

      const tldr = document.createElement("div"); tldr.className = "doc-tldr"; tldr.textContent = n.tldr;
      body.append(h1, meta, tldr);

      if (data.sections?.length) {
        const totalSecTok = data.sections.reduce((acc, s) => acc + Math.max(1, s.tokenCount), 0);
        const tl = document.createElement("div"); tl.className = "tok-label";
        const l1 = document.createElement("span"); l1.textContent = "SECTIONS (" + data.sections.length + ")";
        const l2 = document.createElement("span"); l2.textContent = totalSecTok + " tok";
        tl.append(l1, l2);

        const bar = document.createElement("div"); bar.className = "tok-bar";
        const pills = document.createElement("div"); pills.className = "toc-list";
        for (const s of data.sections) {
          const seg = document.createElement("div");
          seg.className = "tok-seg";
          seg.style.flex = String(Math.max(1, s.tokenCount));
          seg.title = s.heading + " (~" + s.tokenCount + "t)";
          bar.append(seg);
          const p = document.createElement("span");
          p.className = "toc-pill";
          p.textContent = s.heading + " · " + s.tokenCount + "t";
          pills.append(p);
        }
        body.append(tl, bar, pills);
      }

      body.append(renderMarkdownSafe(data.body));

      if (data.media?.length) {
        const mBlk = document.createElement("div"); mBlk.className = "links-block";
        const mHd = document.createElement("div"); mHd.className = "tok-label"; mHd.textContent = "VISUAL REFERENCES (" + data.media.length + ")";
        mBlk.append(mHd);
        for (const m of data.media) {
          const fig = document.createElement("figure");
          fig.style.cssText = "margin:10px 0;padding:8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);";
          const img = document.createElement("img");
          img.src = m.apiUrl + (state.token ? "?token=" + encodeURIComponent(state.token) : "");
          img.alt = m.caption || m.title;
          img.loading = "lazy";
          img.style.cssText = "display:block;max-width:100%;max-height:280px;border-radius:4px;margin:0 auto;";
          const cap = document.createElement("figcaption");
          cap.style.cssText = "margin-top:6px;font-family:var(--mono);font-size:10.5px;color:var(--text-3);";
          cap.textContent = m.title + " · " + m.mimeType.replace("image/", "") + (m.commitSha ? " · @" + m.commitSha.slice(0, 7) : "") + (m.caption ? " — " + m.caption : "");
          fig.append(img, cap);
          mBlk.append(fig);
        }
        body.append(mBlk);
      }

      const conns = [
        ...(data.linksOut || []).map((l) => ({ id: l.targetId || l.targetRef, label: "→ " + (l.targetId || l.targetRef) })),
        ...(data.linksIn || []).map((l) => ({ id: l.sourceId, label: "← " + l.sourceId })),
        ...(data.synapses || []).map((s) => ({ id: s.otherId, label: "⚡ " + s.otherId + " (w:" + s.weight.toFixed(2) + ")" })),
      ];
      if (conns.length) {
        const blk = document.createElement("div"); blk.className = "links-block";
        const hd = document.createElement("div"); hd.className = "tok-label"; hd.textContent = "CONNECTED (" + conns.length + ")";
        const grid = document.createElement("div"); grid.className = "links-grid";
        for (const c of conns) {
          const b = document.createElement("button");
          b.type = "button"; b.className = "link-chip"; b.textContent = c.label;
          b.addEventListener("click", () => { flyTo(c.id); openNote(c.id); });
          grid.append(b);
        }
        blk.append(hd, grid);
        body.append(blk);
      }
    } catch {
      if (request === noteRequest) body.textContent = "Unable to load note.";
    }
  }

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
      state.facts = data.facts || [];
      if (data.recentActivity?.length && !state.activity.length) state.activity = data.recentActivity;
      syncPhysics(data.nodes || [], data.edges || [], data.synapses || []);
      renderTopStats(data.stats, data.evolution);
      renderProjectRow(data.stats);
      renderRail();
      return true;
    } catch { return false; }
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
    return action.replace("vault_", "").toUpperCase();
  }

  function showAgentBanner(ev, verb) {
    const banner = document.getElementById("agentBanner");
    document.getElementById("abVerb").textContent = "AGENT " + verb;
    document.getElementById("abText").textContent = ev.detail || ev.result || "";
    document.getElementById("abMs").textContent = ev.latencyMs != null ? ev.latencyMs.toFixed(1) + "ms" : "";
    banner.classList.add("live");
    clearTimeout(state.bannerTimer);
    state.bannerTimer = setTimeout(() => banner.classList.remove("live"), 8000);
  }

  function startCrawlAnimation(trace) {
    if (!trace || !Array.isArray(trace.steps) || trace.steps.length === 0) return;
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
    if (trace.visitedIds?.length) {
      state.agentTrail = trace.visitedIds.slice(0, 12);
    }
  }

  let sse = null;
  function connectSse() {
    if (sse) sse.close();
    const dot = document.getElementById("liveDot");
    const q = state.token ? "?token=" + encodeURIComponent(state.token) : "";
    sse = new EventSource("/api/events" + q);
    sse.addEventListener("ready", () => dot.classList.remove("off"));
    sse.addEventListener("activity", (msg) => {
      try {
        const ev = JSON.parse(msg.data);
        state.activity.unshift(ev);
        if (state.activity.length > 60) state.activity.pop();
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

        const mutating = /write|patch|fact|checkpoint|stash|pin|merge|task|diff|code|verify|collab|workbench|refresh_request|fs_sync|maintain/.test(ev.action || "");
        const noteAtEvent = noteRequest;
        const afterRefresh = (ready = true) => {
          if (!ready || noteAtEvent !== noteRequest) return;
          if (!ev.crawl && ids.length && state.followAgent && sim.has(ids[0])) {
            flyTo(ids[0]);
            if (ev.action === "vault_read" || ev.action === "vault_write" || ev.action === "vault_patch") {
              openNote(ids[0]);
            }
          }
        };

        if (mutating) {
          void refresh().then(afterRefresh);
        } else {
          afterRefresh();
        }
      } catch {}
    });
    sse.onerror = () => dot.classList.add("off");
  }

  // ── Bindings ───────────────────────────────────────────────────────────────
  let searchTimer = null;
  let searchRequest = 0;
  const searchInput = document.getElementById("searchInput");
  function scheduleSearch() {
    clearTimeout(searchTimer);
    const request = ++searchRequest;
    const q = searchInput.value.trim();
    if (!q) { state.matchedIds = null; renderRail(); return; }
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
      } catch {}
    }, 140);
  }
  searchInput.addEventListener("input", scheduleSearch);

  window.addEventListener("keydown", (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    if (e.key === "/") { e.preventDefault(); searchInput.focus(); }
    if (e.key === "[") { document.getElementById("app").classList.toggle("rail-collapsed"); }
  });

  document.getElementById("toggleRail").addEventListener("click", () => {
    document.getElementById("app").classList.toggle("rail-collapsed");
  });

  for (const tab of document.querySelectorAll(".rail-tab")) {
    tab.addEventListener("click", () => {
      for (const t of document.querySelectorAll(".rail-tab")) t.classList.remove("active");
      tab.classList.add("active");
      state.tab = tab.dataset.tab;
      renderRail();
    });
  }

  document.getElementById("followBtn").addEventListener("click", (e) => {
    state.followAgent = !state.followAgent;
    e.target.classList.toggle("active", state.followAgent);
  });
  document.getElementById("synBtn").addEventListener("click", (e) => {
    state.showSynapses = !state.showSynapses;
    e.target.classList.toggle("active", state.showSynapses);
  });
  async function triggerStudioCrawl(seedId) {
    try {
      const q = searchInput.value.trim();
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
      }
    } catch {}
  }

  document.getElementById("crawlBtn").addEventListener("click", () => {
    void triggerStudioCrawl();
  });
  document.getElementById("crawlFromNoteBtn").addEventListener("click", () => {
    if (state.selectedId) void triggerStudioCrawl(state.selectedId);
  });
  document.getElementById("sleepBtn").addEventListener("click", async () => {
    try {
      const res = await apiFetch("/api/evolve", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      if (res.ok) {
        await refresh();
        state.nodes.forEach((n, idx) => setTimeout(() => fireSignal(n.id), idx * 45));
      }
    } catch {}
  });
  document.getElementById("orbitBtn").addEventListener("click", (e) => {
    state.autoOrbit = !state.autoOrbit;
    e.target.classList.toggle("active", state.autoOrbit);
  });
  document.getElementById("gridBtn").addEventListener("click", (e) => {
    state.showGrid = !state.showGrid;
    e.target.classList.toggle("active", state.showGrid);
  });
  document.getElementById("stemsBtn").addEventListener("click", (e) => {
    state.showStems = !state.showStems;
    e.target.classList.toggle("active", state.showStems);
  });
  document.getElementById("resetBtn").addEventListener("click", () => {
    state.targetRotY = 0.52; state.targetRotX = 0.34; state.targetZoom = 1.0;
    state.panX = 0; state.panY = 0; searchInput.value = "";
    scheduleSearch();
  });
  document.getElementById("closeDrawer").addEventListener("click", () => {
    ++noteRequest;
    state.selectedId = null;
    document.getElementById("drawer").classList.add("closed");
    document.getElementById("drawer").classList.remove("wide");
    document.getElementById("wideBtn").textContent = "Expand";
    renderRail();
  });
  document.getElementById("reqRefreshBtn").addEventListener("click", async () => {
    if (!state.selectedId) return;
    try {
      const res = await apiFetch("/api/refresh-request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targetType: "note", targetId: state.selectedId, reason: "Flagged for refresh in Studio UI" }),
      });
      if (res.ok) {
        fireSignal(state.selectedId);
        await refresh();
      }
    } catch {}
  });
  document.getElementById("wideBtn").addEventListener("click", (e) => {
    const wide = document.getElementById("drawer").classList.toggle("wide");
    e.target.textContent = wide ? "Split" : "Expand";
  });

  const noteDlg = document.getElementById("noteDialog");
  const factDlg = document.getElementById("factDialog");
  const authDlg = document.getElementById("authDialog");
  document.getElementById("newNoteBtn").addEventListener("click", () => { document.getElementById("noteErr").textContent = ""; noteDlg.showModal(); });
  document.getElementById("cancelNoteBtn").addEventListener("click", () => noteDlg.close());
  document.getElementById("cancelNoteX").addEventListener("click", () => noteDlg.close());
  document.getElementById("newFactBtn").addEventListener("click", () => { document.getElementById("factErr").textContent = ""; factDlg.showModal(); });
  document.getElementById("cancelFactBtn").addEventListener("click", () => factDlg.close());
  document.getElementById("cancelFactX").addEventListener("click", () => factDlg.close());

  document.getElementById("noteForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const res = await apiFetch("/api/note", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: fd.get("title"),
        type: fd.get("type"),
        project: fd.get("project") || undefined,
        tags: String(fd.get("tags") || "").split(",").map((s) => s.trim()).filter(Boolean),
        tldr: fd.get("tldr") || undefined,
        body: fd.get("body"),
      }),
    });
    const out = await res.json();
    if (!res.ok) { document.getElementById("noteErr").textContent = out.error || "Save failed"; return; }
    e.target.reset(); noteDlg.close();
    await refresh(); flyTo(out.id); openNote(out.id);
  });

  document.getElementById("factForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const res = await apiFetch("/api/fact", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entity: fd.get("entity"), project: fd.get("project"), fact: fd.get("fact") }),
    });
    const out = await res.json();
    if (!res.ok) { document.getElementById("factErr").textContent = out.error || "Save failed"; return; }
    e.target.reset(); factDlg.close();
    await refresh();
  });

  document.getElementById("authForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const token = String(fd.get("token") || "").trim();
    const res = await fetch("/api/overview", { headers: { Authorization: "Bearer " + token } });
    if (!res.ok) { document.getElementById("authErr").textContent = "Invalid API key."; return; }
    state.token = token;
    sessionStorage.setItem("vault_token", token);
    document.getElementById("authErr").textContent = "";
    authDlg.close();
    await refresh(); connectSse();
  });

  refresh().then((ready) => { if (ready) connectSse(); });
})();
</script>
</body>
</html>
`;
