"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { NodeRow, NodeState } from "@erebus/core/client";
import { STATE_COLORS } from "@erebus/core/client";
import {
  fetchTree,
  triggerIngest,
  fetchAutonomous,
  setAutonomous,
  roam,
  fetchContinuousRoam,
  setContinuousRoam,
  fetchCalibration,
  fetchCalibrationSegments,
  type SegmentScore,
  runGenesis,
  verifyResolutions,
  type AutonomousState,
  type CalibrationStats,
} from "@/lib/api";
import { ForecastTree } from "@/components/ForecastTree";
import { ForestView, type RootSummary } from "@/components/ForestView";
import { NodeDetail } from "@/components/NodeDetail";
import { SignalFeed } from "@/components/SignalFeed";
import { Composer } from "@/components/Composer";
import { AlertsBell } from "@/components/AlertsBell";

// fetchTree may return TreeNode[] (nested) or a flat NodeRow[]. Flatten either
// to a flat list — ForecastTree nests by parentId itself.
function flatten(input: unknown): NodeRow[] {
  const out: NodeRow[] = [];
  const seen = new Set<string>();
  const walk = (n: unknown) => {
    if (!n || typeof n !== "object") return;
    const node = n as NodeRow & { children?: unknown[] };
    if (node.id && !seen.has(node.id)) {
      seen.add(node.id);
      out.push(node);
    }
    const kids = (n as { children?: unknown[] }).children;
    if (Array.isArray(kids)) kids.forEach(walk);
  };
  if (Array.isArray(input)) input.forEach(walk);
  else if (input && typeof input === "object" && "nodes" in (input as object)) {
    const arr = (input as { nodes?: unknown[] }).nodes;
    if (Array.isArray(arr)) arr.forEach(walk);
  }
  return out;
}

const GREEN = new Set(["corroborated", "resolved_true"]);

// Same four-state contract as the LOOM head scoreboard: beating climatology is
// the only thing that counts as skill, and the claim has to clear one standard
// error. Issuing a base rate drives Brier TO climatology, so a two-state
// live/advisory test would read that as skill.
const SEG_STATUS: Record<SegmentScore["status"], { label: string; color: string; hint: string }> = {
  skillful: { label: "skillful", color: "var(--nx-green)", hint: "Beats climatology by more than one standard error." },
  calibrated: { label: "at climatology", color: "var(--nx-amber)", hint: "Indistinguishable from guessing the base rate." },
  advisory: { label: "advisory", color: "var(--nx-red)", hint: "Worse than climatology — R6: do not act on this segment." },
  calibrating: { label: "calibrating", color: "var(--nx-text-muted)", hint: "Too few resolutions to judge." },
};

