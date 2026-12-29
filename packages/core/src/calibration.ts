// ============================================================================
// Calibration layer (WP2) — the accumulated evidence value is a SCORE, not a
// probability, and a learned map turns it into one.
//
// CAVEAT ADDED 2026-09-24, read before quoting any figure below. Every number in
// this header was computed on DATE-BLIND labels — the judge that produced them
// answered "did this ever happen" rather than "did it happen by the horizon"
// (see nodes.label_regime). greening-backtest.ts has no regime filter. The
// improvement is real as a statement about FITTING THOSE LABELS; it is not
// evidence of forecast skill, and it must be re-derived once labels exist from a
// symmetrically-gated judge.
//
// WHY. Backtested over 318 resolved nodes (packages/evals/greening-backtest.ts):
// the reliability curves showed dark theories were MONOTONIC but over-confident
// at every level — the ranking carried real information, only the magnitudes
// were inflated. Three attempts to fix that in the update arithmetic (unbounded
// accumulation, correlated-evidence discount, evidence cap) all failed on
// held-out data; two made it worse. A Platt map fit per segment did work:
//
//   held-out Brier   overall 0.1810 -> 0.1490 (18%)
//                    shadow  0.303  -> 0.208  (31%)
//                    user    0.139  -> 0.123  (12%)
//   paired bootstrap 0.0320 mean improvement, 90% CI 0.0139..0.0505
//
// DESIGN. `nodes.probability` keeps its exact current meaning: the raw
// accumulated evidence score that drives `confirmation` and the state machine.
// Nothing about greening, THRESH, or launch points changes. The calibrated
// value lives beside it and is what the system CLAIMS — displayed to the
// operator and scored by Brier at resolution.
//
// HONESTY RULES baked in:
//  - A segment needs MIN_FIT_N resolutions before it may learn a correction;
//    below that it falls back to the global map, and if that is also thin, to
//    the identity. A thin segment must not invent a confident correction.
//  - Fitting is shrunk toward the identity map. Be precise about how much that
//    buys: lambda = SHRINK/n against an already-averaged gradient is a fixed
//    prior worth ONE pseudo-observation regardless of n -- ~8% of the data
//    weight at n=12, ~0.3% at n=318. It biases a thin fit toward the identity;
//    it does not stop 12 points from moving `a` a long way. MIN_FIT_N is the
//    real guard, and leave-one-out on production data is what justified it
//    (erebus n=18: raw 0.2502 -> own-map 0.0782 held out, vs 0.1451 global).
//  - Historical Brier is NEVER recomputed. The map is fit on past resolutions,
//    so rescoring them with it would be marking its own homework. Calibration
//    applies to what resolves from here on.
//  - Two Brier columns would otherwise leave R6/R8 ambiguous, so say it here:
//    THE KILL CRITERIA ARE JUDGED ON WHAT THE SYSTEM CLAIMED. calibrationBySegment
//    reports both and sets `basis` to "calibrated" once a segment has at least
//    MIN_STATUS_N calibrated resolutions, and "raw" before that — never silently
//    grading the raw score as though it were the claim. Until `basis` flips, a
//    segment's status is still provisional on the pre-calibration number, and
//    R8 (no capital) needs "skillful" on basis "calibrated".
// ============================================================================
import { sql } from "drizzle-orm";
import { db } from "@erebus/db";

