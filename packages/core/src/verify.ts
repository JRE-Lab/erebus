// Source-verified resolution sweep. For every DUE theory (horizon passed,
// unresolved) gather its evidence — matched signals with their sources, padded
// with nearby unmatched signals — and have a strict judge decide from that
// evidence alone whether the outcome ACTUALLY occurred. Auto-adjudicates only
// confident verdicts (source "verifier"); everything else stays for the
// operator. Also AUDITS recently-resolved theories: a confident verdict that
// contradicts a stored resolution raises a "resolution_disputed" event (never
// overwrites — adjudicate is idempotent by design).
import { and, asc, desc, eq, gte, isNull, lte, ne, or, sql } from "drizzle-orm";
import { db, nodes, signals, signalMatches, resolutionAudits, nearest, recordEvent } from "@erebus/db";
import { callJSON, resolutionVerifyPrompt, PROMPT_VERSION } from "@erebus/agents";
import { adjudicate } from "./scoring.js";
import type { NodeRow } from "./types.js";

const CONF_THRESHOLD = 0.7;

// A node's horizon must sit at least this far inside the corpus for in-window
// evidence to plausibly exist. A horizon one day after ingestion began has a
// one-day window, which is not enough to establish much.
export const CORPUS_MARGIN_MS = Number(process.env.VERIFY_CORPUS_MARGIN_DAYS || 14) * 86_400_000;

// Cached: one cheap aggregate, and the answer moves only when the oldest article
// in the corpus changes.
let corpusStartCache: { at: number; value: Date | null } | null = null;

export async function evidenceCorpusStart(): Promise<Date | null> {
  if (corpusStartCache && Date.now() - corpusStartCache.at < 3_600_000) {
    return corpusStartCache.value;
  }
  let value: Date | null = null;
  try {
    // Feed-claimed dates, unbounded, would let one mis-dated item (1970, 2019)
    // drag the corpus start back years and silently open both the verifier's
    // gate and the matcher's skip. Ignore anything claimed more than 180 days
    // before ingestion began; the real corpus starts 45 days before it.
    const [row] = await db
      .select({
        m: sql<string | null>`min(published_at) FILTER (WHERE published_at >= (SELECT min(ingested_at) FROM signals) - interval '180 days')`,
      })
      .from(signals);
    value = row?.m ? new Date(row.m) : null;
  } catch {
    value = null; // fail open — never block grading on this lookup
  }
  corpusStartCache = { at: Date.now(), value };
  return value;
}

interface VerdictShape {
  verdict: "happened" | "did_not_happen" | "unclear";
  confidence: number;
  rationale: string;
  citedSources: string[];
  // The judge must COMMIT, in a machine-checkable field, to what it can
  // actually establish about TIMING. This has to be SYMMETRIC, and the first
  // attempt was not — which made it worse than useless.
  //
  // v1 gated only "happened" on `occurredAtOrBeforeHorizon`. But ~99.3% of the
  // evidence this judge reads postdates the horizon it is judging, so in-window
  // evidence essentially never exists — and the judge resolved that ABSENCE to
  // did_not_happen at confidence 1.0 (22 of 24 verdicts at exactly 1.0). Gating
  // one direction and not the other simply swapped a bias toward TRUE for a
  // bias toward FALSE: the old judge answered "did this EVER happen", the
  // one-sided judge answered "is there in-window evidence", and NEITHER
  // answered "did it happen by the horizon".
  //
  // So the judge now has to say which of four things it established, and
  // "cannot_place" is a first-class answer. A judge with no way to say "I don't
  // know" has no power to detect anything.
  horizonAssessment?:
    | "occurred_by_horizon" // in-window evidence that it happened
    | "occurred_after_horizon" // it happened, but too late -> did_not_happen
    | "did_not_occur_by_horizon" // affirmative in-window evidence of non-occurrence
    | "cannot_place" // timing not establishable from this evidence -> unclear
    | null;
  /** @deprecated v1 field, kept so older stored rows still parse. */
  occurredAtOrBeforeHorizon?: boolean | null;
}

