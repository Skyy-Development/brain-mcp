/**
 * Self-contained Spatial Knowledge Vault Studio HTML shell.
 * Assembles neutral Obsidian / Linear CSS, structured node-card architecture canvas,
 * and UI controller into a single zero-dependency document served directly at GET /
 * with real-time SSE sync.
 */
import { STUDIO_GRAPH_JS } from "./studio-graph.js";
import { STUDIO_CSS } from "./studio-styles.js";
import { STUDIO_UI_JS } from "./studio-ui.js";

export const STUDIO_HTML: string = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<script>try{var c=localStorage.getItem("color-scheme");if(c==="light"||c==="dark")document.querySelector('meta[name="color-scheme"]').content=c;}catch(e){}</script>
<title>AI Brain — Spatial Vault</title>
<style>${STUDIO_CSS}</style>
</head>
<body>
<a href="#main-content" class="skip-link visually-hidden">Skip to workspace</a>

<div id="app" class="app view-graph">
  <header class="topbar">
    <button id="toggleRail" class="btn icon-btn" type="button" aria-label="Toggle sidebar" aria-expanded="true" title="Toggle sidebar ([)">
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
        <rect x="1.75" y="2.25" width="12.5" height="11.5" rx="1.5"/>
        <line x1="6" y1="2.25" x2="6" y2="13.75"/>
      </svg>
    </button>

    <div class="brand">
      <svg class="brand-emblem" aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
        <path d="M10 6.5V10M10 10L6.2 13.5M10 10L13.8 13.5M6.75 15H13.25" stroke-opacity="0.6"/>
        <rect x="7.75" y="2" width="4.5" height="4.5" rx="1"/>
        <circle cx="4.5" cy="15" r="2.25"/>
        <circle cx="15.5" cy="15" r="2.25"/>
        <circle cx="10" cy="10" r="1.4" fill="currentColor" stroke="none"/>
      </svg>
      <h1 class="wordmark">AI Brain</h1>
      <span class="brand-sub">VAULT</span>
      <span id="liveStatus" class="status-pill" aria-live="polite">
        <span id="liveDot" class="live-pip" aria-hidden="true"></span>
        <span id="liveLabel">Live</span>
      </span>
    </div>

    <div class="stat-strip" role="group" aria-label="Vault metrics">
      <span class="metric"><b id="sNotes" class="hi">0</b> notes</span>
      <span class="metric"><b id="sEdges">0</b> links</span>
      <span class="metric"><b id="sSyn">0</b> syn</span>
      <span class="metric"><b id="sCode">0</b> sym</span>
      <button id="alertsMetricBtn" type="button" class="metric metric-btn metric-alerts" title="Inspect verification alerts"><b id="sRefresh">0</b> alerts</button>
      <span class="metric">gen <b id="sGen" class="hi">0</b></span>
      <span id="savedMetric" class="metric metric-saved"><b id="sSaved" class="hi">0%</b> saved</span>
    </div>

    <div class="search-wrap">
      <svg class="search-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="7" cy="7" r="4.5"/>
        <line x1="10.4" y1="10.4" x2="14" y2="14"/>
      </svg>
      <input id="searchInput" type="search" placeholder="Filter notes, tags, decisions..." aria-label="Filter vault notes">
      <button id="cmdBtn" class="kbd-btn" type="button" aria-label="Open command palette" title="Command palette (Ctrl+K)">Ctrl K</button>
    </div>

    <div class="view-switch" role="group" aria-label="Workspace layout">
      <button id="viewGraphBtn" class="seg-btn active" type="button" aria-pressed="true">Graph</button>
      <button id="viewSplitBtn" class="seg-btn" type="button" aria-pressed="false">Split</button>
      <button id="viewTableBtn" class="seg-btn" type="button" aria-pressed="false">Table</button>
    </div>

    <div class="actions">
      <button id="themeToggleBtn" class="btn icon-btn" type="button" title="Toggle color theme" aria-label="Toggle color theme">
        <svg class="theme-icon-dark" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="8" cy="8" r="3"/>
          <line x1="8" y1="1.5" x2="8" y2="3"/>
          <line x1="8" y1="13" x2="8" y2="14.5"/>
          <line x1="1.5" y1="8" x2="3" y2="8"/>
          <line x1="13" y1="8" x2="14.5" y2="8"/>
          <line x1="3.4" y1="3.4" x2="4.45" y2="4.45"/>
          <line x1="11.55" y1="11.55" x2="12.6" y2="12.6"/>
          <line x1="12.6" y1="3.4" x2="11.55" y2="4.45"/>
          <line x1="4.45" y1="11.55" x2="3.4" y2="12.6"/>
        </svg>
        <svg class="theme-icon-light" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <path d="M13.2 9.8A5.5 5.5 0 0 1 6.2 2.8a5.6 5.6 0 1 0 7 7Z"/>
        </svg>
        <span class="visually-hidden">Toggle theme</span>
      </button>
      <button id="newFactBtn" class="btn" type="button">+ Fact</button>
      <button id="newNoteBtn" class="btn accent" type="button">+ Note</button>
    </div>
  </header>

  <aside class="rail" aria-label="Vault index">
    <div class="rail-tabs" role="tablist" aria-label="Index sections">
      <button id="tabNotes" class="rail-tab active" type="button" role="tab" data-tab="notes" aria-selected="true" aria-controls="railList">Notes <span id="cntNotes" class="tab-count">0</span></button>
      <button id="tabFacts" class="rail-tab" type="button" role="tab" data-tab="facts" aria-selected="false" aria-controls="railList">Facts <span id="cntFacts" class="tab-count">0</span></button>
      <button id="tabOps" class="rail-tab" type="button" role="tab" data-tab="ops" aria-selected="false" aria-controls="railList">Ops <span id="cntOps" class="tab-count">0</span></button>
      <button id="tabStream" class="rail-tab" type="button" role="tab" data-tab="stream" aria-selected="false" aria-controls="railList">Live <span id="cntStream" class="tab-count">0</span></button>
    </div>

    <div class="rail-filters" id="railFilters">
      <div id="projectRow" class="filter-row" role="group" aria-label="Filter by project"></div>
      <div class="filter-bar">
        <div id="typeRow" class="type-row" role="group" aria-label="Filter by note type"></div>
        <label class="sort-wrap" for="sortSelect">
          <span class="visually-hidden">Sort notes</span>
          <select id="sortSelect" aria-label="Sort notes">
            <option value="updated">Recent</option>
            <option value="tokens">Tokens</option>
            <option value="title">Title</option>
            <option value="retention">Retention</option>
          </select>
        </label>
      </div>
    </div>

    <div id="railList" class="rail-list" role="tabpanel" aria-label="Vault index items"></div>
  </aside>

  <main id="main-content" class="viewport" tabindex="-1">
    <canvas id="stage" aria-label="Interactive architecture node-card knowledge canvas"></canvas>

    <div id="vpLegend" class="vp-legend" role="group" aria-label="Filter graph by node type">
      <button type="button" class="legend-item" data-legend-type="project" aria-pressed="false" title="Filter Project nodes">
        <svg class="legend-glyph" aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round">
          <polygon points="6,1.25 10.75,6 6,10.75 1.25,6"/>
        </svg>
        Project
      </button>
      <button type="button" class="legend-item" data-legend-type="decision" aria-pressed="false" title="Filter Decision nodes">
        <svg class="legend-glyph" aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round">
          <rect x="2" y="2" width="8" height="8" rx="1"/>
        </svg>
        Decision
      </button>
      <button type="button" class="legend-item" data-legend-type="concept" aria-pressed="false" title="Filter Concept nodes">
        <svg class="legend-glyph" aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.25">
          <circle cx="6" cy="6" r="4.25"/>
        </svg>
        Concept
      </button>
      <button type="button" class="legend-item" data-legend-type="checkpoint" aria-pressed="false" title="Filter Checkpoint nodes">
        <svg class="legend-glyph" aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round">
          <polygon points="6,1.75 10.5,9.75 1.5,9.75"/>
        </svg>
        Checkpoint
      </button>
      <button type="button" class="legend-item" data-legend-type="summary" aria-pressed="false" title="Filter Summary nodes">
        <svg class="legend-glyph" aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M6 1.5 10.5 3.75 6 6 1.5 3.75Z"/>
          <path d="M1.5 6.1 6 8.35 10.5 6.1"/>
          <path d="M1.5 8.4 6 10.65 10.5 8.4"/>
        </svg>
        Summary
      </button>
      <button type="button" class="legend-item legend-alert" data-legend-type="alert" aria-pressed="false" title="Filter Alert nodes">
        <svg class="legend-glyph" aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round">
          <circle cx="6" cy="6" r="4.25" stroke-dasharray="2.4 1.8"/>
        </svg>
        Alerts
      </button>
    </div>

    <div id="vpHud" class="vp-hud" aria-hidden="true"></div>

    <div id="agentBanner" class="agent-banner" aria-live="polite">
      <span class="ab-dot" aria-hidden="true"></span>
      <span id="abVerb" class="ab-verb">AGENT</span>
      <span id="abText" class="ab-text"></span>
      <span id="abMs" class="ab-ms"></span>
    </div>

    <div class="vp-dock-left" role="toolbar" aria-label="Canvas layers and viewport">
      <button id="followBtn" class="btn sm active" type="button" aria-pressed="true" title="Auto-follow live agent focus">Follow</button>
      <button id="synBtn" class="btn sm active" type="button" aria-pressed="true" title="Show learned Hebbian synapses">Synapses</button>
      <button id="clustersBtn" class="btn sm active" type="button" aria-pressed="true" title="Show project group containers">Groups</button>
      <button id="gridBtn" class="btn sm active" type="button" aria-pressed="true" title="Show canvas dot grid">Grid</button>
      <button id="layoutBtn" class="btn sm" type="button" title="Auto-arrange dragged cards">Layout</button>
      <span class="dock-sep" aria-hidden="true"></span>
      <button id="zoomOutBtn" class="btn icon-btn sm" type="button" aria-label="Zoom out" title="Zoom out">
        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
          <line x1="3.5" y1="8" x2="12.5" y2="8"/>
        </svg>
      </button>
      <button id="zoomInBtn" class="btn icon-btn sm" type="button" aria-label="Zoom in" title="Zoom in">
        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
          <line x1="8" y1="3.5" x2="8" y2="12.5"/>
          <line x1="3.5" y1="8" x2="12.5" y2="8"/>
        </svg>
      </button>
      <button id="fitBtn" class="btn sm" type="button" title="Fit all visible cards in view">Fit</button>
      <button id="resetBtn" class="btn sm" type="button" title="Reset viewport and filters">Reset</button>
    </div>

    <div class="vp-dock-right" role="toolbar" aria-label="Vault operations">
      <button id="crawlBtn" class="btn sm" type="button" title="Crawl across the brain graph">Crawl</button>
      <button id="auditBtn" class="btn sm" type="button" title="Audit knowledge drift and contradictions">Audit</button>
      <button id="sleepBtn" class="btn sm" type="button" title="Run sleep consolidation cycle">Sleep</button>
    </div>

    <section id="tableView" class="table-view" hidden aria-label="Notes index table">
      <div class="table-head">
        <h2 id="tableSummary" class="table-title">Notes Index</h2>
        <div class="table-hint">Click any row to open in the editorial reader.</div>
      </div>
      <div class="table-scroll" tabindex="0" role="region" aria-labelledby="tableSummary">
        <table class="data-table">
          <caption class="visually-hidden">Vault notes index</caption>
          <thead>
            <tr>
              <th scope="col" data-sort="title">Title</th>
              <th scope="col" data-sort="type">Type</th>
              <th scope="col" data-sort="project">Project</th>
              <th scope="col" data-sort="status">Status</th>
              <th scope="col" data-sort="retention" class="num">Retention</th>
              <th scope="col" data-sort="tokens" class="num">Tokens</th>
              <th scope="col" data-sort="rev" class="num">Rev</th>
              <th scope="col" data-sort="updated" class="num">Updated</th>
            </tr>
          </thead>
          <tbody id="notesTableBody"></tbody>
        </table>
      </div>
    </section>

    <section id="drawer" class="drawer closed" aria-label="Note reader">
      <div class="drawer-head">
        <div class="drawer-head-left">
          <span id="drawerId" class="drawer-id"></span>
          <button id="copyIdBtn" class="btn sm" type="button" title="Copy note ID">Copy ID</button>
        </div>
        <div class="drawer-head-actions">
          <button id="editNoteBtn" class="btn sm" type="button">Edit</button>
          <button id="verifyNoteBtn" class="btn sm" type="button">Verify</button>
          <button id="crawlFromNoteBtn" class="btn sm" type="button">Crawl</button>
          <button id="reqRefreshBtn" class="btn sm" type="button">Flag Refresh</button>
          <button id="wideBtn" class="btn sm" type="button">Expand</button>
          <button id="closeDrawer" class="btn icon-btn sm" type="button" aria-label="Close reader">
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
              <line x1="4" y1="4" x2="12" y2="12"/>
              <line x1="12" y1="4" x2="4" y2="12"/>
            </svg>
          </button>
        </div>
      </div>
      <div id="drawerBody" class="drawer-body"></div>
    </section>
  </main>
