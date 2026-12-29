// Forecast Tree operations: create, forward-expand (the recursion), synthesize.
import { eq, sql, inArray, getTableColumns } from "drizzle-orm";
import { db, pool, nodes, embed, toVector, recordEvent, horizonEndOfDay, horizonDaysFromNow } from "@erebus/db";
import {
  callJSON,
  generateForecastPrompt,
  expandForwardPrompt,
  synthesizeBranchesPrompt,
  suggestDirectionsPrompt,
  pursuePrompt,
  PROMPT_VERSION,
} from "@erebus/agents";
import type { NodeRow, TreeNode } from "./types.js";

const MAX_DEPTH = Number(process.env.MAX_DEPTH || 8);
const MAX_CHILDREN = Number(process.env.MAX_CHILDREN || 12); // per-node fan-out cap

function shortId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-3)}`;
}

// LLM-supplied horizon strings are untrusted: an unparseable date must become
// null, not an Invalid Date that throws during insert AFTER the tokens are paid.
function safeDate(s: string | null | undefined): Date | null {
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

// Days to use when the model gives no usable horizon.
const DEFAULT_HORIZON_DAYS = Number(process.env.DEFAULT_HORIZON_DAYS || 90);

/**
 * A forecast horizon must be in the FUTURE. Anything else is not a forecast.
 *
 * safeDate only ever checked that the string parsed, so a model that does not
 * know what year it is sailed straight through. Measured 2026-09-25: about half
 * of all newly created nodes carried horizons before the evidence corpus even
 * begins, clustering in Q4 2024 — nodes born already past their deadline, hence
 * immediately "due", hence handed to a judge asked to establish what happened by
 * a 2024 date from 2026 evidence.
 *
 * Prompts now state today's date, but a prompt instruction is a hope; this is
 * the guarantee. A past or missing horizon is clamped forward rather than left
 * null, because a null horizon is never picked up by the verifier at all — the
 * node would simply never be graded, which is a quieter version of the same bug.
 *
 * The horizon is a DATE and the deadline is the END of that day: a date-only
 * string parses to midnight UTC and is moved to 23:59:59.999 the same day
 * (db/horizon.ts; migration 0016 did the same to the stored rows). Otherwise a
 * forecast "by 2026-09-30" was frozen, due and unselectable from the first
 * second of 2026-09-30, and reporting from that day fell outside the verifier's
 * window.
 */
function futureHorizon(s: string | null | undefined): Date {
  const parsed = safeDate(s);
  const floor = new Date(Date.now() + 86_400_000); // at least a day out
  if (parsed && parsed.getTime() > floor.getTime()) return horizonEndOfDay(parsed);
  return horizonDaysFromNow(DEFAULT_HORIZON_DAYS);
}

// Mark a node permanently un-expandable (max depth / max children) so the
// selectors stop re-picking it — the deep review's roam-deadlock fix.
async function markExpandBlocked(nodeId: string): Promise<void> {
  try {
    await db.update(nodes).set({ expandBlocked: true, updatedAt: new Date() }).where(eq(nodes.id, nodeId));
  } catch {
    /* best-effort */
  }
}

async function depthOf(nodeId: string): Promise<number> {
  const res = await pool.query(
    `WITH RECURSIVE up AS (
       SELECT id, parent_id, 0 AS d FROM nodes WHERE id = $1
       UNION ALL
       SELECT n.id, n.parent_id, up.d + 1 FROM nodes n JOIN up ON n.id = up.parent_id
     ) SELECT COALESCE(MAX(d), 0) AS d FROM up`,
    [nodeId]
  );
  return Number(res.rows[0]?.d ?? 0);
}

async function embedExpr(text: string) {
  const v = await embed(text);
  return sql.raw(`'${toVector(v)}'::vector`);
}

interface ForecastShape {
  question: string;
  outcome: string;
  rationale?: string;
  indicators?: string[];
  falsifiers?: string[];
  horizon?: string | null;
  resolutionTest?: string | null;
  domains?: string[];
  confidence?: number;
}

// ---------------------------------------------------------------------------
// RESOLVABILITY GUARD. A forecast that cannot be checked is not a forecast.
//
// Measured 2026-09-29 on the 99 in-corpus nodes that were due: 8 contained a
// digit, and only 4 tripped a hedge/two-sided regex. The rest were themes —
// "will escalate", "increased tensions", "stabilization or a downward trend" —
// which no judge can resolve by a date with any evidence. The prompt now demands
// a specific event plus a one-sentence resolutionTest; this is the code
// guarantee behind that demand, same pattern as futureHorizon.
//
// The regexes are a FLOOR, not the standard. Over all 2,731 existing outcomes the
// hedge/two-sided floor rejects 82 (3.0%: 69 hedged, 13 two-sided) — the
// vagueness is mostly the ABSENCE of specificity, which a regex cannot measure.
//
// So the standard has teeth only through the resolutionTest, and review showed
// the first version checked the sentence TEMPLATE, not its content: gpt-4o
// produced a well-formed "TRUE if ..." sentence 14/14 times while only ~6/14
// named anything observable, and on the expansion path 1-3 of 8 — "TRUE if a
// documented increase in cyber attacks is reported", "TRUE if multiple countries
// announce...", with every child horizon in 2028-2035. A guard that passes those
// reports full compliance while changing nothing. Hence the anchor check, the
// vague-quantifier check and the horizon ceiling below. RESOLVABILITY_ENFORCE=0
// disables the guard (rejections are still counted and recorded).
// ---------------------------------------------------------------------------
const ENFORCE_RESOLVABILITY = process.env.RESOLVABILITY_ENFORCE !== "0";
// A horizon further out than this is not checkable by this system in any
// useful sense. 519 of 2,220 children minted in the 30 days before the standard
// were more than three years out.
const MAX_HORIZON_DAYS = Number(process.env.RESOLVABILITY_MAX_HORIZON_DAYS || 730);

// "may" is the modal, not the month: excluded when followed by a digit or
// punctuation ("May 2027", "by May.") or preceded by a month-context word
// ("in late May", "until May"). The prompt now pushes toward dated outcomes,
// so the month form will appear even though it does not in the corpus today.
const HEDGE_RE =
  /\b(might|(?<!\b(?:in|by|late|early|mid|of|until|through|before|after|since)[\s-])may(?![,.;:]|\s+\d)|could|likely|possibly|potentially|probably|perhaps)\b/i;
// Two-sided = the outcome hedges its DIRECTION across an "or": up-or-down,
// flat-or-up, down-or-flat, in either order, with up to three tokens between so
// "exceeds 50% or drops below 20%" is caught. Stem-based so inflections and
// "downward" match. Measured before pairing was required: bare "or increase" /
// "or strengthen" fired on same-direction pairs ("establishes bases or
// increases patrols", "new or strengthened alliances") — 4 of 21 corpus hits
// were that false positive. "whether" and "and/or" are NOT here: in the corpus
// they are question and list joiners. "either" IS kept, deliberately
// conservative: it rejects a checkable disjunction ("Either Sweden or Finland
// ratifies") at the cost of one forecast, versus admitting an uncheckable one
// ("either support or isolate") as a permanent ungradeable node.
const UP = String.raw`(?:ris(?:e|es|ing)|increas\w*|hik(?:e|es|ing)|strengthen\w*|elevat\w*|exceed\w*|grow\w*|expand\w*|upward)`;
const FLAT = String.raw`(?:stabiliz\w*|maintain\w*|hold\w*|remain\w*|unchanged|flat|plateau\w*)`;
const DOWN = String.raw`(?:declin\w*|decreas\w*|downturn|downward|drop\w*|fall\w*|weaken\w*|cut\w*|shrink\w*|contract\w*|below|reduc\w*)`;
const GAP = String.raw`\s+(?:\S+\s+){0,3}or\s+(?:a|an|the)?\s*`;
const TWO_SIDED_RE = new RegExp(
  [
    String.raw`\b(?:${UP}|${FLAT})${GAP}${DOWN}\b`,
    String.raw`\b${DOWN}${GAP}(?:${UP}|${FLAT})\b`,
    String.raw`\b${FLAT}${GAP}${UP}\b`,
    String.raw`\b${UP}${GAP}${FLAT}\b`,
    String.raw`\beither\b`,
  ].join("|"),
  "i"
);

// The template skeleton of a resolutionTest. What remains after stripping it is
// what the model actually committed to — and that residue must name something.
const TEST_SKELETON: RegExp[] = [
  /\btrue if\b/gi,
  /\b(is|are|gets?|has been|have been) (reported|confirmed|announced|published|observed)\b/gi,
  /\bon or before the horizon\b/gi,
  /\bby the horizon\b/gi,
  /\bthe (outcome|event|forecast|prediction)\b/gi,
  /\b(credible|reliable|major|reputable) (news|media) (sources?|reports?|outlets?)\b/gi,
  /\b(a|an|the)\b/gi,
];
// Words that turn a test into a mood. Fine when a digit gives them a scale.
const VAGUE_QUANTIFIER_RE =
  /\b(several|multiple|some|many|numerous|various|significant|major|notable|substantial|documented (increase|decrease|rise|decline)|surge|increased?|decreased?|heightened|growing)\b/i;
// Dates are TIMING, not observables. Without stripping them, "TRUE if a major
// news outlet reports a military incident by 2032" passed on the strength of
// "2032" — a digit that measures nothing. Month names are stripped too, because
// they are capitalised and would otherwise count as a named actor.
const MONTH = String.raw`(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)`;
const DATE_RES: RegExp[] = [
  /\b\d{4}-\d{2}(?:-\d{2})?\b/g, // ISO
  new RegExp(String.raw`\b${MONTH}\.?\s+\d{1,2}(?:st|nd|rd|th)?,?(?:\s+\d{4})?\b`, "gi"), // December 31, 2026
  new RegExp(String.raw`\b\d{1,2}(?:st|nd|rd|th)?\s+${MONTH}\.?(?:\s+\d{4})?\b`, "gi"), // 31 December 2026
  new RegExp(String.raw`\b${MONTH}\.?(?:\s+\d{4})?\b`, "gi"), // May 2027, or a bare month
  /\b[QH][1-4]\b/g, // Q1, H2
  /\b(?:19|20)\d{2}\b/g, // a bare year
];
// Capitalised tokens that are not evidence of a named actor, source or venue.
const CAP_STOPLIST = new Set(["The", "A", "An", "This", "That", "It", "If", "TRUE", "True", "By", "On", "In", "At", "Or"]);

// What the model actually committed to, once the template and the dates are gone.
function testResidue(test: string): string {
  let residue = test;
  for (const re of TEST_SKELETON) residue = residue.replace(re, " ");
  for (const re of DATE_RES) residue = residue.replace(re, " ");
  return residue;
}

// A number (of something other than a date), or a named thing: an acronym of
// two-plus capitals (US, EU, UN, CDC, OFAC) or a capitalised word of three-plus
// letters not in the stoplist.
function hasObservableAnchor(residue: string): boolean {
  if (/\d/.test(residue)) return true;
  for (const tok of residue.split(/\s+/)) {
    const clean = tok.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
    if (/^[A-Z]{2,}$/.test(clean)) return true;
    if (clean.length >= 3 && /^[A-Z]/.test(clean) && !CAP_STOPLIST.has(clean)) return true;
  }
  return false;
}

export function checkResolvable(
  outcome: string | null | undefined,
  resolutionTest: string | null | undefined,
  horizon?: string | null
): { ok: true } | { ok: false; reason: string } {
  const o = (outcome ?? "").trim();
  const t = (resolutionTest ?? "").trim();
  if (!o) return { ok: false, reason: "empty outcome" };
  const h = o.match(HEDGE_RE);
  if (h) return { ok: false, reason: `hedged outcome ("${h[0]}")` };
  if (TWO_SIDED_RE.test(o)) return { ok: false, reason: "two-sided outcome" };
  if (t.length < 25) return { ok: false, reason: "missing resolutionTest" };
  if (!/\btrue if\b/i.test(t)) return { ok: false, reason: "resolutionTest not in 'TRUE if ...' form" };
  const th = t.match(HEDGE_RE);
  if (th) return { ok: false, reason: `hedged resolutionTest ("${th[0]}")` };
  // Both checks look at the residue: a year is not the number that rescues
  // "a significant discovery by 2035" from being a mood.
  const residue = testResidue(t);
  if (!/\d/.test(residue) && VAGUE_QUANTIFIER_RE.test(t)) {
    return { ok: false, reason: `vague quantifier in resolutionTest ("${t.match(VAGUE_QUANTIFIER_RE)![0]}")` };
  }
  if (!hasObservableAnchor(residue)) return { ok: false, reason: "resolutionTest names no observable" };
  if (horizon) {
    const d = safeDate(horizon);
    if (d && d.getTime() > Date.now() + MAX_HORIZON_DAYS * 86_400_000) {
      return { ok: false, reason: `horizon beyond checkable range (> ${MAX_HORIZON_DAYS}d)` };
    }
  }
  return { ok: true };
}

// Every rejection is recorded, not just logged: the rate at which the model
// meets the standard is the one number that says whether this works, and a
// console.warn in un-rotated container stdout is not visibility.
async function recordRejection(
  agent: string,
  parentId: string | null,
  reason: string,
  outcome: unknown,
  resolutionTest: unknown,
  horizon: unknown
): Promise<void> {
  console.warn(`[${agent}] rejected unresolvable forecast: ${reason} :: ${String(outcome ?? "").slice(0, 120)}`);
  try {
    await recordEvent({
      nodeId: parentId ?? null,
      kind: "creation_rejected",
      causeType: "job",
      after: {
        agent,
        reason,
        outcome: String(outcome ?? "").slice(0, 160),
        resolutionTest: String(resolutionTest ?? "").slice(0, 160),
        horizon: String(horizon ?? ""),
      },
      promptVersion: PROMPT_VERSION,
    });
  } catch {
    /* recording must never fail the creation path */
  }
}

export async function createForecast(
  context: string,
  opts: { id?: string; origin?: "user" | "erebus" | "shadow"; eventAfter?: Record<string, unknown> } = {}
): Promise<{ node: NodeRow | null; cost: number; offline: boolean; blocked?: string }> {
  const fallback: ForecastShape = {
    question: context.slice(0, 200),
    outcome: `[offline] forecast pending: ${context.slice(0, 160)}`,
    indicators: [],
    falsifiers: [],
    domains: [],
    confidence: 0.5,
  };
  const { data, cost, offline, parsed } = await callJSON<ForecastShape>(generateForecastPrompt(context), fallback, {
    tier: "opus",
    agent: "generate-forecast",
    maxTokens: 2000,
  });

  // A parse failure is not a resolvability rejection; keep the two apart so the
  // rejection rate measures the standard and not the JSON.
  if (!offline && !parsed) return { node: null, cost, offline, blocked: "llm parse failure" };

  // Reject an uncheckable forecast BEFORE the embedding is paid for and before
  // anything is inserted. (The offline fallback is exempt: it is a stub the
  // callers already detect and remove.)
  if (!offline) {
    const check = checkResolvable(data.outcome, data.resolutionTest, data.horizon);
    if (!check.ok) {
      await recordRejection("generate-forecast", null, check.reason, data.outcome, data.resolutionTest, data.horizon);
      if (ENFORCE_RESOLVABILITY) return { node: null, cost, offline, blocked: `unresolvable: ${check.reason}` };
    }
  }

  const id = opts.id ?? shortId("N");
  const emb = await embedExpr(`${data.question}\n${data.outcome}`);
  const [node] = await db
    .insert(nodes)
    .values({
      id,
      question: data.question,
      outcome: data.outcome,
      rationale: data.rationale ?? null,
      indicators: data.indicators ?? [],
      falsifiers: data.falsifiers ?? [],
      horizon: futureHorizon(data.horizon),
      resolutionTest: data.resolutionTest ?? null,
      domains: data.domains ?? [],
      confidence: data.confidence ?? 0.5,
      origin: opts.origin ?? "user",
      embedding: emb,
    })
    .returning();
  await recordEvent({
    nodeId: id,
    kind: "created",
    causeType: "job",
    after: opts.eventAfter,
    promptVersion: PROMPT_VERSION,
  });
  return { node: node!, cost, offline };
}

export async function expandForward(
  nodeId: string,
  origin: "user" | "erebus" = "user"
): Promise<{ children: NodeRow[]; cost: number; blocked?: string; rejected?: number }> {
  const depth = await depthOf(nodeId);
  if (depth + 1 > MAX_DEPTH) {
    await markExpandBlocked(nodeId); // selectors must never pick this node again
    return { children: [], cost: 0, blocked: `max depth ${MAX_DEPTH}` };
  }

  const [node] = await db.select().from(nodes).where(eq(nodes.id, nodeId)).limit(1);
  if (!node) return { children: [], cost: 0, blocked: "node not found" };

  // Per-node fan-out cap: without it a sticky selector can pile unbounded
  // children onto one node (deep-review finding).
  const preExisting = await db.select({ id: nodes.id }).from(nodes).where(eq(nodes.parentId, nodeId));
  if (preExisting.length >= MAX_CHILDREN) {
    await markExpandBlocked(nodeId);
    return { children: [], cost: 0, blocked: `max children ${MAX_CHILDREN}` };
  }

  const fallback = { children: [] as ForecastShape[] };
  const { data, cost, offline, parsed } = await callJSON<{ children: ForecastShape[] }>(
    expandForwardPrompt({ question: node.question, outcome: node.outcome, depth }),
    fallback,
    { tier: "opus", agent: "expand-forward", targetNode: nodeId, maxTokens: 3000 }
  );
  // Offline/paused/budget/parse-fallback: report blocked so roam loops back off
  // instead of counting an empty expansion as "productive". No rotation stamp —
  // the node stays at the front of the queue for a real retry.
  if (offline) return { children: [], cost, blocked: "llm unavailable" };
  if (!parsed) return { children: [], cost, blocked: "llm parse failure" };

  // Re-query children AFTER the (multi-second) LLM call: a concurrent expand or
  // pursue on the same node during the call would otherwise collide on the
  // count-derived child id and its paid child would be silently dropped.
  const existing = await db.select({ id: nodes.id }).from(nodes).where(eq(nodes.parentId, nodeId));
  let n = existing.length;
  const inserted: NodeRow[] = [];
  let embedFailure: string | undefined;

  // Filter BEFORE capping, so a rejected child does not consume fan-out room.
  let rejected = 0;
  const admitted: ForecastShape[] = [];
  for (const child of data.children ?? []) {
    if (!child.question || !child.outcome) continue;
    const check = checkResolvable(child.outcome, child.resolutionTest, child.horizon);
    if (!check.ok) {
      await recordRejection("expand-forward", nodeId, check.reason, child.outcome, child.resolutionTest, child.horizon);
      rejected++;
      if (ENFORCE_RESOLVABILITY) continue;
    }
    admitted.push(child);
  }
  // Cap the batch so the fan-out limit can't be overshot by batch-size-1.
  const room = Math.max(0, MAX_CHILDREN - n);
  for (const child of admitted.slice(0, room)) {
    n++;
    const childId = `${nodeId}.${n}`;
    try {
      const emb = await embedExpr(`${child.question}\n${child.outcome}`);
      const [row] = await db
        .insert(nodes)
        .values({
          id: childId,
          question: child.question,
          outcome: child.outcome,
          rationale: child.rationale ?? null,
          indicators: child.indicators ?? [],
          falsifiers: child.falsifiers ?? [],
          horizon: futureHorizon(child.horizon),
          resolutionTest: child.resolutionTest ?? null,
          domains: child.domains ?? node.domains ?? [],
          parentId: nodeId,
          branchLabel: String.fromCharCode(64 + n),
          origin,
          embedding: emb,
        })
        .onConflictDoNothing()
        .returning();
      if (row) {
        inserted.push(row);
        await recordEvent({ nodeId: childId, kind: "created", causeType: "job", promptVersion: PROMPT_VERSION });
      }
    } catch (e) {
      // An embeddings-provider outage must not discard the whole paid batch or
      // spin the selector (review: paid-then-throw burn loop). Keep what we
      // inserted, stop, and report — the stamp below still rotates the node.
      embedFailure = (e as Error).message.slice(0, 80);
      break;
    }
  }
  // Rotation stamp: selectors order by last_expanded_at so an expanded node
  // yields to the rest of the frontier instead of being re-picked immediately.
  try {
    await db.update(nodes).set({ lastExpandedAt: new Date() }).where(eq(nodes.id, nodeId));
  } catch {
    /* best-effort */
  }
  // If the model produced children and the guard refused every one of them,
  // that is a BLOCKED expansion, not an empty success. Reported as such so the
  // cycle selector does not re-pick this parent six times an hour at ~$1.12/day
  // each — vague pre-standard parents are exactly the nodes that do this. The
  // lastExpandedAt stamp above has already run, so rotation moves past it too.
  if (rejected > 0 && inserted.length === 0) {
    return { children: [], cost, blocked: `all ${rejected} children unresolvable`, rejected };
  }
  // One accepted test per batch in the log, so vacuity stays visible even when
  // the rejection counter reads zero.
  const sample = admitted.find((c) => c.resolutionTest)?.resolutionTest;
  if (sample) console.log(`[expandForward] ${nodeId}: accepted e.g. "${String(sample).slice(0, 140)}"`);
  return embedFailure
    ? { children: inserted, cost, blocked: `embeddings unavailable: ${embedFailure}`, rejected: rejected || undefined }
    : { children: inserted, cost, rejected: rejected || undefined };
}

export async function synthesizeBranches(
  nodeIds: string[]
): Promise<{ node: NodeRow | null; cost: number; blocked?: string }> {
  const rows = await db.select().from(nodes).where(inArray(nodes.id, nodeIds));
  if (rows.length < 2) return { node: null, cost: 0 };

  const { data, cost } = await callJSON<ForecastShape>(
    synthesizeBranchesPrompt(rows.map((r) => ({ question: r.question, outcome: r.outcome }))),
    { question: "", outcome: "", indicators: [], falsifiers: [], domains: [] },
    { tier: "opus", agent: "synthesize", maxTokens: 2000 }
  );
  if (!data.question || !data.outcome) return { node: null, cost };
  {
    const check = checkResolvable(data.outcome, data.resolutionTest, data.horizon);
    if (!check.ok) {
      await recordRejection("synthesize", nodeIds[0] ?? null, check.reason, data.outcome, data.resolutionTest, data.horizon);
      if (ENFORCE_RESOLVABILITY) return { node: null, cost, blocked: `unresolvable: ${check.reason}` };
    }
  }

  const id = shortId("S");
  const emb = await embedExpr(`${data.question}\n${data.outcome}`);
  const [node] = await db
    .insert(nodes)
    .values({
      id,
      question: data.question,
      outcome: data.outcome,
      rationale: data.rationale ?? null,
      indicators: data.indicators ?? [],
      falsifiers: data.falsifiers ?? [],
      horizon: futureHorizon(data.horizon),
      resolutionTest: data.resolutionTest ?? null,
      domains: data.domains ?? [],
      synthesizedFrom: nodeIds,
      embedding: emb,
    })
    .returning();
  await recordEvent({ nodeId: id, kind: "synthesized", causeType: "job", after: { synthesizedFrom: nodeIds } });
  return { node: node!, cost };
}

export interface Direction {
  label: string;
  angle: "consequence" | "actor" | "failure" | "wildcard" | string;
  text: string;
}

// Suggest exactly four tailored directions to pursue from a node (on-demand).
export async function suggestDirections(nodeId: string): Promise<{ directions: Direction[]; cost: number }> {
  const [node] = await db.select().from(nodes).where(eq(nodes.id, nodeId)).limit(1);
  if (!node) return { directions: [], cost: 0 };
  const { data, cost } = await callJSON<{ directions: Direction[] }>(
    suggestDirectionsPrompt({
      question: node.question,
      outcome: node.outcome,
      rationale: node.rationale,
      domains: node.domains,
    }),
    { directions: [] },
    { tier: "sonnet", agent: "suggest-directions", targetNode: nodeId, maxTokens: 900 }
  );
  return { directions: (data.directions ?? []).slice(0, 4), cost };
}

// Pursue a direction or the operator's own response: game-theoretic analysis ->
// a new child forecast. This is the interactive recursion driver.
export async function pursueDirection(
  nodeId: string,
  direction: string
): Promise<{ node: NodeRow | null; analysis: string; cost: number; blocked?: string }> {
  const depth = await depthOf(nodeId);
  if (depth + 1 > MAX_DEPTH) return { node: null, analysis: "", cost: 0, blocked: `max depth ${MAX_DEPTH}` };
  const [parent] = await db.select().from(nodes).where(eq(nodes.id, nodeId)).limit(1);
  if (!parent) return { node: null, analysis: "", cost: 0, blocked: "node not found" };

  const fallback = {
    analysis: `[offline] Could not analyze: ${direction}`,
    question: direction.slice(0, 200),
    outcome: "[offline] forecast pending",
    rationale: "",
    indicators: [] as string[],
    falsifiers: [] as string[],
    horizon: null as string | null,
    resolutionTest: null as string | null,
    domains: [] as string[],
  };
  const { data, cost, offline } = await callJSON<typeof fallback>(
    pursuePrompt({ question: parent.question, outcome: parent.outcome }, direction),
    fallback,
    { tier: "opus", agent: "pursue", targetNode: nodeId, maxTokens: 2500 }
  );
  // Never persist a fallback stub as a real branch (deep-review finding: paused/
  // offline pursues were inserting "[offline] forecast pending" children).
  if (offline || !data.outcome || data.outcome.startsWith("[offline]")) {
    return { node: null, analysis: "", cost, blocked: "llm unavailable" };
  }
  {
    const check = checkResolvable(data.outcome, data.resolutionTest, data.horizon);
    if (!check.ok) {
      await recordRejection("pursue", nodeId, check.reason, data.outcome, data.resolutionTest, data.horizon);
      if (ENFORCE_RESOLVABILITY) {
        return { node: null, analysis: data.analysis ?? "", cost, blocked: `unresolvable: ${check.reason}` };
      }
    }
  }

  const existing = await db.select({ id: nodes.id }).from(nodes).where(eq(nodes.parentId, nodeId));
  // Same fan-out cap as expandForward — user/shadow-driven pursues must not
  // grow a node arbitrarily past the limit either.
  if (existing.length >= MAX_CHILDREN) {
    await markExpandBlocked(nodeId);
    return { node: null, analysis: data.analysis ?? "", cost, blocked: `max children ${MAX_CHILDREN}` };
  }
  const n = existing.length + 1;
  const childId = `${nodeId}.${n}`;
  const emb = await embedExpr(`${data.question}\n${data.outcome}`);
  const [node] = await db
    .insert(nodes)
    .values({
      id: childId,
      question: data.question || direction.slice(0, 200),
      outcome: data.outcome || "",
      rationale: data.rationale ?? null,
      indicators: data.indicators ?? [],
      falsifiers: data.falsifiers ?? [],
      horizon: futureHorizon(data.horizon),
      resolutionTest: data.resolutionTest ?? null,
      domains: data.domains ?? parent.domains ?? [],
      parentId: nodeId,
      branchLabel: String.fromCharCode(64 + n),
      origin: "user",
      embedding: emb,
    })
    .onConflictDoNothing()
    .returning();
  if (node) {
    await recordEvent({
      nodeId: childId,
      kind: "created",
      causeType: "job",
      after: { pursued: direction, analysis: data.analysis },
      promptVersion: PROMPT_VERSION,
    });
  }
  return { node: node ?? null, analysis: data.analysis ?? "", cost };
}

// Every node column EXCEPT the 1536-dim embedding.
//
// The API already stripped `embedding` from its RESPONSE, and a comment there
// says the waste was eliminated. It was eliminated over HTTP only: `select()`
// with no argument still pulled every vector out of Postgres (~16MB binary for
// 2,731 nodes) on a 10s Explorer poll, just to discard it in JS. Strip it at
// the query instead, so it never leaves the database.
const NODE_LIST_COLS = (() => {
  const { embedding: _omit, ...rest } = getTableColumns(nodes);
  return rest;
})();

// The same projection as a raw SQL list, for getSubtree's recursive CTE.
// Derived from the Drizzle schema so a new column cannot silently go missing.
const NODE_COL_LIST = Object.values(NODE_LIST_COLS)
  .map((c) => `sub."${(c as { name: string }).name}"`)
  .join(", ");

export type NodeListRow = Omit<NodeRow, "embedding">;

export async function listNodes(): Promise<NodeListRow[]> {
  return db.select(NODE_LIST_COLS).from(nodes);
}

export async function getSubtree(rootId: string): Promise<NodeListRow[]> {
  // Same reason as listNodes: never select the embedding. `SELECT *` inside the
  // recursive CTE is fine (the recursion needs the full row shape), but the
  // outer projection drops the vector before it crosses the wire.
  const res = await pool.query(
    `WITH RECURSIVE sub AS (
       SELECT * FROM nodes WHERE id = $1
       UNION ALL
       SELECT n.* FROM nodes n JOIN sub ON n.parent_id = sub.id
     ) SELECT sub.* EXCEPT_EMBEDDING FROM sub`.replace(
      "sub.* EXCEPT_EMBEDDING",
      NODE_COL_LIST
    ),
    [rootId]
  );
  return res.rows as NodeListRow[];
}

// Nest a flat node list into a tree by parent_id.
export function buildTree(flat: NodeRow[]): TreeNode[] {
  const map = new Map<string, TreeNode>();
  flat.forEach((n) => map.set(n.id, { ...n, children: [] }));
  const roots: TreeNode[] = [];
  for (const n of map.values()) {
    if (n.parentId && map.has(n.parentId)) map.get(n.parentId)!.children.push(n);
    else roots.push(n);
  }
  return roots;
}
