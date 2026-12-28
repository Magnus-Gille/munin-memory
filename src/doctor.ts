/**
 * Memory self-test (MUNIN-442).
 *
 * For every active principal, write a random phrase the way that principal
 * would, read it back, and find it again through lexical and semantic search.
 * The first step that does not work is reported by name.
 *
 * The whole probe runs in one transaction that is always rolled back, so it
 * leaves no entry, audit row, FTS row or vector behind and no other connection
 * can see it. The cost is a brief write lock per probed principal.
 *
 * Not covered: the client's own credential and transport, and whether a commit
 * survives on disk.
 */

import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import {
  canRead,
  canWrite,
  resolveAccessContext,
  resolveReadableNamespaceSelectors,
  type AccessContext,
} from "./access.js";
import {
  isSqliteBusyError,
  nowUTC,
  queryEntriesLexicalScored,
  queryEntriesSemanticScored,
  readState,
  storeEmbedding,
  vecLoaded,
  writeState,
} from "./db.js";
import {
  embeddingToBuffer,
  generateEmbedding,
  getActiveEmbeddingIdentity,
  getActiveEmbeddingModel,
  getSemanticMaxDistance,
  isSemanticEnabled,
} from "./embeddings.js";
import {
  checkWriteVisibility,
  enforceClassification,
  normalizeStoredClassification,
  resolveNamespaceClassificationFloor,
} from "./librarian.js";
import { redactSecrets } from "./security.js";

export type DoctorStep =
  | "access_rules"
  | "classification"
  | "write"
  | "read"
  | "lexical_search"
  | "semantic_index"
  | "semantic_search";

export interface DoctorFailure {
  principal_id: string;
  access: "oauth" | "token";
  namespace: string | null;
  step: DoctorStep;
  detail: string;
  hint: string;
}

export interface DoctorProbe {
  principal_id: string;
  access: "oauth" | "token";
  /** `read_only`: no writable namespace to probe. `skipped`: the database was busy. */
  outcome: "pass" | "fail" | "read_only" | "skipped";
  namespaces_tested: number;
  /** Writable rules whose namespaces are classified above what this access may read. */
  blocked_by_classification: string[];
}

export interface DoctorReport {
  status: "pass" | "fail" | "skipped";
  checked_at: string;
  semantic: "tested" | "unavailable";
  probes: DoctorProbe[];
  failures: DoctorFailure[];
}

export interface ProbeEmbedding {
  buffer: Buffer;
  model: string;
  identity: string;
}

interface ProbeTarget {
  principalId: string;
  access: "oauth" | "token";
  ctx: AccessContext;
}

/** Bounds the time one principal with many rules can hold the write lock. */
const MAX_NAMESPACES_PER_PRINCIPAL = 10;
const PROBE_BUSY_TIMEOUT_MS = 250;
const PROBE_AGENT_ID = "munin-doctor";
const SEARCH_LIMIT = 10;

const HINTS: Record<DoctorStep, string> = {
  access_rules: "The principal is active but its access rules cannot be used. Check its rules with `munin-admin principals show <id>`.",
  classification: "Every namespace this access may write to is classified above what it may read. Compare `munin-admin classification list-floors` with the principal's maximum classification and transport.",
  write: "Storing an entry failed. Check free disk space, file permissions and the server log.",
  read: "The entry was stored but cannot be read back. Check that the principal's rule grants `rw`, not only `write`.",
  lexical_search: "The entry is readable but full-text search does not find it. The FTS index is probably out of step with the entries table.",
  semantic_index: "Storing the embedding failed. Check that sqlite-vec is loaded and that the vector table matches the configured model.",
  semantic_search: "The embedding was stored but semantic search does not find the entry. Check the configured model and MUNIN_SEMANTIC_MAX_DISTANCE.",
};

class RollbackProbe extends Error {}

class StepFailure extends Error {
  constructor(readonly step: DoctorStep, detail: string) {
    super(detail);
  }
}