</div>

<div id="hoverCard" class="hover-card" role="status" aria-hidden="true"></div>
<div id="toastRegion" class="toast-region" aria-live="polite" aria-atomic="true"></div>

<dialog id="noteDialog" closedby="any" aria-labelledby="noteDlgTitle">
  <div class="dlg-head">
    <h1 id="noteDlgTitle">New Note</h1>
    <button type="button" class="btn icon-btn sm" id="cancelNoteX" aria-label="Close note dialog">
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
        <line x1="4" y1="4" x2="12" y2="12"/>
        <line x1="12" y1="4" x2="4" y2="12"/>
      </svg>
    </button>
  </div>
  <form id="noteForm" method="dialog">
    <input type="hidden" name="editId">
    <input type="hidden" name="expectedRev">
    <div class="dlg-body">
      <div class="dlg-field">
        <label for="noteTitle">Title</label>
        <input id="noteTitle" name="title" type="text" required autofocus placeholder="e.g. Postgres Connection Pool Limits">
      </div>
      <div class="dlg-row">
        <div class="dlg-field">
          <label for="noteType">Type</label>
          <select id="noteType" name="type">
            <option value="note">note</option>
            <option value="concept">concept</option>
            <option value="decision">decision</option>
            <option value="project">project</option>
            <option value="checkpoint">checkpoint</option>
            <option value="summary">summary</option>
            <option value="log">log</option>
          </select>
        </div>
        <div class="dlg-field">
          <label for="noteStatus">Status</label>
          <select id="noteStatus" name="status">
            <option value="active">active</option>
            <option value="evergreen">evergreen</option>
            <option value="draft">draft</option>
            <option value="superseded">superseded</option>
            <option value="archived">archived</option>
          </select>
        </div>
      </div>
      <div class="dlg-row">
        <div class="dlg-field">
          <label for="noteProject">Project</label>
          <input id="noteProject" name="project" type="text" placeholder="e.g. ai-brain">
        </div>
        <div class="dlg-field">
          <label for="noteTags">Tags</label>
          <input id="noteTags" name="tags" type="text" placeholder="postgres, infra">
        </div>
      </div>
      <div class="dlg-field">
        <label for="noteTldr">TL;DR (optional)</label>
        <input id="noteTldr" name="tldr" type="text" maxlength="200" placeholder="Concise one-line summary">
      </div>
      <div class="dlg-field">
        <label for="noteBody">Body (Markdown + [[wikilinks]])</label>
        <textarea id="noteBody" name="body" rows="8" required placeholder="## Summary&#10;- Key finding&#10;&#10;Related: [[prj-ai-brain]]"></textarea>
      </div>
      <div id="noteErr" class="err" role="alert" aria-live="assertive"></div>
    </div>
    <div class="dlg-foot">
      <button type="button" class="btn" id="cancelNoteBtn">Cancel</button>
      <button type="submit" id="noteSubmitBtn" class="btn accent">Save Note</button>
    </div>
  </form>
