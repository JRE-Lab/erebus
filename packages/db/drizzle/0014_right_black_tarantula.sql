CREATE TABLE "resolution_audits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"node_id" text NOT NULL,
	"stored_outcome" boolean NOT NULL,
	"stored_regime" text,
	"verdict" text NOT NULL,
	"occurred_by_horizon" boolean,
	"confidence" real NOT NULL,
	"agrees" boolean,
	"agrees_raw" boolean,
	"run_id" uuid,
	"condition" text,
	"evidence_hash" text,
	"rationale" text,
	"model" text,
	"prompt_version" text,
	"audited_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "calibration_maps" ADD COLUMN "regime" text DEFAULT 'mixed' NOT NULL;--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "label_regime" text;--> statement-breakpoint
ALTER TABLE "resolution_audits" ADD CONSTRAINT "resolution_audits_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "resolution_audits_node_idx" ON "resolution_audits" USING btree ("node_id");--> statement-breakpoint
CREATE INDEX "resolution_audits_run_idx" ON "resolution_audits" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "resolution_audits_audited_idx" ON "resolution_audits" USING btree ("audited_at");--> statement-breakpoint
-- Tag the labelling regime of every EXISTING resolution.
--
-- Until 2026-09-24 the resolution judge was shown its evidence with NO
-- publication dates, so it answered "did this ever happen" while Brier scores
-- "did it happen by the horizon". Date-blind verifier true-rate: 145/311 = 46.6%.
--
-- THE CUTOFF IS A TIMESTAMP, NOT A DATE, and the ten minutes matter. Evidence
-- dates landed at 01:24:27 UTC (commit d9a768d) and the timing gate at 01:34:48
-- UTC (0765f1e). A sweep ran in between and wrote 8 rows at 01:28:32-01:28:58
-- that had dates but no gate. One of them is the resolution documented as wrong
-- in verify.ts and in 0765f1e's message (2023-12-31 horizon, resolved TRUE at
-- 0.9 confidence citing Aug/Sep 2026 articles) -- and it is the ONLY TRUE among
-- every post-fix verifier label. Lumping those 8 in with either neighbour would
-- corrupt whichever set they joined, so they get their own value and are
-- excluded from the clean set in calibration.ts.
--
-- Verified against production before writing: verifier resolutions run
-- 2026-09-19 16:51 and earlier, then 2026-09-24 01:28 onward, with zero rows in
-- the four-day gap when the verifier was switched off. 0013 (which backfilled
-- resolved_at from updated_at) deployed 2026-09-23 23:27:37 UTC, so no
-- pre-existing row can fall on the wrong side of this.
UPDATE "nodes" SET "label_regime" = 'horizon-aware'
 WHERE "resolved" IS NOT NULL AND "label_regime" IS NULL
   AND "resolved_source" = 'verifier'
   AND "resolved_at" >= '2026-09-24 01:35:00+00';--> statement-breakpoint
UPDATE "nodes" SET "label_regime" = 'dated-ungated'
 WHERE "resolved" IS NOT NULL AND "label_regime" IS NULL
   AND "resolved_source" = 'verifier'
   AND "resolved_at" >= '2026-09-24 00:00:00+00';--> statement-breakpoint
UPDATE "nodes" SET "label_regime" = 'date-blind'
 WHERE "resolved" IS NOT NULL AND "label_regime" IS NULL
   AND "resolved_source" = 'verifier';--> statement-breakpoint
UPDATE "nodes" SET "label_regime" = "resolved_source"
 WHERE "resolved" IS NOT NULL AND "label_regime" IS NULL
   AND "resolved_source" IS NOT NULL;
