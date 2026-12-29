// Resolution + calibration — against EXTERNAL ground truth, not the node's own
// greening. A forecast resolves only when reality adjudicates it: a realized
// market move (market package), the source-verified judge, or the operator.
//
// Brier is scored against the node's P(outcome) AT ITS HORIZON. applyMatch
// freezes the score once the horizon passes (see isFrozen in greening.ts), so
// by the time adjudicate runs, node.probability IS the at-horizon value. It
// equals "P at resolution" only for nodes resolved before their horizon.
// Before the freeze, this header said "at resolution", and that number had
// absorbed a mean 785 days of post-horizon evidence: reported Brier 0.187
// against an honest at-horizon 0.258 (climatology 0.246).
import { and, eq, isNull, lte, sql } from "drizzle-orm";
import { db, nodes, recordEvent } from "@erebus/db";
import { applyCalibration, getCalibrationMap } from "./calibration.js";

// Due = horizon passed and not yet resolved. We surface the count (so the UI can
// prompt adjudication) but DO NOT auto-resolve on the internal confirmation —
// that was self-referential. Real resolution comes from adjudicate().
export async function resolveDueNodes(): Promise<{ resolved: number; due: number }> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(nodes)
    .where(and(isNull(nodes.resolved), lte(nodes.horizon, new Date())));
  return { resolved: 0, due: Number(row?.n ?? 0) };
}

// The real resolver: reality says the forecast happened (or didn't). Scores Brier
// against the probability the node held at its horizon (frozen there by
// applyMatch; equal to the live value only if resolution came first).
// source = market (realized moves) | operator (human) | verifier (source-verified LLM judge).
export async function adjudicate(
  nodeId: string,
  happened: boolean,
  source: "market" | "operator" | "verifier" = "operator",
  // Which judge regime produced this label. Defaults to the source, which is
  // right for market/operator (no judge involved); the verifier passes an
  // explicit regime because its labels changed meaning on 2026-09-24.
  opts: { regime?: string } = {}
): Promise<{ resolved: true; outcome: boolean; brier: number; brierCalibrated: number } | null> {
  const regime = opts.regime;
  const [node] = await db.select().from(nodes).where(eq(nodes.id, nodeId)).limit(1);
  if (!node) return null;
  if (node.resolved) return null; // fast path — already resolved
  const actual = happened ? 1 : 0;
  const p = node.probability ?? (node.confirmation + 1) / 2;
  const brier = Math.pow(p - actual, 2);
  // Score the calibrated claim too. Both are kept: `brier` kept its meaning so
  // the historical series stays comparable, and `brier_calibrated` measures
  // what the system actually told the operator. History is never rescored —
  // the map was fit on those resolutions, so rescoring them with it would be
  // marking its own homework.
  const pCal =
    node.calibratedProbability ??
    applyCalibration(p, await getCalibrationMap(node.origin ?? "user"));
  const brierCalibrated = Math.pow(pCal - actual, 2);
  // ATOMIC: the `resolved IS NULL` predicate closes the operator/market/verifier
  // race — the second concurrent resolver updates 0 rows and returns null
  // instead of overwriting the first resolution with a conflicting outcome.
  const updated = await db
    .update(nodes)
    .set({
      resolved: true,
      resolvedOutcome: happened,
      resolvedSource: source,
      resolvedAt: new Date(),
      labelRegime: regime ?? source,
      brier,
      brierCalibrated,
      calibratedProbability: pCal,
      state: happened ? "resolved_true" : "resolved_false",
      updatedAt: new Date(),
    })
    .where(and(eq(nodes.id, nodeId), isNull(nodes.resolved)))
    .returning({ id: nodes.id });
  if (!updated.length) return null; // lost the race — someone else resolved it
  await recordEvent({
    nodeId,
    kind: "resolved",
    causeType: source === "market" ? "signal_match" : "job",
    before: { probability: p, calibrated: Number(pCal.toFixed(3)), state: node.state },
    after: {
      resolved: happened,
      brier: Number(brier.toFixed(3)),
      brierCalibrated: Number(brierCalibrated.toFixed(3)),
      source,
    },
  });
  return { resolved: true, outcome: happened, brier, brierCalibrated };
}