</dialog>

<dialog id="factDialog" closedby="any" aria-labelledby="factDlgTitle">
  <div class="dlg-head">
    <h1 id="factDlgTitle">New Atomic Fact</h1>
    <button type="button" class="btn icon-btn sm" id="cancelFactX" aria-label="Close fact dialog">
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
        <line x1="4" y1="4" x2="12" y2="12"/>
        <line x1="12" y1="4" x2="4" y2="12"/>
      </svg>
    </button>
  </div>
  <form id="factForm" method="dialog">
    <div class="dlg-body">
      <div class="dlg-row">
        <div class="dlg-field">
          <label for="factEntity">Entity</label>
          <input id="factEntity" name="entity" type="text" required autofocus placeholder="e.g. database, api, auth">
        </div>
        <div class="dlg-field">
          <label for="factProject">Project (optional)</label>
          <input id="factProject" name="project" type="text" placeholder="e.g. ai-brain">
        </div>
      </div>
      <div class="dlg-field">
        <label for="factText">Fact</label>
        <textarea id="factText" name="fact" rows="3" required placeholder="e.g. Production SQLite runs WAL mode with 5000ms busy_timeout"></textarea>
      </div>
      <div id="factErr" class="err" role="alert" aria-live="assertive"></div>
    </div>
    <div class="dlg-foot">
      <button type="button" class="btn" id="cancelFactBtn">Cancel</button>
      <button type="submit" class="btn accent">Save Fact</button>
    </div>
  </form>