const FALLBACK: VerdictShape = {
  verdict: "unclear",
  confidence: 0,
  rationale: "",
  citedSources: [],
  horizonAssessment: null,
  occurredAtOrBeforeHorizon: null,
};

// Does the judge's timing assessment SUPPORT the verdict it gave? Symmetric by
// construction: each terminal verdict has exactly the assessments that can
// justify it, and anything else — including a missing field — is unclear.
//
// Returns null when the verdict stands, or a short reason when it must be
// downgraded. Exported for the audit path so both use one definition rather
// than two that drift.
export function timingSupportsVerdict(
  verdict: VerdictShape,
  hasHorizon: boolean
): string | null {
  if (!hasHorizon) return null; // no deadline -> nothing to place it against
  const a = verdict.horizonAssessment;
  if (verdict.verdict === "happened") {
    // Accept the v1 boolean for rows judged before this field existed.
    if (a === "occurred_by_horizon") return null;
    if (a == null && verdict.occurredAtOrBeforeHorizon === true) return null;
    return a === "occurred_after_horizon"
      ? "occurred after the horizon"
      : "cannot place occurrence at or before the horizon";
  }
  if (verdict.verdict === "did_not_happen") {
    // "It happened, but late" and "in-window evidence of non-occurrence" both
    // mean it did not happen BY the deadline. Absence of evidence does not.
    if (a === "occurred_after_horizon" || a === "did_not_occur_by_horizon") return null;
    return "absence of in-window evidence is not evidence of non-occurrence";
  }
  return null;
}

function clamp01(n: unknown): number {
  const v = typeof n === "number" ? n : Number(n);
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
}

// A cheap stable fingerprint of the evidence shown to the judge. Not
// cryptographic — its job is to make evidence drift between the original
// resolution and a later re-judgement detectable rather than assumed away.
function hashEvidence(ev: string[]): string {
  let h = 5381;
  const joined = ev.join("\u0000");
  for (let i = 0; i < joined.length; i++) h = ((h << 5) + h + joined.charCodeAt(i)) | 0;
  return `${ev.length}:${(h >>> 0).toString(36)}`;
}

const fmtDate = (d: Date | string | null | undefined): string => {
  if (!d) return "date unknown";
  const t = d instanceof Date ? d : new Date(d);
  return Number.isNaN(t.getTime()) ? "date unknown" : t.toISOString().slice(0, 10);
};

export interface EvidenceRow {
  title: string | null;
  summary: string | null;
  source: string | null;
  url: string | null;
  publishedAt: Date | string | null;
  effect: string | null;
  matchedAt?: Date | string | null;
}

const EVIDENCE_BUDGET = 12;
const IN_WINDOW_SLOTS = 6;
const MARKET_IN_WINDOW_SLOTS = 2;