// Forecasts only, like calibrationStats below: this number is persisted in
// every worldview snapshot and printed by the evals report, and until
// 2026-10-10 it was still the all-resolutions average the headline had stopped
// showing (0.185 beside a headline 0.516).
export async function calibrationScore(): Promise<number | null> {
  const [row] = await db
    .select({ avg: sql<number>`AVG(${nodes.brier})` })
    .from(nodes)
    .where(sql`${nodes.resolved} = true AND ${nodes.horizon} IS NOT NULL AND ${nodes.horizon} > ${nodes.createdAt}`);
  return row?.avg ?? null;
}

// Richer calibration read for the UI: how many resolved, mean Brier (lower is
// better; 0.25 = a coin flip), the realized base rate, and what's awaiting
// adjudication. Brier here is meaningful because outcomes are external.
export async function calibrationStats(): Promise<{
  resolved: number;
  meanBrier: number | null;
  trueRate: number | null;
  dueUnresolved: number;
  trustedLabels: number;
  labelRegime: "horizon-aware" | "mixed";
  /** Resolved nodes that were forecasts (horizon > created_at). Brier is over these only. */
  forecasts: number;
}> {
  const [agg] = await db
    .select({
      resolved: sql<number>`count(*) FILTER (WHERE ${nodes.resolved} = true)::int`,
      // A node created after its own horizon was never a forecast; 346 of 357
      // resolutions are in that position. The headline Brier is over forecasts
      // only, and the excluded count travels with it.
      forecasts: sql<number>`count(*) FILTER (WHERE ${nodes.resolved} = true AND ${nodes.horizon} IS NOT NULL AND ${nodes.horizon} > ${nodes.createdAt})::int`,
      meanBrier: sql<number>`AVG(${nodes.brier}) FILTER (WHERE ${nodes.horizon} IS NOT NULL AND ${nodes.horizon} > ${nodes.createdAt})`,
      trueRate: sql<number>`AVG(CASE WHEN ${nodes.resolvedOutcome} THEN 1.0 ELSE 0.0 END) FILTER (WHERE ${nodes.resolved} = true)`,
      due: sql<number>`count(*) FILTER (WHERE ${nodes.resolved} IS NULL AND ${nodes.horizon} <= now())::int`,
      // How many of the scored resolutions rest on a label we can defend.
      // Without this the headline is a confident number computed over labels we
      // have already disqualified elsewhere on the same screen — the segment
      // chips read "calibrating" while this read 0.18, and an operator believes
      // the big number.
      trusted: sql<number>`count(*) FILTER (WHERE ${nodes.brier} IS NOT NULL AND ${nodes.labelRegime} IN ('horizon-aware','operator') AND ${nodes.horizon} IS NOT NULL AND ${nodes.horizon} > ${nodes.createdAt})::int`,
      scored: sql<number>`count(*) FILTER (WHERE ${nodes.brier} IS NOT NULL AND ${nodes.horizon} IS NOT NULL AND ${nodes.horizon} > ${nodes.createdAt})::int`,
    })
    .from(nodes);
  const trusted = Number(agg?.trusted ?? 0);
  const scored = Number(agg?.scored ?? 0);
  return {
    resolved: Number(agg?.resolved ?? 0),
    forecasts: Number(agg?.forecasts ?? 0),
    meanBrier: agg?.meanBrier ?? null,
    trueRate: agg?.trueRate ?? null,
    dueUnresolved: Number(agg?.due ?? 0),
    trustedLabels: trusted,
    labelRegime: scored > 0 && trusted >= Math.ceil(0.9 * scored) ? "horizon-aware" : "mixed",
  };
}