</dialog>

<dialog id="cmdDialog" class="cmd-dialog" closedby="any" aria-labelledby="cmdDlgTitle">
  <h1 id="cmdDlgTitle" class="visually-hidden">Command Palette</h1>
  <div class="cmd-head">
    <svg class="cmd-head-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="7" cy="7" r="4.5"/>
      <line x1="10.4" y1="10.4" x2="14" y2="14"/>
    </svg>
    <input id="cmdInput" class="cmd-input" type="search" autofocus placeholder="Jump to note, switch view, or run vault action..." aria-label="Search notes and commands">
    <button type="button" class="btn icon-btn sm" id="closeCmdBtn" aria-label="Close command palette">
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
        <line x1="4" y1="4" x2="12" y2="12"/>
        <line x1="12" y1="4" x2="4" y2="12"/>
      </svg>
    </button>
  </div>
  <div id="cmdList" class="cmd-list" role="listbox" aria-label="Command palette results"></div>
  <div class="cmd-foot" aria-hidden="true">
    <span><kbd>↑</kbd> <kbd>↓</kbd> Navigate</span>
    <span><kbd>↵</kbd> Select</span>
    <span><kbd>Esc</kbd> Close</span>
  </div>
</dialog>

<dialog id="mediaDialog" class="media-dialog" closedby="any" aria-labelledby="mediaDlgTitle">
  <div class="dlg-head">
    <h1 id="mediaDlgTitle">Visual Reference</h1>
    <button type="button" class="btn icon-btn sm" id="closeMediaBtn" aria-label="Close visual preview">
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
        <line x1="4" y1="4" x2="12" y2="12"/>
        <line x1="12" y1="4" x2="4" y2="12"/>
      </svg>
    </button>
  </div>
  <figure class="media-dialog-fig">
    <img id="mediaDlgImg" alt="" class="media-dialog-img">
    <figcaption id="mediaDlgCap" class="media-dialog-cap"></figcaption>
  </figure>
</dialog>

<dialog id="authDialog" aria-labelledby="authDlgTitle">
  <div class="dlg-head">
    <h1 id="authDlgTitle">Authenticate Vault</h1>
  </div>
  <form id="authForm" method="dialog">
    <div class="dlg-body">
      <div class="dlg-field">
        <label for="authToken">API Key (VAULT_API_KEY)</label>
        <input id="authToken" name="token" type="password" autocomplete="current-password" required autofocus placeholder="Bearer token">
      </div>
      <div id="authErr" class="err" role="alert" aria-live="assertive"></div>
    </div>
    <div class="dlg-foot">
      <button type="submit" class="btn accent">Unlock</button>
    </div>
  </form>
</dialog>

<script>
(() => {
${STUDIO_GRAPH_JS}
${STUDIO_UI_JS}
})();
</script>
</body>
</html>
`;
