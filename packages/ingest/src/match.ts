// ============================================================================
// The matcher — second stage of the Corroboration Engine. Judge signal<->node
// pairs (confirm/refute/neutral, LLM Sonnet tier), record a signal_matches row,
// and green/red the node via applyMatch. Dedup keeps rematching idempotent.
//   matchSignal(id)  — a signal vs its nearest nodes (ingest-time).
//   matchNode(id)    — a node vs its nearest signals (so new branches green
//                      against reality that already arrived).
//   rematchRecent(n) — sweep recent signals (idempotent).
// Offline-safe: callJSON returns the neutral fallback.
// ============================================================================
import { and, asc, desc, eq, gt, sql } from "drizzle-orm";
import { db, signals, signalMatches, nodes, nearest, isMatchingEnabled } from "@erebus/db";
import { callJSON, matchPrompt } from "@erebus/agents";
import { applyMatch, isUngradeable } from "@erebus/core";
import type { MatchEffect } from "@erebus/core";

const CANDIDATES = 8;
// Same env var and default as packages/loom/src/bridge.ts, read here because
// ingest cannot depend on loom (loom depends on ingest).
const LOOM_WEIGHT_SCALE = Number(process.env.LOOM_BRIDGE_WEIGHT_SCALE || 0.5);

interface MatchVerdict {
  effect: MatchEffect;
  weight: number;
  rationale: string;
}

export interface MatchRecord {
  signalId: string;
  nodeId: string;
  effect: MatchEffect;
  weight: number;
  rationale: string;
}

function clamp01(n: unknown): number {
  const v = typeof n === "number" ? n : Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}
function normEffect(e: unknown): MatchEffect {
  return e === "confirm" || e === "refute" ? e : "neutral";
}

async function alreadyMatched(signalId: string, nodeId: string): Promise<boolean> {
  const [hit] = await db
    .select({ id: signalMatches.id })
    .from(signalMatches)
    .where(and(eq(signalMatches.signalId, signalId), eq(signalMatches.nodeId, nodeId)))
    .limit(1);
  return Boolean(hit);
}

// Judge one signal<->node pair and persist (dedup'd). Returns the record or null.
async function judgePair(
  signal: { id: string; title: string | null; summary: string | null },
  node: { id: string; question: string; outcome: string; indicators: string[]; falsifiers: string[] },
  weightScale = 1
): Promise<MatchRecord | null> {
  // The guarantee: every LLM match judgment in the system passes through here
  // (ingest, rematch, the LOOM bridge, node greening). Paused -> no LLM call and
  // NO ROW, the same contract as the offline path below, so the pair stays open
  // to be judged on resume rather than having its dedup slot consumed.
  if (!(await isMatchingEnabled())) return null;
  if (await alreadyMatched(signal.id, node.id)) return null;

  const { data, offline, parsed } = await callJSON<MatchVerdict>(
    matchPrompt(
      { title: signal.title ?? "", summary: signal.summary ?? "" },
      { question: node.question, outcome: node.outcome, indicators: node.indicators, falsifiers: node.falsifiers }
    ),
    { effect: "neutral", weight: 0, rationale: "" },
    { tier: "sonnet", agent: "match", targetNode: node.id, maxTokens: 500 }
  );

  // CRITICAL (deep-review #2): a fallback verdict must NEVER be persisted —
  // storing it consumed the (signal,node) dedup slot forever, so every pause or
  // provider outage permanently destroyed the evidence of that window. Skip and
  // let a later sweep re-judge the pair for real.
  if (offline || !parsed) return null;

  const effect = normEffect(data.effect);
  // weightScale < 1 is for sources whose evidence is CORRELATED with signals
  // already applied (the LOOM narrative bridge aggregates member articles that
  // usually greened this node individually). The stored weight is the scaled
  // one, so the ledger shows what was actually applied.
  const weight = clamp01(clamp01(data.weight) * weightScale);
  const rationale = typeof data.rationale === "string" ? data.rationale : "";

  // Unique(signal,node) + onConflictDoNothing: a concurrent sweep judging the
  // same pair loses cleanly instead of double-applying Bayesian evidence.
  const [matchRow] = await db
    .insert(signalMatches)
    .values({ signalId: signal.id, nodeId: node.id, effect, weight, rationale })
    .onConflictDoNothing()
    .returning({ id: signalMatches.id });
  if (!matchRow) return null; // lost the race — evidence already applied once

  if ((effect === "confirm" || effect === "refute") && weight > 0) {
    await applyMatch(node.id, effect, weight, matchRow.id);
  }
  return { signalId: signal.id, nodeId: node.id, effect, weight, rationale };
}

// Nodes reality has finished with must not receive (or pay for) new judgments.
function isDeadNode(n: { resolved: boolean | null; state: string; mergedInto: string | null }): boolean {
  return Boolean(n.resolved) || n.mergedInto !== null || n.state === "dormant" || n.state === "merged";
}

