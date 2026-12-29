-- resolution_test is READ BY EVERY nodes SELECT: Drizzle enumerates schema
-- columns in db.select().from(nodes), so new code against an un-migrated table
-- fails every nodes read (listNodes, /api/tree, the verify sweep, expandForward,
-- genesis), not just inserts. Migrate BEFORE starting the new images.
ALTER TABLE "nodes" ADD COLUMN "resolution_test" text;