function listProbeTargets(db: Database.Database): ProbeTarget[] {
  const rows = db.prepare(
    `SELECT p.principal_id, p.token_hash IS NOT NULL AS has_token,
            (SELECT MIN(poc.oauth_client_id) FROM principal_oauth_clients poc
              WHERE poc.principal_id = p.principal_id AND poc.revoked_at IS NULL) AS oauth_client_id
       FROM principals p
      WHERE p.revoked_at IS NULL AND (p.expires_at IS NULL OR p.expires_at >= ?)
      ORDER BY p.principal_id`,
  ).all(nowUTC()) as Array<{ principal_id: string; has_token: number; oauth_client_id: string | null }>;

  // The owner's own token is the configured API key, whose transport comes from
  // MUNIN_BEARER_TRANSPORT_TYPE and not from the principal's row.
  const targets: ProbeTarget[] = [
    { principalId: "owner", access: "token", ctx: resolveAccessContext(db, "legacy-bearer") },
  ];
  for (const row of rows) {
    // OAuth and token access can resolve to different classification ceilings,
    // so a principal that has both is probed through both.
    if (row.oauth_client_id !== null) {
      targets.push({
        principalId: row.principal_id,
        access: "oauth",
        // The OAuth provider marks every access token as consumer, whatever the
        // principal's stored transport says, so the probe must do the same.
        ctx: resolveAccessContext(db, row.oauth_client_id, undefined, row.principal_id, "oauth", "consumer"),
      });
    }
    if (row.principal_id !== "owner" && (row.has_token === 1 || row.oauth_client_id === null)) {
      targets.push({
        principalId: row.principal_id,
        access: "token",
        ctx: resolveAccessContext(db, `principal:${row.principal_id}`),
      });
    }
  }
  return targets;
}

/** One concrete namespace per writable rule. */
function writableNamespaces(ctx: AccessContext): string[] {
  const patterns = ctx.principalType === "owner"
    ? ["*"]
    : ctx.accessibleNamespaces.filter((rule) => rule.permissions !== "read").map((rule) => rule.pattern);
  const namespaces = patterns.map((pattern) => {
    if (pattern === "*") return "doctor-probe";
    return pattern.endsWith("/*") ? `${pattern.slice(0, -1)}doctor-probe` : pattern;
  });
  return [...new Set(namespaces)].filter((namespace) => canWrite(ctx, namespace));
}

function atStep<T>(step: DoctorStep, run: () => T): T {
  try {
    return run();
  } catch (err) {
    if (err instanceof StepFailure || isSqliteBusyError(err)) throw err;
    throw new StepFailure(step, redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200));
  }
}

function probeNamespace(
  db: Database.Database,
  ctx: AccessContext,
  namespace: string,
  phrase: string,
  embedding: ProbeEmbedding | null,
): void {
  const key = phrase;
  const id = atStep("write", () => {
    const result = writeState(db, namespace, key, `Memory self-test ${phrase}`, [], PROBE_AGENT_ID, undefined, undefined, {
      createIfAbsent: true,
    });
    if (!("id" in result) || !result.id) throw new StepFailure("write", `The write returned "${result.status}".`);
    return result.id;
  });

  // A write-only grant is a valid configuration: there is nothing to read back.
  if (!canRead(ctx, namespace)) return;

  atStep("read", () => {
    const entry = readState(db, namespace, key);
    if (entry === null || !entry.content.includes(phrase)) throw new StepFailure("read", "The stored phrase did not come back.");
    const visible = enforceClassification(ctx, {
      id: entry.id,
      namespace: entry.namespace,
      key: entry.key,
      entry_type: entry.entry_type,
      tags: [],
      created_at: entry.created_at,
      updated_at: entry.updated_at,
      classification: normalizeStoredClassification(entry.classification),
    });
    if (!visible.allowed) throw new StepFailure("read", "The stored entry is redacted for this principal.");
  });

  // Limited to the probed namespace, still intersected with the access rules: an
  // unlimited vector search would scan every vector while the write lock is held.
  const namespaceSelectors = resolveReadableNamespaceSelectors(ctx);
  atStep("lexical_search", () => {
    const hits = queryEntriesLexicalScored(db, { query: phrase, namespace, namespaceMode: "exact", namespaceSelectors, limit: SEARCH_LIMIT });
    if (!hits.some((hit) => hit.entry.id === id)) throw new StepFailure("lexical_search", "The phrase was not among the results.");
  });

  if (embedding === null) return;
  atStep("semantic_index", () => storeEmbedding(db, id, embedding.buffer, embedding.model, embedding.identity));
  atStep("semantic_search", () => {
    const hits = queryEntriesSemanticScored(db, {
      queryEmbedding: embedding.buffer,
      queryEmbeddingModel: embedding.model,
      queryEmbeddingIdentity: embedding.identity,
      namespace,
      namespaceMode: "exact",
      namespaceSelectors,
      limit: SEARCH_LIMIT,
      maxDistance: getSemanticMaxDistance(),
    });
    if (!hits.some((hit) => hit.entry.id === id)) throw new StepFailure("semantic_search", "The phrase was not among the results.");
  });
}

