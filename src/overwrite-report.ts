import type Database from "better-sqlite3";
import { nowUTC } from "./db.js";

/**
 * How often callers replace a state entry that someone else wrote, without
 * compare-and-swap (MUNIN-471). Content-blind: it reads audit metadata only, and
 * reports counts per namespace root, never keys, principals or sessions.
 */
export interface OverwriteReportRow {
  /** First namespace segment, e.g. `projects`. */
  namespace_root: string;
  /** Whether the entries are `status` keys (the shared, tracked part). */
  status_key: boolean;
  /** Updates, patches and corrections with recorded write preconditions. */
  updates: number;
  /** Of those, sent without `expected_updated_at`. */
  without_cas: number;
  /** Of `without_cas`: the replaced version came from another principal. */
  replaced_other_principal: number;
  /** Of `without_cas`: same principal, but another client or session. */
  replaced_other_session: number;
  /** Of `without_cas`: one of the two writes names no session (an older write,
   *  or an HTTP client that sends no session header), so they cannot be told apart. */
  previous_writer_unknown: number;
  /** Median age, in seconds, of versions replaced from another writer without CAS. */
  median_replaced_age_seconds: number | null;
}

export interface OverwriteReport {
  since: string;
  until: string;
  rows: OverwriteReportRow[];
}

interface MutationRow {
  timestamp: string;
  agent_id: string;
  namespace: string;
  key: string;
  action: string;
  used_cas: number | null;
  client_id: string | null;
  session_id: string | null;
  prev_timestamp: string | null;
  prev_used_cas: number | null;
  prev_agent_id: string | null;
  prev_client_id: string | null;
  prev_session_id: string | null;
}

type PreviousWriter = "same" | "other_principal" | "other_session" | "unknown";

function previousWriter(row: MutationRow): PreviousWriter {
  if (row.prev_agent_id === null) return "unknown";
  if (row.prev_agent_id !== row.agent_id) return "other_principal";
  // Not a recorded tool call: written before migration v35, or by the server itself.
  if (row.prev_used_cas === null) return "unknown";
  // Only stdio has no client ID, so a missing one still differs from an HTTP client.
  if (row.client_id !== row.prev_client_id) return "other_session";
  // An HTTP client that sends no session header.
  if (row.session_id === null || row.prev_session_id === null) return "unknown";
  return row.prev_session_id === row.session_id ? "same" : "other_session";
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return Math.round(sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2);
}

export function buildOverwriteReport(db: Database.Database, days: number, now: string = nowUTC()): OverwriteReport {
  const since = new Date(Date.parse(now) - days * 24 * 60 * 60 * 1000).toISOString();
  // The window function runs over all recorded mutations, so the first update in
  // the period still sees a predecessor from before it. A delete is included as a
  // predecessor boundary: the write after it replaces nothing.
  const mutations = db.prepare(
    `SELECT * FROM (
       SELECT timestamp, agent_id, namespace, key, action, used_cas, client_id, session_id,
              LAG(timestamp) OVER entry AS prev_timestamp,
              LAG(agent_id) OVER entry AS prev_agent_id,
              LAG(used_cas) OVER entry AS prev_used_cas,
              LAG(client_id) OVER entry AS prev_client_id,
              LAG(session_id) OVER entry AS prev_session_id
         FROM audit_log
        WHERE key IS NOT NULL AND action IN ('write', 'update', 'patch', 'supersede', 'delete')
       WINDOW entry AS (PARTITION BY namespace, key ORDER BY id)
     )
     WHERE action IN ('update', 'patch', 'supersede') AND used_cas IS NOT NULL
       AND timestamp >= ? AND timestamp <= ?`,
  ).all(since, now) as MutationRow[];

  const groups = new Map<string, { row: OverwriteReportRow; ages: number[] }>();
  for (const mutation of mutations) {
    const root = mutation.namespace.split("/")[0];
    const statusKey = mutation.key === "status";
    const id = `${root}\0${statusKey}`;
    let group = groups.get(id);
    if (!group) {
      group = {
        row: {
          namespace_root: root, status_key: statusKey, updates: 0, without_cas: 0, replaced_other_principal: 0,
          replaced_other_session: 0, previous_writer_unknown: 0, median_replaced_age_seconds: null,
        },
        ages: [],
      };
      groups.set(id, group);
    }
    group.row.updates++;
    if (mutation.used_cas === 1) continue;
    group.row.without_cas++;
    const writer = previousWriter(mutation);
    if (writer === "unknown") group.row.previous_writer_unknown++;
    if (writer !== "other_principal" && writer !== "other_session") continue;
    if (writer === "other_principal") group.row.replaced_other_principal++;
    else group.row.replaced_other_session++;
    group.ages.push((Date.parse(mutation.timestamp) - Date.parse(mutation.prev_timestamp!)) / 1000);
  }

  const rows = [...groups.values()]
    .map(({ row, ages }) => ({ ...row, median_replaced_age_seconds: median(ages) }))
    .sort((a, b) => b.updates - a.updates || a.namespace_root.localeCompare(b.namespace_root));
  return { since, until: now, rows };
}