// Choose WHICH matched signals the judge sees. Exported and pure so it can be
// exercised directly.
//
// The question is "did this occur at or before the horizon", so evidence from
// inside that window is worth more than anything after it — but the old
// selection was the 12 most recently MATCHED rows, i.e. the newest, i.e. almost
// always post-horizon. Measured on the due in-corpus pool: 19 of 101 nodes have
// in-window evidence, only 11 of them had any of it in the slice the judge saw.
//
// Two more things the measurement forced:
//  - Market signals are re-emitted daily with identical titles. One node had 752
//    matches that collapsed to five lines of "WTI Crude Oil (CL) -6.0% over 5d",
//    and 77 rows of that exact title sat on a single node. De-duplicated by
//    (source, title) so a repeated tick costs one line, not the whole budget.
//  - In-window evidence is SCARCE per node: the 755-match node above has four
//    in-window rows (two news, two market); most of the pool has none. Market
//    re-emissions dominate raw match VOLUME (755 rows -> 78 distinct titles),
//    so the few in-window slots are capped for market lines to keep them from
//    being spent on repeated ticks when reporting exists. (An earlier draft of
//    this comment claimed in-window rows were "nearly all market" on a
//    reviewer's pool-wide figure; the per-node measurement did not support
//    that, and the pool-wide figure is skewed by a handful of nodes with
//    hundreds of in-window news rows.)
export function selectEvidence(
  rows: EvidenceRow[],
  horizon: Date | null,
  budget = EVIDENCE_BUDGET
): EvidenceRow[] {
  const ts = (v: Date | string | null | undefined) => {
    if (!v) return 0;
    const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
    return Number.isFinite(t) ? t : 0;
  };
  const key = (r: EvidenceRow) => `${r.source ?? ""}\u0000${(r.title ?? "").trim().toLowerCase()}`;
  const isMarket = (r: EvidenceRow) => (r.source ?? "") === "market";

  // De-duplicate, keeping the most recently published instance of each title.
  const byKey = new Map<string, EvidenceRow>();
  for (const r of rows) {
    if (!r.title) continue;
    const k = key(r);
    const prev = byKey.get(k);
    if (!prev || ts(r.publishedAt) > ts(prev.publishedAt)) byKey.set(k, r);
  }
  const uniq = [...byKey.values()];

  const out: EvidenceRow[] = [];
  const taken = new Set<string>();
  const take = (r: EvidenceRow) => {
    out.push(r);
    taken.add(key(r));
  };

  if (horizon) {
    const h = horizon.getTime();
    const inWindow = uniq
      .filter((r) => ts(r.publishedAt) > 0 && ts(r.publishedAt) <= h)
      .sort((a, b) => ts(b.publishedAt) - ts(a.publishedAt)); // closest to the horizon first
    let market = 0;
    for (const r of inWindow) {
      if (out.length >= IN_WINDOW_SLOTS) break;
      if (isMarket(r)) {
        if (market >= MARKET_IN_WINDOW_SLOTS) continue;
        market++;
      }
      take(r);
    }
  }

  // Fill the remainder with the most recently matched of everything else, so the
  // judge still sees what happened after the horizon (which can establish
  // "occurred later" or "never occurred").
  const rest = uniq
    .filter((r) => !taken.has(key(r)))
    .sort((a, b) => ts(b.matchedAt) - ts(a.matchedAt) || ts(b.publishedAt) - ts(a.publishedAt));
  for (const r of rest) {
    if (out.length >= budget) break;
    take(r);
  }
  return out;
}

// Evidence lines: the node's matched signals (source + publication date +
// judged effect + url), selected by selectEvidence, padded with
// semantically-near unmatched signals when thin.
async function evidenceFor(node: NodeRow): Promise<string[]> {
  const cols = {
    title: signals.title,
    summary: signals.summary,
    source: signals.source,
    url: signals.url,
    publishedAt: signals.publishedAt,
    effect: signalMatches.effect,
    matchedAt: signalMatches.createdAt,
  };
  // LOOM bridge rows are LLM-written aggregates of articles that are usually
  // in this list already; as "ingested source items" they would read as
  // independent multi-item corroboration with uncheckable provenance.
  // Resolution verification uses primary sources only.
  const notLoom = or(isNull(signals.source), ne(signals.source, "loom"));

  // TWO bounded queries, one per criterion, then selectEvidence merges. A single
  // "newest N by match time" pull does not work however large N is: on a
  // 755-match node the four in-window rows sat among the OLDEST matches and a
  // LIMIT 400 dropped every one of them, so the judge saw zero in-window items
  // while the database held four. (The worst node has ~21,000 matches, so
  // raising N is not the answer either.)
  const [inWindow, newest] = await Promise.all([
    node.horizon
      ? db
          .select(cols)
          .from(signalMatches)
          .leftJoin(signals, eq(signalMatches.signalId, signals.id))
          .where(and(eq(signalMatches.nodeId, node.id), notLoom, lte(signals.publishedAt, node.horizon)))
          .orderBy(desc(signals.publishedAt))
          .limit(60)
      : Promise.resolve([] as EvidenceRow[]),
    db
      .select(cols)
      .from(signalMatches)
      .leftJoin(signals, eq(signalMatches.signalId, signals.id))
      .where(and(eq(signalMatches.nodeId, node.id), notLoom))
      .orderBy(desc(signalMatches.createdAt))
      .limit(60),
  ]);

  const seen = new Set<string>();
  const ev: string[] = [];
  for (const m of selectEvidence([...inWindow, ...newest], node.horizon ?? null)) {
    if (!m.title || seen.has(m.title)) continue;
    seen.add(m.title);
    // The published date is load-bearing, not decoration. The judge is asked
    // whether the outcome occurred BY the horizon; without dates it can only
    // answer "did this ever happen", which is a different question from the
    // one Brier scores.
    ev.push(
      `[${m.source ?? "?"}] (published ${fmtDate(m.publishedAt)}) ${m.title} — ` +
        `${(m.summary ?? "").slice(0, 160)} (judged: ${m.effect}) ${m.url ?? ""}`
    );
  }

  if (ev.length < 3 && node.embedding) {
    try {
      const near = await nearest("signals", node.embedding, 8);
      for (const c of near) {
        const [s] = await db.select().from(signals).where(eq(signals.id, String(c.id))).limit(1);
        if (s?.title && !seen.has(s.title)) {
          seen.add(s.title);
          ev.push(
            `[${s.source ?? "?"}] (published ${fmtDate(s.publishedAt)}) ${s.title} — ` +
              `${(s.summary ?? "").slice(0, 160)} (nearby, unjudged) ${s.url ?? ""}`
          );
        }
      }
    } catch {
      /* nearest is best-effort padding */
    }
  }
  return ev.slice(0, 14);
}

