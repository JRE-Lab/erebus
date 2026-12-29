import { pool } from "./client.js";

export function toVector(v: number[]): string {
  return `[${v.join(",")}]`;
}

export interface Neighbor {
  id: string;
  distance: number;
}

function intEnv(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isInteger(v) && v > 0 ? v : fallback;
}

// ivfflat probes per table. NOTHING set this before, so it ran at pgvector's
// default of 1: each lookup searched one of the index's 100 clusters. Measured
// against exact search on production, 2026-10-03, through this function:
//
//   signal -> nodes   (2,731 rows)   12.8% recall  ->  100%   at ~22ms
//   node   -> signals (78,800 rows)   6.0% recall  ->  86.7%  at ~157ms
//
// The matcher (ingest/match.ts) takes the top 8 nodes for every ingested signal
// and asks an LLM judge about each, so at 12.8% it was judging mostly the wrong
// nodes — thousands of judgments a weekday spent on near-misses while the nodes
// a signal actually bears on went unjudged.
//
// nodes at 100 = every cluster = exact search. That is deliberate: for a table
// this small an exact scan costs ~24ms and the index adds nothing but misses.
// Revisit when nodes passes ~20k rows (rebuild with lists ~ rows/1000, or HNSW).
// signals at 40 is the knee of the measured curve (20 -> 65.5%, 40 -> 90%,
// 60 -> 95%); past ~60 the planner switches to an exact parallel scan anyway.
//
// Beware when re-measuring: the planner flips between the index and an exact
// scan as probes changes, so an uncontrolled recall-vs-probes curve is
// non-monotonic and its high points are exact scans, not the index working.
// Measure with enable_seqscan off to see the index's own curve.
const PROBES: Record<"nodes" | "signals", number> = {
  nodes: intEnv("ANN_PROBES_NODES", 100),
  signals: intEnv("ANN_PROBES_SIGNALS", 40),
};

// Cosine-distance nearest neighbours over nodes or signals.
//
// SET LOCAL inside a transaction on a checked-out client, so the setting cannot
// leak onto the next query that reuses the pooled connection. Verified on a
// brand-new backend that had never loaded pgvector: the setting is accepted
// before the library loads, the value reverts to the default after COMMIT, and
// a failed lookup rolls back and leaves the connection usable.
export async function nearest(
  table: "nodes" | "signals",
  embedding: number[],
  limit = 10
): Promise<Neighbor[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL ivfflat.probes = ${PROBES[table]}`);
    const res = await client.query(
      `SELECT id::text AS id, embedding <=> $1::vector AS distance
         FROM ${table}
        WHERE embedding IS NOT NULL
        ORDER BY embedding <=> $1::vector
        LIMIT $2`,
      [toVector(embedding), limit]
    );
    await client.query("COMMIT");
    return res.rows as Neighbor[];
  } catch (e) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* the connection is being released either way */
    }
    throw e;
  } finally {
    client.release();
  }
}
