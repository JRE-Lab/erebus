// ============================================================================
// EREBUS API — Hono app mounted inside Next (App Router catch-all).
// basePath('/api'); GET/POST handlers exported via hono/vercel. Every route
// calls the LOCKED contracts from @erebus/{core,db,agents,ingest,shadowboard,
// content}. Handlers are wrapped in try/catch -> 500 JSON. Everything is
// offline-safe: callJSON returns fallbacks, so no route crashes without an
// LLM key.
// ============================================================================
import { Hono } from "hono";
import { rematchSince } from "@erebus/ingest";
import { handle } from "hono/vercel";
import type { Context } from "hono";

import {
  createForecast,
  expandForward,
  synthesizeBranches,
  suggestDirections,
  pursueDirection,
  roamOnce,
  listNodes,
  getSubtree,
  runACH,
  adjudicate,
  calibrationStats,
  generateRootTheories,
  verifyResolutions,
  auditResolvedHistory,
  calibrationBySegment,
  ungradeableShare,
  fitCalibrationMaps,
} from "@erebus/core";
import {
  db,
  pool,
  signals,
  signalMatches,
  debates,
  shadowReads,
  events,
  relationships,
  contentItems,
  worldviewSnapshots,
  alerts,
  nodes,
  embed,
  nearest,
  getSetting,
  setSetting,
  isPaused,
  setPaused,
  setMatchingEnabled,
  type MatchingSetting,
} from "@erebus/db";
import { llmLive, runDebate } from "@erebus/agents";
import { ingestAll, matchNode, rematchRecent } from "@erebus/ingest";
import { getMarketOverview, mapUnmappedTheories, mapTheory, refreshMarket } from "@erebus/market";
import { runGameRead, latestGameRead } from "@erebus/gametheory";
import {
  ingestLoom,
  loomStatus,
  runLoomPass,
  runLoomMarketPass,
  listLoomNarratives,
  getLoomNarrative,
  loomScoreboard,
  generatePlaybooks,
} from "@erebus/loom";
import { runShadowRead } from "@erebus/shadowboard";
import {
  nodeToContent,
  generateScript,
  generateImages,
  synthesizeVoice,
  assembleVideo,
  filePath as contentFilePath,
} from "@erebus/content";
import { readFile } from "node:fs/promises";
import { and, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// --- helpers ----------------------------------------------------------------

// Uniform 500 wrapper. Real errors go to the server log with a reference id;
// clients get a generic message (deep-review: raw DB/provider messages were
// leaking connection strings, model ids, and internals to the browser).
async function guard(c: Context, fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    const ref = Math.random().toString(36).slice(2, 10);
    console.error(`[api ${ref}]`, err instanceof Error ? err.message : String(err));
    return c.json({ error: `internal error (ref ${ref})` }, 500);
  }
}

// Every numeric knob from a client gets clamped — unbounded params were the
// largest single-request financial exposure (debate rounds, rematch limit).
function clampInt(v: unknown, lo: number, hi: number, dflt: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, Math.trunc(n)));
}

// The 1536-dim embedding never belongs in an API response.
//
// This used to be the whole fix, and the comment claimed the waste was
// eliminated. It was eliminated over HTTP only: the query still pulled every
// vector out of Postgres (~16MB binary for 2,731 nodes) on a 10s poll and threw
// it away in JS. listNodes/getSubtree now omit it at the query, so this helper
// is only for routes that select whole rows some other way.
function stripEmbedding<T extends { embedding?: unknown }>(row: T): Omit<T, "embedding"> {
  const { embedding: _e, ...rest } = row;
  return rest;
}

// --- app --------------------------------------------------------------------

const app = new Hono().basePath("/api");

// GET /api/health -> liveness + LLM status + global pause state.
app.get("/health", (c) =>
  guard(c, async () => c.json({ status: "ok", llm: llmLive() ? "live" : "offline", paused: await isPaused() }))
);

// GET /api/paused -> global kill-switch state.
app.get("/paused", (c) => guard(c, async () => c.json({ paused: await isPaused() })));

// PUT /api/paused { paused } -> stop/resume ALL spend (LLM + embeddings + worker).
app.put("/paused", (c) =>
  guard(c, async () => {
    const body = await c.req.json().catch(() => ({}));
    const paused = Boolean(body?.paused);
    await setPaused(paused);
    return c.json({ paused });
  })
);