async function judge(
  node: NodeRow,
  ev: string[]
): Promise<{ verdict: VerdictShape; cost: number; offline: boolean; parsed: boolean; model?: string }> {
  const { data, cost, offline, parsed, model } = await callJSON<VerdictShape>(
    resolutionVerifyPrompt(
      {
        question: node.question,
        outcome: node.outcome,
        horizon: node.horizon ? node.horizon.toISOString() : null,
        resolutionTest: node.resolutionTest ?? null,
      },
      ev
    ),
    FALLBACK,
    { tier: "sonnet", agent: "verify-resolution", targetNode: node.id, maxTokens: 700 }
  );
  // `model` is recorded on every audit row: tier "sonnet" silently resolves to
  // gpt-4o-mini on the OpenAI leg while the Anthropic key is failing, so which
  // model produced a label is part of the label.
  return { verdict: data, cost, offline, parsed, model };
}

export interface VerifyResult {
  due: number; // horizon-passed unresolved theories found
  checked: number; // judged this run
  resolved: number; // confidently adjudicated
  unclear: number; // left for the operator
  audited: number; // already-resolved theories re-verified
  disputed: number; // stored resolutions the sources contradict
  /**
   * Unresolved past-horizon nodes skipped because their horizon predates the
   * evidence corpus, so no in-window evidence can exist for them. Surfaced on
   * every sweep: this is a standing statement about what the system cannot
   * honestly grade, not a transient.
   */
  skippedNoCorpus?: number;
  // "happened" verdicts refused because the judge would not place the
  // occurrence at or before the horizon. Surfaced so the rate is visible: if it
  // is high, the judge is systematically answering "did this ever happen".
  timingRejected?: number;
  cost: number;
}