function rolledBack(db: Database.Database, run: () => void): void {
  try {
    db.transaction(() => {
      run();
      throw new RollbackProbe();
    }).immediate();
  } catch (err) {
    if (!(err instanceof RollbackProbe)) throw err;
  }
}

function probeTarget(
  db: Database.Database,
  target: ProbeTarget,
  phrase: string,
  embedding: ProbeEmbedding | null,
): { probe: DoctorProbe; failures: DoctorFailure[]; busy?: true } {
  const { principalId, access, ctx } = target;
  const probe: DoctorProbe = {
    principal_id: principalId,
    access,
    outcome: "pass",
    namespaces_tested: 0,
    blocked_by_classification: [],
  };
  const failures: DoctorFailure[] = [];
  const fail = (step: DoctorStep, namespace: string | null, detail: string): void => {
    probe.outcome = "fail";
    failures.push({ principal_id: principalId, access, namespace, step, detail, hint: HINTS[step] });
  };

  if (ctx.principalId !== principalId || !Array.isArray(ctx.accessibleNamespaces)) {
    fail("access_rules", null, "The principal resolves to no usable access rules.");
    return { probe, failures };
  }

  const writable = writableNamespaces(ctx);
  if (writable.length === 0) {
    probe.outcome = "read_only";
    return { probe, failures };
  }

  const open: string[] = [];
  for (const namespace of writable) {
    // The write tools refuse an entry its author could not read back, so a
    // blocked namespace never reaches storage in real use either.
    const floor = resolveNamespaceClassificationFloor(db, namespace);
    if (checkWriteVisibility(ctx, floor, namespace).allowed) open.push(namespace);
    else probe.blocked_by_classification.push(namespace);
  }
  if (open.length === 0) {
    fail("classification", writable[0], `No writable namespace is readable at this access's classification level (${writable.length} checked).`);
    return { probe, failures };
  }

  for (const namespace of open.slice(0, MAX_NAMESPACES_PER_PRINCIPAL)) {
    try {
      rolledBack(db, () => probeNamespace(db, ctx, namespace, phrase, embedding));
      probe.namespaces_tested += 1;
    } catch (err) {
      if (isSqliteBusyError(err)) {
        if (failures.length === 0) probe.outcome = "skipped";
        return { probe, failures, busy: true };
      }
      const failure = err instanceof StepFailure
        ? err
        : new StepFailure("write", redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200));
      probe.namespaces_tested += 1;
      fail(failure.step, namespace, failure.message);
    }
  }
  return { probe, failures };
}

function newPhrase(): string {
  return `doctorprobe${randomBytes(8).toString("hex")}`;
}