// GET /api/nodes -> all nodes (flat).
// listNodes/getSubtree no longer select the embedding at all, so there is
// nothing left to strip on these two routes.
app.get("/nodes", (c) => guard(c, async () => c.json(await listNodes())));

// GET /api/nodes/:id -> node + full provenance bundle.
app.get("/nodes/:id", (c) =>
  guard(c, async () => {
    const id = c.req.param("id");
    const [node] = await db.select().from(nodes).where(eq(nodes.id, id)).limit(1);
    if (!node) return c.json({ error: "not found" }, 404);

    const [matches, nodeDebates, reads, prov, fromRels, toRels] = await Promise.all([
      // signal_matches joined to their signals for display context.
      db
        .select({
          id: signalMatches.id,
          signalId: signalMatches.signalId,
          nodeId: signalMatches.nodeId,
          effect: signalMatches.effect,
          weight: signalMatches.weight,
          rationale: signalMatches.rationale,
          createdAt: signalMatches.createdAt,
          signal: {
            id: signals.id,
            source: signals.source,
            url: signals.url,
            title: signals.title,
            summary: signals.summary,
            publishedAt: signals.publishedAt,
          },
        })
        .from(signalMatches)
        .leftJoin(signals, eq(signalMatches.signalId, signals.id))
        .where(eq(signalMatches.nodeId, id))
        .orderBy(desc(signalMatches.createdAt)),
      db.select().from(debates).where(eq(debates.nodeId, id)).orderBy(desc(debates.createdAt)),
      db.select().from(shadowReads).where(eq(shadowReads.nodeId, id)).orderBy(desc(shadowReads.createdAt)),
      db.select().from(events).where(eq(events.nodeId, id)).orderBy(desc(events.createdAt)),
      db.select().from(relationships).where(eq(relationships.fromNode, id)),
      db.select().from(relationships).where(eq(relationships.toNode, id)),
    ]);
    const game_read = await latestGameRead(id);

    return c.json({
      node: stripEmbedding(node),
      signal_matches: matches,
      debates: nodeDebates,
      shadow_reads: reads,
      events: prov,
      relationships: { from: fromRels, to: toRels },
      game_read,
    });
  })
);

// GET /api/tree?root= -> subtree (flat) for a root, or all nodes if no root.
app.get("/tree", (c) =>
  guard(c, async () => {
    const root = c.req.query("root");
    const rows = root ? await getSubtree(root) : await listNodes();
    return c.json(rows);
  })
);

// POST /api/nodes { context } -> create a root/standalone forecast.
app.post("/nodes", (c) =>
  guard(c, async () => {
    const body = await c.req.json().catch(() => ({}));
    const context = typeof body?.context === "string" ? body.context : "";
    if (!context.trim()) return c.json({ error: "context required" }, 400);
    const r = await createForecast(context);
    if (r.node?.id) { try { await matchNode(r.node.id); } catch { /* greening best-effort */ } }
    return c.json(r);
  })
);

// POST /api/nodes/:id/expand -> forward-expand (the recursion). New branches are
// greened against existing signals immediately so they don't wait for chance.
app.post("/nodes/:id/expand", (c) =>
  guard(c, async () => {
    const r = await expandForward(c.req.param("id"));
    for (const ch of r.children) {
      try { await matchNode(ch.id); } catch { /* greening best-effort */ }
    }
    return c.json(r);
  })
);

// GET /api/nodes/:id/directions -> suggested directions to pursue from here.
app.get("/nodes/:id/directions", (c) =>
  guard(c, async () => c.json(await suggestDirections(c.req.param("id"))))
);

// POST /api/nodes/:id/pursue { direction } -> game-theoretic analysis of the
// operator's direction/response -> a new child forecast. Interactive recursion.
app.post("/nodes/:id/pursue", (c) =>
  guard(c, async () => {
    const body = await c.req.json().catch(() => ({}));
    const direction = typeof body?.direction === "string" ? body.direction.trim() : "";
    if (!direction) return c.json({ error: "direction required" }, 400);
    const r = await pursueDirection(c.req.param("id"), direction);
    if (r.node?.id) { try { await matchNode(r.node.id); } catch { /* greening best-effort */ } }
    return c.json(r);
  })
);

