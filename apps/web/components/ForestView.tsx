"use client";

import { useMemo, useState } from "react";
import type { NodeState } from "@erebus/core/client";
import { STATE_COLORS } from "@erebus/core/client";

// ============================================================================
// ForestView — the Explorer's landing view: 480 theories as cards, not 2,731
// nodes on one canvas.
//
// WHY THIS EXISTS. The Explorer used to render every node into a single SVG
// ~199,000px tall. At the zoom floor of 0.25 that is still ~71 laptop viewports,
// with no search and no fit-to-content, so the primary view could not display
// its own contents at any zoom level. Worse, 417 of the 480 roots (87%) are bare
// stumps with no children, and the layout stacks them in a column at x=0 — so
// the thing filling the screen was mostly the least informative rows in the
// database.
//
// The fix is not a better layout algorithm. It is to stop drawing the whole
// forest at once: pick a theory here, and the canvas draws that subtree alone.
// Stumps are hidden by default and counted on the toggle, because a 480-card
// grid where 417 cards say "1 node" is not an improvement on a 480-item list.
// The filter IS the feature.
// ============================================================================

export interface RootSummary {
  id: string;
  question: string;
  outcome: string;
  state: string;
  origin: string;
  confirmation: number;
  probability?: number | null;
  calibratedProbability?: number | null;
  isLaunchPoint: boolean;
  updatedAt: string | Date;
  /** Node count INCLUDING the root. 1 means a stump. */
  size: number;
  greens: number;
  depth: number;
}

type SortKey = "recent" | "size" | "greens" | "id";

const SORTS: { key: SortKey; label: string; hint: string }[] = [
  { key: "recent", label: "recent", hint: "Most recently updated first" },
  { key: "size", label: "largest", hint: "Biggest subtree first" },
  { key: "greens", label: "greenest", hint: "Most corroborated nodes first" },
  { key: "id", label: "id", hint: "Stable alphabetical order" },
];

const ORIGINS: { key: string; label: string; color: string }[] = [
  { key: "user", label: "user", color: "var(--nx-indigo)" },
  { key: "erebus", label: "erebus", color: "var(--nx-amber)" },
  { key: "shadow", label: "dark", color: "#a855f7" },
];

