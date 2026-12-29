"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { NodeRow, NodeState } from "@erebus/core/client";
import { STATE_COLORS } from "@erebus/core/client";

// ============================================================================
// ForecastTree — the marquee. A pure-SVG horizontal forecast tree that GREENS
// as reality confirms it. Nodes nest by parentId; each is colored by its
// state via STATE_COLORS (gray speculative, amber corroborating, GREEN
// corroborated with a glow, red contradicted dashed). Pan by drag, zoom by
// wheel. The whole point: watch the tree light up green.
// ============================================================================

interface Props {
  nodes: NodeRow[];
  selectedId?: string | null;
  selectedIds?: string[];
  onSelect?: (id: string, additive: boolean) => void;
  /**
   * How many laid-out LEAVES the first screen may show. The initial collapse
   * expands breadth-first until this budget is reached.
   *
   * This is a budget rather than a depth because depth does not predict size.
   * A fixed depth of 2 put the largest theory (805 descendants) at 796x2130px,
   * which fits a real canvas at scale 0.25 — rendering the 11px question text
   * at ~2.8px. The first screen of the most important theory opened BELOW
   * legibility, which is the exact complaint this whole view exists to answer.
   * The same theory under a leaf budget opens at depth 1: 512x546px, scale
   * ~0.98, readable without zooming, while small theories still open fully.
   */
  leafBudget?: number;
}

interface Laid {
  node: NodeRow;
  x: number;
  y: number;
  depth: number;
}

const NODE_W = 188;
const NODE_H = 66;
const COL_GAP = 96;
const ROW_GAP = 22;

const GREEN_STATES: NodeState[] = ["corroborated", "resolved_true"];

function isGreen(state: string): boolean {
  return GREEN_STATES.includes(state as NodeState);
}
function isRed(state: string): boolean {
  return state === "contradicted" || state === "resolved_false";
}

// Layout: assign a column by depth (x), and pack leaves vertically (y), parents
// centered over their children. Classic tidy-ish horizontal tree.
function layout(
  nodes: NodeRow[],
  collapsed: Set<string>
): { laid: Laid[]; width: number; height: number; hiddenBelow: Map<string, number> } {
  const byId = new Map<string, NodeRow>();
  nodes.forEach((n) => byId.set(n.id, n));

  const childrenOf = new Map<string, NodeRow[]>();
  const roots: NodeRow[] = [];
  for (const n of nodes) {
    if (n.parentId && byId.has(n.parentId)) {
      const arr = childrenOf.get(n.parentId) ?? [];
      arr.push(n);
      childrenOf.set(n.parentId, arr);
    } else {
      roots.push(n);
    }
  }
  // stable order within siblings
  const sortSibs = (a: NodeRow, b: NodeRow) =>
    (a.branchLabel ?? a.id).localeCompare(b.branchLabel ?? b.id);
  roots.sort(sortSibs);
  childrenOf.forEach((arr) => arr.sort(sortSibs));

  const laid: Laid[] = [];
  const pos = new Map<string, Laid>();
  // How many descendants each collapsed node is hiding, so the "+N" handle can
  // say what it is concealing instead of just that something is there.
  const hiddenBelow = new Map<string, number>();
  let cursorY = 0;

  const countDescendants = (id: string): number => {
    let total = 0;
    const stack = [...(childrenOf.get(id) ?? [])];
    while (stack.length) {
      const n = stack.pop()!;
      total++;
      for (const c of childrenOf.get(n.id) ?? []) stack.push(c);
    }
    return total;
  };

  const rowStep = NODE_H + ROW_GAP;
  const colStep = NODE_W + COL_GAP;

  const visit = (node: NodeRow, depth: number): number => {
    const allKids = childrenOf.get(node.id) ?? [];
    // A collapsed node lays out as a leaf and reports what it is hiding.
    const isCollapsed = collapsed.has(node.id) && allKids.length > 0;
    if (isCollapsed) hiddenBelow.set(node.id, countDescendants(node.id));
    const kids = isCollapsed ? [] : allKids;
    let y: number;
    if (kids.length === 0) {
      y = cursorY;
      cursorY += rowStep;
    } else {
      const ys = kids.map((k) => visit(k, depth + 1));
      const first = ys[0] ?? cursorY;
      const last = ys[ys.length - 1] ?? first;
      y = (first + last) / 2;
    }
    const entry: Laid = { node, x: depth * colStep, y, depth };
    pos.set(node.id, entry);
    laid.push(entry);
    return y;
  };

  for (const r of roots) {
    visit(r, 0);
    cursorY += ROW_GAP; // breathing room between root subtrees
  }

  let maxX = 0;
  let maxY = 0;
  for (const l of laid) {
    maxX = Math.max(maxX, l.x + NODE_W);
    maxY = Math.max(maxY, l.y + NODE_H);
  }
  return { laid, width: maxX + 40, height: maxY + 40, hiddenBelow };
}