// POST /api/rematch?limit= -> re-judge recent signals against current nodes.
app.post("/rematch", (c) =>
  guard(c, async () => c.json(await rematchRecent(clampInt(c.req.query("limit"), 1, 200, 60))))
);

// POST /api/roam -> one autonomous step now (EREBUS picks a node + branches it).
// Greens the new branches against existing signals before returning.
app.post("/roam", (c) =>
  guard(c, async () => {
    const r = await roamOnce();
    for (const id of r.childIds) {
      try { await matchNode(id); } catch { /* greening best-effort */ }
    }
    return c.json(r);
  })
);

// GET/PUT /api/roam/continuous -> continuous-roam toggle. When on, the worker
// branches back-to-back (budget-capped, pause-aware) instead of one-shot.
app.get("/roam/continuous", (c) =>
  guard(c, async () => {
    const s = await getSetting<{ on: boolean }>("roam_continuous", { on: false });
    return c.json({ continuous: Boolean(s.on) });
  })
);
app.put("/roam/continuous", (c) =>
  guard(c, async () => {
    const body = await c.req.json().catch(() => ({}));
    const on = Boolean(body?.continuous);
    await setSetting("roam_continuous", { on });
    return c.json({ continuous: on });
  })
);

// GET /api/autonomous -> roam toggle + counts.
app.get("/autonomous", (c) =>
  guard(c, async () => {
    const a = await getSetting<{ enabled: boolean }>("autonomous", { enabled: true });
    const [counts] = (
      await pool.query(
        `SELECT
           COUNT(*) FILTER (WHERE origin='erebus')::int AS erebus_nodes,
           COUNT(*) FILTER (WHERE is_launch_point)::int AS launch_points,
           COUNT(*) FILTER (WHERE state IN ('corroborated','resolved_true'))::int AS greens,
           -- How often the model fails the resolvability standard. This is the
           -- number that says whether the standard is working; it belongs
           -- beside the autonomy toggle, not in container stdout.
           (SELECT COUNT(*) FROM events
             WHERE kind = 'creation_rejected'
               AND created_at > now() - interval '24 hours')::int AS rejected_24h
         FROM nodes`
      )
    ).rows;
    return c.json({ enabled: a.enabled, ...counts });
  })
);

// PUT /api/autonomous { enabled } -> pause/resume EREBUS roaming.
app.put("/autonomous", (c) =>
  guard(c, async () => {
    const body = await c.req.json().catch(() => ({}));
    const enabled = Boolean(body?.enabled);
    await setSetting("autonomous", { enabled });
    return c.json({ enabled });
  })
);

// POST /api/resolution-audit { limit?, regime?, redo? } -> re-judge already
// resolved theories NON-DESTRUCTIVELY, recording what the corrected
// horizon-aware judge says beside each stored label.
//
// This never overwrites a resolution. `adjudicate` is terminal by design and
// rewriting stored ground truth is an operator decision; this exists so that
// decision can be made on a measured disagreement rate instead of an
// extrapolation, and so the sweep can be re-run with a better judge later and
// compared rather than replaced.
app.post("/resolution-audit", (c) =>
  guard(c, async () => {
    const body = await c.req.json().catch(() => ({}));
    const limit = clampInt(body?.limit, 1, 40, 25);
    // Only the known regime values, so a typo cannot silently return
    // considered:0 and read as "nothing left to audit".
    const REGIMES = ["date-blind", "dated-ungated", "horizon-aware", "market", "operator"];
    const regime =
      typeof body?.regime === "string" && REGIMES.includes(body.regime) ? body.regime : undefined;
    if (body?.regime && !regime) return c.json({ error: `regime must be one of ${REGIMES.join(", ")}` }, 400);
    return c.json(
      await auditResolvedHistory({
        limit,
        regime,
        redo: Boolean(body?.redo),
        runId: typeof body?.runId === "string" ? body.runId : undefined,
        condition: typeof body?.condition === "string" ? body.condition : undefined,
      })
    );
  })
);

