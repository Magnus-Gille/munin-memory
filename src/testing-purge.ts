/**
 * Cleanup after user testing (MUNIN-279).
 *
 * Removes state entries and logs below `testing/`, and nothing else. It is only
 * reachable from the admin CLI on the host, so stored text can never lead an
 * agent to it, and logs stay append-only everywhere else.
 */

import type Database from "better-sqlite3";
import { DeletePreviewPartialLineageError, DeletePreviewStaleError, executeDelete, previewDelete, vecLoaded } from "./db.js";

export const TESTING_ROOT = "testing";

export interface TestingNamespace {
  namespace: string;
  state_entries: number;
  logs: number;
}

export interface TestingPurgeResult {
  deleted: boolean;
  namespaces: TestingNamespace[];
  /** Namespaces left untouched: entries elsewhere refer to theirs, or they changed meanwhile. */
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

/** Deletes one namespace with the derived rows that a normal delete leaves behind. */
function deleteNamespace(db: Database.Database, namespace: string, fingerprint: string): void {
  // Immediate: the delete reads first, and a live server's write in between would
  // otherwise fail the lock upgrade at once instead of waiting for it.
  db.transaction(() => {
    executeDelete(db, namespace, undefined, "owner", true, fingerprint);
    db.prepare("DELETE FROM cross_references WHERE source_namespace = @namespace OR target_namespace = @namespace").run({ namespace });
    db.prepare("DELETE FROM consolidation_metadata WHERE namespace = ?").run(namespace);
  }).immediate();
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
  // Without the extension the delete would leave the vectors behind.
  if (confirm && !vecLoaded() && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'entries_vec'").get()) {
    throw new Error("sqlite-vec is not loaded, so stored vectors cannot be removed. Nothing was deleted.");
  }
  const subtree = target.replace(/\/+$/, "");
  const result: TestingPurgeResult = { deleted: confirm, namespaces: [], skipped: [] };
  // One transaction per namespace keeps the write lock short on a live server.
  for (const namespace of listTestingNamespaces(db, subtree)) {
    try {
      const preview = previewDelete(db, namespace, undefined, "owner", true);
      if (confirm) deleteNamespace(db, namespace, preview.fingerprint);
      result.namespaces.push({ namespace, state_entries: preview.stateCount, logs: preview.logCount });
    } catch (err) {
      if (!(err instanceof DeletePreviewPartialLineageError || err instanceof DeletePreviewStaleError)) throw err;
      result.skipped.push({ namespace, reason: err.message });
    }
  }
  return result;
}
