import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startHttpMcpServer } from "../src/mcp/http.js";
import { VaultEngine } from "../src/store/engine.js";
import { addTask } from "../src/store/workspace.js";
import { STUDIO_GRAPH_JS } from "../src/web/studio-graph.js";

const tempDirs: string[] = [];

function makeTempVault(): VaultEngine {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-brain-studio-"));
  tempDirs.push(root);
  const engine = new VaultEngine(root);
  engine.init();
  return engine;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("Spatial Vault Web Studio UI & Additive API Routes", () => {
  it("serves valid HTML/scripts and supports enriched overview, PATCH /api/note/:id, and POST /api/verify-note", async () => {
    const engine = makeTempVault();
    const handle = await startHttpMcpServer(engine, {
      host: "127.0.0.1",
      port: 0,
      watch: false,
    });
    const base = `http://127.0.0.1:${handle.port}`;

    try {
      const html = await (await fetch(`${base}/`)).text();
      expect(html).toContain("AI Brain — Spatial Vault");
      expect(html).toContain('meta name="color-scheme" content="light dark"');
      expect(html).toContain('id="stage"');
      expect(html).toContain('id="tableView"');
      expect(html).toContain('id="cmdDialog"');
      expect(html).not.toContain("innerHTML");

      // Validate EVERY inline <script> block parses cleanly
      const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g));
      expect(scripts.length).toBeGreaterThanOrEqual(2);
      for (const m of scripts) {
        expect(() => new Function(m[1]!)).not.toThrow();
      }

      // Seed a note + task + verify-note + edit via PATCH
      const created = engine.write({
        id: "con-studio-doc",
        title: "Editorial Markdown Contract",
        type: "concept",
        project: "ai-brain",
        tags: ["ui", "markdown"],
        tldr: "Renders tables, checklists, and code safely without innerHTML.",
        body: "## Spec\n- [x] Safe DOM rendering\n- [ ] Light & dark themes\n",
      });
      addTask(engine.vdb, engine.config.vaultRoot, { project: "ai-brain", title: "Ship Studio V2", priority: 1 });

      // PATCH /api/note/:id updates content & increments rev
      const patchOk = await fetch(`${base}/api/note/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Editorial Markdown Contract v2",
          body: "## Spec\n- [x] Safe DOM rendering\n- [x] Light & dark themes\n",
          expectedRev: created.rev,
        }),
      });
      expect(patchOk.status).toBe(200);
      const patched = (await patchOk.json()) as { id: string; rev: number };
      expect(patched.rev).toBe(created.rev + 1);

      // PATCH with stale expectedRev returns 409 Conflict
      const patchConflict = await fetch(`${base}/api/note/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Stale overwrite",
          body: "## Stale\nShould conflict.",
          expectedRev: 1,
        }),
      });
      expect(patchConflict.status).toBe(409);

      // POST /api/verify-note verifies the note cleanly
      const verRes = await fetch(`${base}/api/verify-note`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: created.id }),
      });
      expect(verRes.status).toBe(200);
      const verJson = (await verRes.json()) as { noteId: string; status: string };
      expect(verJson.noteId).toBe(created.id);
      expect(verJson.status).toBe("verified");

      // GET /api/overview returns tasks[] and issuesByNote map
      const overview = (await (await fetch(`${base}/api/overview`)).json()) as {
        tasks: Array<{ title: string; priority: number }>;
        issuesByNote: Record<string, string>;
      };
      expect(Array.isArray(overview.tasks)).toBe(true);
      expect(overview.tasks.some((t) => t.title === "Ship Studio V2")).toBe(true);
      expect(overview.issuesByNote).toBeTypeOf("object");
    } finally {
      await handle.close();
      engine.close();
    }
  });

  it("preserves regex whitespace escapes, drags group boxes without clipping, and animates tool calls", () => {
    // Regression guard: String.raw must preserve /\s+/g (not /s+/g which stripped lowercase 's')
    expect(STUDIO_GRAPH_JS).toContain(".replace(/\\s+/g");
    expect(STUDIO_GRAPH_JS).toContain(".replace(/\\s+$/");
    expect(STUDIO_GRAPH_JS).not.toContain("innerHTML");

    // Lightweight deterministic Canvas + DOM mock to test group dragging, collision avoidance & animations
    const canvasListeners = new Map<string, Array<(e: unknown) => void>>();
    const winListeners = new Map<string, Array<(e: unknown) => void>>();
    const rafQueue: Array<() => void> = [];
    const noop = () => {};
    const mockCtx = new Proxy(
      {
        measureText: (t: string) => ({ width: String(t).length * 7 }),
        font: "",
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        globalAlpha: 1,
        lineDashOffset: 0,
      },
      {
        get(target, prop) {
          if (prop in target) return (target as Record<string | symbol, unknown>)[prop];
          return noop;
        },
      }
    );

    const mockCanvas = {
      width: 1200,
      height: 800,
      style: { cursor: "grab" },
      parentElement: null as unknown,
      getContext: () => mockCtx,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 800 }),
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        const arr = canvasListeners.get(type) ?? [];
        arr.push(fn);
        canvasListeners.set(type, arr);
      },
      setPointerCapture: noop,
      releasePointerCapture: noop,
    };
    mockCanvas.parentElement = mockCanvas;

    const mockWindow = {
      devicePixelRatio: 1,
      innerWidth: 1200,
      innerHeight: 800,
      matchMedia: (q: string) => ({
        matches: q.includes("reduced-motion"), // immediate settlement for deterministic layout assertions
        addEventListener: noop,
      }),
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        const arr = winListeners.get(type) ?? [];
        arr.push(fn);
        winListeners.set(type, arr);
      },
    };
    const mockDocument = {
      documentElement: {},
      querySelector: () => ({ content: "dark" }),
      getElementById: () => null,
    };

    const factory = new Function(
      "window",
      "document",
      "requestAnimationFrame",
      "getComputedStyle",
      "ResizeObserver",
      "MutationObserver",
      `${STUDIO_GRAPH_JS}\nreturn createSpatialGraph;`
    ) as (
      w: unknown,
      d: unknown,
      raf: (cb: () => void) => number,
      gcs: () => { colorScheme: string },
      ro: unknown,
      mo: unknown
    ) => (c: unknown, s: Record<string, unknown>, h: Record<string, unknown>) => {
      syncPhysics: (n: unknown[], e: unknown[], syn: unknown[]) => void;
      getGroupFrames: () => Array<{ name: string; fx: number; fy: number; fw: number; fh: number; nodes: Array<{ id: string; x: number; y: number }> }>;
      worldToScreen: (wx: number, wy: number) => { sx: number; sy: number };
      fireSignal: (id: string) => void;
      startCrawlAnimation: (trace: unknown) => void;
      autoLayout: () => void;
    };

    const createSpatialGraph = factory(
      mockWindow,
      mockDocument,
      (cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      () => ({ colorScheme: "dark" }),
      undefined,
      undefined
    );

    const state: Record<string, unknown> = {
      nodes: [],
      edges: [],
      synapses: [],
      viewMode: "graph",
      showGrid: true,
      showClusters: true,
      showSynapses: true,
      followAgent: true,
      issuesByNote: {},
      agentFocus: new Map<string, { verb: string; ts: number }>(),
      agentTrail: [],
      crawlers: new Map(),
    };

    const graph = createSpatialGraph(mockCanvas, state, {});
    graph.syncPhysics(
      [
        { id: "a1", title: "AI Brain Vault", type: "project", project: "ai-brain", tldr: "Stores state in SQLite" },
        { id: "a2", title: "Progressive Disclosure", type: "concept", project: "ai-brain", tldr: "Saves prompt tokens" },
        { id: "v1", title: "VerseFlow Pipeline", type: "project", project: "verseflow", tldr: "Renders frames fast" },
        { id: "v2", title: "Worker Images", type: "decision", project: "verseflow", tldr: "Pins SHA digests" },
      ],
      [
        { source: "a1", target: "a2", relation: "links" },
        { source: "v1", target: "v2", relation: "links" },
        { source: "a1", target: "v1", relation: "links" },
      ],
      [{ source: "a2", target: "v2", weight: 0.72 }]
    );

    const beforeFrames = graph.getGroupFrames();
    expect(beforeFrames).toHaveLength(2);
    const aiBefore = beforeFrames.find((f) => f.name === "ai-brain")!;
    const vfBefore = beforeFrames.find((f) => f.name === "verseflow")!;
    const aiStartNodes = aiBefore.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y }));

    const fireCanvas = (type: string, ev: Record<string, unknown>) => {
      for (const fn of canvasListeners.get(type) ?? []) fn(ev);
    };
    const fireWin = (type: string, ev: Record<string, unknown>) => {
      for (const fn of winListeners.get(type) ?? []) fn(ev);
    };

    // Grab the ai-brain group header bar and drag it right directly onto verseflow's position
    const headerPt = graph.worldToScreen(aiBefore.fx + 60, aiBefore.fy + 16);
    const vfCenterPt = graph.worldToScreen(vfBefore.fx + vfBefore.fw * 0.5, vfBefore.fy + 16);

    fireCanvas("pointerdown", { button: 0, shiftKey: false, clientX: headerPt.sx, clientY: headerPt.sy, pointerId: 1 });
    fireWin("pointermove", { clientX: vfCenterPt.sx, clientY: vfCenterPt.sy, target: mockCanvas });
    fireWin("pointerup", { clientX: vfCenterPt.sx, clientY: vfCenterPt.sy });

    // Run frames & verify BOTH cards in ai-brain moved together AND groups have >= 30px clearance
    for (let k = 0; k < 5 && rafQueue.length > 0; k++) rafQueue.shift()!();
    const afterFrames = graph.getGroupFrames();
    const aAfter = afterFrames.find((f) => f.name === "ai-brain")!;
    const vAfter = afterFrames.find((f) => f.name === "verseflow")!;
    const dx0 = aAfter.nodes[0]!.x - aiStartNodes[0]!.x;
    const dx1 = aAfter.nodes[1]!.x - aiStartNodes[1]!.x;
    expect(Math.abs(dx0)).toBeGreaterThan(100);
    expect(Math.abs(dx0 - dx1)).toBeLessThan(0.5);

    const overlapX = Math.min(aAfter.fx + aAfter.fw, vAfter.fx + vAfter.fw) - Math.max(aAfter.fx, vAfter.fx);
    const overlapY = Math.min(aAfter.fy + aAfter.fh, vAfter.fy + vAfter.fh) - Math.max(aAfter.fy, vAfter.fy);
    // At least one axis must be separated by >= 30px (zero clipping!)
    expect(Math.min(overlapX, overlapY)).toBeLessThanOrEqual(-30);

    // Trigger live tool-call animations (READING, SEARCHING trail, CRAWL) and render frames cleanly
    const af = state.agentFocus as Map<string, { verb: string; ts: number }>;
    af.set("a1", { verb: "READING", ts: Date.now() });
    af.set("v1", { verb: "SEARCHING", ts: Date.now() });
    state.agentTrail = ["v1", "a1"];
    graph.fireSignal("a1");
    graph.startCrawlAnimation({
      agentId: "test-agent",
      steps: [
        { from: null, to: "a1", via: "seed" },
        { from: "a1", to: "v1", via: "wikilink" },
        { from: "v1", to: "v2", via: "synapse" },
      ],
      visitedIds: ["a1", "v1", "v2"],
      frontierIds: ["a2"],
    });
    expect(() => {
      for (let k = 0; k < 6 && rafQueue.length > 0; k++) rafQueue.shift()!();
    }).not.toThrow();
  });
});