// GET /api/resolution-audit -> read the audit results back.
//
// Without this the table has no reader anywhere and the measurement only exists
// if someone remembers to POST and then reads the JSON by hand. The counts ARE
// the reason the table exists.
app.get("/resolution-audit", (c) =>
  guard(c, async () => {
    const rows = (
      await db.execute(sql`
        SELECT stored_regime,
               condition,
               count(*)::int AS n,
               count(*) FILTER (WHERE agrees IS TRUE)::int AS agreed,
               count(*) FILTER (WHERE agrees IS FALSE)::int AS disagreed,
               count(*) FILTER (WHERE agrees IS NULL)::int AS inconclusive,
               count(*) FILTER (WHERE agrees IS FALSE AND stored_outcome)::int AS stored_true_now_false,
               count(*) FILTER (WHERE agrees IS FALSE AND NOT stored_outcome)::int AS stored_false_now_true,
               count(*) FILTER (WHERE agrees_raw IS TRUE)::int AS agreed_raw,
               count(*) FILTER (WHERE agrees_raw IS FALSE)::int AS disagreed_raw,
               count(DISTINCT model)::int AS models,
               max(audited_at) AS latest
          FROM resolution_audits
         GROUP BY 1, 2
         ORDER BY 3 DESC
      `)
    ).rows;
    return c.json({
      bySegment: rows,
      // Stated on every read, because a flip rate from a single arm by the same
      // model that wrote the labels is not a measurement of the labels.
      caveat:
        "Disagreement here is not a mislabelling rate. The audit judge is the same model that produced the labels, so part of any disagreement is its own non-determinism; a same-prompt control arm (condition) is required to separate the two.",
    });
  })
);

// GET/PUT /api/verify-enabled { enabled } -> the verification kill switch.
//
// Verification is no longer gated on `autonomous` (it grades, it does not
// explore), which left no way to stop it short of halting the whole engine.
// Adjudication is terminal — scoring.ts will not overwrite a resolution — so a
// judge that is resolving badly has to be stoppable on its own. Defaults on.
// GET/PUT /api/matching { enabled } -> the LLM match-judging switch.
//
// Separate from `autonomous`, which only stops NEW nodes: the ingest matcher
// judges every incoming signal against EXISTING nodes regardless. Pausing here
// stops those judgments while ingest keeps collecting signals; paused pairs are
// not lost (no row is written), and `pausedSince` marks the backlog to rematch
// on resume.
app.get("/matching", (c) =>
  guard(c, async () => c.json(await getSetting<MatchingSetting>("matching", { enabled: true })))
);

// GET /api/matching/backlog -> dry run of the backfill a resume would start:
// how many signals were stored but not judged since the pause (or since the
// in-progress backfill cursor), and the estimated judge calls. Nothing is
// judged. Lets the operator size the resume before flipping the switch.
app.get("/matching/backlog", (c) =>
  guard(c, async () => {
    const m = await getSetting<MatchingSetting>("matching", { enabled: true });
    const from = m.backfillCursor ?? m.backfillFrom ?? m.pausedSince;
    if (!from) return c.json({ pending: false, signals: 0 });
    const r = await rematchSince(new Date(from), { dryRun: true, limit: 500 });
    const signals = r.signals + r.remaining;
    const skipShare = await ungradeableShare();
    return c.json({
      pending: true,
      from,
      signals,
      // 8 candidates per signal, discounted by the share of the matchable pool
      // the matcher skips as ungradeable (frozen AND pre-corpus: about half on
      // 2026-10-10). Candidate lists are nearest-neighbour draws, not uniform,
      // so this is an estimate; dedup still makes it an upper bound.
      estimatedJudgeCalls: Math.round(signals * 8 * (1 - skipShare)),
      ungradeableShare: Number(skipShare.toFixed(3)),
      state: m.enabled ? (m.backfillFrom ? "draining" : "idle") : "paused",
    });
  })
);
app.put("/matching", (c) =>
  guard(c, async () => {
    const body = await c.req.json().catch(() => ({}));
    return c.json(await setMatchingEnabled(Boolean(body?.enabled)));
  })
);

app.get("/verify-enabled", (c) =>
  guard(c, async () => c.json(await getSetting<{ enabled: boolean }>("verify", { enabled: true })))
);
app.put("/verify-enabled", (c) =>
  guard(c, async () => {
    const body = await c.req.json().catch(() => ({}));
    const enabled = Boolean(body?.enabled);
    await setSetting("verify", { enabled });
    return c.json({ enabled });
  })
);