// ---------------------------------------------------------------------------
// Re-judge ALREADY-RESOLVED theories, non-destructively.
//
// Why this exists rather than an UPDATE. Until 2026-09-24 the judge never saw
// publication dates, so it answered "did this ever happen" while Brier scores
// "did it happen by the horizon".
//
// Measured on production 2026-09-24 (denominators named, because three
// different ones are available and they disagree):
//   - date-blind verifier true-rate 145/311 = 46.6%.
//   - the corrected judge's own labels have NO positive class: of 24 verifier
//     resolutions on 2026-09-24, the only TRUE is one of the 8 written BEFORE the
//     timing gate deployed (01:34:48 UTC), and that row is the one documented as
//     wrong below. The 16 post-gate rows are 0/16 TRUE.
//   - re-audit flips: 7/30 = 23.3% (Wilson 95% CI 11.8-40.9%) across three
//     sweeps. The rate is weak evidence; the DIRECTION is strong: all 7 flips on
//     2026-09-24 are stored TRUE -> judged FALSE, while all 7 historical
//     disputes (2026-09-04..19) ran stored FALSE -> judged TRUE. A clean
//     directional reversal either side of the change.
//   - the historical dispute RATE is not reproducible: VerifyResult.audited is
//     persisted nowhere, so the denominator does not exist. Do not quote one.
//   - 99.34% of the evidence evidenceFor() actually reads (top 12 non-loom
//     matches per resolved node) postdates that node's horizon; 92.2% across all
//     matches on resolved nodes.
//
// The fix is NOT to quietly rewrite the stored labels. `adjudicate` is terminal
// by design, and overwriting ground truth is an operator decision, not a side
// effect of a sweep. This records what a re-judgement says BESIDE the stored
// answer, so a disagreement becomes data rather than an unrecorded overwrite,
// and so the sweep can be re-run with a better judge later and compared.
//
// READ THIS BEFORE TRUSTING ANY NUMBER THIS PRODUCES. As of the symmetric-gate
// fix this is an instrument under construction, not a finished measurement:
//   - The judge here is the SAME model that produced the labels it is auditing
//     (tier "sonnet" resolves to gpt-4o-mini while the Anthropic key 401s). Its
//     self-inconsistency is a confound and is NOT measured by this function. A
//     disagreement rate without a same-prompt control arm cannot distinguish
//     "the prompt change altered the verdict" from "this judge is not
//     deterministic". temperature is now pinned to 0 with a fixed seed so such a
//     control is at least possible; running it is still required.
//   - This applies the symmetric timing gate, which the live AUDIT path does
//     not. So a flip rate from here is NOT the same instrument as the dispute
//     rate in the worker logs, and the two must not be compared.
//   - `agrees` is the gated view. `agreesRaw` is the ungated view (terminal
//     verdict + confidence only). Both are stored per row precisely so the gate's
//     effect stays visible instead of being averaged away.
export interface HistoryAuditResult {
  considered: number;
  judged: number;
  agreed: number;
  disagreed: number;
  inconclusive: number;
  /** Calls that produced no usable verdict (offline or unparseable). Not judged. */
  notMeasured: number;
  /** Rows actually written, and writes that failed. A summary without these is unverifiable. */
  persisted: number;
  writeErrors: number;
  /** Agreement ignoring the timing gate — the live audit path's view. */
  agreedRaw: number;
  disagreedRaw: number;
  /** How often the symmetric timing gate changed the answer. */
  timingRejected: number;
  runId: string | null;
  /** Disagreements where the stored label was TRUE and the judge says FALSE. */
  storedTrueNowFalse: number;
  /** The opposite direction, which we expect to be rare. */
  storedFalseNowTrue: number;
  cost: number;
}

// A node whose horizon has passed AND predates the evidence corpus can never be
// graded (verify skips it) and can never be moved by evidence (applyMatch
// freezes it), so a judge call spent matching a signal to it buys nothing.
// Measured 2026-10-08: 1,167 of 2,398 live matchable nodes are in this state —
// half of every signal's candidate list. Frozen nodes INSIDE the corpus window
// (102) are still worth matching: the verifier reads their post-horizon
// evidence. Exported for the matcher and the market correlator.
export async function isUngradeable(node: { horizon: Date | null }): Promise<boolean> {
  if (!node.horizon || node.horizon.getTime() > Date.now()) return false;
  const start = await evidenceCorpusStart();
  if (!start) return false; // unknown corpus -> never skip on a guess
  return node.horizon.getTime() < start.getTime() + CORPUS_MARGIN_MS;
}

// Share of the live matchable pool that isUngradeable() skips. The backlog
// estimate uses it so the resume sizing reflects the skip. Candidate lists are
// nearest-neighbour draws, not uniform, so it is an estimate of the discount.
export async function ungradeableShare(): Promise<number> {
  const start = await evidenceCorpusStart();
  if (!start) return 0;
  const floor = new Date(start.getTime() + CORPUS_MARGIN_MS);
  const [row] = await db
    .select({
      total: sql<number>`count(*)::int`,
      skip: sql<number>`count(*) FILTER (WHERE ${nodes.horizon} IS NOT NULL AND ${nodes.horizon} <= now() AND ${nodes.horizon} < ${floor})::int`,
    })
    .from(nodes)
    .where(sql`${nodes.resolved} IS NULL AND ${nodes.mergedInto} IS NULL AND ${nodes.state} NOT IN ('dormant', 'merged')`);
  const total = Number(row?.total ?? 0);
  return total > 0 ? Number(row?.skip ?? 0) / total : 0;
}

