// ============================================================================
// startScheduler — the autonomous heartbeat.
//
// Four independent setInterval loops, each on its own env-tuned cadence:
//   INGEST_EVERY_MIN     — pull + match reality (free).
//   CYCLE_EVERY_MIN      — one bounded exploration cycle (budget-governed).
//   GARDEN_EVERY_MIN     — prune/merge/decay dead wood only.
//   WORLDVIEW_EVERY_MIN  — snapshot the tree into worldview_snapshots.
//
// Ticks are non-overlapping per-loop (a running tick is skipped, not queued) and
// every tick is wrapped so one failure never kills the heartbeat. An initial
// ingest is staggered ~20s after start so the first cycle has reality to chew on.
// ============================================================================
import { sql, desc } from "drizzle-orm";
import { db, nodes, worldviewSnapshots, recordEvent, getSetting, isPaused } from "@erebus/db";
import {
  listNodes,
  calibrationScore,
  roamOnce,
  generateRootTheories,
  verifyResolutions,
  fitCalibrationMaps,
} from "@erebus/core";
import { ingestAll, rematchRecent, rematchSince, matchNode } from "@erebus/ingest";
import { setSetting, type MatchingSetting } from "@erebus/db";
import { runAlerts } from "./alerts.js";
import { runGardener } from "@erebus/gardener";
import { mapUnmappedTheories, refreshMarket, resolveByMarket } from "@erebus/market";
import { ingestLoom, pullGdelt, runLoomPass, runLoomMarketPass } from "@erebus/loom";
import { llmLive, call, OPUS } from "@erebus/agents";
import { runCycle } from "./cycle.js";
import { withinDailyBudget } from "./governors.js";
import { whatChanged } from "./digest.js";

const MIN = 60_000;