// POST /api/nodes/:id/debate { rounds? } -> N-round cross-examination.
app.post("/nodes/:id/debate", (c) =>
  guard(c, async () => {
    const body = await c.req.json().catch(() => ({}));
    const rounds = clampInt(body?.rounds, 1, 3, 1); // each round = 3 deep-tier calls
    const result = await runDebate(c.req.param("id"), rounds);
    if (!result) return c.json({ error: "node not found" }, 404);
    return c.json(result);
  })
);

// POST /api/nodes/:id/shadow -> Shadow Board deception pass.
app.post("/nodes/:id/shadow", (c) =>
  guard(c, async () => c.json(await runShadowRead(c.req.param("id"))))
);

// POST /api/nodes/:id/game -> game-theory read + decision layer (players,
// equilibrium, stability, focal point, leverage move, reversal tripwire).
app.post("/nodes/:id/game", (c) =>
  guard(c, async () => c.json(await runGameRead(c.req.param("id"))))
);
// GET /api/nodes/:id/game -> latest stored game read (no spend).
app.get("/nodes/:id/game", (c) =>
  guard(c, async () => c.json({ game_read: await latestGameRead(c.req.param("id")) }))
);

// POST /api/nodes/:id/ach -> Analysis of Competing Hypotheses (rival outcomes +
// posterior distribution; folds the stated outcome's mass into P(outcome)).
app.post("/nodes/:id/ach", (c) => guard(c, async () => c.json(await runACH(c.req.param("id")))));

// PUT /api/nodes/:id/resolve { happened } -> operator adjudication (external
// truth). Scores Brier against the node's probability.
app.put("/nodes/:id/resolve", (c) =>
  guard(c, async () => {
    const body = await c.req.json().catch(() => ({}));
    if (typeof body?.happened !== "boolean") return c.json({ error: "happened (boolean) required" }, 400);
    const id = c.req.param("id");
    const r = await adjudicate(id, body.happened, "operator");
    if (!r) {
      // adjudicate returns null for not-found OR already-resolved — disambiguate.
      const [n] = await db.select().from(nodes).where(eq(nodes.id, id)).limit(1);
      if (!n) return c.json({ error: "node not found" }, 404);
      return c.json({
        resolved: true,
        outcome: n.resolvedOutcome,
        brier: n.brier,
        brierCalibrated: n.brierCalibrated,
        already: true,
      });
    }
    return c.json(r);
  })
);

// GET /api/calibration -> real-world accuracy: resolved count, mean Brier, base rate.
app.get("/calibration", (c) => guard(c, async () => c.json(await calibrationStats())));

// POST /api/verify-resolutions { limit? } -> source-verified resolution sweep:
// judge every due theory from its cited evidence, auto-resolve confident
// verdicts, audit recent resolutions and flag disputes.
app.post("/verify-resolutions", (c) =>
  guard(c, async () => {
    const body = await c.req.json().catch(() => ({}));
    return c.json(await verifyResolutions({ limit: clampInt(body?.limit, 1, 40, 20) }));
  })
);

// POST /api/synthesize { ids } -> combine N branches into a new node.
app.post("/synthesize", (c) =>
  guard(c, async () => {
    const body = await c.req.json().catch(() => ({}));
    const ids = Array.isArray(body?.ids) ? body.ids.filter((x: unknown) => typeof x === "string") : [];
    if (ids.length < 2) return c.json({ error: "need >= 2 node ids" }, 400);
    return c.json(await synthesizeBranches(ids));
  })
);

// GET /api/signals -> most recent ingested signals.
app.get("/signals", (c) =>
  guard(c, async () => {
    const limit = clampInt(c.req.query("limit"), 1, 200, 50);
    const rows = await db.select().from(signals).orderBy(desc(signals.ingestedAt)).limit(limit);
    return c.json(rows.map(stripEmbedding));
  })
);

// POST /api/ingest -> pull configured feeds + match (the green cycle).
app.post("/ingest", (c) => guard(c, async () => c.json(await ingestAll())));