/** Run the self-test now, without the embedding model unless a phrase embedding is passed in. */
export function runDoctorChecks(
  db: Database.Database,
  phrase = newPhrase(),
  embedding: ProbeEmbedding | null = null,
): DoctorReport {
  const results: Array<ReturnType<typeof probeTarget>> = [];
  let busy = false;
  const busyTimeoutMs = db.pragma("busy_timeout", { simple: true }) as number;
  // Everything here is synchronous, so waiting for another process's lock would
  // stall the server. Wait briefly, and give up on the whole run when it is held.
  db.pragma(`busy_timeout = ${PROBE_BUSY_TIMEOUT_MS}`);
  try {
    // One snapshot, so a lock or a revocation midway cannot look like broken access rules.
    for (const target of db.transaction(() => listProbeTargets(db))()) {
      const result = probeTarget(db, target, phrase, embedding);
      results.push(result);
      busy = result.busy === true;
      if (busy) break;
    }
  } catch (err) {
    if (!isSqliteBusyError(err)) throw err;
    busy = true;
  } finally {
    db.pragma(`busy_timeout = ${busyTimeoutMs}`);
  }
  const probes = results.map((result) => result.probe);
  const failures = results.flatMap((result) => result.failures);
  return {
    status: failures.length > 0 ? "fail" : busy ? "skipped" : "pass",
    checked_at: nowUTC(),
    semantic: embedding === null ? "unavailable" : "tested",
    probes,
    failures,
  };
}

async function embedPhrase(phrase: string): Promise<ProbeEmbedding | null> {
  if (!isSemanticEnabled() || !vecLoaded()) return null;
  const identity = getActiveEmbeddingIdentity();
  const vector = await generateEmbedding(phrase);
  if (vector === null || identity === null || getActiveEmbeddingIdentity() !== identity) return null;
  return { buffer: embeddingToBuffer(vector), model: getActiveEmbeddingModel(), identity };
}

let lastReport: DoctorReport | null = null;

export function getLastDoctorReport(): DoctorReport | null {
  return lastReport;
}

/** Test hook: set or clear the report that memory_health and memory_orient show. */
export function _setLastDoctorReportForTesting(report: DoctorReport | null): void {
  if (process.env.VITEST) lastReport = report;
}

/** One line per failure, for the server log and the orient maintenance item. */
export function describeDoctorFailure(failure: DoctorFailure): string {
  const where = failure.namespace === null ? "" : ` in ${failure.namespace}`;
  return `${failure.principal_id} (${failure.access}) fails at ${failure.step}${where}: ${failure.detail} ${failure.hint}`;
}

const DEFAULT_INTERVAL_MINUTES = 60;
const MAX_INTERVAL_MINUTES = 7 * 24 * 60;
/** Let startup work and the first requests go ahead of the first run. */
const FIRST_RUN_DELAY_MS = 30_000;

/** `0` turns the scheduled self-test off; malformed values fall back to the default. */
export function resolveDoctorIntervalMinutes(raw = process.env.MUNIN_DOCTOR_INTERVAL_MINUTES): number {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return DEFAULT_INTERVAL_MINUTES;
  return Math.min(Number(raw.trim()), MAX_INTERVAL_MINUTES);
}

let timer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;

async function runScheduled(db: Database.Database, startedIn: number): Promise<void> {
  try {
    const phrase = newPhrase();
    const embedding = await embedPhrase(phrase);
    // The server may have shut down, and closed the database, during the await.
    if (startedIn !== generation) return;
    const report = runDoctorChecks(db, phrase, embedding);
    // A run that only met a busy database says nothing: keep the previous result.
    if (report.status === "skipped") return;
    const wasFailing = lastReport?.status === "fail";
    lastReport = report;
    for (const failure of report.failures) console.error(`[doctor] ${describeDoctorFailure(failure)}`);
    if (wasFailing && report.status === "pass") console.error("[doctor] Memory self-test passes again");
  } catch (err) {
    console.error("[doctor] Self-test could not run:", redactSecrets(err instanceof Error ? err.message : String(err)));
  }
}

export function startDoctor(
  db: Database.Database,
  intervalMinutes = resolveDoctorIntervalMinutes(),
  firstRunDelayMs = FIRST_RUN_DELAY_MS,
): void {
  stopDoctor();
  if (intervalMinutes === 0) return;
  const startedIn = generation;
  const schedule = (delayMs: number): void => {
    timer = setTimeout(() => {
      void runScheduled(db, startedIn).then(() => {
        if (startedIn === generation) schedule(intervalMinutes * 60_000);
      });
    }, delayMs);
    timer.unref();
  };
  schedule(firstRunDelayMs);
}

export function stopDoctor(): void {
  generation += 1;
  clearTimeout(timer);
  timer = undefined;
}