// A signal vs its nearest forecast nodes.
export async function matchSignal(
  signalId: string,
  opts: { weightScale?: number } = {}
): Promise<MatchRecord[]> {
  // Skip the vector search and node lookups entirely while paused; judgePair is
  // the guarantee, this just avoids the wasted work.
  if (!(await isMatchingEnabled())) return [];
  const [signal] = await db.select().from(signals).where(eq(signals.id, signalId)).limit(1);
  if (!signal || !signal.embedding) return [];
  // The weight scale belongs to the SIGNAL, not to whoever happens to call.
  // LOOM narrative signals aggregate articles that usually greened the node
  // individually already, so the bridge judges them at a reduced weight. But
  // rematchRecent called matchSignal(id) with no scale, and any LOOM signal it
  // reached was applied at FULL weight — 51 of 411 non-neutral LOOM matches in
  // production carry weight > 0.5, max 1.0. Defaulting by source closes that for
  // every caller, including the backfill a matching resume will run.
  const scale = opts.weightScale ?? (signal.source === "loom" ? LOOM_WEIGHT_SCALE : 1);
  const candidates = await nearest("nodes", signal.embedding, CANDIDATES);
  const made: MatchRecord[] = [];
  for (const cand of candidates) {
    const [node] = await db.select().from(nodes).where(eq(nodes.id, cand.id)).limit(1);
    if (!node || isDeadNode(node)) continue; // no judge spend on finished nodes
    // Frozen AND pre-corpus: no automated consumer will read this evidence (the
    // verifier's corpus gate skips the node; applyMatch is frozen). The operator
    // panel keeps the rows it already has and gets no new ones — accepted while
    // the disposal of these 1,167 nodes is an open operator decision. About half
    // of the matchable pool at the time of writing; the saving on the resume
    // backfill is proportional. Frozen in-corpus nodes are still judged.
    if (await isUngradeable(node)) continue;
    const rec = await judgePair(signal, node, scale);
    if (rec) made.push(rec);
  }
  return made;
}

// A node vs its nearest signals — greens a freshly created/expanded branch
// against reality that already arrived. Call after create/expand/pursue/roam.
export async function matchNode(nodeId: string): Promise<MatchRecord[]> {
  if (!(await isMatchingEnabled())) return [];
  const [node] = await db.select().from(nodes).where(eq(nodes.id, nodeId)).limit(1);
  if (!node || !node.embedding || isDeadNode(node)) return [];
  if (await isUngradeable(node)) return []; // see matchSignal
  const candidates = await nearest("signals", node.embedding, CANDIDATES);
  const made: MatchRecord[] = [];
  for (const cand of candidates) {
    const [signal] = await db.select().from(signals).where(eq(signals.id, String(cand.id))).limit(1);
    if (!signal) continue;
    const rec = await judgePair(signal, node);
    if (rec) made.push(rec);
  }
  return made;
}

// Sweep the most recent signals back through matching (idempotent via dedup).
export async function rematchRecent(
  limit = 40
): Promise<{ signals: number; matches: number; matchingPaused?: true }> {
  // Reported, not silently zero, so the rematch tick's log line says WHY.
  if (!(await isMatchingEnabled())) return { signals: 0, matches: 0, matchingPaused: true };
  const rows = await db
    .select({ id: signals.id })
    .from(signals)
    .orderBy(desc(signals.ingestedAt))
    .limit(limit);
  let matches = 0;
  for (const r of rows) matches += (await matchSignal(r.id)).length;
  return { signals: rows.length, matches };
}

export interface BackfillResult {
  /** Signals considered in this call (ingested after `after`, ascending). */
  signals: number;
  matches: number;
  /** ingested_at of the last signal processed — the next call's `after`. */
  cursor: string | null;
  /** Signals still waiting beyond this batch. */
  remaining: number;
  /** True when nothing was judged because matching is paused. */
  matchingPaused?: true;
  /** True when the loop stopped early because the daily budget ran out. */
  budgetStopped?: true;
}

// Drain the signals ingested after `after`, OLDEST FIRST, in one bounded batch.
//
// This is the resume path for a matching pause. rematchRecent sweeps only the
// newest N signals, so a pause of days leaves everything older than that
// stored, embedded and never judged — 2,711 signals in the first three days of
// the 2026-10-03 pause. Oldest-first so the cursor is a clean watermark:
// everything at or before it is done, and a restart or a budget stop picks up
// exactly where it left off. Idempotent through judgePair's dedup.
//
// `budget` is checked between signals, not per candidate, so a batch can
// overshoot by at most one signal's worth of judgments (8 calls).
export async function rematchSince(
  after: Date,
  opts: { limit?: number; dryRun?: boolean; budget?: () => Promise<boolean> } = {}
): Promise<BackfillResult> {
  const limit = Math.max(1, Math.min(500, opts.limit ?? 60));
  const rows = await db
    .select({ id: signals.id, ingestedAt: signals.ingestedAt })
    .from(signals)
    .where(gt(signals.ingestedAt, after))
    .orderBy(asc(signals.ingestedAt), asc(signals.id))
    .limit(limit + 1); // one extra to know whether more remain
  const batch = rows.slice(0, limit);
  const [cnt] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(signals)
    .where(gt(signals.ingestedAt, after));
  const total = Number(cnt?.n ?? 0);
  const remainingAfterBatch = Math.max(0, total - batch.length);

  if (opts.dryRun) {
    return {
      signals: batch.length,
      matches: 0,
      cursor: batch.length ? new Date(batch[batch.length - 1]!.ingestedAt!).toISOString() : null,
      remaining: remainingAfterBatch,
    };
  }
  if (!(await isMatchingEnabled())) {
    return { signals: 0, matches: 0, cursor: null, remaining: Number(total), matchingPaused: true };
  }

  let matches = 0;
  let cursor: string | null = null;
  let done = 0;
  for (const r of batch) {
    if (opts.budget && !(await opts.budget())) {
      return { signals: done, matches, cursor, remaining: Number(total) - done, budgetStopped: true };
    }
    matches += (await matchSignal(r.id)).length;
    cursor = new Date(r.ingestedAt!).toISOString();
    done++;
  }
  return { signals: done, matches, cursor, remaining: remainingAfterBatch };
}