// Every state that actually occurs in the data. `tipping` and the two resolved
// states were missing, which left 343 resolved nodes (12.6% of the tree) drawn
// in colours the legend never explained.
const LEGEND: { state: NodeState; label: string }[] = [
  { state: "speculative", label: "speculative" },
  { state: "corroborating", label: "corroborating" },
  { state: "corroborated", label: "corroborated" },
  { state: "contradicted", label: "contradicted" },
  { state: "tipping", label: "tipping" },
  { state: "resolved_true", label: "resolved true" },
  { state: "resolved_false", label: "resolved false" },
];

export function ForecastTree({
  nodes,
  selectedId,
  selectedIds,
  onSelect,
  leafBudget = 8,
}: Props) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const nodeKey = useMemo(() => nodes.map((n) => n.id).join(","), [nodes]);

  // Plan the initial collapse: expand breadth-first from the roots until the
  // laid-out leaf count would exceed the budget, then collapse everything else
  // that has children. Breadth-first because a shallow wide view is legible and
  // a deep narrow one is not.
  const plannedCollapse = useMemo(() => {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const kids = new Map<string, string[]>();
    const roots: string[] = [];
    for (const n of nodes) {
      if (n.parentId && byId.has(n.parentId)) {
        const a = kids.get(n.parentId) ?? [];
        a.push(n.id);
        kids.set(n.parentId, a);
      } else {
        roots.push(n.id);
      }
    }
    const expanded = new Set<string>();
    const queue = [...roots];
    // Roots are leaves until something is expanded.
    let leaves = roots.length;
    while (queue.length) {
      const id = queue.shift()!;
      const ch = kids.get(id) ?? [];
      if (!ch.length) continue;
      const after = leaves - 1 + ch.length;
      // Always expand at least one level, so a theory never opens as a lone card.
      if (after > leafBudget && expanded.size > 0) break;
      expanded.add(id);
      leaves = after;
      queue.push(...ch);
    }
    const out = new Set<string>();
    for (const [id] of kids) if (!expanded.has(id)) out.add(id);
    return out;
  }, [nodes, leafBudget]);

  // The plan is read through a ref so it is NOT an effect dependency.
  //
  // It used to be one, and that was a self-destructing feature: plannedCollapse
  // is a useMemo over `nodes`, page.tsx rebuilds that array on every 30s poll,
  // so the Set got a new identity, the effect re-ran, and every branch the
  // operator had opened snapped shut twice a minute while they were reading it.
  //
  // page.tsx already passes key={focusRoot}, so switching theory REMOUNTS this
  // component with fresh state. That means this effect only ever fires for node
  // changes WITHIN the current theory — exactly the case where wiping is wrong.
  // So it merges: collapse ids we have never seen before (genuinely new
  // branches) and leave everything else alone, returning `prev` unchanged when
  // there is nothing to add, which also avoids a pointless re-render and SVG
  // re-layout on every poll.
  const plannedRef = useRef(plannedCollapse);
  plannedRef.current = plannedCollapse;
  const seenRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    setCollapsed((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const id of plannedRef.current) {
        if (!seenRef.current.has(id)) {
          seenRef.current.add(id);
          next.add(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [nodeKey]);

  // FIX: a selected node must be visible. 65% of nodes sit at depth >= 3, so a
  // deep link, an alert jump or a pursue result would otherwise select a node
  // that is not drawn at all — the panel describes something the canvas does not
  // show. Opening its ancestor chain is the minimum that makes those paths work.
  useEffect(() => {
    if (!selectedId) return;
    setCollapsed((prev) => {
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const next = new Set(prev);
      let changed = false;
      let cur = byId.get(selectedId);
      const guard = new Set<string>();
      while (cur?.parentId && byId.has(cur.parentId) && !guard.has(cur.id)) {
        guard.add(cur.id);
        cur = byId.get(cur.parentId);
        if (cur && next.delete(cur.id)) changed = true;
      }
      return changed ? next : prev;
    });
  }, [selectedId, nodeKey, nodes]);

  const { laid, width, height, hiddenBelow } = useMemo(
    () => layout(nodes, collapsed),
    [nodes, collapsed]
  );
  const posById = useMemo(() => {
    const m = new Map<string, Laid>();
    laid.forEach((l) => m.set(l.node.id, l));
    return m;
  }, [laid]);

  const selSet = useMemo(() => new Set(selectedIds ?? []), [selectedIds]);

  // Direct child counts, so an EXPANDED parent can offer a collapse handle.
  const kidCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const n of nodes) if (n.parentId) m.set(n.parentId, (m.get(n.parentId) ?? 0) + 1);
    return m;
  }, [nodes]);

  const [tx, setTx] = useState(24);
  const [ty, setTy] = useState(24);
  const [scale, setScale] = useState(1);
  const drag = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);
  const moved = useRef(false);
  const svgRef = useRef<SVGSVGElement>(null);

  const onWheel = useCallback((e: React.WheelEvent) => {
    e.preventDefault();
    const rect = svgRef.current?.getBoundingClientRect();
    const cx = rect ? e.clientX - rect.left : 0;
    const cy = rect ? e.clientY - rect.top : 0;
    setScale((s) => {
      const next = Math.min(2.4, Math.max(0.25, s * (e.deltaY < 0 ? 1.12 : 0.89)));
      // zoom toward cursor
      setTx((px) => cx - ((cx - px) * next) / s);
      setTy((py) => cy - ((cy - py) * next) / s);
      return next;
    });
  }, []);

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      drag.current = { x: e.clientX, y: e.clientY, tx, ty };
      moved.current = false;
      (e.target as Element).setPointerCapture?.(e.pointerId);
    },
    [tx, ty]
  );
  const onPointerMove = useCallback((e: React.PointerEvent) => {
    if (!drag.current) return;
    const dx = e.clientX - drag.current.x;
    const dy = e.clientY - drag.current.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) moved.current = true;
    setTx(drag.current.tx + dx);
    setTy(drag.current.ty + dy);
  }, []);
  const onPointerUp = useCallback(() => {
    drag.current = null;
  }, []);

  // FIT TO CONTENT, not "back to 1:1 at the top-left". Reset used to return to
  // scale 1 at the origin, which on a tall subtree is a view of the first two
  // cards and nothing else — indistinguishable from the tree being empty.
  //
  // width/height are read through a ref so `reset` has a STABLE identity. As a
  // dependency they made the auto-fit effect fire on every expand — so clicking
  // a "+N" handle re-framed and re-centred the whole canvas underneath the
  // operator, which on a large theory meant snapping back to the zoom floor
  // immediately after they asked to see more.
  const sizeRef = useRef({ width, height });
  sizeRef.current = { width, height };

  const reset = useCallback(() => {
    const box = svgRef.current?.getBoundingClientRect();
    const { width: w, height: h } = sizeRef.current;
    if (!box || w <= 0 || h <= 0) {
      setTx(24);
      setTy(24);
      setScale(1);
      return;
    }
    const pad = 32;
    const raw = Math.min((box.width - pad * 2) / w, (box.height - pad * 2) / h);

    // When the content dwarfs the viewport — the whole tree is ~199,000px tall —
    // there is no scale that both fits and reads. Fitting would land near 0.003
    // and even the floor would be an unfamiliar, unreadable smudge. So fall back
    // to the familiar 1:1 at the origin and let the operator pan, which is the
    // behaviour this view has always had and the one the operator asked to keep.
    if (raw < 0.35) {
      setScale(1);
      setTx(24);
      setTy(24);
      return;
    }

    // Otherwise fit, floored at 0.55: below roughly that the 11px label is
    // sub-3px and the view is decorative rather than readable.
    const s = Math.min(2.4, Math.max(0.55, raw));
    setScale(s);
    setTx((box.width - w * s) / 2);
    // Top-align when the content is taller than the viewport; centring tall
    // content puts the root off-screen above the fold.
    const fitsVertically = h * s <= box.height - pad * 2;
    setTy(fitsVertically ? (box.height - h * s) / 2 : pad);
  }, []);

  // Fit when a DIFFERENT theory is opened. Not on expand — see above.
  useEffect(() => {
    const id = requestAnimationFrame(() => reset());
    return () => cancelAnimationFrame(id);
  }, [nodeKey, reset]);

  if (nodes.length === 0) {
    return (
      <div className="grid h-full place-items-center text-center">
        <div className="max-w-sm">
          <div className="mb-2 text-3xl opacity-30">◈</div>
          <p className="text-sm text-nx-text-secondary">The void is empty.</p>
          <p className="mt-1 text-xs text-nx-text-muted">
            Seed a root forecast above and the tree will branch forward — then green as
            reality arrives to confirm it.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="relative h-full w-full overflow-hidden">
      <svg
        ref={svgRef}
        className="h-full w-full cursor-grab active:cursor-grabbing"
        style={{ touchAction: "none" }}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={onPointerUp}
      >
        <defs>
          <filter id="nx-glow" x="-60%" y="-60%" width="220%" height="220%">
            <feGaussianBlur stdDeviation="4.5" result="b" />
            <feMerge>
              <feMergeNode in="b" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        <g transform={`translate(${tx},${ty}) scale(${scale})`}>
          {/* edges */}
          <g>
            {laid.map((l) => {
              const p = l.node.parentId ? posById.get(l.node.parentId) : null;
              if (!p) return null;
              const x1 = p.x + NODE_W;
              const y1 = p.y + NODE_H / 2;
              const x2 = l.x;
              const y2 = l.y + NODE_H / 2;
              const mx = (x1 + x2) / 2;
              const childGreen = isGreen(l.node.state);
              return (
                <path
                  key={`e-${l.node.id}`}
                  d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`}
                  fill="none"
                  stroke={childGreen ? STATE_COLORS.corroborated : "var(--nx-border-strong)"}
                  strokeOpacity={childGreen ? 0.55 : 0.5}
                  strokeWidth={childGreen ? 2 : 1.4}
                />
              );
            })}
          </g>

          {/* nodes */}
          <g>
            {laid.map((l) => {
              const n = l.node;
              const color = STATE_COLORS[n.state as NodeState] ?? STATE_COLORS.speculative;
              const green = isGreen(n.state);
              const red = isRed(n.state);
              const isSel = selectedId === n.id || selSet.has(n.id);
              const conf = Math.max(0, Math.min(1, n.confirmation ?? 0));
              const hidden = hiddenBelow.get(n.id) ?? 0;
              const kidCount = kidCounts.get(n.id) ?? 0;
              return (
                <g
                  key={n.id}
                  transform={`translate(${l.x},${l.y})`}
                  // Green nodes used to carry BOTH this animated drop-shadow and an
                  // SVG Gaussian blur on the rect below. 574 nodes rendering two
                  // filters each is what made panning stutter — not the element
                  // count. One glow is a glow.
                  className={green ? "nx-green-glow" : undefined}
                  style={{ cursor: "pointer" }}
                  onClick={(e) => {
                    if (moved.current) return;
                    onSelect?.(n.id, e.shiftKey || e.metaKey || e.ctrlKey);
                  }}
                >
                  {/* selected ring */}
                  {isSel && (
                    <rect
                      x={-4}
                      y={-4}
                      width={NODE_W + 8}
                      height={NODE_H + 8}
                      rx={14}
                      fill="none"
                      stroke="var(--nx-indigo)"
                      strokeWidth={2}
                    />
                  )}
                  <rect
                    width={NODE_W}
                    height={NODE_H}
                    rx={11}
                    fill="var(--nx-bg-card)"
                    stroke={color}
                    strokeWidth={green ? 2 : 1.4}
                    strokeDasharray={red ? "5 4" : undefined}
                  />
                  {/* launch-point flag */}
                  {n.isLaunchPoint && (
                    <circle cx={NODE_W - 12} cy={12} r={4} fill={STATE_COLORS.corroborated} />
                  )}
                  {/* id + branch label */}
                  <text
                    x={11}
                    y={17}
                    fontSize={9}
                    fontWeight={700}
                    fill="var(--nx-text-muted)"
                    style={{ letterSpacing: "0.04em" }}
                  >
                    {n.id}
                    {n.branchLabel ? ` · ${n.branchLabel}` : ""}
                  </text>
                  {/* question (truncated) */}
                  <text x={11} y={34} fontSize={11} fill="var(--nx-text-primary)">
                    {truncate(n.question || n.outcome, 26)}
                  </text>
                  {/* confirmation bar — the green level */}
                  <rect
                    x={11}
                    y={NODE_H - 16}
                    width={NODE_W - 22}
                    height={5}
                    rx={2.5}
                    fill="var(--nx-bg-primary)"
                  />
                  <rect
                    x={11}
                    y={NODE_H - 16}
                    width={(NODE_W - 22) * conf}
                    height={5}
                    rx={2.5}
                    fill={color}
                  />
                  {/* Collapsed-branch handle. Says HOW MANY descendants are
                      hidden, so a collapsed branch reads as "there are 213 more
                      here" rather than as a leaf. */}
                  {hidden > 0 && (
                    <g
                      transform={`translate(${NODE_W + 6}, ${NODE_H / 2 - 11})`}
                      onClick={(e) => {
                        // Same guard as the node handler: a pan gesture that
                        // happens to start on this pill must not expand a branch
                        // when the drag ends.
                        if (moved.current) return;
                        e.stopPropagation();
                        setCollapsed((prev) => {
                          const next = new Set(prev);
                          next.delete(n.id);
                          return next;
                        });
                      }}
                    >
                      <rect
                        width={46}
                        height={22}
                        rx={11}
                        fill="var(--nx-bg-card)"
                        stroke="var(--nx-border-strong)"
                      />
                      <text
                        x={23}
                        y={15}
                        fontSize={11}
                        textAnchor="middle"
                        fill="var(--nx-text-secondary)"
                      >
                        +{hidden}
                      </text>
                    </g>
                  )}
                  {/* Collapse handle for an expanded parent. */}
                  {hidden === 0 && kidCount > 0 && (
                    <g
                      transform={`translate(${NODE_W + 6}, ${NODE_H / 2 - 9})`}
                      onClick={(e) => {
                        if (moved.current) return;
                        e.stopPropagation();
                        setCollapsed((prev) => new Set(prev).add(n.id));
                      }}
                      opacity={0.55}
                    >
                      <rect width={18} height={18} rx={9} fill="var(--nx-bg-card)" stroke="var(--nx-border-strong)" />
                      <text x={9} y={13} fontSize={11} textAnchor="middle" fill="var(--nx-text-muted)">
                        −
                      </text>
                    </g>
                  )}
                </g>
              );
            })}
          </g>
        </g>
      </svg>

      {/* legend */}
      <div className="pointer-events-none absolute bottom-3 left-3 flex flex-wrap gap-x-3 gap-y-1 rounded-lg border border-nx-border bg-nx-bg-card/80 px-3 py-2 backdrop-blur">
        {LEGEND.map((l) => (
          <span key={l.state} className="flex items-center gap-1.5 text-[12px] text-nx-text-secondary">
            <span
              className="inline-block h-2.5 w-2.5 rounded-sm"
              style={{
                background: STATE_COLORS[l.state],
                boxShadow: l.state === "corroborated" ? `0 0 6px ${STATE_COLORS[l.state]}` : "none",
              }}
            />
            {l.label}
          </span>
        ))}
      </div>

      {/* zoom controls */}
      <div className="absolute right-3 top-3 flex flex-col gap-1">
        <button
          className="nx-btn h-8 w-8 !px-0 text-base"
          title="Zoom in"
          onClick={() => setScale((s) => Math.min(2.4, s * 1.18))}
        >
          +
        </button>
        <button
          className="nx-btn h-8 w-8 !px-0 text-base"
          title="Zoom out"
          onClick={() => setScale((s) => Math.max(0.25, s * 0.85))}
        >
          −
        </button>
        <button className="nx-btn h-8 w-8 !px-0 text-xs" title="Reset view" onClick={reset}>
          ⤢
        </button>
      </div>

      <div className="pointer-events-none absolute bottom-3 right-3 text-[12px] text-nx-text-muted">
        drag to pan · scroll to zoom · shift-click to multi-select
      </div>
    </div>
  );
}

function truncate(s: string, n: number): string {
  if (!s) return "";
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

export default ForecastTree;
