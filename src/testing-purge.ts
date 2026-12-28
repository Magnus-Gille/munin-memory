/**
 * Cleanup after user testing (MUNIN-279).
 *
 * Removes state entries and logs below `testing/`, and nothing else. It is only
 * reachable from the admin CLI on the host, so stored text can never lead an
 * agent to it, and logs stay append-only everywhere else.
 */

import type Database from "better-sqlite3";
import { executeDelete, previewDelete } from "./db.js";

export const TESTING_ROOT = "testing";

export interface TestingNamespace {
  namespace: string;
  state_entries: number;
  logs: number;
}

export interface TestingPurgeResult {
  deleted: boolean;
  namespaces: TestingNamespace[];
  /** Namespaces left untouched because entries elsewhere refer to theirs. */
  skipped: Array<{ namespace: string; reason: string }>;
}

function listTestingNamespaces(db: Database.Database, target: string): string[] {
  // substr, not LIKE: `_` is legal in a namespace and is a LIKE wildcard.
  return db.prepare(
    `SELECT DISTINCT namespace FROM entries
      WHERE namespace = @target OR substr(namespace, 1, length(@target) + 1) = @target || '/'
      ORDER BY namespace`,
  ).pluck().all({ target }) as string[];
}

/** Without `confirm`, only reports what would be deleted. */
export function purgeTestingNamespaces(
  db: Database.Database,
  target = TESTING_ROOT,
  confirm = false,
): TestingPurgeResult {
  if (target !== TESTING_ROOT && !target.startsWith(`${TESTING_ROOT}/`)) {
    throw new Error(`Only namespaces below "${TESTING_ROOT}/" can be purged, not "${target}".`);
  }
  const subtree = target.replace(/\/+$/, "");
  const result: TestingPurgeResult = { deleted: confirm, namespaces: [], skipped: [] };
  // One transaction per namespace keeps the write lock short on a live server.
  for (const namespace of listTestingNamespaces(db, subtree)) {
    try {
      const preview = previewDelete(db, namespace, undefined, "owner", true);
      if (confirm) executeDelete(db, namespace, undefined, "owner", true, preview.fingerprint);
      result.namespaces.push({ namespace, state_entries: preview.stateCount, logs: preview.logCount });
    } catch (err) {
      result.skipped.push({ namespace, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}