export async function auditResolvedHistory(
  opts: { limit?: number; regime?: string; redo?: boolean; runId?: string; condition?: string } = {}
): Promise<HistoryAuditResult> {
  // Clamped to the same order as the live sweep (verifyResolutions clamps to 40).
  // These are sequential LLM calls inside one request; 400 would not survive a
  // request timeout, and rows are written as it goes so the SUMMARY is what gets
  // lost rather than the data.
  const limit = Math.max(1, Math.min(40, opts.limit ?? 25));
  const runId = opts.runId ?? null;
  const res: HistoryAuditResult = {
    considered: 0,
    judged: 0,
    agreed: 0,
    disagreed: 0,
    inconclusive: 0,
    notMeasured: 0,
    persisted: 0,
    writeErrors: 0,
    agreedRaw: 0,
    disagreedRaw: 0,
    timingRejected: 0,
    runId,
    storedTrueNowFalse: 0,
    storedFalseNowTrue: 0,
    cost: 0,
  };

  // Oldest-RESOLVED first, excluding anything already audited, so repeated runs
  // walk forward through the history.
  //
  // KNOWN LIMITATION, do not rely on `redo` for a sweep: with redo the predicate
  // collapses to "resolved = true", so every call re-judges the identical first
  // `limit` rows and never reaches the rest. Ordering by last-audit time (or an
  // auditedBefore option) is the fix; until then use `redo` only with an explicit
  // `runId`/`condition` for a control arm on a deliberately fixed node set.
  const rows = await db
    .select()
    .from(nodes)
    .where(
      and(
        eq(nodes.resolved, true),
        opts.regime ? eq(nodes.labelRegime, opts.regime) : sql`true`,
        opts.redo
          ? sql`true`
          : sql`NOT EXISTS (SELECT 1 FROM resolution_audits ra WHERE ra.node_id = ${nodes.id})`
      )
    )
    .orderBy(asc(nodes.resolvedAt))
    .limit(limit);

  res.considered = rows.length;

  for (const node of rows) {
    const ev = await evidenceFor(node);
    if (!ev.length) {
      res.inconclusive++;
      continue;
    }
    const { verdict, cost, offline, parsed, model } = await judge(node, ev);
    res.cost += cost;
    if (offline || !parsed) {
      // `parsed` matters as much as `offline`: the client's own contract says
      // anything that PERSISTS a result must check it. A parse failure yields the
      // FALLBACK verdict, and recording that as a genuine "inconclusive" audit
      // would both pollute the denominator and — via the not-yet-audited
      // predicate — permanently exclude the node from ever being audited again.
      res.notMeasured++;
      continue;
    }
    res.judged++;

    const conf = clamp01(verdict.confidence);
    const terminal = verdict.verdict === "happened" || verdict.verdict === "did_not_happen";
    // The same symmetric gate the live RESOLUTION path uses. Note this is
    // STRICTER than the live AUDIT path, which checks only the verdict
    // whitelist and the confidence threshold — so a flip rate from this sweep
    // is NOT comparable with the dispute rate in the worker logs. Both views
    // are recorded per row so the difference stays visible instead of being
    // quietly averaged together.
    const timingProblem = timingSupportsVerdict(verdict, Boolean(node.horizon));
    const conclusiveRaw = terminal && conf >= CONF_THRESHOLD;
    const conclusive = conclusiveRaw && !timingProblem;

    const stored = Boolean(node.resolvedOutcome);
    const agreesRaw: boolean | null = conclusiveRaw ? (verdict.verdict === "happened") === stored : null;
    let agrees: boolean | null = null;
    if (conclusive) {
      agrees = (verdict.verdict === "happened") === stored;
      if (agrees) res.agreed++;
      else {
        res.disagreed++;
        if (stored) res.storedTrueNowFalse++;
        else res.storedFalseNowTrue++;
      }
    } else {
      res.inconclusive++;
      if (timingProblem && conclusiveRaw) res.timingRejected++;
    }
    if (agreesRaw !== null) {
      if (agreesRaw) res.agreedRaw++;
      else res.disagreedRaw++;
    }

    try {
      await db.insert(resolutionAudits).values({
        nodeId: node.id,
        storedOutcome: stored,
        storedRegime: node.labelRegime ?? null,
        verdict: terminal ? verdict.verdict : "unclear",
        occurredByHorizon: verdict.occurredAtOrBeforeHorizon ?? null,
        confidence: conf,
        agrees,
        agreesRaw,
        rationale: (verdict.rationale ?? "").slice(0, 600),
        model: model ?? null,
        promptVersion: PROMPT_VERSION,
        runId: runId ?? null,
        condition: opts.condition ?? null,
        evidenceHash: hashEvidence(ev),
      });
      res.persisted++;
    } catch {
      // Counted, not swallowed. The counters above are incremented before the
      // write, so a run that measured 200 nodes and stored none would otherwise
      // return a complete, plausible, entirely fictitious summary.
      res.writeErrors++;
    }
  }

  return res;
}

