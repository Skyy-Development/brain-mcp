/**
 * Design system and layout stylesheet for the AI Brain Spatial Vault Studio.
 * Neutral Obsidian / Linear aesthetic: true neutral dark (#0f0f11) and crisp architectural
 * paper light (#f8f8f9 / #ffffff), hairline borders, restrained monochrome accents,
 * muted functional status tokens only, WCAG AA/AAA contrast, Forced Colors Mode support,
 * and responsive Graph / Split / Table architecture-canvas layouts.
 */
export const STUDIO_CSS: string = /* css */ `
:root {
  color-scheme: light dark;

  /* Light palette — Crisp Architectural Paper */
  --bg-light: #f8f8f9;
  --surface-light: #ffffff;
  --surface-2-light: #f4f4f5;
  --elev-light: #e4e4e7;
  --line-light: #e4e4e7;
  --line-strong-light: #d4d4d8;
  --text-light: #111113;
  --text-2-light: #52525b;
  --text-3-light: #71717a;
  --accent-light: #111113;
  --accent-hover-light: #27272a;
  --accent-ink-light: #ffffff;
  --accent-soft-light: rgba(17, 17, 19, 0.07);
  --accent-border-light: rgba(17, 17, 19, 0.24);
  --glass-light: rgba(255, 255, 255, 0.92);
  --glass-highlight-light: rgba(255, 255, 255, 0.9);
  --ok-light: #15803d;
  --ok-soft-light: rgba(21, 128, 61, 0.08);
  --warn-light: #b45309;
  --warn-soft-light: rgba(180, 83, 9, 0.09);
  --err-light: #b91c1c;
  --err-soft-light: rgba(185, 28, 28, 0.09);
  --code-bg-light: #f4f4f5;
  --scrollbar-thumb-light: #a1a1aa;
  --scrollbar-track-light: transparent;
  --shadow-sm-light: 0 1px 2px rgba(0, 0, 0, 0.05);
  --shadow-md-light: 0 8px 24px rgba(0, 0, 0, 0.08), 0 1px 3px rgba(0, 0, 0, 0.04);
  --shadow-lg-light: 0 20px 52px rgba(0, 0, 0, 0.12), 0 4px 12px rgba(0, 0, 0, 0.05);

  /* Dark palette — Neutral Obsidian / Linear Zinc */
  --bg-dark: #0f0f11;
  --surface-dark: #141416;
  --surface-2-dark: #1a1a1d;
  --elev-dark: #222226;
  --line-dark: #26262a;
  --line-strong-dark: #38383e;
  --text-dark: #f4f4f5;
  --text-2-dark: #a1a1aa;
  --text-3-dark: #71717a;
  --accent-dark: #f4f4f5;
  --accent-hover-dark: #e4e4e7;
  --accent-ink-dark: #09090b;
  --accent-soft-dark: rgba(244, 244, 245, 0.09);
  --accent-border-dark: rgba(244, 244, 245, 0.28);
  --glass-dark: rgba(20, 20, 22, 0.90);
  --glass-highlight-dark: rgba(255, 255, 255, 0.05);
  --ok-dark: #4ade80;
  --ok-soft-dark: rgba(74, 222, 128, 0.10);
  --warn-dark: #fbbf24;
  --warn-soft-dark: rgba(251, 191, 36, 0.11);
  --err-dark: #f87171;
  --err-soft-dark: rgba(248, 113, 113, 0.12);
  --code-bg-dark: #0c0c0e;
  --scrollbar-thumb-dark: #3f3f46;
  --scrollbar-track-dark: transparent;
  --shadow-sm-dark: 0 1px 2px rgba(0, 0, 0, 0.36);
  --shadow-md-dark: 0 8px 24px rgba(0, 0, 0, 0.48), 0 1px 3px rgba(0, 0, 0, 0.32);
  --shadow-lg-dark: 0 20px 56px rgba(0, 0, 0, 0.64), 0 4px 12px rgba(0, 0, 0, 0.42);

  /* Semantic tokens — Light default (fallback for browsers without light-dark()) */
  --bg: var(--bg-light);
  --surface: var(--surface-light);
  --surface-2: var(--surface-2-light);
  --elev: var(--elev-light);
  --line: var(--line-light);
  --line-strong: var(--line-strong-light);
  --text: var(--text-light);
  --text-2: var(--text-2-light);
  --text-3: var(--text-3-light);
  --accent: var(--accent-light);
  --accent-hover: var(--accent-hover-light);
  --accent-ink: var(--accent-ink-light);
  --accent-soft: var(--accent-soft-light);
  --accent-border: var(--accent-border-light);
  --glass: var(--glass-light);
  --glass-highlight: var(--glass-highlight-light);
  --ok: var(--ok-light);
  --ok-soft: var(--ok-soft-light);
  --warn: var(--warn-light);
  --warn-soft: var(--warn-soft-light);
  --err: var(--err-light);
  --err-soft: var(--err-soft-light);
  --code-bg: var(--code-bg-light);
  --scrollbar-thumb: var(--scrollbar-thumb-light);
  --scrollbar-track: var(--scrollbar-track-light);
  --shadow-sm: var(--shadow-sm-light);
  --shadow-md: var(--shadow-md-light);
  --shadow-lg: var(--shadow-lg-light);

  /* Typography & Radii */
  --sans: "Inter", "IBM Plex Sans", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --mono: ui-monospace, "JetBrains Mono", "Cascadia Code", "SFMono-Regular", Menlo, Consolas, monospace;
  --radius-sm: 4px;
  --radius: 6px;
  --radius-lg: 8px;

  accent-color: var(--accent);
  scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: var(--bg-dark);
    --surface: var(--surface-dark);
    --surface-2: var(--surface-2-dark);
    --elev: var(--elev-dark);
    --line: var(--line-dark);
    --line-strong: var(--line-strong-dark);
    --text: var(--text-dark);
    --text-2: var(--text-2-dark);
    --text-3: var(--text-3-dark);
    --accent: var(--accent-dark);
    --accent-hover: var(--accent-hover-dark);
    --accent-ink: var(--accent-ink-dark);
    --accent-soft: var(--accent-soft-dark);
    --accent-border: var(--accent-border-dark);
    --glass: var(--glass-dark);
    --glass-highlight: var(--glass-highlight-dark);
    --ok: var(--ok-dark);
    --ok-soft: var(--ok-soft-dark);
    --warn: var(--warn-dark);
    --warn-soft: var(--warn-soft-dark);
    --err: var(--err-dark);
    --err-soft: var(--err-soft-dark);
    --code-bg: var(--code-bg-dark);
    --scrollbar-thumb: var(--scrollbar-thumb-dark);
    --scrollbar-track: var(--scrollbar-track-dark);
    --shadow-sm: var(--shadow-sm-dark);
    --shadow-md: var(--shadow-md-dark);
    --shadow-lg: var(--shadow-lg-dark);
  }
}

/* Reflect explicit <meta name="color-scheme"> override back into CSS */
:root:has(> head > meta[name="color-scheme"][content="dark"]) {
  color-scheme: dark;
  --bg: var(--bg-dark);
  --surface: var(--surface-dark);
  --surface-2: var(--surface-2-dark);
  --elev: var(--elev-dark);
  --line: var(--line-dark);
  --line-strong: var(--line-strong-dark);
  --text: var(--text-dark);
  --text-2: var(--text-2-dark);
  --text-3: var(--text-3-dark);
  --accent: var(--accent-dark);
  --accent-hover: var(--accent-hover-dark);
  --accent-ink: var(--accent-ink-dark);
  --accent-soft: var(--accent-soft-dark);
  --accent-border: var(--accent-border-dark);
  --glass: var(--glass-dark);
  --glass-highlight: var(--glass-highlight-dark);
  --ok: var(--ok-dark);
  --ok-soft: var(--ok-soft-dark);
  --warn: var(--warn-dark);
  --warn-soft: var(--warn-soft-dark);
  --err: var(--err-dark);
  --err-soft: var(--err-soft-dark);
  --code-bg: var(--code-bg-dark);
  --scrollbar-thumb: var(--scrollbar-thumb-dark);
  --scrollbar-track: var(--scrollbar-track-dark);
  --shadow-sm: var(--shadow-sm-dark);
  --shadow-md: var(--shadow-md-dark);
  --shadow-lg: var(--shadow-lg-dark);
}

:root:has(> head > meta[name="color-scheme"][content="light"]) {
  color-scheme: light;
  --bg: var(--bg-light);
  --surface: var(--surface-light);
  --surface-2: var(--surface-2-light);
  --elev: var(--elev-light);
  --line: var(--line-light);
  --line-strong: var(--line-strong-light);
  --text: var(--text-light);
  --text-2: var(--text-2-light);
  --text-3: var(--text-3-light);
  --accent: var(--accent-light);
  --accent-hover: var(--accent-hover-light);
  --accent-ink: var(--accent-ink-light);
  --accent-soft: var(--accent-soft-light);
  --accent-border: var(--accent-border-light);
  --glass: var(--glass-light);
  --glass-highlight: var(--glass-highlight-light);
  --ok: var(--ok-light);
  --ok-soft: var(--ok-soft-light);
  --warn: var(--warn-light);
  --warn-soft: var(--warn-soft-light);
  --err: var(--err-light);
  --err-soft: var(--err-soft-light);
  --code-bg: var(--code-bg-light);
  --scrollbar-thumb: var(--scrollbar-thumb-light);
  --scrollbar-track: var(--scrollbar-track-light);
  --shadow-sm: var(--shadow-sm-light);
  --shadow-md: var(--shadow-md-light);
  --shadow-lg: var(--shadow-lg-light);
}

@supports (color: light-dark(white, black)) {
  :root {
    --bg: light-dark(var(--bg-light), var(--bg-dark));
    --surface: light-dark(var(--surface-light), var(--surface-dark));
    --surface-2: light-dark(var(--surface-2-light), var(--surface-2-dark));
    --elev: light-dark(var(--elev-light), var(--elev-dark));
    --line: light-dark(var(--line-light), var(--line-dark));
    --line-strong: light-dark(var(--line-strong-light), var(--line-strong-dark));
    --text: light-dark(var(--text-light), var(--text-dark));
    --text-2: light-dark(var(--text-2-light), var(--text-2-dark));
    --text-3: light-dark(var(--text-3-light), var(--text-3-dark));
    --accent: light-dark(var(--accent-light), var(--accent-dark));
    --accent-hover: light-dark(var(--accent-hover-light), var(--accent-hover-dark));
    --accent-ink: light-dark(var(--accent-ink-light), var(--accent-ink-dark));
    --accent-soft: light-dark(var(--accent-soft-light), var(--accent-soft-dark));
    --accent-border: light-dark(var(--accent-border-light), var(--accent-border-dark));
    --glass: light-dark(var(--glass-light), var(--glass-dark));
    --glass-highlight: light-dark(var(--glass-highlight-light), var(--glass-highlight-dark));
    --ok: light-dark(var(--ok-light), var(--ok-dark));
    --ok-soft: light-dark(var(--ok-soft-light), var(--ok-soft-dark));
    --warn: light-dark(var(--warn-light), var(--warn-dark));
    --warn-soft: light-dark(var(--warn-soft-light), var(--warn-soft-dark));
    --err: light-dark(var(--err-light), var(--err-dark));
    --err-soft: light-dark(var(--err-soft-light), var(--err-soft-dark));
    --code-bg: light-dark(var(--code-bg-light), var(--code-bg-dark));
    --scrollbar-thumb: light-dark(var(--scrollbar-thumb-light), var(--scrollbar-thumb-dark));
    --scrollbar-track: light-dark(var(--scrollbar-track-light), var(--scrollbar-track-dark));
  }
}

/* Theme toggle icon visibility (Sun shown in dark mode, Moon shown in light mode) */
.theme-icon-dark { display: none; }
.theme-icon-light { display: block; }

@media (prefers-color-scheme: dark) {
  :root:not(:has(> head > meta[name="color-scheme"][content="light"])) .theme-icon-dark { display: block; }
  :root:not(:has(> head > meta[name="color-scheme"][content="light"])) .theme-icon-light { display: none; }
}
:root:has(> head > meta[name="color-scheme"][content="dark"]) .theme-icon-dark { display: block; }
:root:has(> head > meta[name="color-scheme"][content="dark"]) .theme-icon-light { display: none; }
:root:has(> head > meta[name="color-scheme"][content="light"]) .theme-icon-dark { display: none; }
:root:has(> head > meta[name="color-scheme"][content="light"]) .theme-icon-light { display: block; }

/* Base & Reset */
*, *::before, *::after {
  box-sizing: border-box;
}

[hidden] {
  display: none !important;
}

html {
  font-size: 100%;
  block-size: 100%;
}

body {
  margin: 0;
  block-size: 100%;
  overflow: hidden;
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  font-size: 0.875rem;
  line-height: 1.5;
  text-align: start;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}

/* Custom scrollbars (never animate scrollbar-color) */
.rail-list,
.drawer-body,
.table-scroll,
.cmd-list,
.filter-row,
.type-row,
.md pre {
  scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);
  scrollbar-width: thin;
}

@supports not (scrollbar-color: auto) {
  .rail-list,
  .drawer-body,
  .table-scroll,
  .cmd-list,
  .filter-row,
  .type-row,
  .md pre {
    scrollbar-width: auto;
  }
  ::-webkit-scrollbar {
    width: 8px;
    height: 8px;
  }
  ::-webkit-scrollbar-thumb {
    background: var(--scrollbar-thumb);
    border-radius: 4px;
  }
  ::-webkit-scrollbar-track {
    background: var(--scrollbar-track);
  }
}

/* Focus Indicators */
:where(a, button, input, select, textarea, summary, [tabindex]):focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

/* Visually Hidden & Skip Link */
.visually-hidden:where(:not(:focus-within, :active)) {
  position: absolute !important;
  clip-path: inset(50%) !important;
  overflow: hidden !important;
  width: 1px !important;
  height: 1px !important;
  margin: -1px !important;
  padding: 0 !important;
  border: 0 !important;
  white-space: nowrap !important;
}

.skip-link:focus-visible {
  position: fixed;
  inset-block-start: 0.625rem;
  inset-inline-start: 0.625rem;
  z-index: 1000;
  padding: 0.5rem 0.875rem;
  background: var(--surface);
  color: var(--text);
  border: 2px solid var(--accent);
  border-radius: var(--radius);
  font-weight: 600;
  font-size: 0.8125rem;
  text-decoration: none;
  box-shadow: var(--shadow-md);
}

/* ── App Shell ──────────────────────────────────────────────────────────── */
.app {
  display: grid;
  grid-template-rows: minmax(3.125rem, auto) minmax(0, 1fr);
  grid-template-columns: 18.75rem minmax(0, 1fr);
  block-size: 100vh;
  block-size: 100dvh;
  inline-size: 100%;
  overflow: hidden;
  background: var(--bg);
}

.app.rail-collapsed {
  grid-template-columns: 0px minmax(0, 1fr);
}

.app.rail-collapsed .rail {
  border-inline-end-width: 0;
  visibility: hidden;
  pointer-events: none;
}

/* ── Top Architectural Bar ──────────────────────────────────────────────── */
.topbar {
  grid-column: 1 / -1;
  grid-row: 1;
  display: flex;
  align-items: center;
  gap: 0.625rem;
  padding: 0.375rem 0.875rem;
  background: var(--surface);
  border-block-end: 1px solid var(--line);
  z-index: 20;
  min-inline-size: 0;
}

.brand {
  display: flex;
  align-items: center;
  gap: 0.4375rem;
  flex-shrink: 0;
}

.brand-emblem {
  inline-size: 1.25rem;
  block-size: 1.25rem;
  display: block;
  flex-shrink: 0;
  color: var(--text);
}

.wordmark {
  margin: 0;
  font-size: 0.9375rem;
  font-weight: 680;
  letter-spacing: -0.025em;
  color: var(--text);
  line-height: 1.2;
  white-space: nowrap;
}

.brand-sub {
  display: inline-flex;
  align-items: center;
  padding: 0.0625rem 0.375rem;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--surface-2);
  color: var(--text-3);
  font-family: var(--mono);
  font-size: 0.625rem;
  font-weight: 650;
  letter-spacing: 0.08em;
  line-height: 1.3;
  text-transform: uppercase;
  white-space: nowrap;
}

.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.3125rem;
  padding: 0.125rem 0.5rem;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--surface-2);
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-weight: 550;
  color: var(--text-2);
  line-height: 1.2;
  white-space: nowrap;
}

.live-pip {
  inline-size: 0.4375rem;
  block-size: 0.4375rem;
  border-radius: 50%;
  background: var(--ok);
  flex-shrink: 0;
}

.status-pill.off,
.status-pill:has(.live-pip.off) {
  border-color: var(--err);
  border-color: color-mix(in oklab, var(--err) 38%, var(--line));
  background: var(--err-soft);
  color: var(--err);
}

.live-pip.off {
  background: var(--err);
}

/* Telemetry Strip — Ultra-Clean Monochrome */
.stat-strip {
  display: flex;
  align-items: center;
  gap: 0.5625rem;
  padding-inline-start: 0.6875rem;
  border-inline-start: 1px solid var(--line);
  font-family: var(--mono);
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
  overflow: hidden;
  flex-shrink: 1;
  min-inline-size: 0;
}

.metric {
  display: inline-flex;
  align-items: baseline;
  gap: 0.25rem;
  white-space: nowrap;
}

.metric b {
  color: var(--text-2);
  font-weight: 600;
}

.metric b.hi {
  color: var(--text);
}

.metric-btn {
  appearance: none;
  align-items: center;
  min-block-size: 1.625rem;
  padding: 0.125rem 0.4375rem;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-3);
  font: inherit;
  cursor: pointer;
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.metric-btn:hover {
  background: var(--elev);
  border-color: var(--line-strong);
  color: var(--text);
}

.metric-alerts.has-alerts,
.metric-alerts:has(.ev-sig) {
  background: var(--warn-soft);
  border-color: var(--warn);
  border-color: color-mix(in oklab, var(--warn) 36%, var(--line));
  color: var(--warn);
  color: color-mix(in oklab, var(--warn) 76%, var(--text));
  font-weight: 600;
}

.metric-alerts.has-alerts b,
.metric-alerts:has(.ev-sig) b {
  color: var(--warn);
}

.metric-alerts.has-alerts:hover,
.metric-alerts:has(.ev-sig):hover {
  background: var(--warn-soft);
  border-color: var(--warn);
}

.metric-alerts.has-severe {
  background: var(--err-soft);
  border-color: var(--err);
  border-color: color-mix(in oklab, var(--err) 40%, var(--line));
  color: var(--err);
}

.metric-alerts.has-severe b {
  color: var(--err);
}

.metric-saved {
  align-items: center;
  padding: 0.125rem 0.4375rem;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.metric-saved b.hi {
  color: var(--text-2);
}

.metric-saved.has-savings {
  background: var(--surface-2);
  background: color-mix(in oklab, var(--ok) 6%, var(--surface-2));
  border-color: var(--line);
  border-color: color-mix(in oklab, var(--ok) 22%, var(--line));
  color: var(--text-2);
}

.metric-saved.has-savings b.hi {
  color: var(--text);
  color: color-mix(in oklab, var(--ok) 58%, var(--text-2));
}

/* Search + Command Palette Trigger */
.search-wrap {
  margin-inline-start: auto;
  position: relative;
  display: flex;
  align-items: center;
  inline-size: min(21rem, 25vw);
  min-inline-size: 10.5rem;
  flex-shrink: 1;
}

.search-icon {
  position: absolute;
  inset-inline-start: 0.625rem;
  inline-size: 0.9375rem;
  block-size: 0.9375rem;
  color: var(--text-3);
  pointer-events: none;
}

.search-wrap input {
  inline-size: 100%;
  min-block-size: 2rem;
  padding: 0.25rem 4.125rem 0.25rem 2rem;
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  font-family: var(--sans);
  font-size: 0.8125rem;
  line-height: 1.4;
  transition: border-color 0.12s ease, background-color 0.12s ease;
}

.search-wrap input::placeholder {
  color: var(--text-3);
}

.search-wrap input:hover {
  border-color: var(--line-strong);
}

.search-wrap input:focus-visible {
  border-color: var(--text-3);
  background: var(--surface);
}

.kbd-btn {
  position: absolute;
  inset-inline-end: 0.25rem;
  min-block-size: 1.5rem;
  padding: 0.125rem 0.4375rem;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--surface-2);
  color: var(--text-3);
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-weight: 550;
  line-height: 1.2;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}

.kbd-btn:hover {
  background: var(--elev);
  color: var(--text);
  border-color: var(--line-strong);
}

/* Segmented Workspace View Switcher */
.view-switch {
  display: inline-flex;
  align-items: stretch;
  padding: 0.125rem;
  gap: 0.125rem;
  background: var(--surface-2);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  flex-shrink: 0;
}

.seg-btn {
  min-block-size: 1.75rem;
  padding: 0.1875rem 0.625rem;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-2);
  font-family: var(--sans);
  font-size: 0.75rem;
  font-weight: 550;
  line-height: 1.3;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}

.seg-btn:hover {
  color: var(--text);
  background: var(--elev);
}

.seg-btn.active {
  background: var(--surface);
  color: var(--text);
  border-color: var(--line-strong);
  box-shadow: var(--shadow-sm);
}

/* Primary Buttons & Icon Buttons */
.actions {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  flex-shrink: 0;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.375rem;
  min-block-size: 2rem;
  padding: 0.25rem 0.6875rem;
  border-radius: var(--radius);
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text-2);
  font-family: var(--sans);
  font-size: 0.8125rem;
  font-weight: 550;
  line-height: 1.3;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}

.btn svg {
  inline-size: 0.9375rem;
  block-size: 0.9375rem;
  flex-shrink: 0;
}

.btn:hover {
  background: var(--elev);
  color: var(--text);
  border-color: var(--line-strong);
}

.btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.btn.active {
  background: var(--accent-soft);
  color: var(--text);
  border-color: var(--accent-border);
}

.btn.accent {
  background: var(--accent);
  color: var(--accent-ink);
  border-color: var(--accent);
  font-weight: 600;
}

.btn.accent:hover {
  background: var(--accent-hover);
  border-color: var(--accent-hover);
  color: var(--accent-ink);
}

.btn.sm {
  min-block-size: 1.75rem;
  padding: 0.1875rem 0.5625rem;
  font-size: 0.75rem;
}

.icon-btn {
  min-inline-size: 2rem;
  padding: 0.25rem;
}

.icon-btn.sm {
  min-inline-size: 1.75rem;
  min-block-size: 1.75rem;
  padding: 0.1875rem;
}

/* ── Left Vault Index Rail ──────────────────────────────────────────────── */
.rail {
  grid-column: 1;
  grid-row: 2;
  display: flex;
  flex-direction: column;
  min-block-size: 0;
  overflow: hidden;
  background: var(--surface);
  border-inline-end: 1px solid var(--line);
}

.rail-tabs {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  padding: 0.375rem 0.5rem 0;
  gap: 0.125rem;
  border-block-end: 1px solid var(--line);
  background: var(--surface);
}

.rail-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.25rem;
  min-block-size: 2rem;
  padding: 0.3125rem 0.25rem 0.4375rem;
  border: 0;
  border-block-end: 2px solid transparent;
  margin-block-end: -1px;
  background: transparent;
  color: var(--text-3);
  font-family: var(--sans);
  font-size: 0.75rem;
  font-weight: 550;
  line-height: 1.25;
  cursor: pointer;
  white-space: nowrap;
  transition: color 0.12s ease, border-color 0.12s ease;
}

.rail-tab:hover {
  color: var(--text);
}

.rail-tab.active,
.rail-tab[aria-selected="true"] {
  color: var(--text);
  border-block-end-color: var(--accent);
}

.tab-count {
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
  background: var(--surface-2);
  padding: 0.0625rem 0.3125rem;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
}

.rail-tab.active .tab-count,
.rail-tab[aria-selected="true"] .tab-count {
  color: var(--text);
  background: var(--elev);
  border-color: var(--line-strong);
}

.rail-filters {
  display: flex;
  flex-direction: column;
  border-block-end: 1px solid var(--line);
  background: var(--surface-2);
}

.filter-row {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.4375rem 0.5rem;
  overflow-x: auto;
  border-block-end: 1px solid var(--line);
}

.filter-row:empty {
  display: none;
}

.filter-bar {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 0.375rem;
  padding: 0.4375rem 0.5rem;
  min-inline-size: 0;
}

.type-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem;
  min-inline-size: 0;
}

.ftag,
.type-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.3125rem;
  min-block-size: 1.625rem;
  padding: 0.125rem 0.5rem;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--text-2);
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-weight: 500;
  line-height: 1.3;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background-color 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}

.ftag:hover,
.type-chip:hover {
  color: var(--text);
  background: var(--elev);
  border-color: var(--line-strong);
}

.ftag.active,
.type-chip.active {
  color: var(--text);
  background: var(--accent-soft);
  border-color: var(--accent-border);
  font-weight: 600;
}

.sort-wrap {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
}

.sort-wrap select {
  min-block-size: 1.75rem;
  padding: 0.125rem 0.4375rem;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text-2);
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-weight: 500;
  cursor: pointer;
}

.sort-wrap select:hover {
  color: var(--text);
  border-color: var(--text-3);
}

.rail-list {
  flex: 1;
  min-block-size: 0;
  overflow-y: auto;
  padding: 0.375rem;
  display: flex;
  flex-direction: column;
  gap: 0.1875rem;
}

/* Rail Rows — Crisp Neutral Monochrome Cards */
.row {
  appearance: none;
  inline-size: 100%;
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  padding: 0.5625rem 0.6875rem;
  border: 1px solid transparent;
  border-radius: var(--radius);
  background: transparent;
  color: var(--text);
  font-family: var(--sans);
  text-align: start;
  cursor: pointer;
  overflow-wrap: break-word;
  transition: background-color 0.12s ease, border-color 0.12s ease;
}

.row:hover {
  background: var(--surface-2);
  border-color: var(--line);
}

.row.selected {
  background: var(--elev);
  border-color: var(--line-strong);
  box-shadow: inset 2px 0 0 var(--text);
}

.row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  min-inline-size: 0;
}

.row-title {
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--text);
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-inline-size: 0;
}

.row-kind {
  font-family: var(--mono);
  font-size: 0.6875rem;
  color: var(--text-3);
  flex-shrink: 0;
}

.row-sub {
  font-size: 0.75rem;
  color: var(--text-2);
  line-height: 1.44;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.row-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.1875rem 0.4375rem;
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
  line-height: 1.35;
  min-inline-size: 0;
  text-wrap: pretty;
}

.row-time {
  white-space: nowrap;
  flex-shrink: 0;
}

.row-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem;
  flex-shrink: 0;
}

/* Monochrome Hairline Glyphs (zero colored dots) */
.type-dot {
  display: none;
}

.legend-glyph,
.type-glyph {
  display: inline-block;
  inline-size: 0.75rem;
  block-size: 0.75rem;
  flex-shrink: 0;
  color: currentColor;
}

/* Badges — Neutral Monochrome + Muted Functional Status Only */
.badge {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.0625rem 0.4375rem;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--surface-2);
  color: var(--text-2);
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-weight: 550;
  line-height: 1.35;
  white-space: nowrap;
}

.badge-type {
  background: var(--surface-2);
  color: var(--text-2);
  border-color: var(--line);
}

.badge-ok {
  background: var(--ok-soft);
  color: var(--ok);
  color: color-mix(in oklab, var(--ok) 72%, var(--text));
  border-color: var(--ok);
  border-color: color-mix(in oklab, var(--ok) 32%, var(--line));
}

.badge-warn {
  background: var(--warn-soft);
  color: var(--warn);
  color: color-mix(in oklab, var(--warn) 72%, var(--text));
  border-color: var(--warn);
  border-color: color-mix(in oklab, var(--warn) 34%, var(--line));
}

.badge-err {
  background: var(--err-soft);
  color: var(--err);
  color: color-mix(in oklab, var(--err) 78%, var(--text));
  border-color: var(--err);
  border-color: color-mix(in oklab, var(--err) 36%, var(--line));
}

.badge-accent {
  background: var(--accent-soft);
  color: var(--text);
  border-color: var(--accent-border);
}

.ev-ok { color: var(--ok); }
.ev-warn { color: var(--warn); }
.ev-err { color: var(--err); }
.ev-sig { color: var(--warn); }

/* Visual Retention Meter — Understated Neutral + Muted Status */
.ret-cell {
  display: inline-flex;
  align-items: center;
  gap: 0.4375rem;
  vertical-align: middle;
}

.ret-bar {
  display: inline-block;
  inline-size: 3rem;
  block-size: 0.3125rem;
  border-radius: 999px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  overflow: hidden;
  flex-shrink: 0;
}

.ret-fill {
  display: block;
  block-size: 100%;
  border-radius: 999px;
  background: var(--text-2);
  transition: width 0.2s ease, inline-size 0.2s ease;
}

.ret-fill.ret-hi {
  background: var(--text-2);
}

.ret-fill.ret-mid {
  background: var(--warn);
}

.ret-fill.ret-lo {
  background: var(--err);
}

.ret-val {
  font-family: var(--mono);
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
  font-weight: 550;
  color: var(--text-2);
  min-inline-size: 2.375rem;
  text-align: end;
}

/* Ops Groups & Empty State */
.ops-group {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  padding-block-end: 0.625rem;
  margin-block-end: 0.375rem;
  border-block-end: 1px solid var(--line);
}

.ops-group:last-child {
  border-block-end: 0;
  margin-block-end: 0;
}

.ops-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.3125rem 0.5rem;
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-weight: 650;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-3);
}

.ops-head-actions {
  display: flex;
  align-items: center;
  gap: 0.25rem;
}

.empty-state {
  padding: 1.25rem 0.875rem;
  text-align: center;
  color: var(--text-3);
  font-size: 0.8125rem;
  line-height: 1.5;
  border: 1px dashed var(--line-strong);
  border-radius: var(--radius);
  background: var(--surface-2);
  margin: 0.25rem;
}

/* ── Main Viewport (Graph / Split / Table) ──────────────────────────────── */
.viewport {
  grid-column: 2;
  grid-row: 2;
  position: relative;
  min-inline-size: 0;
  min-block-size: 0;
  overflow: hidden;
  background: var(--bg);
}

.viewport:focus {
  outline: none;
}

.viewport:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

#stage {
  position: absolute;
  inset: 0;
  inline-size: 100%;
  block-size: 100%;
  display: block;
  cursor: grab;
  touch-action: none;
}

#stage:active {
  cursor: grabbing;
}

/* Shared Frosted Neutral Surface for Floating Overlays */
.vp-legend,
.vp-dock-left,
.vp-dock-right,
.agent-banner,
.vp-hud,
.hover-card {
  background: var(--glass);
  -webkit-backdrop-filter: blur(12px);
  backdrop-filter: blur(12px);
  border: 1px solid var(--line-strong);
  box-shadow: var(--shadow-md);
}

@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
  .vp-legend,
  .vp-dock-left,
  .vp-dock-right,
  .agent-banner,
  .vp-hud,
  .hover-card {
    background: var(--surface);
  }
}

/* Interactive Monochrome Viewport Legend */
.vp-legend {
  position: absolute;
  inset-inline-start: 0.875rem;
  inset-block-start: 0.75rem;
  z-index: 10;
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.125rem;
  padding: 0.1875rem;
  border-radius: var(--radius-lg);
  font-family: var(--mono);
  font-size: 0.6875rem;
  color: var(--text-2);
  pointer-events: auto;
}

.legend-item {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 0.3125rem;
  min-block-size: 1.625rem;
  padding: 0.125rem 0.5rem;
  border: 1px solid transparent;
  border-radius: var(--radius);
  background: transparent;
  color: var(--text-2);
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-weight: 500;
  line-height: 1.25;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.legend-item .legend-glyph {
  color: var(--text-3);
}

.legend-item:hover {
  background: var(--elev);
  border-color: var(--line-strong);
  color: var(--text);
}

.legend-item:hover .legend-glyph {
  color: var(--text);
}

.legend-item.active,
.legend-item[aria-pressed="true"] {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--text);
  font-weight: 600;
}

.legend-item.active .legend-glyph,
.legend-item[aria-pressed="true"] .legend-glyph {
  color: var(--text);
}

/* Spatial HUD Telemetry Chip (top-right; yields cleanly to active Agent Banner) */
.vp-hud {
  position: absolute;
  inset-inline-end: 0.875rem;
  inset-block-start: 0.75rem;
  z-index: 10;
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.3125rem 0.6875rem;
  border-radius: var(--radius-lg);
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--text-2);
  pointer-events: none;
  white-space: nowrap;
  transition: opacity 0.18s ease, visibility 0.18s ease;
}

.vp-hud:empty {
  display: none;
}

.vp-hud b,
.vp-hud strong {
  color: var(--text);
  font-weight: 600;
}

.viewport:has(.agent-banner.live) .vp-hud {
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
}

/* Live Agent Telemetry Banner */
.agent-banner {
  position: absolute;
  inset-inline-end: 0.875rem;
  inset-block-start: 0.75rem;
  z-index: 12;
  display: flex;
  align-items: center;
  gap: 0.5rem;
  max-inline-size: min(32rem, 52%);
  padding: 0.375rem 0.75rem;
  border-radius: var(--radius-lg);
  font-family: var(--mono);
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-2);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition: opacity 0.18s ease, visibility 0.18s ease;
}

.agent-banner.live {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  border-color: var(--accent-border);
}

.ab-dot {
  inline-size: 0.4375rem;
  block-size: 0.4375rem;
  border-radius: 50%;
  background: var(--text);
  flex-shrink: 0;
}

.ab-verb {
  color: var(--text);
  font-weight: 650;
  flex-shrink: 0;
}

.ab-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-2);
}

.ab-ms {
  color: var(--text-3);
  flex-shrink: 0;
}

/* Architecture Canvas Docks */
.vp-dock-left,
.vp-dock-right {
  position: absolute;
  inset-block-end: 0.875rem;
  z-index: 10;
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.125rem;
  padding: 0.1875rem;
  border-radius: var(--radius-lg);
}

.vp-dock-left {
  inset-inline-start: 0.875rem;
}

.vp-dock-right {
  inset-inline-end: 0.875rem;
}

.vp-dock-left .btn,
.vp-dock-right .btn {
  border-color: transparent;
  background: transparent;
  box-shadow: none;
}

.vp-dock-left .btn:hover,
.vp-dock-right .btn:hover {
  background: var(--elev);
  border-color: var(--line-strong);
}

.vp-dock-left .btn.active,
.vp-dock-right .btn.active {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--text);
}

.dock-sep {
  inline-size: 1px;
  block-size: 1.125rem;
  background: var(--line-strong);
  margin-inline: 0.1875rem;
  flex-shrink: 0;
}

/* ── Split Workspace Layout (.app.view-split) ───────────────────────────── */
.app.view-split .viewport {
  display: grid;
  grid-template-columns: minmax(18rem, 48%) minmax(22rem, 52%);
  grid-template-rows: minmax(0, 1fr);
}

.app.view-split #stage {
  position: relative;
  inset: auto;
  grid-column: 1;
  grid-row: 1;
  inline-size: 100%;
  block-size: 100%;
  min-inline-size: 0;
  min-block-size: 0;
}

.app.view-split .vp-hud {
  display: none;
}

.app.view-split .vp-legend {
  display: none;
}

.app.view-split .vp-dock-right {
  position: relative;
  inset: auto;
  grid-column: 1;
  grid-row: 1;
  align-self: start;
  justify-self: end;
  margin: 0.75rem 0.75rem 0 0;
  padding: 0.1875rem;
  gap: 0.125rem;
}

.app.view-split .vp-dock-right .btn.sm {
  min-block-size: 1.5rem;
  padding: 0.125rem 0.4375rem;
  font-size: 0.6875rem;
}

.app.view-split .agent-banner {
  position: relative;
  inset: auto;
  transform: none;
  grid-column: 1;
  grid-row: 1;
  align-self: start;
  justify-self: end;
  margin: 3.125rem 0.75rem 0 0.75rem;
  max-inline-size: calc(100% - 1.5rem);
}

.app.view-split .vp-dock-left {
  position: relative;
  inset: auto;
  grid-column: 1;
  grid-row: 1;
  align-self: end;
  justify-self: start;
  margin: 0 0.75rem 0.75rem 0.75rem;
  padding: 0.1875rem;
  gap: 0.125rem;
  max-inline-size: calc(100% - 1.5rem);
}

.app.view-split .vp-dock-left .btn.sm {
  min-block-size: 1.5625rem;
  padding: 0.125rem 0.375rem;
  font-size: 0.6875rem;
}

.app.view-split .vp-dock-left .icon-btn.sm {
  min-inline-size: 1.5625rem;
  min-block-size: 1.5625rem;
  padding: 0.125rem;
}

.app.view-split .drawer {
  position: relative;
  inset: auto;
  grid-column: 2;
  grid-row: 1;
  inline-size: 100%;
  max-inline-size: none;
  transform: none;
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  border-inline-start: 1px solid var(--line-strong);
  box-shadow: none;
}

.app.view-split .drawer.wide {
  grid-column: 1 / -1;
  z-index: 15;
  border-inline-start: 0;
}

/* ── Table Workspace Layout (.app.view-table) ───────────────────────────── */
.app.view-table #stage,
.app.view-table .vp-legend,
.app.view-table .vp-hud,
.app.view-table .vp-dock-left,
.app.view-table .vp-dock-right {
  display: none;
}

.table-view {
  position: absolute;
  inset: 0;
  z-index: 8;
  display: flex;
  flex-direction: column;
  min-block-size: 0;
  background: var(--bg);
}

.table-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.5rem 1rem;
  padding: 0.875rem 1.25rem;
  background: var(--surface);
  border-block-end: 1px solid var(--line);
}

.table-title {
  margin: 0;
  font-size: 1rem;
  font-weight: 650;
  letter-spacing: -0.02em;
  color: var(--text);
  text-wrap: balance;
}

.table-hint {
  font-family: var(--mono);
  font-size: 0.75rem;
  color: var(--text-3);
}

.table-scroll {
  flex: 1;
  min-block-size: 0;
  overflow: auto;
  padding: 0;
  background: var(--surface);
}

.data-table {
  inline-size: 100%;
  min-inline-size: 48rem;
  border-collapse: separate;
  border-spacing: 0;
  font-size: 0.8125rem;
  font-variant-numeric: tabular-nums;
}

.data-table thead {
  position: sticky;
  inset-block-start: 0;
  z-index: 2;
}

.data-table th {
  padding: 0.625rem 0.875rem;
  text-align: start;
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-weight: 650;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-2);
  background: var(--surface-2);
  border-block-end: 1px solid var(--line-strong);
  white-space: nowrap;
  text-wrap: balance;
  user-select: none;
}

.data-table th[data-sort] {
  cursor: pointer;
  transition: color 0.12s ease, background-color 0.12s ease;
}

.data-table th[data-sort]:hover {
  color: var(--text);
  background: var(--elev);
}

.data-table th[data-sort]::after {
  content: "";
  display: inline-block;
  margin-inline-start: 0.375rem;
  font-size: 0.625rem;
  color: var(--text);
}

.data-table th.sort-asc::after,
.data-table th[aria-sort="ascending"]::after {
  content: "▲";
  content: "▲" / "";
}

.data-table th.sort-desc::after,
.data-table th[aria-sort="descending"]::after {
  content: "▼";
  content: "▼" / "";
}

.data-table th.sort-asc,
.data-table th.sort-desc,
.data-table th[aria-sort] {
  color: var(--text);
}

.data-table th.num,
.data-table td.num {
  text-align: end;
  font-variant-numeric: tabular-nums;
  font-family: var(--mono);
}

.data-table td.num .ret-cell {
  justify-content: flex-end;
}

.data-table tbody tr {
  cursor: pointer;
  transition: background-color 0.1s ease;
}

.data-table tbody tr:hover {
  background: var(--surface-2);
}

.data-table tbody tr:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
  background: var(--accent-soft);
}

.data-table tbody tr.selected {
  background: var(--accent-soft);
}

.data-table td {
  padding: 0.625rem 0.875rem;
  border-block-end: 1px solid var(--line);
  color: var(--text-2);
  vertical-align: middle;
  overflow-wrap: break-word;
}

.data-table td:first-child {
  font-weight: 600;
  color: var(--text);
  max-inline-size: 24rem;
}

/* ── Editorial Reader Drawer ────────────────────────────────────────────── */
.drawer {
  position: absolute;
  inset-block: 0;
  inset-inline-end: 0;
  inline-size: min(33.5rem, 94%);
  background: var(--surface);
  border-inline-start: 1px solid var(--line-strong);
  display: flex;
  flex-direction: column;
  z-index: 15;
  transform: translateX(0);
  opacity: 1;
  visibility: visible;
  box-shadow: var(--shadow-lg);
  transition: transform 0.18s ease, opacity 0.15s ease, visibility 0.18s ease;
}

.drawer.closed {
  transform: translateX(100%);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
}

.drawer.wide {
  inline-size: 100%;
  border-inline-start: 0;
  box-shadow: none;
}

.drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.5rem;
  padding: 0.5625rem 1rem;
  border-block-end: 1px solid var(--line);
  background: var(--surface-2);
  flex-shrink: 0;
}

.drawer-head-left {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-inline-size: 0;
}

.drawer-id {
  font-family: var(--mono);
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.drawer-head-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.3125rem;
}

.drawer-body {
  flex: 1;
  min-block-size: 0;
  overflow-y: auto;
  padding: 1.5rem 1.75rem 3rem;
  overflow-wrap: break-word;
}

.doc-article {
  inline-size: 100%;
}

.drawer.wide .drawer-body {
  padding-inline: 2rem;
}

.drawer.wide .doc-article,
.drawer.wide .drawer-body > * {
  max-inline-size: 66ch;
  margin-inline: auto;
}

.doc-header {
  margin-block-end: 1.25rem;
}

.doc-title {
  margin: 0 0 0.625rem;
  font-size: clamp(1.25rem, 1.05rem + 0.6vw, 1.625rem);
  font-weight: 680;
  letter-spacing: -0.025em;
  line-height: 1.22;
  color: var(--text);
  text-wrap: balance;
}

.doc-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.375rem;
  margin-block-end: 0.875rem;
  font-family: var(--mono);
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
}

:where(.doc-meta > span:not(.badge)) {
  padding: 0.125rem 0.4375rem;
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--text-2);
}

.doc-meta > .ret-cell {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  padding: 0.125rem 0.5rem;
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  border: 1px solid var(--line);
}

.doc-tldr {
  padding: 0.75rem 0.9375rem;
  margin-block-end: 1.25rem;
  border-inline-start: 2px solid var(--text-3);
  border-radius: 0 var(--radius) var(--radius) 0;
  background: var(--surface-2);
  color: var(--text-2);
  font-size: 0.875rem;
  line-height: 1.6;
  text-wrap: pretty;
}

/* Token Distribution & Section Jump TOC */
.tok-block {
  margin-block-end: 1.375rem;
  padding: 0.75rem 0.875rem;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--surface-2);
}

.tok-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-3);
  margin-block-end: 0.5rem;
}

.tok-bar {
  display: flex;
  block-size: 0.375rem;
  gap: 2px;
  border-radius: var(--radius-sm);
  overflow: hidden;
  margin-block-end: 0.625rem;
  background: var(--elev);
}

.tok-seg {
  background: var(--line-strong);
  cursor: pointer;
  transition: background-color 0.12s ease;
}

.tok-seg:nth-child(3n + 2) {
  background: var(--text-3);
}

.tok-seg:nth-child(3n + 3) {
  background: var(--text-2);
  background: color-mix(in oklab, var(--text-2) 60%, var(--line-strong));
}

.tok-seg:hover {
  background: var(--text);
}

.toc-list {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3125rem;
}

.toc-pill {
  appearance: none;
  min-block-size: 1.625rem;
  padding: 0.125rem 0.5rem;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text-2);
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-weight: 500;
  line-height: 1.3;
  cursor: pointer;
  transition: border-color 0.12s ease, color 0.12s ease, background-color 0.12s ease;
}

.toc-pill:hover {
  color: var(--text);
  border-color: var(--text-3);
  background: var(--elev);
}

/* ── Editorial Markdown Typography (.md) ────────────────────────────────── */
.md {
  font-size: 0.9375rem;
  line-height: 1.68;
  color: var(--text-2);
  overflow-wrap: break-word;
}

.md h1,
.md h2,
.md h3,
.md h4 {
  margin: 1.5rem 0 0.625rem;
  font-weight: 650;
  letter-spacing: -0.02em;
  line-height: 1.3;
  color: var(--text);
  text-wrap: balance;
  scroll-margin-top: 1rem;
}

.md h1 {
  font-size: 1.25rem;
  padding-block-end: 0.375rem;
  border-block-end: 1px solid var(--line);
}

.md h2 {
  font-size: 1.0625rem;
  padding-block-end: 0.3125rem;
  border-block-end: 1px solid var(--line);
}

.md h3 {
  font-size: 0.9375rem;
  color: var(--text);
}

.md p {
  margin: 0 0 0.875rem;
  text-wrap: pretty;
}

.md strong {
  color: var(--text);
  font-weight: 650;
}

.md em {
  font-style: italic;
}

.md a {
  color: var(--text);
  text-decoration: underline;
  text-decoration-color: var(--text-3);
  text-underline-offset: 0.1875rem;
  text-decoration-thickness: 1px;
}

.md a:hover {
  text-decoration-color: var(--text);
  text-decoration-thickness: 1.5px;
}

.md ul,
.md ol {
  margin: 0 0 1rem;
  padding-inline-start: 1.375rem;
}

.md li {
  margin-block-end: 0.3125rem;
}

.md li::marker {
  color: var(--text-3);
}

.md blockquote {
  margin: 1rem 0;
  padding: 0.625rem 0.9375rem;
  border-inline-start: 2px solid var(--line-strong);
  background: var(--surface-2);
  border-radius: 0 var(--radius) var(--radius) 0;
  color: var(--text-2);
  text-wrap: pretty;
}

.md blockquote p:last-child {
  margin-block-end: 0;
}

.md hr {
  border: 0;
  border-block-start: 1px solid var(--line);
  margin: 1.375rem 0;
}

.md code {
  font-family: var(--mono);
  font-size: 0.8125rem;
  padding: 0.125rem 0.3125rem;
  background: var(--surface-2);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  color: var(--text);
}

.md pre {
  margin: 0;
  padding: 0.875rem 1rem;
  overflow-x: auto;
  background: var(--code-bg);
  font-family: var(--mono);
  font-size: 0.8125rem;
  line-height: 1.55;
  color: var(--text);
}

.md > pre {
  margin: 0.875rem 0 1.125rem;
  border: 1px solid var(--line);
  border-radius: var(--radius);
}

.md pre code {
  background: transparent;
  border: 0;
  padding: 0;
  font-size: inherit;
  color: inherit;
}

/* Enhanced Code Block Chrome */
.code-block {
  margin: 0.875rem 0 1.125rem;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius);
  overflow: hidden;
  background: var(--code-bg);
}

.code-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.3125rem 0.625rem 0.3125rem 0.875rem;
  background: var(--surface-2);
  border-block-end: 1px solid var(--line);
}

.code-lang {
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-weight: 650;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-3);
}

.copy-code-btn {
  min-block-size: 1.625rem;
  padding: 0.125rem 0.5rem;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text-2);
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-weight: 550;
  cursor: pointer;
  transition: background-color 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}

.copy-code-btn:hover {
  background: var(--elev);
  color: var(--text);
  border-color: var(--text-3);
}

/* Markdown Tables */
.md table {
  inline-size: 100%;
  border-collapse: collapse;
  margin: 1rem 0 1.25rem;
  font-size: 0.8125rem;
  font-variant-numeric: tabular-nums;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius);
  overflow: hidden;
}

.md th,
.md td {
  padding: 0.5rem 0.6875rem;
  text-align: start;
  border: 1px solid var(--line);
}

.md th {
  background: var(--surface-2);
  color: var(--text);
  font-family: var(--mono);
  font-size: 0.75rem;
  font-weight: 650;
  text-wrap: balance;
}

/* Task Checklists */
.task-item {
  list-style: none;
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
  margin-inline-start: -1.125rem;
}

.task-check {
  display: inline-grid;
  place-items: center;
  inline-size: 1rem;
  block-size: 1rem;
  margin-block-start: 0.3125rem;
  border-radius: var(--radius-sm);
  border: 1.5px solid var(--line-strong);
  background: var(--surface);
  color: var(--accent-ink);
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-weight: 700;
  flex-shrink: 0;
}

.task-check.checked,
.task-item input[type="checkbox"]:checked {
  background: var(--accent);
  border-color: var(--accent);
}

/* Wikilinks — Crisp Neutral Monochrome */
.wikilink {
  display: inline;
  padding: 0.0625rem 0.375rem;
  border-radius: var(--radius-sm);
  font-family: var(--mono);
  font-size: 0.8125rem;
  font-weight: 500;
  color: var(--text);
  background: var(--surface-2);
  border: 1px solid var(--line-strong);
  cursor: pointer;
  transition: background-color 0.12s ease, border-color 0.12s ease;
}

.wikilink:hover {
  background: var(--elev);
  border-color: var(--text-3);
}

/* Media Gallery Cards */
.media-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(11.5rem, 1fr));
  gap: 0.75rem;
  margin-block-start: 0.625rem;
}

.media-card {
  margin: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius);
  overflow: hidden;
  background: var(--surface-2);
  cursor: pointer;
  text-align: start;
  padding: 0;
  color: inherit;
  transition: border-color 0.12s ease, box-shadow 0.12s ease;
}

.media-card:hover {
  border-color: var(--text-3);
  box-shadow: var(--shadow-sm);
}

.media-thumb {
  display: block;
  inline-size: 100%;
  aspect-ratio: 16 / 10;
  object-fit: cover;
  background: var(--bg);
}

.media-cap {
  padding: 0.4375rem 0.5625rem;
  font-family: var(--mono);
  font-size: 0.6875rem;
  color: var(--text-2);
  line-height: 1.4;
  border-block-start: 1px solid var(--line);
}

/* Connected Links & Synapses */
.links-block {
  margin-block-start: 1.5rem;
  padding-block-start: 1rem;
  border-block-start: 1px solid var(--line);
}

.links-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 0.375rem;
  margin-block-start: 0.5rem;
}

.link-chip {
  min-block-size: 1.75rem;
  padding: 0.1875rem 0.5625rem;
  border-radius: var(--radius);
  border: 1px solid var(--line-strong);
  background: var(--surface-2);
  color: var(--text-2);
  font-family: var(--mono);
  font-size: 0.75rem;
  font-weight: 500;
  cursor: pointer;
  transition: color 0.12s ease, border-color 0.12s ease, background-color 0.12s ease;
}

.link-chip:hover {
  color: var(--text);
  border-color: var(--text-3);
  background: var(--elev);
}

/* ── Hover Card & Toasts ────────────────────────────────────────────────── */
.hover-card {
  position: fixed;
  z-index: 40;
  pointer-events: none;
  display: none;
  max-inline-size: 19rem;
  padding: 0.6875rem 0.8125rem;
  border-radius: var(--radius-lg);
  overflow-wrap: break-word;
}

.hover-card.visible {
  display: block;
}

.hover-card .ht {
  display: flex;
  align-items: center;
  gap: 0.4375rem;
  font-weight: 600;
  font-size: 0.8125rem;
  color: var(--text);
  line-height: 1.3;
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hover-card .hm {
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
  margin-block-start: 0.25rem;
}

.hover-card .hd {
  font-size: 0.75rem;
  color: var(--text-2);
  margin-block-start: 0.375rem;
  line-height: 1.45;
}

.toast-region {
  position: fixed;
  inset-inline-end: 0.875rem;
  inset-block-end: 4rem;
  z-index: 60;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 0.5rem;
  pointer-events: none;
  max-inline-size: min(24rem, calc(100vw - 2rem));
}

.toast {
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.5625rem 0.875rem;
  border-radius: var(--radius);
  border: 1px solid var(--line-strong);
  border-inline-start-width: 2px;
  background: var(--surface);
  color: var(--text);
  font-size: 0.8125rem;
  font-weight: 500;
  line-height: 1.4;
  box-shadow: var(--shadow-md);
  overflow-wrap: break-word;
}

.toast-ok {
  border-inline-start-color: var(--ok);
}

.toast-warn {
  border-inline-start-color: var(--warn);
}

.toast-err {
  border-inline-start-color: var(--err);
}

/* ── Native Modal Dialogs ───────────────────────────────────────────────── */
dialog {
  padding: 0;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-lg);
  background: var(--surface);
  color: var(--text);
  inline-size: min(34rem, 94vw);
  max-block-size: min(88dvh, 48rem);
  box-shadow: var(--shadow-lg);
  overflow: hidden;
}

dialog:modal {
  overscroll-behavior: contain;
}

dialog::backdrop {
  background: rgba(0, 0, 0, 0.56);
  -webkit-backdrop-filter: blur(4px);
  backdrop-filter: blur(4px);
  overflow: hidden;
  overscroll-behavior: contain;
}

.dlg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.75rem 1rem;
  border-block-end: 1px solid var(--line);
  background: var(--surface-2);
}

.dlg-head h1 {
  margin: 0;
  font-size: 0.9375rem;
  font-weight: 650;
  letter-spacing: -0.015em;
  color: var(--text);
  text-wrap: balance;
}

.dlg-body {
  padding: 1rem;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  overflow-y: auto;
}

.dlg-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.75rem;
}

.dlg-field {
  display: flex;
  flex-direction: column;
  gap: 0.3125rem;
  min-inline-size: 0;
}

.dlg-field label {
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--text-2);
}

.dlg-body input,
.dlg-body select,
.dlg-body textarea {
  inline-size: 100%;
  min-block-size: 2.125rem;
  padding: 0.4375rem 0.625rem;
  border-radius: var(--radius);
  border: 1px solid var(--line-strong);
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  font-size: 0.8125rem;
  line-height: 1.45;
  transition: border-color 0.12s ease;
}

.dlg-body input::placeholder,
.dlg-body textarea::placeholder {
  color: var(--text-3);
}

.dlg-body input:focus-visible,
.dlg-body select:focus-visible,
.dlg-body textarea:focus-visible {
  border-color: var(--text-2);
}

.dlg-body textarea {
  font-family: var(--mono);
  font-size: 0.8125rem;
  line-height: 1.55;
  resize: vertical;
  min-block-size: 5rem;
}

.dlg-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.5rem;
  padding: 0.75rem 1rem;
  border-block-start: 1px solid var(--line);
  background: var(--surface-2);
}

.err {
  color: var(--err);
  font-family: var(--mono);
  font-size: 0.75rem;
  font-weight: 600;
  min-block-size: 1.125rem;
}

.err:empty {
  display: none;
}

/* Command Palette Dialog */
.cmd-dialog {
  inline-size: min(38rem, 94vw);
  max-block-size: min(76dvh, 34rem);
  overflow: hidden;
}

dialog[open].cmd-dialog {
  display: flex;
  flex-direction: column;
}

.cmd-head {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.625rem 0.75rem;
  border-block-end: 1px solid var(--line);
  background: var(--surface-2);
}

.cmd-head:focus-within {
  border-block-end-color: var(--text-3);
}

.cmd-head-icon {
  inline-size: 1rem;
  block-size: 1rem;
  color: var(--text-3);
  flex-shrink: 0;
}

.cmd-input {
  flex: 1;
  min-inline-size: 0;
  min-block-size: 2rem;
  padding: 0.25rem 0.375rem;
  border: 0;
  background: transparent;
  color: var(--text);
  font-family: var(--sans);
  font-size: 0.9375rem;
  line-height: 1.4;
}

.cmd-input::placeholder {
  color: var(--text-3);
}

.cmd-input:focus-visible {
  outline: none;
}

.cmd-list {
  flex: 1;
  min-block-size: 0;
  overflow-y: auto;
  padding: 0.5rem;
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
}

.cmd-group {
  padding: 0.5rem 0.625rem 0.25rem;
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-weight: 650;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--text-3);
}

.cmd-item {
  appearance: none;
  inline-size: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  min-block-size: 2.25rem;
  padding: 0.4375rem 0.625rem;
  border: 1px solid transparent;
  border-radius: var(--radius);
  background: transparent;
  color: var(--text);
  font-family: var(--sans);
  text-align: start;
  cursor: pointer;
}

.cmd-item:hover,
.cmd-item.active {
  background: var(--accent-soft);
  border-color: var(--accent-border);
}

.cmd-item-title {
  display: inline-flex;
  align-items: center;
  gap: 0.4375rem;
  font-size: 0.8125rem;
  font-weight: 550;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-inline-size: 0;
}

.cmd-item-meta {
  font-family: var(--mono);
  font-size: 0.6875rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
  white-space: nowrap;
  flex-shrink: 0;
}

.cmd-foot {
  display: flex;
  align-items: center;
  gap: 0.875rem;
  padding: 0.4375rem 0.875rem;
  border-block-start: 1px solid var(--line);
  background: var(--surface-2);
  font-family: var(--mono);
  font-size: 0.6875rem;
  color: var(--text-3);
}

.cmd-foot kbd {
  padding: 0.0625rem 0.3125rem;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text-2);
  font-family: var(--mono);
  font-size: 0.6875rem;
}

/* Media Lightbox Dialog */
.media-dialog {
  inline-size: min(56rem, 94vw);
  max-block-size: 90dvh;
  overflow: hidden;
}

dialog[open].media-dialog {
  display: flex;
  flex-direction: column;
}

.media-dialog-fig {
  margin: 0;
  padding: 1rem;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.75rem;
  overflow: auto;
  background: var(--bg);
}

.media-dialog-img {
  display: block;
  max-inline-size: 100%;
  max-block-size: 70dvh;
  border-radius: var(--radius);
  border: 1px solid var(--line);
}

.media-dialog-cap {
  font-family: var(--mono);
  font-size: 0.75rem;
  color: var(--text-2);
  text-align: center;
  max-inline-size: 66ch;
}

/* ── Coarse Pointer Target Size Boost ───────────────────────────────────── */
@media (pointer: coarse) {
  .btn,
  .seg-btn,
  .rail-tab,
  .ftag,
  .type-chip,
  .toc-pill,
  .link-chip,
  .copy-code-btn,
  .kbd-btn,
  .legend-item,
  .metric-btn {
    min-block-size: 2.5rem;
  }
  .icon-btn {
    min-inline-size: 2.5rem;
  }
}

/* ── Responsive Breakpoints ─────────────────────────────────────────────── */
@media (max-width: 1280px) {
  .stat-strip .metric:nth-child(3),
  .stat-strip .metric:nth-child(4),
  .stat-strip .metric:nth-child(6) {
    display: none;
  }
}

@media (max-width: 1080px) {
  .app.view-graph .vp-dock-right {
    inset-block-end: 3.75rem;
  }
  .app.view-graph .toast-region {
    inset-block-end: 6.5rem;
  }
}

@media (max-width: 960px) {
  .app {
    grid-template-columns: 0px minmax(0, 1fr);
  }
  .app .rail {
    position: fixed;
    inset-block-start: 3.125rem;
    inset-block-end: 0;
    inset-inline-start: 0;
    inline-size: min(19.5rem, 86vw);
    z-index: 25;
    box-shadow: var(--shadow-lg);
    transform: translateX(0);
    transition: transform 0.18s ease, visibility 0.18s ease;
  }
  .app.rail-collapsed .rail {
    transform: translateX(-100%);
  }
  .stat-strip,
  .vp-hud {
    display: none;
  }
  .topbar {
    flex-wrap: wrap;
    row-gap: 0.375rem;
  }
  .search-wrap {
    order: 3;
    flex-basis: 100%;
    inline-size: 100%;
    margin-inline-start: 0;
  }
  .drawer {
    inline-size: 100%;
    border-inline-start: 0;
  }
  .app.view-split .viewport {
    grid-template-columns: 1fr;
    grid-template-rows: 46% 54%;
  }
  .app.view-split .drawer {
    grid-column: 1;
    grid-row: 2;
    border-inline-start: 0;
    border-block-start: 1px solid var(--line-strong);
  }
  .app.view-graph .vp-dock-right {
    inset-block-end: auto;
    inset-block-start: 0.75rem;
  }
  .app.view-graph .vp-legend {
    max-inline-size: calc(100% - 11.5rem);
  }
  .dlg-row {
    grid-template-columns: 1fr;
  }
}

/* ── Reduced Motion ─────────────────────────────────────────────────────── */
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}

/* ── Forced Colors Mode (Windows High Contrast) ─────────────────────────── */
@media (forced-colors: active) {
  :where(a, button, input, select, textarea, summary, [tabindex]):focus-visible {
    outline: 2px solid Highlight;
    outline-offset: 2px;
  }
  .row.selected,
  .cmd-item.active,
  .data-table tbody tr.selected {
    border: 2px solid Highlight;
    box-shadow: none;
  }
  .btn.active,
  .seg-btn.active,
  .ftag.active,
  .type-chip.active,
  .legend-item.active,
  .legend-item[aria-pressed="true"],
  .metric-alerts.has-alerts,
  .metric-alerts:has(.ev-sig) {
    border: 2px solid Highlight;
  }
  .btn.accent {
    background: Highlight;
    color: HighlightText;
    border: 2px solid Highlight;
    box-shadow: none;
  }
  .cmd-head:focus-within {
    border-block-end: 2px solid Highlight;
  }
  .rail-tab.active,
  .rail-tab[aria-selected="true"] {
    border-block-end: 3px solid Highlight;
  }
  .vp-legend,
  .vp-dock-left,
  .vp-dock-right,
  .agent-banner,
  .vp-hud,
  .hover-card {
    background: Canvas;
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
    box-shadow: none;
    border: 1px solid CanvasText;
  }
  .badge,
  .brand-sub,
  .status-pill,
  .metric-saved.has-savings,
  .wikilink,
  .toast,
  .ret-bar,
  dialog {
    border: 1px solid CanvasText;
    box-shadow: none;
  }
  .ret-fill {
    background: Highlight;
  }
  .live-pip,
  .ab-dot,
  .tok-seg {
    background: CanvasText;
    border: 1px solid CanvasText;
  }
}
`;