function minutes(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

// Operating hours: an optional worker-side window (settings.operating_hours =
// { on, startHour, endHour } in UTC). Outside the window all autonomous work is
// skipped — orthogonal to the manual pause switch, which it never touches.
async function withinOperatingHours(): Promise<boolean> {
  try {
    const h = await getSetting<{ on: boolean; startHour: number; endHour: number }>("operating_hours", {
      on: false,
      startHour: 0,
      endHour: 24,
    });
    if (!h.on) return true;
    const hour = new Date().getUTCHours();
    const s = Number(h.startHour) || 0;
    const e = Number(h.endHour) || 24;
    if (s === e) return true; // degenerate window -> treat as always-open, never lock out
    return s < e ? hour >= s && hour < e : hour >= s || hour < e; // wraps midnight
  } catch {
    return true; // fail-open: a settings blip never halts the engine
  }
}

// Guard a tick so one failure never stops the loop, and skip if still running.
// gates: 'all' (pause + hours, the default for paid work) | 'none' (free DB-only
// work like alert derivation — runs even paused/off-hours so the operator still
// hears about manual-action events).
function guarded(name: string, fn: () => Promise<unknown>, gates: "all" | "none" = "all"): () => Promise<void> {
  let running = false;
  return async () => {
    if (running) {
      console.log(`[scheduler] ${name} still running — skipping this tick`);
      return;
    }
    if (gates === "all") {
      // Global pause kill-switch — skip all autonomous work while paused.
      if (await isPaused()) {
        console.log(`[scheduler] ${name} skipped — paused`);
        return;
      }
      if (!(await withinOperatingHours())) {
        console.log(`[scheduler] ${name} skipped — outside operating hours`);
        return;
      }
    }
    running = true;
    const t0 = Date.now();
    try {
      const result = await fn();
      console.log(`[scheduler] ${name} ok (${Date.now() - t0}ms)`, summarize(result));
    } catch (e) {
      console.error(`[scheduler] ${name} failed:`, (e as Error).message);
    } finally {
      running = false;
    }
  };
}

function summarize(r: unknown): string {
  try {
    return typeof r === "object" && r !== null ? JSON.stringify(r) : String(r ?? "");
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Worldview tick — emergent-perspective snapshot over the tree.
// Counts nodes + green nodes, pulls the calibration score, and writes a
// worldview_snapshots row. A one-shot LLM summary is layered on when live;
// offline it falls back to a deterministic count-based summary.
// ---------------------------------------------------------------------------
async function worldviewTick(): Promise<{ nodeCount: number; greenCount: number; calibration: number | null }> {
  const all = await listNodes();
  const nodeCount = all.length;
  const GREEN = new Set(["corroborated", "resolved_true"]);
  const greenCount = all.filter((n) => GREEN.has(n.state)).length;
  const calibration = await calibrationScore();

  // A digest of the last day's movement, folded into the summary for context.
  const since = new Date(Date.now() - 24 * 60 * MIN).toISOString();
  const changed = await whatChanged(since);

  let summary = `Worldview snapshot: ${nodeCount} nodes, ${greenCount} green (corroborated/resolved-true), calibration ${calibration == null ? "n/a" : calibration.toFixed(4)}. ${changed.text}`;

  // Optional richer narrative when the LLM is live — best-effort, never blocks.
  if (llmLive() && nodeCount > 0) {
    try {
      const launchPoints = all
        .filter((n) => n.isLaunchPoint || n.state === "corroborated")
        .slice(0, 12)
        .map((n) => `- [${n.state}] ${n.question} => ${n.outcome}`)
        .join("\n");
      const prompt = `You are EREBUS, summarizing your own emergent worldview from the confirmed (green) parts of your forecast tree. ${greenCount} of ${nodeCount} nodes are corroborated. Recent movement: ${changed.text}\n\nGreen / launch-point forecasts:\n${launchPoints || "(none yet)"}\n\nIn 3-4 unflinching sentences, state the worldview that emerges: what is now solid ground, and what comes next.`;
      const r = await call(prompt, { tier: "opus", agent: "worldview", maxTokens: 600 });
      if (r.content && !r.offline) summary = r.content.trim();
    } catch {
      /* keep the deterministic summary */
    }
  }

  try {
    const [row] = await db
      .insert(worldviewSnapshots)
      .values({
        summary,
        nodeCount,
        greenCount,
        calibrationScore: calibration,
      })
      .returning();
    await recordEvent({
      kind: "created",
      causeType: "job",
      after: { worldviewSnapshot: row?.id ?? null, nodeCount, greenCount },
      model: llmLive() ? OPUS : undefined,
    });
  } catch (e) {
    console.error("[scheduler] worldview snapshot insert failed:", (e as Error).message);
  }

  return { nodeCount, greenCount, calibration };
}

export interface SchedulerHandle {
  stop: () => void;
  timers: NodeJS.Timeout[];
}

export function startScheduler(): SchedulerHandle {
  const ingestEvery = minutes("INGEST_EVERY_MIN", 30);
  const rematchEvery = minutes("REMATCH_EVERY_MIN", 45);
  const cycleEvery = minutes("CYCLE_EVERY_MIN", 15);
  const gardenEvery = minutes("GARDEN_EVERY_MIN", 360);
  const worldviewEvery = minutes("WORLDVIEW_EVERY_MIN", 720);
  const marketEvery = minutes("MARKET_EVERY_MIN", 360);

  console.log(
    `[scheduler] starting — ingest/${ingestEvery}m, rematch/${rematchEvery}m, cycle/${cycleEvery}m, garden/${gardenEvery}m, worldview/${worldviewEvery}m, market/${marketEvery}m; LLM ${llmLive() ? "live" : "offline"}`
  );

  const ingestTick = guarded("ingest", () => ingestAll());
  // Re-judge recent signals against the current tree (greens new branches).
  const rematchTick = guarded("rematch", () => rematchRecent(60));

  // Backfill after a matching pause. Runs only while settings.matching has a
  // backfillFrom (set by setMatchingEnabled(true) from the pause start) and
  // drains it oldest-first in bounded batches under the daily budget, persisting
  // the cursor after every batch so a restart or a budget stop resumes exactly
  // where it left off. Clears the bookkeeping when the backlog is empty.
  //
  // Gated "all" (pause + hours) like the other paid ticks, plus the matching
  // switch itself inside rematchSince. ~8 judge calls per signal; a 3-day pause
  // left ~2,700 signals, so this runs over several days inside the cap rather
  // than in one burst.
  const backfillEvery = minutes("BACKFILL_EVERY_MIN", 15);
  const backfillTick = guarded("backfill", async () => {
    const m = await getSetting<MatchingSetting>("matching", { enabled: true });
    if (!m.enabled || !m.backfillFrom) return { skipped: "no backfill pending" };
    const after = new Date(m.backfillCursor ?? m.backfillFrom);
    const r = await rematchSince(after, {
      limit: Number(process.env.BACKFILL_BATCH || 60),
      budget: withinDailyBudget,
    });
    if (r.matchingPaused) return { skipped: "matching paused" };
    const next: MatchingSetting = { ...m };
    if (r.cursor) next.backfillCursor = r.cursor;
    if (r.remaining === 0 && !r.budgetStopped) {
      delete next.backfillFrom;
      delete next.backfillCursor;
    }
    await setSetting("matching", next);
    return {
      from: m.backfillFrom,
      signals: r.signals,
      matches: r.matches,
      remaining: r.remaining,
      ...(r.budgetStopped ? { budgetStopped: true } : {}),
      ...(r.remaining === 0 && !r.budgetStopped ? { drained: true } : {}),
    };
  });
  // Autonomous roaming respects the UI toggle (settings.autonomous, default on).
  const cycleTick = guarded("cycle", async () => {
    const a = await getSetting<{ enabled: boolean }>("autonomous", { enabled: true });
    if (!a.enabled) return { skipped: "autonomous paused" };
    return runCycle();
  });
  const gardenTick = guarded("garden", () => runGardener());
  const wvTick = guarded("worldview", () => worldviewTick());
  // Market correlation: map any unmapped theories, then turn significant moves
  // into greening/contradicting evidence. Pause-aware via guarded().
  const marketTick = guarded("market", async () => {
    const m = await mapUnmappedTheories(12);
    const r = await refreshMarket();
    // External-truth calibration: let realized moves resolve due instrument-linked forecasts.
    const res = await resolveByMarket();
    return { mapped: m.mapped, newLinks: m.created, ...r, resolvedByMarket: res.resolved };
  });

  // Genesis: birth NEW root theories from the signal stream — one strategic +
  // one dark batch per tick. Gated by the autonomous toggle + daily budget.
  const genesisEvery = minutes("GENESIS_EVERY_MIN", 240);
  const genesisTick = guarded("genesis", async () => {
    const a = await getSetting<{ enabled: boolean }>("autonomous", { enabled: true });
    if (!a.enabled) return { skipped: "autonomous paused" };
    if (!(await withinDailyBudget())) return { skipped: "daily budget" };
    const light = await generateRootTheories({ dark: false, count: 2 });
    // Re-check the ceiling between batches so one tick can't blow through it.
    const dark = (await withinDailyBudget())
      ? await generateRootTheories({ dark: true, count: 2 })
      : { created: [], cost: 0, offline: false };
    // Green the newborn roots against existing reality immediately.
    for (const t of [...light.created, ...dark.created]) {
      try {
        await matchNode(t.id);
      } catch {
        /* greening best-effort */
      }
    }
    return {
      theories: light.created.length,
      darkTheories: dark.created.length,
      cost: Number((light.cost + dark.cost).toFixed(3)),
    };
  });

  // Alerts: derive operator alerts from provenance events (free, no LLM —
  // ungated so manual-action events still alert while paused/off-hours).
  const alertsEvery = minutes("ALERTS_EVERY_MIN", 10);
  const alertsTick = guarded("alerts", () => runAlerts(), "none");

  // LOOM Phase 0: wire + article ingestion with dual timestamps. Entirely free
  // (HTTP + hashing, no LLM/embeddings) — ungated so the sensor never sleeps.
  const loomEvery = minutes("LOOM_INGEST_EVERY_MIN", 15);
  const loomTick = guarded(
    "loom",
    async () => {
      const r = await ingestLoom();
      const g = await pullGdelt();
      return { wires: r.wires, articles: r.articles, gdelt: g.enabled ? g.pulled : "off", errors: r.errors.length };
    },
    "none"
  );

  // LOOM Phase 1 — hourly clustering + lifecycle (spec M2 cadence). Ungated at
  // the tick level because the paid parts inside are already self-gated:
  // embeddings check embeddingsLive() (pause + key), the labeler goes through
  // callJSON (pause + daily budget), and everything else is pure SQL. This
  // keeps narratives forming even with the autonomous toggle off.
  const loomClusterEvery = minutes("LOOM_CLUSTER_EVERY_MIN", 60);
  const loomClusterTick = guarded(
    "loom-cluster",
    async () => {
      const p = await runLoomPass();
      if (p.skipped) return { skipped: p.skipped };
      return {
        embedded: p.embedded,
        assigned: p.assigned,
        seeded: p.seeded,
        promoted: p.promoted,
        labeled: p.labeled,
        transitions: p.transitions ?? 0,
        cost: p.cost,
      };
    },
    "none"
  );

  // LOOM Phases 2-3 — the free market pass (prices, detectors, regimes, event
  // studies, placebo, flags, forecast resolution). No LLM, no embeddings —
  // ungated like ingest.
  const loomMarketEvery = minutes("LOOM_MARKET_EVERY_MIN", 360);
  const loomMarketTick = guarded(
    "loom-market",
    async () => {
      const m = await runLoomMarketPass();
      if (m.skipped) return { skipped: m.skipped };
      return {
        prices: m.prices,
        positioning: m.positioningRows,
        insider: m.insiderScored,
        regimes: m.regimeDays,
        events: m.eventStudies,
        placebo: m.placeboRegimes,
        flags: m.flags,
        resolved: m.forecastsResolved,
        errors: m.errors.length,
      };
    },
    "none"
  );

  // Calibration refit: relearn the score->probability map per segment from
  // resolved history and refresh every live node's calibrated probability.
  // Free (SQL + arithmetic), so ungated — an honest claim should not depend on
  // the autonomous toggle.
  const calibrationEvery = minutes("CALIBRATION_EVERY_MIN", 720);
  const calibrationTick = guarded(
    "calibration",
    async () => {
      // Gated "none" so the maps stay honest while paused, but the node
      // backfill is skipped then: pause must genuinely freeze the tree, and
      // this is the only free tick that mass-mutates `nodes`.
      const paused = await isPaused();
      const r = await fitCalibrationMaps({ backfill: !paused });
      return {
        paused,
        maps: r.maps
          .map((m) => `${m.segment}:a=${m.a.toFixed(2)},b=${m.b.toFixed(2)},n=${m.n}${m.inherited ? "(inherited)" : ""}`)
          .join(" "),
        nodesBackfilled: r.backfilled ? r.nodesBackfilled : "skipped (paused)",
      };
    },
    "none"
  );

  // Resolution verification: source-verified judge sweeps due theories and
  // audits recent resolutions (twice daily, budget-gated).
  //
  // NOT gated on the `autonomous` toggle, deliberately. Verification is how the
  // system GRADES ITSELF, not how it explores — the same argument the
  // calibration refit already makes ("an honest claim should not depend on the
  // autonomous toggle"), and `autonomous` otherwise gates only the paths that
  // CREATE nodes and spend on generation (cycle, genesis, roam).
  //
  // It used to be gated, and the consequences were measured on 2026-09-23:
  // `autonomous` went false on 2026-09-20 and, because this verifier produces
  // 97.8% of all resolutions (311 of 318), resolutions collapsed from ~13/day
  // to 2 in four days. The tree's calibration scoreboard then cannot reach
  // MIN_STATUS_N, so its `basis` never leaves "raw", and the 90-day window
  // silently empties it as existing resolutions age out. `market` is the only
  // other resolver and it is structurally narrow — capped at 35 days past
  // horizon and limited to instrument-linked nodes — so it cannot substitute.
  //
  // Two things this comment previously claimed, removed because they are false:
  // the LOOM heads are NOT affected (loomScoreboard reads loom_resolutions,
  // written by resolveLoomForecasts inside the loom-market tick, which is
  // gates:"none" and ran throughout the outage — the heads are advisory for a
  // modelling reason); and market's higher Brier is NOT evidence it is a worse
  // judge, because the two cohorts differ by ~800 days of mean lateness by
  // construction, on n=7.
  //
  // PAUSE MUST KEEP GATING THIS TICK — do not "finish the job" by setting
  // gates:"none" to match the calibration tick. Unlike calibration, verify has
  // no measurement-only half: verify.ts stamps lastVerifiedAt BEFORE judging,
  // so a paused tick would burn the 3-day backoff on up to 30 nodes while every
  // judge call returns the offline fallback.
  //
  // Cost ~$0.015/day (about 60 judge calls/day, measured from exploration_jobs
  // 2026-09-08..19). Note the tier is nominally "sonnet" but resolves to
  // OPENAI_FAST_MODEL (gpt-4o-mini) on the OpenAI leg, so while the Anthropic
  // key is failing this judge — the source of ~98% of all ground truth — is the
  // cheapest model in the stack. That is a separate defect, tracked; it must be
  // fixed before a `basis` flip to "calibrated" is allowed to satisfy R8.
  const verifyEvery = minutes("VERIFY_EVERY_MIN", 720);
  const verifyTick = guarded("verify", async () => {
    // A verify-specific off switch. Removing the `autonomous` gate took away the
    // only way to stop this without halting the whole engine, and adjudication
    // is TERMINAL (scoring.ts refuses to overwrite a resolution), so a
    // misresolving judge must be stoppable on its own. Defaults to on.
    const v = await getSetting<{ enabled: boolean }>("verify", { enabled: true });
    if (!v.enabled) return { skipped: "verify disabled" };
    // The sweep reports skippedNoCorpus: unresolved past-horizon nodes whose
    // horizon predates the evidence corpus and therefore cannot be graded from
    // it at all. That number belongs in the log, not buried in a return value.
    if (!(await withinDailyBudget())) return { skipped: "daily budget" };
    return verifyResolutions({ limit: 20 });
  });

  const timers: NodeJS.Timeout[] = [
    setInterval(ingestTick, ingestEvery * MIN),
    setInterval(rematchTick, rematchEvery * MIN),
    setInterval(cycleTick, cycleEvery * MIN),
    setInterval(gardenTick, gardenEvery * MIN),
    setInterval(wvTick, worldviewEvery * MIN),
    setInterval(marketTick, marketEvery * MIN),
    setInterval(genesisTick, genesisEvery * MIN),
    setInterval(alertsTick, alertsEvery * MIN),
    setInterval(verifyTick, verifyEvery * MIN),
    setInterval(loomTick, loomEvery * MIN),
    setInterval(loomClusterTick, loomClusterEvery * MIN),
    setInterval(loomMarketTick, loomMarketEvery * MIN),
    setInterval(calibrationTick, calibrationEvery * MIN),
    setInterval(backfillTick, backfillEvery * MIN),
  ];

  // --- continuous roam: branch back-to-back while enabled --------------------
  // Self-rescheduling loop (not a fixed interval) so EREBUS keeps roaming as
  // fast as the budget allows when settings.roam_continuous.on is set. Fully
  // governed: pause stops it, the autonomous toggle gates it, the daily budget
  // caps it (then it backs off until the UTC day rolls), and every new branch
  // is greened against existing signals.
  let stopped = false;
  let roamTimer: NodeJS.Timeout | null = null;
  const scheduleRoam = (ms: number) => {
    if (!stopped) roamTimer = setTimeout(roamLoop, ms);
  };
  const roamLoop = async () => {
    try {
      if (await isPaused()) return scheduleRoam(15_000);
      if (!(await withinOperatingHours())) return scheduleRoam(60_000); // sleep till the window reopens
      const cont = await getSetting<{ on: boolean }>("roam_continuous", { on: false });
      if (!cont.on) return scheduleRoam(8_000);
      const a = await getSetting<{ enabled: boolean }>("autonomous", { enabled: true });
      if (!a.enabled) return scheduleRoam(8_000);
      if (!(await withinDailyBudget())) return scheduleRoam(120_000); // budget hit — back off
      const r = await roamOnce();
      for (const id of r.childIds) {
        try {
          await matchNode(id);
        } catch {
          /* greening best-effort */
        }
      }
      console.log(`[scheduler] roam ${r.status}${r.nodeId ? ` ${r.nodeId}` : ""} -> ${r.expanded} children`);
      // Fast cadence ONLY when children were actually produced. An "expanded"
      // result with 0 children (parse failure, outage) must back off — the old
      // check let roam spin at 2s through a total LLM outage (deep review).
      scheduleRoam(r.status === "expanded" && r.expanded > 0 ? 2_000 : 12_000);
    } catch (e) {
      console.warn("[scheduler] continuous roam error:", (e as Error).message);
      scheduleRoam(12_000);
    }
  };

  // Stagger an initial ingest ~20s after start so the first cycle has signals.
  const kickoff = setTimeout(() => {
    void ingestTick();
  }, 20_000);
  const marketKickoff = setTimeout(() => void marketTick(), 45_000);
  const loomKickoff = setTimeout(() => void loomTick(), 30_000); // free — safe on every boot
  const loomClusterKickoff = setTimeout(() => void loomClusterTick(), 90_000); // after the first ingest lands
  const loomMarketKickoff = setTimeout(() => void loomMarketTick(), 150_000); // after entities exist
  const calibrationKickoff = setTimeout(() => void calibrationTick(), 60_000); // free; get an honest map early
  // Verify had NO boot kickoff, only a 720-minute interval — so decoupling it
  // from the `autonomous` toggle would have been a no-op for up to 12h, and
  // could be starved indefinitely by redeploys. After a four-day outage the
  // operator has to be able to tell "fixed" from "still broken" immediately.
  const verifyKickoff = setTimeout(() => void verifyTick(), 120_000);
  const backfillKickoff = setTimeout(() => void backfillTick(), 90_000); // no-op unless a backfill is pending
  scheduleRoam(25_000);

  const stop = () => {
    stopped = true;
    for (const t of timers) clearInterval(t);
    clearTimeout(kickoff);
    clearTimeout(marketKickoff);
    clearTimeout(loomKickoff);
    clearTimeout(loomClusterKickoff);
    clearTimeout(loomMarketKickoff);
    clearTimeout(calibrationKickoff);
    clearTimeout(verifyKickoff);
    clearTimeout(backfillKickoff);
    if (roamTimer) clearTimeout(roamTimer);
    console.log("[scheduler] stopped");
  };

  return { stop, timers };
}

// --- standalone-run guard: `tsx src/scheduler.ts` runs the heartbeat forever ---
const isMain = (() => {
  try {
    return (
      import.meta.url === `file://${process.argv[1]}` ||
      process.argv[1]?.endsWith("scheduler.ts") === true
    );
  } catch {
    return false;
  }
})();

if (isMain) {
  const handle = startScheduler();
  const shutdown = () => {
    handle.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // Keep the process alive (the intervals already do, but be explicit).
  setInterval(() => {}, 1 << 30);
}