export async function verifyResolutions(
  opts: { limit?: number; auditResolved?: boolean } = {}
): Promise<VerifyResult> {
  const limit = Math.max(1, Math.min(40, opts.limit ?? 20));
  const res: VerifyResult = { due: 0, checked: 0, resolved: 0, unclear: 0, audited: 0, disputed: 0, cost: 0 };

  // 1) Due, unresolved -> judge -> confidently adjudicate. The lastValidatedAt
  // backoff (3 days) stops a block of chronically-unclear oldest-horizon nodes
  // from occupying every slot and re-billing the same judgments forever
  // (deep-review starvation finding).
  const backoff = new Date(Date.now() - 3 * 86_400_000);
  // ONLY JUDGE WHAT THE EVIDENCE CAN ANSWER.
  //
  // The question is "did this occur at or before the horizon", and answering it
  // requires evidence from at or before the horizon. The signal corpus begins
  // 2026-05-03 (RSS ingestion start), so for a node whose horizon predates that,
  // no in-window evidence exists or can exist — and the judge correctly says
  // "cannot place" every time. Measured on the first sweep under the symmetric
  // gate: due 20, resolved 0, unclear 20/20.
  //
  // This is not a judge problem and a better model will not fix it. 1,165 of the
  // 1,272 past-horizon unresolved nodes have horizons before the corpus starts;
  // only 107 fall inside it. Grinding the unanswerable ones costs ~$0.009 a sweep
  // to stamp them unclear, pushes them 3 days out, and starves the 107 that CAN
  // be answered of the 20 slots.
  //
  // It also explains the 311 pre-existing date-blind labels: 310 of them are
  // pre-corpus. They were not merely judged without dates — there was nothing to
  // date. They were manufactured from post-hoc news about events that had already
  // happened, against deadlines up to ~2.5 years before the evidence existed.
  //
  // `skippedNoCorpus` is reported rather than silently filtered, because "1,165
  // nodes can never be graded from this corpus" is the finding, not a detail.
  const corpusStart = await evidenceCorpusStart();
  const horizonFloor = corpusStart
    ? new Date(corpusStart.getTime() + CORPUS_MARGIN_MS)
    : null;

  const due = await db
    .select()
    .from(nodes)
    .where(
      and(
        isNull(nodes.resolved),
        lte(nodes.horizon, new Date()),
        horizonFloor ? gte(nodes.horizon, horizonFloor) : sql`true`,
        or(isNull(nodes.lastVerifiedAt), lte(nodes.lastVerifiedAt, backoff))
      )
    )
    .orderBy(asc(nodes.horizon))
    .limit(limit);
  res.due = due.length;

  if (horizonFloor) {
    const [skipped] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(nodes)
      .where(and(isNull(nodes.resolved), lte(nodes.horizon, horizonFloor)));
    res.skippedNoCorpus = Number(skipped?.n ?? 0);
  }

  for (const node of due) {
    // Stamp the attempt up front so unclear/no-evidence nodes also back off.
    try {
      await db.update(nodes).set({ lastVerifiedAt: new Date() }).where(eq(nodes.id, node.id));
    } catch { /* best-effort */ }
    const ev = await evidenceFor(node);
    if (!ev.length) {
      res.unclear++;
      continue; // no sources -> nothing to verify against
    }
    const { verdict, cost, offline } = await judge(node, ev);
    res.cost += cost;
    if (offline) {
      res.unclear++;
      continue; // never resolve on a fallback
    }
    res.checked++;
    const conf = clamp01(verdict.confidence);
    // STRICT verdict whitelist: only the two exact terminal strings act. The
    // old `verdict === "happened"` coercion turned any stray wording
    // ("occurred", "yes") into an auto-adjudicated DID NOT HAPPEN.
    if (verdict.verdict !== "happened" && verdict.verdict !== "did_not_happen") {
      res.unclear++;
      continue;
    }
    // TIMING GATE, applied to BOTH directions. See timingSupportsVerdict for why
    // symmetry is the whole point: gating only "happened" turned every
    // "I found nothing in the window" into a confident did_not_happen.
    const timingProblem = timingSupportsVerdict(verdict, Boolean(node.horizon));
    if (timingProblem) {
      res.unclear++;
      res.timingRejected = (res.timingRejected ?? 0) + 1;
      continue;
    }
    if (conf < CONF_THRESHOLD) {
      res.unclear++;
      continue;
    }
    const happened = verdict.verdict === "happened";
    await recordEvent({
      nodeId: node.id,
      kind: "resolution_verified",
      causeType: "job",
      after: {
        happened,
        confidence: conf,
        rationale: (verdict.rationale ?? "").slice(0, 400),
        sources: (verdict.citedSources ?? []).slice(0, 6),
      },
    });
    // Tag the regime: this verdict saw dated evidence and passed the timing
    // gate, so it is not comparable with the pre-2026-09-24 labels.
    if (await adjudicate(node.id, happened, "verifier", { regime: "horizon-aware" })) res.resolved++;
  }

  // 2) Audit recently-resolved theories: flag (never overwrite) contradictions.
  // Same lastValidatedAt backoff — the old query re-audited (and re-billed) the
  // same 10 nodes and re-raised the same dispute every 12 hours forever.
  if (opts.auditResolved !== false) {
    const done = await db
      .select()
      .from(nodes)
      .where(
        and(eq(nodes.resolved, true), or(isNull(nodes.lastVerifiedAt), lte(nodes.lastVerifiedAt, backoff)))
      )
      .orderBy(desc(nodes.updatedAt))
      .limit(10);
    for (const node of done) {
      try {
        await db.update(nodes).set({ lastVerifiedAt: new Date() }).where(eq(nodes.id, node.id));
      } catch { /* best-effort */ }
      const ev = await evidenceFor(node);
      if (!ev.length) continue;
      const { verdict, cost, offline } = await judge(node, ev);
      res.cost += cost;
      if (offline) continue;
      res.audited++;
      const conf = clamp01(verdict.confidence);
      if (verdict.verdict !== "happened" && verdict.verdict !== "did_not_happen") continue; // strict whitelist
      if (conf < CONF_THRESHOLD) continue;
      const happened = verdict.verdict === "happened";
      if (happened !== Boolean(node.resolvedOutcome)) {
        res.disputed++;
        await recordEvent({
          nodeId: node.id,
          kind: "resolution_disputed",
          causeType: "job",
          before: { resolvedOutcome: node.resolvedOutcome, source: node.resolvedSource },
          after: {
            happened,
            confidence: conf,
            rationale: (verdict.rationale ?? "").slice(0, 400),
            sources: (verdict.citedSources ?? []).slice(0, 6),
          },
        });
      }
    }
  }

  return res;
}