export default function ExplorerPage() {
  const [nodes, setNodes] = useState<NodeRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [primary, setPrimary] = useState<string | null>(null);
  const [ingesting, setIngesting] = useState(false);
  // focus a single theory (root) onto its own graph; null = all theories
  const [focusRoot, setFocusRoot] = useState<string | null>(null);

  // autonomy: server-side roam worker state + manual roam
  const [auto, setAuto] = useState<AutonomousState | null>(null);
  const [autoBusy, setAutoBusy] = useState(false);
  const [roaming, setRoaming] = useState(false);
  const [roamNote, setRoamNote] = useState<string | null>(null);
  // continuous roam: worker branches back-to-back while on
  const [continuous, setContinuous] = useState(false);
  const [contBusy, setContBusy] = useState(false);
  // real-world calibration (Brier over externally-resolved forecasts)
  const [cal, setCal] = useState<CalibrationStats | null>(null);
  const [segs, setSegs] = useState<SegmentScore[]>([]);
  // Panel visibility. The page used to render four fixed columns at every
  // width; the tree is the point of the page, so the panels are opt-in and the
  // detail drawer follows the selection instead of squatting on 420px.
  const [showTheories, setShowTheories] = useState(true);
  const [showSignals, setShowSignals] = useState(false);
  const [detailPinned, setDetailPinned] = useState(true);
  const [pendingJump, setPendingJump] = useState<string | null>(null);
  // THE TREE IS THE DEFAULT VIEW. The forest grid is a way to FIND a theory,
  // not a replacement for the thing the page exists to show. Making the grid
  // the landing view removed the tree outright, which is not what "make the
  // tree navigable" meant.
  const [view, setView] = useState<"tree" | "forest">("tree");
  // Remember the choice per browser; a view preference should not reset on
  // every reload. Wrapped because storage throws in some privacy modes.
  useEffect(() => {
    try {
      const v = window.localStorage.getItem("erebus.explorer.view");
      if (v === "forest" || v === "tree") setView(v);
    } catch {
      /* no storage — keep the default */
    }
  }, []);
  useEffect(() => {
    try {
      window.localStorage.setItem("erebus.explorer.view", view);
    } catch {
      /* ignore */
    }
  }, [view]);
  // Open when there is something to show AND the operator has not closed it.
  const detailOpen = detailPinned && (primary !== null || selectedIds.length > 0);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDetailPinned(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // genesis: EREBUS births new root theories from the signal stream
  const [genesisBusy, setGenesisBusy] = useState<null | "light" | "dark">(null);
  // source-verified resolution sweep
  const [verifying, setVerifying] = useState(false);

  const load = useCallback(async () => {
    try {
      const t = await fetchTree();
      setNodes(flatten(t));
    } catch {
      setNodes([]);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadAuto = useCallback(async () => {
    try {
      setAuto(await fetchAutonomous());
    } catch {
      /* offline-safe: leave previous state */
    }
    try {
      const c = await fetchContinuousRoam();
      setContinuous(Boolean(c?.continuous));
    } catch {
      /* offline-safe */
    }
    try {
      setCal(await fetchCalibration());
      setSegs(await fetchCalibrationSegments().catch(() => []));
    } catch {
      /* offline-safe */
    }
  }, []);

  useEffect(() => {
    load();
    loadAuto();
    // The tree payload is large (thousands of nodes), so poll at 30s rather
    // than 10s and skip entirely while the tab is hidden — a backgrounded tab
    // was refetching the whole tree six times a minute for nobody to look at.
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      load();
      loadAuto(); // keep autonomous counts live while EREBUS roams
    }, 30000);
    return () => clearInterval(id);
  }, [load, loadAuto]);

  // Which theory a node belongs to. Needed by every "jump to this node" path
  // now that the canvas only draws one subtree: selecting a node without
  // focusing its root leaves the detail panel describing something drawn on no
  // canvas at all.
  //
  // Walks parentId rather than parsing the id. Ids MOSTLY encode the path
  // ("T-001.5.3.2") but not always — T-001's deepest descendant is
  // "N-5m2mz0p39" — and prefix-parsing fails on exactly the deep nodes people
  // follow links to.
  const rootOf = useCallback(
    (id: string): string | null => {
      const byId = new Map(nodes.map((n) => [n.id, n]));
      let cur = byId.get(id);
      const seen = new Set<string>();
      while (cur?.parentId && byId.has(cur.parentId) && !seen.has(cur.id)) {
        seen.add(cur.id);
        cur = byId.get(cur.parentId);
      }
      return cur?.id ?? null;
    },
    [nodes]
  );

  // Select a node AND open the theory that contains it.
  const jumpTo = useCallback(
    (id: string) => {
      const root = rootOf(id);
      if (root) setFocusRoot(root);
      setPrimary(id);
      setSelectedIds([id]);
      setDetailPinned(true);
    },
    [rootOf]
  );

  // deep-link support: /?focus=<root>&node=<id> from the Made/Market tabs
  useEffect(() => {
    if (typeof window === "undefined") return;
    const p = new URLSearchParams(window.location.search);
    const focus = p.get("focus");
    const node = p.get("node");
    if (focus) setFocusRoot(focus);
    if (node) {
      setPrimary(node);
      setSelectedIds([node]);
      setDetailPinned(true);
    }
    // A ?node= link with no ?focus= (the Market tab emits these) would land on
    // the forest with a drawer describing a node on no canvas. Resolve its root
    // once the tree has loaded.
    if (node && !focus) setPendingJump(node);
  }, []);

  // Deferred jump: the node list is not loaded when the deep-link effect runs,
  // so rootOf cannot resolve anything yet.
  useEffect(() => {
    if (!pendingJump || nodes.length === 0) return;
    const root = rootOf(pendingJump);
    if (root) setFocusRoot(root);
    setPendingJump(null);
  }, [pendingJump, nodes.length, rootOf]);

  const toggleAuto = async () => {
    const next = !(auto?.enabled ?? false);
    setAutoBusy(true);
    try {
      const r = await setAutonomous(next);
      setAuto((prev) => ({ ...(prev ?? {}), ...r }));
      await loadAuto();
    } catch {
      /* offline-safe */
    } finally {
      setAutoBusy(false);
    }
  };

  const toggleContinuous = async () => {
    const next = !continuous;
    setContBusy(true);
    setContinuous(next); // optimistic
    try {
      const r = await setContinuousRoam(next);
      setContinuous(Boolean(r?.continuous));
      setRoamNote(
        next
          ? "Continuous roam ON — EREBUS will branch back-to-back (budget-capped)."
          : "Continuous roam off."
      );
    } catch {
      setContinuous(!next); // revert
    } finally {
      setContBusy(false);
    }
  };

  const genesis = async (dark: boolean) => {
    setGenesisBusy(dark ? "dark" : "light");
    setRoamNote(null);
    try {
      const r = await runGenesis(dark, 2);
      if (r.offline) setRoamNote("Genesis ran offline — no theories born (LLM unavailable/paused).");
      else if (!r.created.length) setRoamNote("Genesis found nothing new worth theorizing.");
      else
        setRoamNote(
          `${dark ? "⚡ Dark genesis" : "✦ Genesis"} → ${r.created.length} new theor${r.created.length === 1 ? "y" : "ies"}: ${r.created.map((t) => t.id).join(", ")}`
        );
      await load();
      await loadAuto();
      if (r.created[0]) {
        setPrimary(r.created[0].id);
        setSelectedIds([r.created[0].id]);
      }
    } catch {
      setRoamNote("Genesis failed.");
    } finally {
      setGenesisBusy(null);
    }
  };

  const verify = async () => {
    setVerifying(true);
    setRoamNote(null);
    try {
      const r = await verifyResolutions(20);
      setRoamNote(
        r.due === 0 && r.audited === 0
          ? "Nothing due for resolution and nothing resolved to audit."
          : `✓ Verified: ${r.checked}/${r.due} due judged · ${r.resolved} resolved · ${r.unclear} unclear (yours to call) · ${r.audited} audited${r.disputed ? ` · ${r.disputed} DISPUTED` : ""}`
      );
      await load();
      await loadAuto();
    } catch {
      setRoamNote("Resolution verification failed.");
    } finally {
      setVerifying(false);
    }
  };

  const roamOnce = async () => {
    setRoaming(true);
    setRoamNote(null);
    try {
      const r = await roam();
      if (r.status === "blocked") setRoamNote(`Roam blocked: ${r.blocked ?? "unavailable"}`);
      else if (r.status === "idle") setRoamNote("Roam idle — nothing worth expanding right now.");
      else
        setRoamNote(
          `Roamed → expanded ${r.expanded} branch${r.expanded === 1 ? "" : "es"}${
            r.nodeId ? ` from ${r.nodeId}` : ""
          }.`
        );
      await load();
      await loadAuto();
      if (r.nodeId) {
        setPrimary(r.nodeId);
        setSelectedIds([r.nodeId]);
      }
    } catch {
      setRoamNote("Roam failed.");
    } finally {
      setRoaming(false);
    }
  };

  const onSelect = useCallback((id: string, additive: boolean) => {
    setPrimary(id);
    setDetailPinned(true); // a fresh selection reopens the drawer
    setSelectedIds((prev) => {
      if (additive) {
        return prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      }
      return [id];
    });
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedIds([]);
    setPrimary(null);
  }, []);

  // after NodeDetail pursues a direction, refresh the tree and jump to the new child
  const onPursued = useCallback(
    async (id: string) => {
      await load();
      jumpTo(id);
    },
    [load, jumpTo]
  );

  const runIngest = async () => {
    setIngesting(true);
    try {
      await triggerIngest();
      await load();
    } catch {
      /* offline-safe */
    } finally {
      setIngesting(false);
    }
  };

  const greens = useMemo(() => nodes.filter((n) => GREEN.has(n.state)).length, [nodes]);
  const launchPoints = useMemo(() => nodes.filter((n) => n.isLaunchPoint).length, [nodes]);
  const erebusNodes = useMemo(() => nodes.filter((n) => n.origin === "erebus").length, [nodes]);
  const darkNodes = useMemo(() => nodes.filter((n) => n.origin === "shadow").length, [nodes]);

  // roots = theories (no parent, or parent not loaded)
  const roots = useMemo(() => {
    const ids = new Set(nodes.map((n) => n.id));
    return nodes
      .filter((n) => !n.parentId || !ids.has(n.parentId))
      .sort((a, b) => a.id.localeCompare(b.id));
  }, [nodes]);

  // children index, reused for focus filtering + per-theory stats
  const childrenOf = useMemo(() => {
    const m = new Map<string, NodeRow[]>();
    for (const n of nodes) {
      if (!n.parentId) continue;
      const a = m.get(n.parentId) ?? [];
      a.push(n);
      m.set(n.parentId, a);
    }
    return m;
  }, [nodes]);

  // subtree of a given root (the node + all descendants)
  const subtreeOf = useCallback(
    (rootId: string): NodeRow[] => {
      const out: NodeRow[] = [];
      const seen = new Set<string>();
      const start = nodes.find((n) => n.id === rootId);
      const stack: NodeRow[] = start ? [start] : [];
      while (stack.length) {
        const n = stack.pop()!;
        if (seen.has(n.id)) continue;
        seen.add(n.id);
        out.push(n);
        for (const c of childrenOf.get(n.id) ?? []) stack.push(c);
      }
      return out;
    },
    [nodes, childrenOf]
  );

  // What the canvas renders: one theory's subtree when focused, otherwise the
  // whole tree. The whole tree is large (see the leafBudget note below for how
  // that is handled), but it is the view this page is for, and the forest grid
  // is an alternative rather than a replacement.
  const visibleNodes = useMemo(
    () => (focusRoot ? subtreeOf(focusRoot) : nodes),
    [focusRoot, subtreeOf, nodes]
  );

  // Summaries for the forest cards.
  const rootSummaries = useMemo<RootSummary[]>(() => {
    return roots.map((r) => {
      const sub = subtreeOf(r.id);
      let depth = 0;
      const byId = new Map(sub.map((n) => [n.id, n]));
      for (const n of sub) {
        let d = 0;
        let cur: NodeRow | undefined = n;
        const seen = new Set<string>();
        while (cur?.parentId && byId.has(cur.parentId) && !seen.has(cur.id)) {
          seen.add(cur.id);
          cur = byId.get(cur.parentId);
          d++;
        }
        if (d > depth) depth = d;
      }
      return {
        id: r.id,
        question: r.question,
        outcome: r.outcome,
        state: r.state,
        origin: r.origin ?? "user",
        confirmation: r.confirmation ?? 0,
        probability: (r as { probability?: number }).probability ?? null,
        calibratedProbability: r.calibratedProbability ?? null,
        isLaunchPoint: Boolean(r.isLaunchPoint),
        updatedAt: r.updatedAt as unknown as string,
        size: sub.length,
        greens: sub.filter((n) => GREEN.has(n.state)).length,
        depth,
      };
    });
  }, [roots, subtreeOf]);

  // per-theory stats for the left panel
  const rootStats = useMemo(() => {
    const m = new Map<string, { count: number; greens: number }>();
    for (const r of roots) {
      const sub = subtreeOf(r.id);
      m.set(r.id, { count: sub.length, greens: sub.filter((n) => GREEN.has(n.state)).length });
    }
    return m;
  }, [roots, subtreeOf]);

  // prefer server-reported counts (whole worldview) and fall back to the loaded tree
  const greensShown = auto?.greens ?? greens;
  const launchShown = auto?.launch_points ?? launchPoints;
  const erebusShown = auto?.erebus_nodes ?? erebusNodes;
  const autoOn = auto?.enabled ?? false;

  const focusedRoot = focusRoot ? roots.find((r) => r.id === focusRoot) ?? null : null;

  return (
    <div className="flex h-full min-h-0">
      {/* left: theories panel — a JUMP LIST while a theory is open, and hidden
          in forest view.
          In forest view it was showing all 480 roots, id-alphabetical, with no
          search, while the grid beside it read "63 of 480 · 417 stumps hidden".
          Two contradictory counts of the same thing on one screen, and the rail
          was the strongest remaining reason the page still looked unchanged. */}
      {showTheories && view === "tree" && (
      <aside className="hidden w-[230px] shrink-0 flex-col border-r border-nx-border lg:flex">
        <div className="shrink-0 border-b border-nx-border p-3">
          <div className="nx-label mb-2">Theories</div>
          <button
            onClick={() => setFocusRoot(null)}
            className="w-full rounded-lg border p-2 text-left text-xs transition"
            style={{
              borderColor: focusRoot === null ? "var(--nx-indigo)" : "var(--nx-border)",
              background: focusRoot === null ? "rgba(99,102,241,0.12)" : "transparent",
              color: focusRoot === null ? "var(--nx-text-primary)" : "var(--nx-text-secondary)",
            }}
          >
            ◈ All theories · {roots.length}
          </button>
        </div>
        <div className="nx-scroll min-h-0 flex-1 space-y-1 p-2">
          {roots.map((r) => {
            const st = rootStats.get(r.id) ?? { count: 1, greens: 0 };
            const active = focusRoot === r.id;
            return (
              <button
                key={r.id}
                onClick={() => {
                  setFocusRoot(r.id);
                  setPrimary(r.id);
                  setSelectedIds([r.id]);
                }}
                className="w-full rounded-lg border p-2 text-left transition"
                style={{
                  borderColor: active ? "var(--nx-indigo)" : "var(--nx-border)",
                  background: active ? "rgba(99,102,241,0.12)" : "transparent",
                }}
              >
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="nx-mono text-[12px] text-nx-text-muted">
                    {r.origin === "shadow" && (
                      <span title="dark theory" style={{ color: "#a855f7" }}>
                        ⚡{" "}
                      </span>
                    )}
                    {r.origin === "erebus" && (
                      <span title="EREBUS-made" style={{ color: "var(--nx-amber)" }}>
                        ✦{" "}
                      </span>
                    )}
                    {r.id}
                  </span>
                  <span
                    className="nx-dot"
                    style={{ background: STATE_COLORS[r.state as NodeState] ?? STATE_COLORS.speculative }}
                  />
                </div>
                <div className="line-clamp-2 text-xs leading-snug text-nx-text-primary">
                  {r.question}
                </div>
                <div className="mt-1 text-[12px] text-nx-text-muted">
                  {st.count} node{st.count === 1 ? "" : "s"}
                  {st.greens > 0 && (
                    <span style={{ color: "var(--nx-green)" }}> · {st.greens} green</span>
                  )}
                </div>
              </button>
            );
          })}
          {roots.length === 0 && (
            <p className="p-2 text-xs italic text-nx-text-muted">
              No theories yet — seed one with the composer.
            </p>
          )}
        </div>
      </aside>
      )}

      {/* center column: composer + tree. This is the view the whole page exists
          to show, so it gets every pixel the panels are not using. */}
      <section className="flex min-w-0 flex-1 flex-col">
        <div className="shrink-0 space-y-2 p-3">
          {/* Layout controls, separated from both the metrics and the engine
              actions. Previously two role="switch" toggles and four one-shot
              buttons sat in one visually identical strip. */}
          <div className="flex items-center gap-1.5">
            {/* Tree vs the theory grid. Tree is the default. */}
            <PanelToggle
              on={view === "tree"}
              onClick={() => setView((v) => (v === "tree" ? "forest" : "tree"))}
              label={view === "tree" ? "Tree" : "Theories grid"}
              hint={
                view === "tree"
                  ? "Showing the tree. Click to switch to the searchable theory grid."
                  : "Showing the theory grid. Click to switch back to the tree."
              }
            />
            {/* Only meaningful inside a theory; in the grid the cards ARE the
                theory list. */}
            {view === "tree" && (
              <PanelToggle
                on={showTheories}
                onClick={() => setShowTheories((v) => !v)}
                label="Theories"
                hint="Show or hide the theory list (left)"
              />
            )}
            <PanelToggle
              on={showSignals}
              onClick={() => setShowSignals((v) => !v)}
              label="Signals"
              hint="Show or hide the signal feed (right)"
            />
            <PanelToggle
              on={detailOpen}
              onClick={() => setDetailPinned((v) => !v)}
              label="Detail"
              hint="Show or hide the detail drawer (Esc closes)"
            />
            <span className="ml-1 text-[12px] text-nx-text-muted">
              {nodes.length} nodes · {greensShown} green
            </span>
          </div>
          <Composer onCreated={load} />
          <div className="flex flex-wrap items-center gap-3">
            <Stat label="nodes" value={nodes.length} />
            <Stat label="greens" value={greensShown} accent="var(--nx-green)" glow />
            <Stat label="launch points" value={launchShown} accent="var(--nx-green)" />
            <Stat label="erebus-made" value={erebusShown} accent="var(--nx-amber)" />
            <Stat label="dark" value={darkNodes} accent="#a855f7" />
            {cal && cal.resolved > 0 && (
              /* The headline must not contradict the segment chips beside it.
                 While the label regime is mixed this is a number computed over
                 resolutions we have already disqualified, so it is rendered as
                 provisional rather than as a confident green score. */
              <div
                className="flex items-baseline gap-1.5"
                title={
                  cal.labelRegime === "mixed"
                    ? `PROVISIONAL. ${cal.forecasts} forecast${cal.forecasts === 1 ? "" : "s"} scored, but only ${cal.trustedLabels} rest${cal.trustedLabels === 1 ? "s" : ""} on a label we can defend. The rest were judged against a horizon that predates the evidence corpus, so no in-window evidence existed to answer them. ${cal.resolved - cal.forecasts} further resolution${cal.resolved - cal.forecasts === 1 ? "" : "s"} were never forecasts (created after their own horizon, or without one) and are not scored. Treat this number as unverified, not as measured skill.`
                    : `${cal.forecasts} forecast${cal.forecasts === 1 ? "" : "s"} resolved against external truth. ${cal.resolved - cal.forecasts} further resolution${cal.resolved - cal.forecasts === 1 ? "" : "s"} were never forecasts and are not scored.`
                }
              >
                <span
                  className="text-lg font-bold tabular-nums"
                  style={{
                    color:
                      cal.labelRegime === "mixed"
                        ? "var(--nx-text-muted)"
                        : cal.meanBrier != null && cal.meanBrier < 0.25
                          ? "var(--nx-green)"
                          : "var(--nx-red)",
                  }}
                >
                  {cal.meanBrier != null ? cal.meanBrier.toFixed(2) : "—"}
                </span>
                <span className="nx-label">
                  Brier · {cal.forecasts} forecast{cal.forecasts === 1 ? "" : "s"}
                  {cal.labelRegime === "mixed" && (
                    <span style={{ color: "var(--nx-amber)" }}>
                      {" "}⚠ {cal.trustedLabels}/{cal.forecasts} verifiable
                    </span>
                  )}
                  {cal.resolved > cal.forecasts && (
                    <span
                      style={{ color: "var(--nx-text-muted)" }}
                      title="Resolved nodes created after their own horizon, or without one. They were never forecasts (the creation prompt did not know the date until 2026-09-25), so they are not scored."
                    >
                      {" "}· {cal.resolved - cal.forecasts} born past horizon, not scored
                    </span>
                  )}
                </span>
              </div>
            )}
            {/* R6 for the tree. A single headline Brier hid for weeks that the
                autonomous segments were losing to climatology while the overall
                number looked good, so each segment states its own verdict. */}
            {segs.map((sg) => (
              <span
                key={sg.segment}
                className="nx-chip"
                style={{ color: SEG_STATUS[sg.status].color, borderColor: SEG_STATUS[sg.status].color }}
                title={
                  sg.n === 0
                    ? `${sg.segment}: no forecasts resolved in the last 90d. ${sg.nNonForecast} resolution${sg.nNonForecast === 1 ? "" : "s"} in this window ${sg.nNonForecast === 1 ? "was" : "were"} created after their own horizon (or had none) and ${sg.nNonForecast === 1 ? "is" : "are"} not scored. ${SEG_STATUS[sg.status].hint}`
                    : `${sg.segment}: ${sg.n} forecast${sg.n === 1 ? "" : "s"} resolved in the last 90d. ` +
                  `Brier ${(sg.basis === "calibrated" && sg.brierCalibrated != null ? sg.brierCalibrated : sg.brier).toFixed(3)} ` +
                  `vs climatology ${sg.climatology.toFixed(3)} (base rate ${(sg.baseRate * 100).toFixed(0)}%). ` +
                  `Judged on the ${sg.basis === "calibrated" ? `calibrated claim (n=${sg.nCalibrated})` : "raw score — not enough calibrated resolutions yet"}. ` +
                  SEG_STATUS[sg.status].hint +
                  (sg.labelRegime === "mixed"
                    ? ` ⚠ Labels: only ${sg.nCleanLabels}/${sg.n} come from the corrected horizon-aware judge. The rest were resolved by a judge that answered "did this ever happen" rather than "by the deadline", which is biased toward TRUE — so this verdict is provisional.`
                    : "") +
                  (sg.nNonForecast > 0
                    ? ` ${sg.nNonForecast} more resolution${sg.nNonForecast === 1 ? "" : "s"} in this window ${sg.nNonForecast === 1 ? "was" : "were"} created after their own horizon (or had none) and ${sg.nNonForecast === 1 ? "is" : "are"} not scored.`
                    : "")
                }
              >
                {sg.segment} · {SEG_STATUS[sg.status].label}
                {sg.status !== "calibrating" && ` ${sg.skillScore >= 0 ? "+" : ""}${(sg.skillScore * 100).toFixed(0)}%`}
                {sg.basis === "raw" && sg.status !== "calibrating" && " ~"}
                {sg.labelRegime === "mixed" && sg.n > 0 && (
                  <span className="ml-1" style={{ color: "var(--nx-amber)" }}>
                    ⚠
                  </span>
                )}
              </span>
            ))}
            {focusedRoot && (
              <span className="nx-chip nx-chip-indigo" title={focusedRoot.question}>
                focused · {focusedRoot.id}
                <button
                  type="button"
                  className="ml-1.5 opacity-70 hover:opacity-100"
                  onClick={() => setFocusRoot(null)}
                  title="Show all theories"
                >
                  ✕
                </button>
              </span>
            )}
            <div className="ml-auto flex items-center gap-2">
              {selectedIds.length >= 2 && (
                <span className="nx-chip nx-chip-indigo">{selectedIds.length} selected</span>
              )}
              {selectedIds.length > 0 && (
                <button className="nx-btn" onClick={clearSelection}>
                  Clear
                </button>
              )}
              <button className="nx-btn" disabled={ingesting} onClick={runIngest}>
                {ingesting ? "Running…" : "Run ingest"}
              </button>
              <AlertsBell onJump={jumpTo} />
            </div>
          </div>

          {/* AUTONOMOUS control cluster */}
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-nx-border bg-nx-bg-card/60 px-3 py-2">
            <button
              type="button"
              role="switch"
              aria-checked={autoOn}
              disabled={autoBusy}
              onClick={toggleAuto}
              className="group flex items-center gap-2 disabled:opacity-50"
              title={autoOn ? "EREBUS is roaming on its own" : "Let EREBUS roam on its own"}
            >
              <span
                className="relative inline-flex h-5 w-9 items-center rounded-full transition-colors"
                style={{
                  background: autoOn ? "var(--nx-amber)" : "var(--nx-border-strong)",
                }}
              >
                <span
                  className="inline-block h-4 w-4 rounded-full bg-white transition-transform"
                  style={{ transform: autoOn ? "translateX(18px)" : "translateX(2px)" }}
                />
              </span>
              <span className="nx-label" style={{ color: autoOn ? "var(--nx-amber)" : undefined }}>
                EREBUS Autonomous · {autoBusy ? "…" : autoOn ? "ON" : "OFF"}
              </span>
            </button>

            {autoOn && (
              <span className="nx-chip" style={{ color: "var(--nx-amber)", borderColor: "var(--nx-amber)" }}>
                <span className="nx-dot" style={{ background: "var(--nx-amber)" }} />
                roaming
              </span>
            )}

            <button
              type="button"
              className="nx-btn"
              disabled={roaming}
              onClick={roamOnce}
              title="Have EREBUS pick a branch and expand it once"
            >
              {roaming ? "Roaming…" : "Roam once ▸"}
            </button>

            {/* genesis: birth NEW root theories from the signal stream */}
            <button
              type="button"
              className="nx-btn"
              disabled={genesisBusy !== null}
              onClick={() => genesis(false)}
              title="EREBUS reads the signal stream and births new root theories"
              style={{ borderColor: "var(--nx-amber)", color: "var(--nx-amber)" }}
            >
              {genesisBusy === "light" ? "Theorizing…" : "✦ Genesis"}
            </button>
            <button
              type="button"
              className="nx-btn"
              disabled={genesisBusy !== null}
              onClick={() => genesis(true)}
              title="The shadow layer: hidden agendas, cui bono, cover narratives — falsifiable dark theories"
              style={{ borderColor: "#a855f7", color: "#a855f7" }}
            >
              {genesisBusy === "dark" ? "Descending…" : "⚡ Dark genesis"}
            </button>

            {/* source-verified resolution sweep across all due theories */}
            <button
              type="button"
              className="nx-btn"
              disabled={verifying}
              onClick={verify}
              title="Judge every due theory from its cited sources: auto-resolve confident verdicts, audit past resolutions, flag disputes"
              style={{ borderColor: "var(--nx-green)", color: "var(--nx-green)" }}
            >
              {verifying ? "Verifying…" : "✓ Verify resolutions"}
            </button>

            {/* continuous roam: keep branching back-to-back */}
            <button
              type="button"
              role="switch"
              aria-checked={continuous}
              disabled={contBusy}
              onClick={toggleContinuous}
              className="group flex items-center gap-2 disabled:opacity-50"
              title={
                continuous
                  ? "EREBUS is roaming continuously (budget-capped)"
                  : "Roam continuously instead of one step at a time"
              }
            >
              <span
                className="relative inline-flex h-5 w-9 items-center rounded-full transition-colors"
                style={{ background: continuous ? "var(--nx-green)" : "var(--nx-border-strong)" }}
              >
                <span
                  className="inline-block h-4 w-4 rounded-full bg-white transition-transform"
                  style={{ transform: continuous ? "translateX(18px)" : "translateX(2px)" }}
                />
              </span>
              <span className="nx-label" style={{ color: continuous ? "var(--nx-green)" : undefined }}>
                Continuous · {contBusy ? "…" : continuous ? "ON" : "OFF"}
              </span>
            </button>

            {continuous && (
              <span className="nx-chip nx-green-glow" style={{ color: "var(--nx-green)", borderColor: "var(--nx-green)" }}>
                <span className="nx-dot" style={{ background: "var(--nx-green)" }} />
                branching live
              </span>
            )}

            {roamNote && (
              <span className="text-[12px] text-nx-text-secondary">{roamNote}</span>
            )}

            <span className="ml-auto flex items-center gap-3 text-[12px] text-nx-text-muted">
              <span>
                greens <span className="nx-mono text-nx-text-secondary">{greensShown}</span>
              </span>
              <span>
                launch <span className="nx-mono text-nx-text-secondary">{launchShown}</span>
              </span>
              <span>
                erebus <span className="nx-mono" style={{ color: "var(--nx-amber)" }}>{erebusShown}</span>
              </span>
            </span>
          </div>
        </div>
        <div className="min-h-0 flex-1 border-t border-nx-border">
          {loading && nodes.length === 0 ? (
            <div className="grid h-full place-items-center text-sm text-nx-text-muted">
              Loading the tree…
            </div>
          ) : focusRoot || view === "tree" ? (
            <div className="flex h-full min-h-0 flex-col">
              {/* Breadcrumb, only while a single theory is focused. */}
              {focusRoot && (
                <div className="flex shrink-0 items-center gap-2 border-b border-nx-border px-3 py-1.5 text-[12px]">
                  <button
                    type="button"
                    onClick={() => setFocusRoot(null)}
                    className="rounded px-1.5 py-0.5 text-nx-text-muted transition hover:text-nx-text-primary"
                    title="Back to the whole tree"
                  >
                    ← Whole tree
                  </button>
                  <span className="text-nx-text-faint">/</span>
                  <span className="nx-mono text-nx-text-muted">{focusRoot}</span>
                  <span className="truncate text-nx-text-secondary">
                    {roots.find((r) => r.id === focusRoot)?.question ?? ""}
                  </span>
                  <span className="ml-auto shrink-0 text-nx-text-muted">
                    {visibleNodes.length} {visibleNodes.length === 1 ? "node" : "nodes"}
                  </span>
                </div>
              )}
              <div className="min-h-0 flex-1">
                <ForecastTree
                  key={focusRoot ?? "all"}
                  nodes={visibleNodes}
                  selectedId={primary}
                  selectedIds={selectedIds}
                  onSelect={onSelect}
                  /* Unfocused, this is the whole tree and the old behaviour is
                     what is wanted: nothing pre-collapsed. Inside one theory the
                     budget keeps the first screen readable. */
                  leafBudget={focusRoot ? 8 : Number.POSITIVE_INFINITY}
                />
              </div>
            </div>
          ) : (
            <ForestView
              roots={rootSummaries}
              selectedId={primary}
              onOpen={(id) => {
                setFocusRoot(id);
                setPrimary(id);
                setDetailPinned(true);
              }}
            />
          )}
        </div>
      </section>

      {/* right: node detail. A DRAWER, not a permanent column — it used to be a
          fixed 420px with no responsive rule at any width, which is most of why
          the tree had nothing left. It opens when something is selected. */}
      {detailOpen && (
        <aside className="flex w-[min(460px,42vw)] shrink-0 flex-col border-l border-nx-border">
          <div className="flex shrink-0 items-center justify-between border-b border-nx-border px-3 py-1.5">
            <span className="nx-label">Detail</span>
            <button
              type="button"
              onClick={() => setDetailPinned(false)}
              className="rounded px-1.5 py-0.5 text-nx-text-muted transition hover:text-nx-text-primary"
              title="Close detail (Esc)"
              aria-label="Close detail panel"
            >
              ✕
            </button>
          </div>
          <NodeDetail
            nodeId={primary}
            selectedIds={selectedIds}
            onRefresh={load}
            onClearSelection={clearSelection}
            onPursued={onPursued}
          />
        </aside>
      )}

      {/* far right: signal feed rail — opt-in rather than always-on */}
      {showSignals && (
        <aside className="flex w-[300px] shrink-0 flex-col border-l border-nx-border">
          <SignalFeed onIngested={load} />
        </aside>
      )}
    </div>
  );
}

// A layout toggle. Reads its state in words rather than relying on colour
// alone, because the previous strip gave no visual difference between a toggle
// and a one-shot action.
function PanelToggle({
  on,
  onClick,
  label,
  hint,
}: {
  on: boolean;
  onClick: () => void;
  label: string;
  hint: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={`${label} panel`}
      onClick={onClick}
      title={hint}
      className="flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[12px] transition"
      style={{
        borderColor: on ? "var(--nx-indigo)" : "var(--nx-border)",
        color: on ? "var(--nx-text-primary)" : "var(--nx-text-muted)",
      }}
    >
      <span
        className="h-1.5 w-1.5 rounded-full"
        style={{ background: on ? "var(--nx-indigo)" : "var(--nx-text-faint)" }}
      />
      {label}
    </button>
  );
}

function Stat({
  label,
  value,
  accent,
  glow,
}: {
  label: string;
  value: number;
  accent?: string;
  glow?: boolean;
}) {
  return (
    <div className="flex items-baseline gap-1.5">
      <span
        className={`text-lg font-bold tabular-nums ${glow && value > 0 ? "nx-green-glow" : ""}`}
        style={{ color: accent ?? "var(--nx-text-primary)" }}
      >
        {value}
      </span>
      <span className="nx-label">{label}</span>
    </div>
  );
}