// GET /api/search?q= -> semantic neighbours across nodes + signals, joined to rows.
app.get("/search", (c) =>
  guard(c, async () => {
    const q = c.req.query("q") || "";
    if (!q.trim()) return c.json({ query: q, nodes: [], signals: [] });

    const emb = await embed(q);
    const [nodeHits, signalHits] = await Promise.all([
      nearest("nodes", emb, 10),
      nearest("signals", emb, 10),
    ]);

    const nodeIds = nodeHits.map((h) => h.id);
    const signalIds = signalHits.map((h) => h.id);

    const [nodeRows, signalRows] = await Promise.all([
      nodeIds.length ? db.select().from(nodes).where(inArray(nodes.id, nodeIds)) : Promise.resolve([]),
      signalIds.length ? db.select().from(signals).where(inArray(signals.id, signalIds)) : Promise.resolve([]),
    ]);

    const nodeById = new Map(nodeRows.map((r) => [r.id, r]));
    const signalById = new Map(signalRows.map((r) => [r.id, r]));

    return c.json({
      query: q,
      nodes: nodeHits
        .map((h) => {
          const n = nodeById.get(h.id);
          return { distance: h.distance, node: n ? stripEmbedding(n) : null };
        })
        .filter((h) => h.node),
      signals: signalHits
        .map((h) => {
          const s2 = signalById.get(h.id);
          return { distance: h.distance, signal: s2 ? stripEmbedding(s2) : null };
        })
        .filter((h) => h.signal),
    });
  })
);

// GET /api/calibration/segments -> per-origin calibration with R6 kill
// criteria. This is the tree's scoreboard: the LOOM heads have had one since
// Phase 4 and the tree did not, which is why "the theory factory is worse than
// guessing" went unnoticed for weeks.
app.get("/calibration/segments", (c) => guard(c, async () => c.json(await calibrationBySegment())));

// POST /api/calibration/fit -> refit the score->probability maps from resolved
// history and refresh every live node's calibrated probability. Free (SQL +
// arithmetic, no model calls); also runs on a worker tick.
app.post("/calibration/fit", (c) => guard(c, async () => c.json(await fitCalibrationMaps())));

// GET /api/worldview -> latest worldview snapshot (or null).
app.get("/worldview", (c) =>
  guard(c, async () => {
    const [snap] = await db
      .select()
      .from(worldviewSnapshots)
      .orderBy(desc(worldviewSnapshots.generatedAt))
      .limit(1);
    return c.json(snap ?? null);
  })
);

// GET /api/cost -> exploration_jobs spend rolled up for today + this month.
// Cached 30s: HealthBar polls every 8s and this is a full-table aggregate.
let _costCache: { body: object; t: number } | null = null;
app.get("/cost", (c) =>
  guard(c, async () => {
    if (_costCache && Date.now() - _costCache.t < 30_000) return c.json(_costCache.body);
    const res = await pool.query(
      `SELECT
         COALESCE(SUM(cost_usd) FILTER (WHERE finished_at >= date_trunc('day', now())), 0)   AS today,
         COALESCE(SUM(cost_usd) FILTER (WHERE finished_at >= date_trunc('month', now())), 0) AS month,
         COALESCE(SUM(cost_usd), 0)                                                           AS all_time,
         COUNT(*)                                                                             AS jobs
       FROM exploration_jobs`
    );
    const row = res.rows[0] ?? {};
    const body = {
      today: Number(row.today ?? 0),
      month: Number(row.month ?? 0),
      allTime: Number(row.all_time ?? 0),
      jobs: Number(row.jobs ?? 0),
    };
    _costCache = { body, t: Date.now() };
    return c.json(body);
  })
);

// --- Genesis: birth new root theories on demand ------------------------------
// POST /api/genesis { dark?, count? } -> EREBUS reads the signal stream and
// creates new root theories (origin erebus, or shadow when dark). Newborns are
// greened against existing signals before returning.
app.post("/genesis", (c) =>
  guard(c, async () => {
    const body = await c.req.json().catch(() => ({}));
    const r = await generateRootTheories({ dark: Boolean(body?.dark), count: Number(body?.count) || 2 });
    for (const t of r.created) {
      try { await matchNode(t.id); } catch { /* greening best-effort */ }
    }
    return c.json(r);
  })
);

