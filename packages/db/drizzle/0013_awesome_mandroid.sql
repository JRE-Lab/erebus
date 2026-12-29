CREATE TABLE "calibration_maps" (
	"segment" text PRIMARY KEY NOT NULL,
	"a" real DEFAULT 1 NOT NULL,
	"b" real DEFAULT 0 NOT NULL,
	"n" integer DEFAULT 0 NOT NULL,
	"inherited" boolean DEFAULT false NOT NULL,
	"fitted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "resolved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "calibrated_probability" real;--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "brier_calibrated" real;--> statement-breakpoint
-- Backfill the new resolution clock. `nodes` never had one, so the 90-day
-- scoreboard window would otherwise exclude all 318 existing resolutions and
-- the tree's R6 would read empty until new ones arrived. Resolved nodes are
-- terminal (see isTerminal in packages/core/src/greening.ts), so updated_at is
-- effectively the resolution time for them.
UPDATE "nodes" SET "resolved_at" = "updated_at" WHERE "resolved" IS NOT NULL AND "resolved_at" IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nodes_resolved_at_idx" ON "nodes" ("resolved_at");
