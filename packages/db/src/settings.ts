// Key/value app settings (autonomous toggle, etc.).
import { eq } from "drizzle-orm";
import { db } from "./client.js";
import { settings } from "./schema.js";

export async function getSetting<T = unknown>(key: string, fallback: T): Promise<T> {
  const [row] = await db.select().from(settings).where(eq(settings.key, key)).limit(1);
  return row ? (row.value as T) : fallback;
}

export async function setSetting(key: string, value: unknown): Promise<void> {
  await db
    .insert(settings)
    .values({ key, value: value as object, updatedAt: new Date() })
    .onConflictDoUpdate({ target: settings.key, set: { value: value as object, updatedAt: new Date() } });
}

// Global pause kill-switch. Cached ~4s so the hot path (every LLM call / embed)
// doesn't hit the DB each time; pause/resume propagates within a few seconds to
// both the web and worker processes.
let _pauseCache = { on: false, t: 0 };
export async function isPaused(): Promise<boolean> {
  const now = Date.now();
  if (now - _pauseCache.t < 4000) return _pauseCache.on;
  try {
    const s = await getSetting<{ on: boolean }>("paused", { on: false });
    _pauseCache = { on: Boolean(s.on), t: now };
  } catch {
    /* keep last known value on error */
  }
  return _pauseCache.on;
}

export async function setPaused(on: boolean): Promise<void> {
  await setSetting("paused", { on });
  _pauseCache = { on, t: Date.now() };
}

// LLM match-judging switch, separate from the global pause and from `autonomous`.
//
// `autonomous` stops NEW nodes being minted; it does not stop the ingest matcher
// judging every incoming signal against EXISTING nodes. Measured 2026-10-03:
// 3,000-4,400 judgments a weekday, ~2,000 of them confirm/refute verdicts that
// move node probabilities — all on the fallback model while the Anthropic key is
// out. The operator wants no calibration history built on that model, so this
// pauses the judging alone: ingest keeps collecting and embedding signals (the
// evidence corpus keeps growing, which is what makes future nodes gradeable) and
// paused pairs are not lost — judgePair writes no row, so each (signal, node)
// pair stays open to be judged once matching resumes.
//
// `pausedSince` marks the start of the backlog a resume must rematch: the
// routine rematch tick only sweeps the most recent signals.
export interface MatchingSetting {
  enabled: boolean;
  /** Set while paused: when the pause began. */
  pausedSince?: string;
  /**
   * Set on resume, from pausedSince: the start of the backlog the worker's
   * backfill tick must rematch. The routine rematch tick only sweeps the
   * newest 60 signals, so without this every signal ingested during a pause
   * would be stored but never judged. Cleared by the tick when drained.
   */
  backfillFrom?: string;
  /** Advances as the backfill drains, so it survives restarts and budget stops. */
  backfillCursor?: string;
}

let _matchCache = { on: true, t: 0 };
export async function isMatchingEnabled(): Promise<boolean> {
  const now = Date.now();
  if (now - _matchCache.t < 10_000) return _matchCache.on;
  try {
    const s = await getSetting<MatchingSetting>("matching", { enabled: true });
    _matchCache = { on: s.enabled !== false, t: now };
  } catch {
    /* keep last known value on error */
  }
  return _matchCache.on;
}

export async function setMatchingEnabled(enabled: boolean): Promise<MatchingSetting> {
  const prev = await getSetting<MatchingSetting>("matching", { enabled: true });
  let value: MatchingSetting;
  if (!enabled) {
    // Keep the ORIGINAL pause start if paused twice. A pause during an
    // unfinished backfill keeps that backfill's bookkeeping so it resumes where
    // it stopped rather than restarting from the earlier of the two gaps.
    value = {
      enabled: false,
      pausedSince: prev.enabled === false && prev.pausedSince ? prev.pausedSince : new Date().toISOString(),
      ...(prev.backfillFrom ? { backfillFrom: prev.backfillFrom, backfillCursor: prev.backfillCursor } : {}),
    };
  } else {
    // Resume: the pause window becomes the backlog to drain. If a previous
    // backfill is still unfinished, keep its earlier start — the pause that
    // interrupted it is inside its range anyway.
    const from = prev.backfillFrom ?? prev.pausedSince;
    value = from ? { enabled: true, backfillFrom: from, backfillCursor: prev.backfillCursor } : { enabled: true };
  }
  await setSetting("matching", value);
  _matchCache = { on: enabled, t: Date.now() };
  return value;
}