// --- Alerts -------------------------------------------------------------------
// GET /api/alerts?limit= -> recent alerts (newest first) + unseen count.
app.get("/alerts", (c) =>
  guard(c, async () => {
    const limit = clampInt(c.req.query("limit"), 1, 100, 40);
    const rows = await db.select().from(alerts).orderBy(desc(alerts.createdAt)).limit(limit);
    const [u] = await db.select({ n: sql<number>`count(*)::int` }).from(alerts).where(isNull(alerts.seenAt));
    return c.json({ alerts: rows, unseen: Number(u?.n ?? 0) });
  })
);
// PUT /api/alerts/seen -> mark everything seen.
app.put("/alerts/seen", (c) =>
  guard(c, async () => {
    await db.update(alerts).set({ seenAt: new Date() }).where(isNull(alerts.seenAt));
    return c.json({ ok: true });
  })
);

// --- Operating hours (worker-side autonomous window, UTC) ---------------------
app.get("/hours", (c) =>
  guard(c, async () => {
    const h = await getSetting("operating_hours", { on: false, startHour: 0, endHour: 24 });
    return c.json(h);
  })
);
app.put("/hours", (c) =>
  guard(c, async () => {
    const body = await c.req.json().catch(() => ({}));
    const h = {
      on: Boolean(body?.on),
      startHour: Math.max(0, Math.min(23, Number(body?.startHour) || 0)),
      endHour: Math.max(1, Math.min(24, Number(body?.endHour) || 24)),
    };
    await setSetting("operating_hours", h);
    return c.json(h);
  })
);

// --- LOOM (narrative intelligence, Phase 0) ----------------------------------
// GET /api/loom/status -> Phase 0 acceptance metrics (first_seen coverage,
// dedup rate, 24h volumes) + GDELT configuration state.
app.get("/loom/status", (c) =>
  guard(c, async () => {
    const status = await loomStatus();
    // Config state from env only — never invoke the puller from a read-only
    // endpoint (once BigQuery is wired, each pull is billable).
    const gdelt =
      process.env.GDELT_BQ_ENABLED === "1" && process.env.GOOGLE_APPLICATION_CREDENTIALS
        ? "enabled"
        : "not configured (GDELT_BQ_ENABLED / GOOGLE_APPLICATION_CREDENTIALS)";
    return c.json({ ...status, gdelt });
  })
);
// POST /api/loom/ingest -> manual wire+article pull (free — RSS + hashing only).
app.post("/loom/ingest", (c) => guard(c, async () => c.json(await ingestLoom())));

// GET /api/loom/narratives?state=&limit= -> promoted narrative cards (read-only).
app.get("/loom/narratives", (c) =>
  guard(c, async () =>
    c.json(
      await listLoomNarratives({
        state: c.req.query("state"),
        limit: clampInt(c.req.query("limit"), 1, 100, 50),
      })
    )
  )
);
// GET /api/loom/narratives/:id -> full card payload (articles, metrics, transitions).
app.get("/loom/narratives/:id", (c) =>
  guard(c, async () => {
    const id = c.req.param("id");
    if (!/^[0-9a-f-]{36}$/i.test(id)) return c.json({ error: "not found" }, 404);
    const n = await getLoomNarrative(id);
    return n ? c.json(n) : c.json({ error: "not found" }, 404);
  })
);
// POST /api/loom/cluster -> manual cluster + lifecycle pass. The whole pass
// (including lifecycle) holds one advisory lock, so overlapping a worker tick
// makes this a cheap no-op; embeds/labels inside are pause- and budget-gated.
app.post("/loom/cluster", (c) => guard(c, async () => c.json(await runLoomPass())));

// POST /api/loom/market -> manual market pass (prices/detectors/regimes/event
// studies/placebo/flags/resolutions — all free, advisory-locked).
app.post("/loom/market", (c) => guard(c, async () => c.json(await runLoomMarketPass())));

// GET /api/loom/scoreboard -> per-claim-type Brier vs climatology (R6 status).
app.get("/loom/scoreboard", (c) => guard(c, async () => c.json(await loomScoreboard())));

// POST /api/loom/playbooks { theoryRef } -> M9 red-team playbook generation
// for one EREBUS theory branch (deep tier — Fable).
app.post("/loom/playbooks", (c) =>
  guard(c, async () => {
    const body = await c.req.json().catch(() => ({}));
    const theoryRef = typeof body?.theoryRef === "string" ? body.theoryRef.slice(0, 40) : "";
    if (!theoryRef.trim()) return c.json({ error: "theoryRef required" }, 400);
    return c.json(await generatePlaybooks(theoryRef.trim()));
  })
);