// Env parsing that cannot yield NaN/Infinity. A typo in CALIBRATION_MIN_N
// would otherwise make `n < NaN` false, run the fit with lambda = NaN, and
// store NaN in `a`/`b` — Postgres `real` ACCEPTS NaN, so every subsequent
// calibration would silently return NaN and serialize to null. Same guard the
// scheduler's minutes() already uses.
function num(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

const MIN_FIT_N = num("CALIBRATION_MIN_N", 12);
const SHRINK = num("CALIBRATION_SHRINK", 1);
// Rolling window for the scoreboard, matching the LOOM heads' contract
// (LOOM_SCOREBOARD_DAYS). An all-time average is a materially weaker kill
// switch: post-calibration resolutions would be diluted by the 318
// pre-calibration ones for months, so R6 would be slowest to react to exactly
// the change this module makes.
const SCOREBOARD_DAYS = num("CALIBRATION_SCOREBOARD_DAYS", 90);
// Minimum resolutions before a segment may be called anything but "calibrating".
// Minimum resolutions before a segment may be called anything but
// "calibrating". Raised from 10 after measurement: climatology is estimated
// IN-SAMPLE from the same resolutions being scored, which tightens the bar by
// b(1-b)/n and makes an honest zero-skill segment read "advisory" 32.1% of the
// time at n=10 and 14.8% at n=25. The 10-50 band is exactly where a segment
// first receives a verdict, so it is exactly where a false kill is most likely.
const MIN_STATUS_N = num("CALIBRATION_MIN_STATUS_N", 25);
// Separate from MIN_FIT_N on purpose (see runFit): the bar for DISCARDING the
// historical label set is far higher than the bar for a segment learning its own
// correction, and it is opt-in via CALIBRATION_PREFER_CLEAN regardless.
const MIN_CLEAN_N = num("CALIBRATION_MIN_CLEAN_N", 120);
const P_FLOOR = 0.02;
const P_CEIL = 0.98;

const clampP = (p: number) => Math.max(P_FLOOR, Math.min(P_CEIL, p));
const logit = (p: number) => Math.log(clampP(p) / (1 - clampP(p)));

export const GLOBAL = "__global__";

export type LabelRegime = "horizon-aware" | "mixed";

export interface CalibrationMap {
  segment: string; // an origin, or GLOBAL
  a: number;
  b: number;
  n: number;
  /** True when a/b were borrowed from the global map because n < MIN_FIT_N. */
  inherited?: boolean;
  /**
   * Which label regime this map was fit on.
   *
   * "horizon-aware" means every label came from a judge that saw evidence dates
   * and passed a SYMMETRIC timing gate. "mixed" means it includes pre-2026-09-24
   * labels from a judge answering "did this EVER happen" — 145/311 = 46.6% TRUE,
   * i.e. biased toward TRUE.
   *
   * Do not read "horizon-aware" as "correct" for rows written on 2026-09-24: the
   * first gate was one-sided, so those answer "is there in-window evidence" and
   * are biased toward FALSE (0/16 TRUE). Both label sets are biased, in opposite
   * directions, which is why neither currently supports a skill claim.
   */
  regime?: LabelRegime;
}

/** p_calibrated = sigmoid(a * logit(p_raw) + b) */
export function applyCalibration(pRaw: number, map: CalibrationMap | null): number {
  if (!map) return clampP(pRaw);
  return clampP(1 / (1 + Math.exp(-(map.a * logit(pRaw) + map.b))));
}

// Single-feature logistic regression, shrunk toward the identity map (a=1,b=0),
// fit by damped Newton with the slope constrained to a >= 0.
//
// TWO THINGS HERE ARE NOT INCIDENTAL, both found by adversarial review with
// reproducible inputs:
//
// 1. a >= 0 IS A HARD CONSTRAINT, NOT AN OPTIMIZATION DETAIL. Unconstrained,
//    this fit will happily return a negative slope and INVERT every claim in
//    the segment. Measured: 30 resolved nodes that all came true with scores in
//    [0.02, 0.30] yield a = -0.994, b = 1.406, which claims 8% for the theory
//    the tree has most strongly corroborated. On a score carrying zero
//    information, the chance of a fitted map ranking p=0.98 more than 20pp
//    BELOW p=0.02 is 25.6% at n=12. Shrinkage does not prevent this — at
//    lambda = SHRINK/n the prior is worth one pseudo-observation against a data
//    term of ~45, and even SHRINK=20 still returns a negative slope, because
//    when x sits in a narrow band (a, b) are near-unidentifiable and the
//    flipped solution is cheaper than the large-b one.
//
//    a = 0 is the meaningful floor and a legitimate answer: it means the score
//    carries no usable ordering in this segment, so the map ignores it and
//    issues sigmoid(b) — the segment's base rate — for every node. That is the
//    honest reading of "your ranking is noise", and the scoreboard will then
//    correctly show the segment sitting AT climatology rather than skillful.
//    Silently flipping the sign would instead manufacture false confidence out
//    of noise, which is the worst failure this module could have.
//
// 2. NEWTON, NOT FIXED-STEP GRADIENT DESCENT. The previous fixed lr = 0.5 sat
//    0.9% inside the stability limit (2/L with L = 0.25*(x_max^2+1) = 4.037
//    gives 0.4954). For a segment whose scores pile on the upstream P_CEIL it
//    became a period-2 limit cycle: the answer moved 17 percentage points
//    depending on the PARITY of the iteration count. It is also coupled to
//    greening's clamp — widening P_FLOOR/P_CEIL to 0.01/0.99 makes it oscillate
//    on ordinary symmetric data. Newton on a 2-parameter problem is both
//    cheaper and unconditionally better behaved, with backtracking so a step
//    can never increase the objective.
function fitPlatt(xs: number[], ys: number[]): { a: number; b: number } {
  const n = xs.length;
  if (n < MIN_FIT_N) return { a: 1, b: 0 };
  const lambda = SHRINK / n;

  // Penalized mean log-loss; the objective the Newton step must decrease.
  const objective = (a: number, b: number): number => {
    let ll = 0;
    for (let i = 0; i < n; i++) {
      const z = a * xs[i]! + b;
      // log(1+exp(z)) computed stably, then the -y*z term.
      const softplus = z > 30 ? z : z < -30 ? Math.exp(z) : Math.log1p(Math.exp(z));
      ll += softplus - ys[i]! * z;
    }
    return ll / n + (lambda / 2) * ((a - 1) * (a - 1) + b * b);
  };

  let a = 1;
  let b = 0;
  let f = objective(a, b);

  for (let it = 0; it < 100; it++) {
    let ga = 0;
    let gb = 0;
    let haa = 0;
    let hab = 0;
    let hbb = 0;
    for (let i = 0; i < n; i++) {
      const x = xs[i]!;
      const pz = 1 / (1 + Math.exp(-(a * x + b)));
      const e = pz - ys[i]!;
      const w = pz * (1 - pz);
      ga += e * x;
      gb += e;
      haa += w * x * x;
      hab += w * x;
      hbb += w;
    }
    ga = ga / n + lambda * (a - 1);
    gb = gb / n + lambda * b;
    haa = haa / n + lambda;
    hab = hab / n;
    hbb = hbb / n + lambda;

    // Solve the 2x2 Newton system. lambda > 0 keeps the Hessian positive
    // definite, so det > 0; the guard is for float underflow only.
    const det = haa * hbb - hab * hab;
    if (!Number.isFinite(det) || det <= 1e-12) break;
    const da = (hbb * ga - hab * gb) / det;
    const db = (haa * gb - hab * ga) / det;

    // Backtracking: never accept a step that fails to decrease the objective.
    let t = 1;
    let moved = false;
    for (let k = 0; k < 30; k++) {
      const na = Math.max(0, a - t * da); // projection onto a >= 0
      const nb = b - t * db;
      const nf = objective(na, nb);
      if (Number.isFinite(nf) && nf <= f) {
        const delta = Math.abs(na - a) + Math.abs(nb - b);
        a = na;
        b = nb;
        f = nf;
        moved = delta > 1e-10;
        break;
      }
      t /= 2;
    }
    if (!moved) break; // converged, or no downhill step exists
  }

  if (!Number.isFinite(a) || !Number.isFinite(b)) return { a: 1, b: 0 };
  return { a: Number(a.toFixed(6)), b: Number(b.toFixed(6)) };
}


export interface FitResult {
  maps: CalibrationMap[];
  nodesBackfilled: number;
  /** False when the node backfill was skipped (operator paused). */
  backfilled: boolean;
}

// Refit every segment's map from resolved history and refresh the stored
// calibrated probability of every live node. Cheap, pure SQL + arithmetic.
// Single-flight: `fitPlatt` is a 4000-iteration loop with no await inside, and
// the backfill takes row locks across every unresolved node. Two concurrent
// callers (the worker tick and a hammered POST /api/calibration/fit) would
// block the event loop twice over and contend on the same rows, so concurrent
// callers share one run. This is per-process; it does not coordinate the web
// and worker containers, which is acceptable because the operation is
// idempotent — the advisory locks used elsewhere would be overkill for a fit
// that costs milliseconds at this scale.
let inFlight: Promise<FitResult> | null = null;

export async function fitCalibrationMaps(opts: { backfill?: boolean } = {}): Promise<FitResult> {
  if (inFlight) return inFlight;
  inFlight = runFit(opts).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function runFit({ backfill = true }: { backfill?: boolean }): Promise<FitResult> {
  const res = await db.execute(sql`
    SELECT origin, probability, label_regime,
           (CASE WHEN resolved_outcome THEN 1 ELSE 0 END) AS outcome
      FROM nodes
     WHERE resolved_outcome IS NOT NULL AND probability IS NOT NULL
       -- A node created AFTER its own horizon was never a forecast: its honest
       -- at-horizon probability is the 0.5 prior it was born with. 346 of 357
       -- resolved nodes are in that position (the date bug fixed 2026-09-25),
       -- and every map fit before this treated them as forecasts. Measured
       -- 2026-10-08: 11 of 357 resolutions pass this predicate, below
       -- MIN_FIT_N, so the global map is the identity. That is the true state.
       -- A segment with NO rows under this predicate is handled below: it gets
       -- an explicit inherited row, so a map fit under an earlier row
       -- selection cannot survive the change (review 2026-10-10: erebus did).
       AND horizon IS NOT NULL AND horizon > created_at
  `);
  const all = (res as unknown as { rows: Array<Record<string, unknown>> }).rows.map((r) => ({
    origin: (r.origin as string) ?? "user",
    // Only `operator` (a human) and symmetrically-gated verifier labels count.
    //
    // `market` is deliberately NOT here, though the first version of this did
    // include it on the reasoning that price resolution "never involved a judge".
    // That is a non-sequitur: date-blindness is about WHICH WINDOW the outcome is
    // measured in, not about whether an LLM was involved. market/resolve.ts
    // permits 35 calendar days of horizon lateness against a ~31-day measurement
    // window computed backwards from the latest bar, so the window can sit wholly
    // AFTER the horizon — the same question substitution, by a different route.
    //
    // `dated-ungated` is excluded too: those 8 rows were written between the
    // evidence dates landing and the timing gate landing, and one of them is the
    // known-bad resolution.
    clean: r.label_regime === "horizon-aware" || r.label_regime === "operator",
    x: logit(Number(r.probability)),
    y: Number(r.outcome),
  }));

  // DISARMED ON PURPOSE. Do not re-enable this without reading the whole comment.
  //
  // The obvious move is "prefer the trustworthy labels once there are enough of
  // them". Written as `clean.length >= MIN_FIT_N` that is an armed tripwire, not
  // a feature: the clean count already satisfies it, so the very next
  // calibration tick would silently refit the global map from 342 labels to ~31,
  // drop segments with no clean labels out of the fit while leaving their stale
  // maps in force, and then rewrite calibrated_probability on every unresolved
  // node — with the tick log reading n=31 where it read n=342 and nothing saying
  // the LABEL SET changed rather than the history shrinking. (The stale-map
  // half of that is closed since 2026-10-10: every live origin absent from the
  // fit now receives an explicit inherited row. The silent n-shrink is not.)
  //
  // Worse, it is not an improvement. On the clean rows the forecast has AUC
  // 0.452 — below chance — so the unconstrained Platt fit wants a NEGATIVE
  // slope, the a >= 0 constraint floors it at a = 0, and every node in the tree
  // would be issued the same constant probability. The tree's claim would stop
  // depending on the forecast at all, silently.
  //
  // And the deeper reason to wait: the "clean" labels are not yet clean. The
  // horizon-aware judge was gated on one side only, so it answered "is there
  // in-window evidence" and is biased toward FALSE, just as the date-blind judge
  // was biased toward TRUE. Swapping one biased label set for the other is not
  // progress. The symmetric gate (see timingSupportsVerdict in verify.ts) has to
  // land first, then labels have to accumulate under it.
  //
  // MIN_FIT_N is also the wrong constant to reuse: it is justified by
  // leave-one-out for "may this segment learn its own correction", which is a
  // different question from "may we discard 311 labels".
  const clean = all.filter((r) => r.clean);
  const preferClean =
    process.env.CALIBRATION_PREFER_CLEAN === "1" && clean.length >= MIN_CLEAN_N;
  const globalRegime: LabelRegime = preferClean ? "horizon-aware" : "mixed";
  const rows = preferClean ? clean : all;

  const maps: CalibrationMap[] = [];
  const global = fitPlatt(rows.map((r) => r.x), rows.map((r) => r.y));
  maps.push({ segment: GLOBAL, ...global, n: rows.length, regime: globalRegime });

  for (const seg of [...new Set(rows.map((r) => r.origin))]) {
    const sub = rows.filter((r) => r.origin === seg);
    // Below the bar a segment inherits the global map rather than learning a
    // correction from a handful of points.
    const own = sub.length >= MIN_FIT_N;
    const fit = own ? fitPlatt(sub.map((r) => r.x), sub.map((r) => r.y)) : global;
    // `inherited` matters for honesty, not arithmetic: without it the stored
    // row shows a global correction beside the segment's own small n, and an
    // operator reading the tick log sees "a=0.61,b=-0.30,n=3" and believes
    // three resolutions bought that correction.
    maps.push({ segment: seg, ...fit, n: sub.length, inherited: !own, regime: globalRegime });
  }

  // A segment with NO rows in this fit must not keep a map fit under an
  // earlier row selection. Until 2026-10-10 the UPSERT loop below touched only
  // the segments present in `rows`, so when the forecast predicate emptied the
  // erebus segment its 2026-09-23 map (a=0.70, b=-1.66, fit on 19 nodes that
  // were never forecasts) stayed in calibration_maps and was still applied to
  // 105 live erebus nodes, moving their claim by 0.28 on average, while the
  // tick log and the scoreboard showed no erebus entry at all. Every live
  // origin absent from the fit now gets an explicit inherited row (n=0), and
  // rows for segments that are neither fitted nor live are removed.
  const fitted = new Set(maps.map((m) => m.segment));
  const live = (
    await db.execute(sql`SELECT DISTINCT COALESCE(origin, 'user') AS origin FROM nodes WHERE resolved IS NULL`)
  ).rows as Array<{ origin: string }>;
  for (const { origin } of live) {
    if (fitted.has(origin)) continue;
    maps.push({ segment: origin, ...global, n: 0, inherited: true, regime: globalRegime });
    fitted.add(origin);
  }
  const stored = (await db.execute(sql`SELECT segment FROM calibration_maps`)).rows as Array<{ segment: string }>;
  const stale = stored.map((r) => r.segment).filter((s) => !fitted.has(s));
  if (stale.length) {
    await db.execute(sql`DELETE FROM calibration_maps WHERE segment = ANY(${stale})`);
  }

  for (const m of maps) {
    await db.execute(sql`
      INSERT INTO calibration_maps (segment, a, b, n, inherited, regime, fitted_at)
      VALUES (${m.segment}, ${m.a}, ${m.b}, ${m.n}, ${m.inherited ?? false}, ${m.regime ?? "mixed"}, now())
      ON CONFLICT (segment) DO UPDATE
        SET a = EXCLUDED.a, b = EXCLUDED.b, n = EXCLUDED.n,
            inherited = EXCLUDED.inherited, regime = EXCLUDED.regime, fitted_at = now()
    `);
  }

  // When the operator has hit pause, the maps are still refit (an honest claim
  // must not depend on the autonomous toggle) but no node row is touched, so
  // the tree genuinely freezes. See the calibration tick in the scheduler.
  if (!backfill) {
    invalidateCalibrationCache();
    return { maps, nodesBackfilled: 0, backfilled: false };
  }

  // Refresh every unresolved node's calibrated probability in one statement.
  // The transform is closed-form, so this needs no round-trips.
  // The write path must resolve a segment to a map EXACTLY as the read path
  // does, including the fallback to __global__ and then to the identity. An
  // inner join on the segment alone would leave every origin with no resolved
  // history (a brand new dark origin, or every origin on a fresh DB) with a
  // NULL calibrated probability, so getCalibrationMap and this backfill would
  // disagree about the same node.
  //
  // This is a CTE rather than a LATERAL subquery because Postgres will not let
  // a LATERAL in UPDATE ... FROM reference the UPDATE target ("invalid
  // reference to FROM-clause entry" — verified against production before
  // shipping). `eff` resolves each live origin to its own map, else the global
  // one, else the identity (1, 0), which is exactly applyCalibration(p, null).
  //
  // The output is clamped to [P_FLOOR, P_CEIL] here too, so this column can
  // never hold a value applyCalibration would not have produced — otherwise a
  // node's stored calibration would depend on which path touched it last.
  const back = await db.execute(sql`
    WITH g AS (
      SELECT a, b FROM calibration_maps WHERE segment = ${GLOBAL}
    ),
    eff AS (
      SELECT o.origin,
             COALESCE(cm.a, g.a, 1::real) AS a,
             COALESCE(cm.b, g.b, 0::real) AS b
        FROM (
               SELECT DISTINCT COALESCE(origin, 'user') AS origin
                 FROM nodes WHERE resolved IS NULL
             ) o
        LEFT JOIN calibration_maps cm ON cm.segment = o.origin
        LEFT JOIN g ON true
    )
    UPDATE nodes n
       SET calibrated_probability = LEAST(${P_CEIL}, GREATEST(${P_FLOOR},
             1 / (1 + exp(-(m.a * ln(LEAST(${P_CEIL}, GREATEST(${P_FLOOR}, n.probability))
                                     / (1 - LEAST(${P_CEIL}, GREATEST(${P_FLOOR}, n.probability)))) + m.b)))))
      FROM eff m
     WHERE m.origin = COALESCE(n.origin, 'user')
       AND n.resolved IS NULL
       AND n.probability IS NOT NULL
       -- Frozen at the horizon, on the same clock as applyMatch. Without this
       -- the refit rewrote calibrated_probability on every past-horizon node
       -- with a map fit on LATER resolutions — the identical hindsight leak one
       -- level up, on the very column adjudicate grades for brier_calibrated.
       -- adjudicate's fallback fires only on NULL, so a frozen node keeps the
       -- calibrated value it held at its horizon.
       AND (n.horizon IS NULL OR n.horizon > now())
     RETURNING n.id
  `);

  invalidateCalibrationCache();
  return {
    maps,
    nodesBackfilled: (back as unknown as { rows: unknown[] }).rows.length,
    backfilled: true,
  };
}

// Process-local cache of the whole (tiny) map table.
//
// CRITICAL — this read must never throw and must not be a per-match round trip.
// `applyMatch` runs inside the ingest path AFTER the `signal_matches` row has
// already been committed (packages/ingest/src/match.ts), and that row carries a
// unique (signal_id, node_id) index. If anything downstream of the insert
// throws, the retry sees the existing row, returns "lost the race", and the
// Bayesian update is LOST PERMANENTLY. That is the same failure class match.ts
// already guards against for fallback verdicts. A calibration outage must
// therefore degrade to the identity map, never to lost evidence.
let cache: { at: number; maps: Map<string, CalibrationMap> } | null = null;
const CACHE_TTL_MS = Number(process.env.CALIBRATION_CACHE_TTL_MS || 300_000);

/** Drop the cache so the next read sees a freshly fitted map. */
export function invalidateCalibrationCache(): void {
  cache = null;
}

async function loadMaps(): Promise<Map<string, CalibrationMap>> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.maps;
  const maps = new Map<string, CalibrationMap>();
  try {
    const res = await db.execute(sql`SELECT segment, a, b, n, inherited, regime FROM calibration_maps`);
    for (const row of (res as unknown as { rows: Array<Record<string, unknown>> }).rows) {
      maps.set(row.segment as string, {
        segment: row.segment as string,
        a: Number(row.a),
        b: Number(row.b),
        n: Number(row.n),
        inherited: Boolean(row.inherited),
        regime: (row.regime as LabelRegime) ?? "mixed",
      });
    }
  } catch {
    // Table missing (migration not yet applied), pool exhausted, transient
    // error — serve the identity rather than propagating into greening.
    // Cached as empty so we do not retry on every single match.
  }
  cache = { at: Date.now(), maps };
  return maps;
}

export async function getCalibrationMap(segment: string): Promise<CalibrationMap | null> {
  const maps = await loadMaps();
  return maps.get(segment) ?? maps.get(GLOBAL) ?? null;
}

// --- WP2d: per-segment scoreboard (R6 for the tree) -------------------------

export interface SegmentScore {
  segment: string;
  /** Resolutions in the window, on the RAW score (the continuous series). */
  n: number;
  brier: number;
  /** Resolutions in the window that carried a calibrated claim. */
  nCalibrated: number;
  brierCalibrated: number | null;
  baseRate: number;
  climatology: number;
  skillScore: number;
  stderr: number;
  /**
   * Which Brier the status was judged on. R6/R8 are evaluated on the number
   * the system actually CLAIMED, so this is "calibrated" as soon as enough
   * post-calibration resolutions exist, and "raw" before that. Without this
   * field the two Brier columns would leave R6 ambiguous — and WP2 would be
   * grading itself on the number it says is not the claim.
   */
  basis: "calibrated" | "raw";
  /**
   * How many of this segment's in-window resolutions carry a trustworthy label.
   * Pre-2026-09-24 verifier labels came from a judge that answered "did this
   * EVER happen" rather than "by the horizon", so a status computed mostly from
   * them is a statement about the wrong question. This does not merely annotate
   * the verdict — while the regime is mixed the status is forced to
   * "calibrating" and the basis cannot flip to "calibrated", because R8 gates
   * capital on a skill claim and a warning glyph is not a gate.
   */
  nCleanLabels: number;
  labelRegime: "horizon-aware" | "mixed";
  /**
   * Resolutions in the window EXCLUDED from n because the node was created
   * after its own horizon (or had none) — never a forecast. Reported so a
   * segment that drops from 260 to 10 says why on the chip rather than looking
   * like data loss. A segment with ONLY such resolutions still gets a row
   * (n = 0) for the same reason.
   */
  nNonForecast: number;
  status: "skillful" | "calibrated" | "advisory" | "calibrating";
}

// Same honesty contract as the LOOM scoreboard: beating climatology is the
// only thing that counts as skill, and a claim of skill has to clear one
// standard error of the mean Brier.
export async function calibrationBySegment(): Promise<SegmentScore[]> {
  const res = await db.execute(sql`
    SELECT COALESCE(origin, 'user') AS segment,
           count(*)::int AS n,
           avg(brier) AS brier,
           stddev_samp(brier) AS sd,
           count(brier_calibrated)::int AS n_cal,
           count(*) FILTER (
             WHERE label_regime IN ('horizon-aware', 'market', 'operator')
           )::int AS n_clean,
           avg(brier_calibrated) AS brier_cal,
           stddev_samp(brier_calibrated) AS sd_cal,
           avg(CASE WHEN resolved_outcome THEN 1.0 ELSE 0.0 END) AS base_rate
      FROM nodes
     WHERE brier IS NOT NULL AND resolved_outcome IS NOT NULL
       AND resolved_at > now() - make_interval(days => ${SCOREBOARD_DAYS})
       -- Forecasts only (see runFit). The excluded count is reported beside the
       -- score so the shrinkage is visible, not silent.
       AND horizon IS NOT NULL AND horizon > created_at
     GROUP BY 1
     ORDER BY 2 DESC
  `);
  const excluded = (
    await db.execute(sql`
      SELECT COALESCE(origin, 'user') AS segment, count(*)::int AS n
        FROM nodes
       WHERE brier IS NOT NULL AND resolved_outcome IS NOT NULL
         AND resolved_at > now() - make_interval(days => ${SCOREBOARD_DAYS})
         AND NOT (horizon IS NOT NULL AND horizon > created_at)
       GROUP BY 1
    `)
  ).rows as Array<{ segment: string; n: number }>;
  const nonForecastBySeg = new Map(excluded.map((r) => [r.segment, Number(r.n)]));
  const scored: SegmentScore[] = (res as unknown as { rows: Array<Record<string, unknown>> }).rows.map((r) => {
    const n = Number(r.n);
    const brier = Number(r.brier);
    const nCalibrated = Number(r.n_cal);
    const nCleanLabels = Number(r.n_clean);
    const brierCalibrated = nCalibrated > 0 ? Number(r.brier_cal) : null;
    const baseRate = Number(r.base_rate);

    // Laplace-smoothed base rate for the climatology reference. With the raw
    // rate, a segment whose outcomes all went the same way has baseRate 0 or 1
    // and therefore climatology EXACTLY 0 — so a flawless segment (12 nodes,
    // all true, all forecast at 0.95, Brier 0.0025) scores 0.0025 > 0 and is
    // labelled "advisory", i.e. the kill criterion fires on a perfect record.
    // An all-one-way base rate is the normal early state for a young segment
    // and routine for "did X happen by date D", so this is not a corner case.
    const smoothed = (baseRate * n + 1) / (n + 2);
    const climatology = smoothed * (1 - smoothed);

    // Judge on the calibrated claim once there are enough of them; until then
    // say so rather than quietly grading the raw score as if it were the claim.
    // A mixed label regime BLOCKS both the basis flip and any skill claim. The
    // codebase already settled this question in the same shape: `basis` exists
    // because grading the raw score as though it were the claim was
    // unacceptable EVEN THOUGH both numbers were reported. Reporting rather
    // than enforcing was considered and rejected there, and a tooltip is not a
    // gate — an API consumer reading status === "skillful" sees a green light
    // and no glyph.
    //
    // The honest position is stronger than "we are uncertain". Under the mixed
    // labels `user` reads skillful at +37%; on the clean rows the same system
    // scores about -199% against climatology with AUC 0.452. Both label sets are
    // biased, in OPPOSITE directions, so neither supports a skill claim — and
    // "calibrating" is precisely the state that says so.
    const regimeClean = nCleanLabels >= Math.ceil(0.9 * Math.max(1, n));
    const useCal = regimeClean && brierCalibrated !== null && nCalibrated >= MIN_STATUS_N;
    const basis: SegmentScore["basis"] = useCal ? "calibrated" : "raw";
    const judged = useCal ? brierCalibrated! : brier;
    const judgedN = useCal ? nCalibrated : n;
    const sd = Number(useCal ? r.sd_cal : r.sd);
    const stderr = judgedN > 1 && Number.isFinite(sd) ? sd / Math.sqrt(judgedN) : Infinity;

    // Asymmetric bands, deliberately. Warning that a segment lacks skill costs
    // an unheeded chip; CLAIMING skill is what R8 gates capital on, so it has
    // to clear a stricter bar. A 1-sigma one-sided test is a ~16% nominal rate
    // with no multiplicity control across the three origins — acceptable for a
    // warning, not for permission to act.
    const status: SegmentScore["status"] =
      judgedN < MIN_STATUS_N || !(climatology > 1e-9) || !regimeClean
        ? "calibrating"
        : judged > climatology + stderr
          ? "advisory"
          : judged < climatology - 2 * stderr
            ? "skillful"
            : "calibrated";
    return {
      segment: r.segment as string,
      n,
      brier,
      nCalibrated,
      brierCalibrated,
      baseRate,
      climatology,
      skillScore: climatology > 0 ? 1 - judged / climatology : 0,
      stderr: Number.isFinite(stderr) ? stderr : 0,
      basis,
      nCleanLabels,
      nNonForecast: nonForecastBySeg.get(r.segment as string) ?? 0,
      // "horizon-aware" only when a clear majority of the labels are
      // trustworthy. Anything less says "mixed" — the verdict is computed on
      // labels we know are partly answering a different question.
      labelRegime: n > 0 && regimeClean ? "horizon-aware" : "mixed",
      status,
    };
  });

  // A segment whose in-window resolutions are ALL non-forecasts has no row
  // above and would vanish from the scoreboard — the one case nNonForecast was
  // added to explain (review 2026-10-10: erebus did exactly that). Emit an
  // explicit empty row so the chip can say why instead of disappearing.
  const present = new Set(scored.map((s) => s.segment));
  for (const [segment, nNonForecast] of nonForecastBySeg) {
    if (present.has(segment)) continue;
    scored.push({
      segment,
      n: 0,
      brier: 0,
      nCalibrated: 0,
      brierCalibrated: null,
      baseRate: 0,
      climatology: 0,
      skillScore: 0,
      stderr: 0,
      basis: "raw",
      nCleanLabels: 0,
      nNonForecast,
      labelRegime: "mixed",
      status: "calibrating",
    });
  }
  return scored;
}