export function ForestView({
  roots,
  onOpen,
  selectedId,
}: {
  roots: RootSummary[];
  onOpen: (id: string) => void;
  selectedId?: string | null;
}) {
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<SortKey>("recent");
  const [origins, setOrigins] = useState<string[]>([]);
  const [greenOnly, setGreenOnly] = useState(false);
  // Stumps are hidden by DEFAULT. This is the single highest-value filter in
  // the view: 87% of roots have never been expanded.
  const [showStumps, setShowStumps] = useState(false);

  const stumpCount = useMemo(() => roots.filter((r) => r.size <= 1).length, [roots]);

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const out = roots.filter((r) => {
      if (!showStumps && r.size <= 1) return false;
      if (origins.length && !origins.includes(r.origin)) return false;
      if (greenOnly && r.greens === 0) return false;
      if (!needle) return true;
      return (
        r.question.toLowerCase().includes(needle) ||
        r.outcome.toLowerCase().includes(needle) ||
        r.id.toLowerCase().includes(needle)
      );
    });
    const ts = (v: string | Date) => (v instanceof Date ? v.getTime() : Date.parse(String(v)) || 0);
    out.sort((a, b) => {
      if (sort === "size") return b.size - a.size || a.id.localeCompare(b.id);
      if (sort === "greens") return b.greens - a.greens || b.size - a.size;
      if (sort === "id") return a.id.localeCompare(b.id);
      return ts(b.updatedAt) - ts(a.updatedAt);
    });
    return out;
  }, [roots, q, sort, origins, greenOnly, showStumps]);

  const toggleOrigin = (k: string) =>
    setOrigins((prev) => (prev.includes(k) ? prev.filter((x) => x !== k) : [...prev, k]));

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* controls */}
      <div className="shrink-0 space-y-2 border-b border-nx-border px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <input
            className="nx-input min-w-[240px] flex-1"
            placeholder="Search theories by question or id…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Search theories"
          />
          <div className="flex items-center gap-1">
            {SORTS.map((s) => (
              <button
                key={s.key}
                type="button"
                onClick={() => setSort(s.key)}
                title={s.hint}
                className="rounded-md border px-2 py-1 text-[12px] transition"
                style={{
                  borderColor: sort === s.key ? "var(--nx-indigo)" : "var(--nx-border)",
                  color: sort === s.key ? "var(--nx-text-primary)" : "var(--nx-text-muted)",
                }}
              >
                {s.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          {ORIGINS.map((o) => {
            const on = origins.includes(o.key);
            return (
              <button
                key={o.key}
                type="button"
                onClick={() => toggleOrigin(o.key)}
                className="rounded-md border px-2 py-0.5 transition"
                style={{
                  borderColor: on ? o.color : "var(--nx-border)",
                  color: on ? o.color : "var(--nx-text-muted)",
                }}
              >
                {o.label}
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => setGreenOnly((v) => !v)}
            className="rounded-md border px-2 py-0.5 transition"
            style={{
              borderColor: greenOnly ? "var(--nx-green)" : "var(--nx-border)",
              color: greenOnly ? "var(--nx-green)" : "var(--nx-text-muted)",
            }}
            title="Only theories with at least one corroborated node"
          >
            has greens
          </button>
          <button
            type="button"
            onClick={() => setShowStumps((v) => !v)}
            className="rounded-md border px-2 py-0.5 transition"
            style={{
              borderColor: showStumps ? "var(--nx-amber)" : "var(--nx-border)",
              color: showStumps ? "var(--nx-amber)" : "var(--nx-text-muted)",
            }}
            title={
              "A stump is a theory that was minted but never expanded — it has no children. " +
              "They are hidden by default because they are 87% of the list and carry no structure."
            }
          >
            {showStumps ? "hiding nothing" : `show stumps (${stumpCount})`}
          </button>
          <span className="ml-auto text-nx-text-muted">
            {shown.length} of {roots.length} theories
            {!showStumps && stumpCount > 0 && ` · ${stumpCount} stumps hidden`}
          </span>
        </div>
      </div>

      {/* grid */}
      <div className="nx-scroll min-h-0 flex-1 overflow-y-auto p-4">
        {shown.length === 0 ? (
          <div className="grid h-full place-items-center text-center">
            <div className="max-w-sm">
              <div className="mb-2 text-3xl opacity-30">◈</div>
              <p className="text-sm text-nx-text-secondary">Nothing matches those filters.</p>
              {!showStumps && stumpCount > 0 && (
                <p className="mt-1 text-[12px] text-nx-text-muted">
                  {stumpCount} unexpanded stumps are hidden — show them above.
                </p>
              )}
            </div>
          </div>
        ) : (
          <div
            className="grid gap-3"
            style={{ gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))" }}
          >
            {shown.map((r) => (
              <RootCard key={r.id} root={r} onOpen={onOpen} selected={selectedId === r.id} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function RootCard({
  root,
  onOpen,
  selected,
}: {
  root: RootSummary;
  onOpen: (id: string) => void;
  selected: boolean;
}) {
  const color = STATE_COLORS[root.state as NodeState] ?? STATE_COLORS.speculative;
  const origin = ORIGINS.find((o) => o.key === root.origin);
  // The calibrated claim where we have one; otherwise the raw score, LABELLED as
  // such. Never silently show one under the other's name.
  const claim = root.calibratedProbability ?? null;
  const score = root.probability ?? (root.confirmation + 1) / 2;

  return (
    <button
      type="button"
      onClick={() => onOpen(root.id)}
      className="nx-card flex flex-col gap-2 p-3 text-left transition hover:brightness-125"
      style={{
        borderColor: selected ? "var(--nx-indigo)" : undefined,
        borderLeftWidth: 3,
        borderLeftColor: color,
      }}
      title={root.question}
    >
      <div className="flex items-center gap-1.5 text-[12px]">
        <span className="nx-mono text-nx-text-muted">{root.id}</span>
        {origin && (
          <span className="nx-mono" style={{ color: origin.color }}>
            {origin.label}
          </span>
        )}
        {root.isLaunchPoint && <span className="nx-chip nx-chip-green">launch</span>}
        <span className="ml-auto" style={{ color }}>
          {root.state.replace(/_/g, " ")}
        </span>
      </div>

      {/* Full question, wrapped over three lines. The canvas truncated every
          single one of these to 26 characters against a mean length of 101. */}
      <p className="line-clamp-3 text-[13px] leading-snug text-nx-text-primary">{root.question}</p>

      <div className="mt-auto flex items-center gap-2 text-[12px] text-nx-text-muted">
        <span>
          {root.size} {root.size === 1 ? "node" : "nodes"}
        </span>
        {root.greens > 0 && <span style={{ color: "var(--nx-green)" }}>{root.greens} green</span>}
        {root.depth > 0 && <span>depth {root.depth}</span>}
        <span className="ml-auto nx-mono">
          {claim != null ? (
            <>claim {(claim * 100).toFixed(0)}%</>
          ) : (
            <>score {(score * 100).toFixed(0)}%</>
          )}
        </span>
      </div>
    </button>
  );
}
