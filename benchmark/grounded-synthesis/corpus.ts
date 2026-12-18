/**
 * Load consolidation inputs from a local SQLite snapshot (see
 * scripts/snapshot-benchmark-db.sh). The snapshot may hold personal memory, so
 * it is read-only here and nothing it contains is written outside the
 * git-ignored output directory.
 */

import Database from "better-sqlite3";
import type { Entry } from "../../src/types.js";

const ALLOWED_CLASSIFICATIONS = new Set(["public", "internal"]);

export interface CorpusCase {
  namespace: string;
  status: { content: string; tags: string[] } | null;
  previousSynthesis: string | null;
  logs: Entry[];
}

interface Row {
  id: string;
  namespace: string;
  key: string | null;
  entry_type: "state" | "log";
  content: string;
  tags: string;
  created_at: string;
  updated_at: string;
  classification?: string;
}

function parseTags(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

export interface LoadOptions {
  maxLogs: number;
  minLogs: number;
  limit: number;
  namespaces?: string[];
}

export function loadCorpus(dbPath: string, opts: LoadOptions): CorpusCase[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const columns = new Set((db.prepare("SELECT name FROM pragma_table_info('entries')").all() as { name: string }[]).map((c) => c.name));
    const current = columns.has("is_current") ? "AND is_current = 1" : "";
    const classificationOk = (row: Row) =>
      !columns.has("classification") || ALLOWED_CLASSIFICATIONS.has(row.classification ?? "internal");

    const namespaces = opts.namespaces ?? (db.prepare(
      `SELECT DISTINCT namespace FROM entries WHERE entry_type = 'state' AND key = 'synthesis' ${current} ORDER BY namespace`,
    ).all() as { namespace: string }[]).map((r) => r.namespace);

    const stateStmt = db.prepare(
      `SELECT * FROM entries WHERE namespace = ? AND entry_type = 'state' AND key = ? ${current} ORDER BY updated_at DESC LIMIT 1`,
    );
    const logStmt = db.prepare(
      "SELECT * FROM entries WHERE namespace = ? AND entry_type = 'log' ORDER BY created_at DESC, id DESC LIMIT ?",
    );

    const cases: CorpusCase[] = [];
    for (const namespace of namespaces) {
      const status = stateStmt.get(namespace, "status") as Row | undefined;
      const synthesis = stateStmt.get(namespace, "synthesis") as Row | undefined;
      if (status && !classificationOk(status)) continue;
      const logs = (logStmt.all(namespace, opts.maxLogs * 2) as Row[])
        .filter(classificationOk)
        .slice(0, opts.maxLogs)
        .reverse();
      if (logs.length < opts.minLogs) continue;
      cases.push({
        namespace,
        status: status ? { content: status.content, tags: parseTags(status.tags) } : null,
        previousSynthesis: synthesis && classificationOk(synthesis) ? synthesis.content : null,
        logs: logs.map((row) => ({ ...row, key: null }) as unknown as Entry),
      });
      if (cases.length >= opts.limit) break;
    }
    return cases;
  } finally {
    db.close();
  }
}
