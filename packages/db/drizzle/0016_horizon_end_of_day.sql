-- A horizon is a DATE ("TRUE if X is reported on or before 2026-09-30") stored
-- as timestamptz. Every creation path parsed a date-only string, so all 2,752
-- horizons sat at 00:00:00 UTC, and every comparison against now() treated a
-- forecast as expired from the START of its deadline day: frozen by applyMatch,
-- counted due, dropped by the selectors and handed to the verifier a day early,
-- with evidence published on the deadline day itself outside the verifier's
-- in-window set. The deadline is the END of that day. Move every midnight
-- horizon to the last instant of the same UTC day; a horizon that carries a
-- time of day is left as given. Idempotent (moved rows are not at midnight).
-- Measured 2026-10-14 before running: 2,752 rows at midnight UTC, none with a
-- horizon on today or yesterday, so no node changes status when this lands.
-- New horizons are normalised the same way in packages/db/src/horizon.ts.
UPDATE "nodes"
   SET "horizon" = "horizon" + interval '1 day' - interval '1 millisecond'
 WHERE "horizon" IS NOT NULL
   AND "horizon" = (date_trunc('day', "horizon" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');