// --- Market correlation -----------------------------------------------------
// GET /api/market -> catalog quotes + per-theory instrument links & verdicts.
app.get("/market", (c) => guard(c, async () => c.json(await getMarketOverview())));
// POST /api/market/map -> LLM-map any unmapped theories to instruments.
app.post("/market/map", (c) =>
  guard(c, async () => {
    const body = await c.req.json().catch(() => ({}));
    const nodeId = typeof body?.nodeId === "string" ? body.nodeId : "";
    if (nodeId) return c.json(await mapTheory(nodeId));
    return c.json(await mapUnmappedTheories(clampInt(body?.limit, 1, 40, 20)));
  })
);
// POST /api/market/refresh -> pull quotes, turn significant moves into evidence.
app.post("/market/refresh", (c) => guard(c, async () => c.json(await refreshMarket())));

// GET /api/content -> all content items (newest first).
app.get("/content", (c) =>
  guard(c, async () => {
    const rows = await db.select().from(contentItems).orderBy(desc(contentItems.createdAt));
    return c.json(rows);
  })
);

// Content Studio pipeline — granular steps the UI drives.
// POST /api/content/script { nodeId } -> structured script + storyboard.
app.post("/content/script", (c) =>
  guard(c, async () => {
    const body = await c.req.json().catch(() => ({}));
    const nodeId = typeof body?.nodeId === "string" ? body.nodeId : "";
    if (!nodeId) return c.json({ error: "nodeId required" }, 400);
    return c.json(await generateScript(nodeId));
  })
);
// POST /api/content/:id/images -> generate a scene image per storyboard scene.
app.post("/content/:id/images", (c) => guard(c, async () => c.json(await generateImages(c.req.param("id")))));
// POST /api/content/:id/voice -> ElevenLabs narration mp3.
app.post("/content/:id/voice", (c) => guard(c, async () => c.json(await synthesizeVoice(c.req.param("id")))));
// POST /api/content/:id/video -> ffmpeg-assembled vertical MP4.
app.post("/content/:id/video", (c) => guard(c, async () => c.json(await assembleVideo(c.req.param("id")))));
// POST /api/content/:nodeId/full -> run the whole pipeline.
app.post("/content/:nodeId/full", (c) => guard(c, async () => c.json(await nodeToContent(c.req.param("nodeId")))));

// GET /api/content/file/:name -> stream a generated asset (png/mp3/mp4).
app.get("/content/file/:name", (c) =>
  guard(c, async () => {
    const name = c.req.param("name").replace(/[^a-zA-Z0-9._-]/g, "");
    try {
      const buf = await readFile(contentFilePath(name));
      const ext = name.split(".").pop()?.toLowerCase();
      const type = ext === "mp4" ? "video/mp4" : ext === "mp3" ? "audio/mpeg" : ext === "png" ? "image/png" : "application/octet-stream";
      return new Response(new Uint8Array(buf), { headers: { "content-type": type, "cache-control": "public, max-age=31536000" } });
    } catch {
      return c.json({ error: "not found" }, 404);
    }
  })
);

// GET /api/changed?since= -> light digest: new nodes + freshly greened since a
// timestamp. Optional convenience for the polling stub in lib/ws.ts.
app.get("/changed", (c) =>
  guard(c, async () => {
    const sinceRaw = c.req.query("since");
    const since = sinceRaw ? new Date(sinceRaw) : new Date(Date.now() - 60_000);
    const ts = Number.isNaN(since.getTime()) ? new Date(Date.now() - 60_000) : since;

    const [created, greened, newSignals] = await Promise.all([
      db.select({ n: sql<number>`count(*)::int` }).from(nodes).where(gte(nodes.createdAt, ts)),
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(events)
        .where(
          and(
            eq(events.kind, "state_change"),
            gte(events.createdAt, ts),
            sql`(${events.after} ->> 'state') IN ('corroborating','corroborated')`
          )
        ),
      db.select({ n: sql<number>`count(*)::int` }).from(signals).where(gte(signals.ingestedAt, ts)),
    ]);

    return c.json({
      since: ts.toISOString(),
      newNodes: created[0]?.n ?? 0,
      greened: greened[0]?.n ?? 0,
      newSignals: newSignals[0]?.n ?? 0,
    });
  })
);

export const GET = handle(app);
export const POST = handle(app);
export const PUT = handle(app);
