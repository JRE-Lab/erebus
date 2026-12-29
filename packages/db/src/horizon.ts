// A horizon is a DATE ("TRUE if X is reported on or before 2026-09-30") stored
// as timestamptz. A date-only string parses to 00:00:00 UTC, which made every
// comparison against now() treat a forecast as expired from the START of its
// deadline day — frozen by applyMatch, counted due, dropped by the selectors
// and handed to the verifier a day early, with evidence published on the
// deadline day itself outside the verifier's in-window set. The deadline is
// the END of that day.
//
// Migration 0016 moved the stored horizons; this keeps new ones consistent.
// Only a value exactly at midnight UTC is moved (that is what a date-only
// string produces); a horizon that carries a time of day is respected as
// given. Every reader (isFrozen, the verifier, the selectors, the calibration
// backfill, resolveDueNodes, resolveByMarket) compares against the stored
// instant, so none of them needs to know.
export function horizonEndOfDay(d: Date): Date {
  const t = d.getTime();
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return t === midnight ? new Date(midnight + 86_400_000 - 1) : d;
}

/** The end of the UTC day that is `days` from now — the default-horizon shape. */
export function horizonDaysFromNow(days: number): Date {
  const d = new Date(Date.now() + days * 86_400_000);
  return horizonEndOfDay(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())));
}
