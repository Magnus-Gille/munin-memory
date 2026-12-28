// Entry types stored in the database

export type EntryType = "state" | "log";
export type EmbeddingStatus = "pending" | "processing" | "generated" | "failed";
export type SearchMode = "lexical" | "semantic" | "hybrid";
export type OrientDetail = "beginner" | "compact" | "standard" | "full";
export type AuditAction = "write" | "update" | "patch" | "supersede" | "delete" | "namespace_delete" | "log_append" | "cross_zone_block" | "access_denied";
export type CommitmentStatus = "open" | "done" | "cancelled";
export type ClassificationLevel =
  | "public"
  | "internal"
  | "client-confidential"
  | "client-restricted";
export type TransportType = "local" | "dpa_covered" | "consumer";
export type AuthMethod = "stdio" | "legacy_bearer" | "bearer" | "oauth" | "agent_token";

export interface EntryProvenance {
  principal_id: string;
  owner_principal_id?: string;
}

export interface Entry {
  id: string;
  namespace: string;
  key: string | null;
  entry_type: EntryType;
  content: string;
  tags: string; // JSON array string
  agent_id: string;
  owner_principal_id: string | null;
  created_at: string;
  updated_at: string;
  valid_from: string;
  valid_until: string | null;
  is_current: number;
  classification: ClassificationLevel;
  embedding_status: EmbeddingStatus;
  embedding_model: string | null;
  embedding_identity?: string | null;
  embedding_claimed_at?: string | null;
  embedding_claim_token?: string | null;
}

// Parsed entry with tags as array
export interface ParsedEntry extends Omit<Entry, "tags"> {
  tags: string[];
}

// Tool parameter types

export interface WriteParams {
  idempotency_key?: string;
  namespace: string;
  key: string;
  content?: string;
  tags?: string[];
  valid_until?: string | null;
  expected_updated_at?: string;
  create_if_absent?: boolean;
  classification?: ClassificationLevel;
  classification_override?: boolean;
  supersedes?: string;
  valid_from?: string;
}

export interface StatusUpdateParams {
  idempotency_key?: string;
  namespace: string;
  phase?: string;
  current_work?: string;
  blockers?: string;
  next_steps?: string[];
  notes?: string;
  lifecycle?: "active" | "blocked" | "completed" | "stopped" | "maintenance" | "archived";
  valid_until?: string | null;
  validate_only?: boolean;
  expected_updated_at?: string;
  classification?: ClassificationLevel;
  classification_override?: boolean;
}

export interface ReadParams {
  namespace: string;
  key: string;
  as_of?: string;
  max_chars?: unknown;
}

export interface ReadBatchParams {
  reads: Array<{ namespace: string; key: string }>;
  max_chars?: unknown;
}

export interface GetParams {
  id: string;
}

export interface QueryParams {
  query?: string;
  /** Opaque pagination cursor returned by a prior memory_query page. */
  cursor?: string;
  namespace?: string;
  entry_type?: EntryType;
  tags?: string[];
  limit?: number;
  search_mode?: SearchMode;
  search_recency_weight?: number;
  include_expired?: boolean;
  explain?: boolean;
  since?: string;
  until?: string;
  /**
   * In semantic/hybrid modes, drop results that had no lexical (FTS5) match —
   * i.e. require a lexical anchor for every returned result. Default false
   * (preserves recall). No effect in lexical mode.
   */
  require_lexical_match?: boolean;
  /**
   * Output ordering of ranked search results. `"linear"` (default) returns
   * the order after structural reranking; visible `lexical_rank`,
   * `semantic_rank`, and `hybrid_score` signals may differ from a result's
   * final position. `"boundary"` places the strongest results from that
   * reranked order at the two context edges (first result first, second result
   * last, third result second, …) to counter the "Lost in the Middle" attention
   * dip in long contexts. The set of results and their underlying retrieval
   * signals are unchanged — only display order — and retrieval analytics record
   * the same linear order before any boundary transform. No effect on
   * filter-only browse queries.
   */
  serialization?: "linear" | "boundary";
}

export interface OrientParams extends ListParams {
  detail?: OrientDetail;
  include_full_conventions?: boolean;
  dashboard_limit_per_group?: number;
  namespace_limit?: number;
  include_namespaces?: boolean;
  include_parked?: boolean;
  response_character_budget?: number;
}

export interface ResumeParams {
  opener?: string;
  namespace?: string;
  project?: string;
  limit?: number;
  include_history?: boolean;
  include_attention?: boolean;
}

export interface ExtractParams {
  conversation_text: string;
  namespace_hint?: string;
  project_hint?: string;
  max_suggestions?: number;
  persist?: boolean;
  classification?: ClassificationLevel;
}

export interface NarrativeParams {
  namespace: string;
  since?: string;
  limit?: number;
  include_sources?: boolean;
}

export interface CommitmentsParams {
  namespace?: string;
  since?: string;
  limit?: number;
}

export interface PatternsParams {
  namespace?: string;
  topic?: string;
  since?: string;
  limit?: number;
}

export interface HandoffParams {
  namespace: string;
  since?: string;
  limit?: number;
}

export interface LogParams {
  idempotency_key?: string;
  namespace: string;
  content: string;
  tags?: string[];
  classification?: ClassificationLevel;
  classification_override?: boolean;
  supersedes?: string;
  expected_updated_at?: string;
  valid_from?: string;
}

export interface ListParams {
  namespace?: string;
  include_demo?: boolean;
  include_completed_tasks?: boolean;
  limit?: number;
  offset?: number;
}

export interface DeleteParams {
  namespace: string;
  key?: string;
  confirm?: boolean;
  delete_token?: string;
}

export interface AttentionParams {
  namespace_prefix?: string;
  include_blocked?: boolean;
  include_stale?: boolean;
  include_upcoming_events?: boolean;
  include_temporal_stale?: boolean;
  include_expiring?: boolean;
  include_missing_status?: boolean;
  include_conflicting_lifecycle?: boolean;
  include_missing_lifecycle?: boolean;
  limit?: number;
}

export interface AuditSyncParams {
  namespace?: string;
  action?: AuditAction | "delete_namespace" | "log";
  cursor?: number;
  limit?: number;
}

// Tool response types

export interface WriteResponse {
  status: "created" | "updated" | "superseded" | "conflict" | "validated";
  id?: string;
  namespace: string;
  key: string;
  hint?: string;
  message?: string;
  current_updated_at?: string;
  updated_at?: string;
  valid_from?: string;
  supersedes?: string;
  classification?: ClassificationLevel;
  warnings?: string[];
  intake?: IntakeResult;
}

export interface StatusUpdateResponse extends WriteResponse {
  valid_until?: string | null;
  classification?: ClassificationLevel;
  provenance?: EntryProvenance;
  validate_only?: boolean;
  wrote?: boolean;
  would_write?: "create" | "update";
  content?: string;
  updated_at?: string;
  structured_status?: {
    phase: string;
    current_work: string;
    blockers: string;
    next_steps: string[];
    notes?: string;
  };
  /** Set when stored or previewed content is instruction-shaped or tagged `untrusted`/`source:external`. (#150) */
  untrusted_content?: boolean;
  /** Human-readable provenance notice when untrusted_content is true. (#150) */
  content_provenance_notice?: string;
}

export interface DashboardSynthesis {
  summary?: string;
  updated_at: string;
  updated_at_local?: string;
  synthesis_age_days: number;
  logs_incorporated: number | null;
  origin: "auto" | "manual";
  stale?: true;
  cross_references: Array<{
    target_namespace: string;
    reference_type: string;
    context: string | null;
    confidence: number;
    /** Set when the cross-reference context is instruction-shaped. (#152) */
    untrusted_content?: boolean;
  }>;
  /** Count of cross-references (included in standard mode where the full array is omitted) */
  cross_reference_count?: number;
  /** Set when the synthesis summary is instruction-shaped or the entry is tagged `untrusted`/`source:external` (trust decided from FULL synthesis content, not the truncated preview). (#152) */
  untrusted_content?: boolean;
}

export interface DashboardEntry {
  namespace: string;
  summary: string;
  updated_at: string;
  updated_at_local?: string;
  lifecycle: string;
  needs_attention?: true;
  synthesis?: DashboardSynthesis;
  classification?: ClassificationLevel;
  redacted?: boolean;
  /** Set when the source status entry is instruction-shaped or tagged `untrusted`/`source:external`. (#152) */
  untrusted_content?: boolean;
  redaction_reason?: string;
}

export interface MaintenanceItem {
  namespace: string | null;
  issue: "active_but_stale" | "missing_status" | "conflicting_lifecycle" | "missing_lifecycle" | "upcoming_event_stale" | "temporal_stale" | "expiring_soon" | "expired" | "consolidation_backlog" | "consolidation_circuit_breaker" | "retrieved_unused" | "untracked_namespace_cluster" | "memory_self_test_failed";
  suggestion: string;
}

export interface TrackedStatusRow {
  id: string;
  namespace: string;
  key: string;
  content_preview: string;
  content: string;
  tags: string;
  agent_id: string;
  owner_principal_id: string | null;
  created_at: string;
  updated_at: string;
  valid_until: string | null;
  classification: ClassificationLevel;
}

export interface ReadResponse {
  found: boolean;
  id?: string;
  namespace: string;
  key: string;
  content?: string;
  tags?: string[];
  created_at?: string;
  updated_at?: string;
  valid_from?: string;
  valid_until?: string | null;
  classification?: ClassificationLevel;
  expired?: boolean;
  provenance?: EntryProvenance;
  redacted?: boolean;
  redaction_reason?: string;
  message?: string;
  hint?: string;
  /** False when an as_of read falls into an authorized time gap that ordinary overwrites, patches, or legacy backfill did not preserve as rewindable revision history. Omitted for ordinary misses and when the caller is not authorized to know the gap exists. */
  history_available?: boolean;
  supersedes?: string;
  superseded?: boolean;
  superseded_by?: string;
  /** Set when stored content is instruction-shaped or tagged `untrusted`/`source:external`. (#150) */
  untrusted_content?: boolean;
  /** Human-readable provenance notice when untrusted_content is true. (#150) */
  content_provenance_notice?: string;
}

export interface GetResponse {
  found: boolean;
  id?: string;
  namespace?: string;
  key?: string | null;
  entry_type?: EntryType;
  content?: string;
  tags?: string[];
  created_at?: string;
  updated_at?: string;
  valid_from?: string;
  valid_until?: string | null;
  classification?: ClassificationLevel;
  expired?: boolean;
  provenance?: EntryProvenance;
  redacted?: boolean;
  redaction_reason?: string;
  message?: string;
  supersedes?: string;
  superseded?: boolean;
  superseded_by?: string;
  /** Set when stored content is instruction-shaped or tagged `untrusted`/`source:external`. (#150) */
  untrusted_content?: boolean;
  /** Human-readable provenance notice when untrusted_content is true. (#150) */
  content_provenance_notice?: string;
}

export interface QueryResult {
  id?: string;
  namespace: string;
  key?: string | null;
  entry_type?: EntryType;
  content_preview?: string;
  /** Set when the preview is a match-near window (MUNIN-447): UTF-16 offset of its start. */
  content_preview_offset?: number;
  tags?: string[];
  created_at?: string;
  updated_at?: string;
  updated_at_local?: string;
  valid_from?: string;
  valid_until?: string | null;
  classification?: ClassificationLevel;
  expired?: boolean;
  provenance?: EntryProvenance;
  /** True when this entry is machine-generated consolidation synthesis (agent_id = consolidation-worker). */
  is_synthesis?: boolean;
  /** Days since the synthesis entry was last written. Only present when is_synthesis is true. */
  synthesis_age_days?: number;
  redacted?: boolean;
  redaction_reason?: string;
  /** True when the source entry is instruction-shaped or tagged `untrusted`/`source:external`. (#150) */
  untrusted_content?: boolean;
  match?: {
    heuristic_score: number;
    freshness_score?: number;
    lexical_rank?: number;
    lexical_score?: number;
    semantic_rank?: number;
    semantic_distance?: number;
    hybrid_score?: number;
    reasons: string[];
  };
}

export interface QueryResponse {
  results: QueryResult[];
  /** Back-compat alias for total_matched. */
  total: number;
  /** Exact visible matches in the current bounded snapshot after current access/expiry checks. */
  total_matched: number;
  returned: number;
  has_more: boolean;
  next_cursor: string | null;
  redacted_count?: number;
  query?: string;
  search_mode: SearchMode | "filter";
  search_mode_actual?: SearchMode;
  warning?: string;
  retrieval?: {
    reranked: boolean;
    relaxed_lexical: boolean;
    fallback_reason: string | null;
    recency_applied: boolean;
    search_recency_weight: number;
    expired_filtered_count: number;
    /** Output ordering actually applied. Filter-only browse is always "linear". */
    serialization: "linear" | "boundary";
  };
}

export interface LogResponse {
  status: "logged" | "superseded";
  id: string;
  namespace: string;
  timestamp: string;
  valid_from?: string;
  supersedes?: string;
  classification?: ClassificationLevel;
  provenance?: EntryProvenance;
  warnings?: string[];
  intake?: IntakeResult;
}

export interface NamespaceSummary {
  namespace: string;
  state_count: number;
  log_count: number;
  last_activity_at: string;
}

export interface LogPreview {
  id?: string;
  content_preview?: string;
  tags?: string[];
  created_at?: string;
  classification?: ClassificationLevel;
  provenance?: EntryProvenance;
  redacted?: boolean;
  redaction_reason?: string;
}

export interface NamespaceDetail {
  state_entries: Array<{
    id?: string;
    key?: string;
    preview?: string;
    tags?: string[];
    updated_at?: string;
    classification?: ClassificationLevel;
    provenance?: EntryProvenance;
    redacted?: boolean;
    redaction_reason?: string;
  }>;
  log_summary: {
    log_count: number;
    earliest: string | null;
    latest: string | null;
    recent: LogPreview[];
  };
}

export interface ListResponse {
  namespaces?: NamespaceSummary[];
  namespace?: string;
  state_entries?: NamespaceDetail["state_entries"];
  log_summary?: NamespaceDetail["log_summary"];
}

export interface DeletePreview {
  action: "preview";
  namespace: string;
  key?: string;
  will_delete: {
    /** Includes every superseded revision that confirmation will remove. */
    state_count: number;
    current_state_count: number;
    historical_state_count: number;
    log_count: number;
    keys?: string[];
  };
  delete_token: string;
  message: string;
}

export interface DeleteConfirmation {
  action: "deleted";
  namespace: string;
  key?: string;
  deleted_count: number;
  message: string;
}

export type DeleteResponse = DeletePreview | DeleteConfirmation;

export interface AttentionItem {
  namespace: string;
  category: MaintenanceItem["issue"] | "blocked";
  severity: "high" | "medium" | "low";
  updated_at: string;
  preview: string;
  reason: string;
  suggested_action: string;
  classification?: ClassificationLevel;
  redacted?: boolean;
  redaction_reason?: string;
  /** Set when the source entry is instruction-shaped or tagged `untrusted`/`source:external`. (#152) */
  untrusted_content?: boolean;
}

export interface AttentionResponse {
  generated_at: string;
  summary: {
    high: number;
    medium: number;
    low: number;
    total: number;
  };
  items: AttentionItem[];
  redacted_sources?: RedactedSourcesSummary;
}

export interface RedactedSourcesSummary {
  count: number;
  reason: string;
  namespaces?: string[];
}

export interface LibrarianRuntimeSummary {
  enabled: boolean;
  transport_type: TransportType;
  max_classification: ClassificationLevel;
  redacted_dashboard_count?: number;
  redacted_source_count?: number;
  access_guidance?: string;
}

export interface ResumeItem {
  namespace: string;
  key?: string | null;
  entry_id?: string;
  category: "status" | "state" | "decision_log" | "history" | "reference";
  preview: string;
  updated_at: string;
  reason: string;
  suggested_action: string;
  /** Set when the source entry is instruction-shaped or tagged `untrusted`/`source:external`. (#150) */
  untrusted_content?: boolean;
}

export interface ResumeOpenLoop {
  namespace: string;
  type: "blocker" | "next_step" | "attention";
  summary: string;
  suggested_action: string;
  /** Set when the source status entry is instruction-shaped or tagged `untrusted`/`source:external`. (#152) */
  untrusted_content?: boolean;
}

export interface ResumeSuggestedRead {
  tool: "memory_read" | "memory_get" | "memory_history";
  namespace?: string;
  key?: string;
  id?: string;
  reason: string;
}

export interface ResumeResponse {
  summary: string;
  target_namespace?: string;
  items: ResumeItem[];
  open_loops: ResumeOpenLoop[];
  suggested_reads: ResumeSuggestedRead[];
  why_this_set: string[];
  redacted_sources?: RedactedSourcesSummary;
}

export interface ExtractSuggestion {
  action: "memory_write" | "memory_log" | "memory_update_status";
  namespace: string;
  key?: string;
  content?: string;
  tags?: string[];
  status_patch?: {
    phase?: string;
    current_work?: string;
    blockers?: string;
    next_steps?: string[];
    notes?: string;
    lifecycle?: "active" | "blocked" | "completed" | "stopped" | "maintenance" | "archived";
  };
  rationale: string;
  confidence: number;
}

export interface ExtractRelatedEntry {
  id: string;
  namespace: string;
  key?: string | null;
  entry_type: EntryType;
  preview: string;
  updated_at: string;
  reason: string;
  /** Set when the source entry is instruction-shaped or tagged `untrusted`/`source:external`. (#150) */
  untrusted_content?: boolean;
}

export interface ExtractResponse {
  suggestions: ExtractSuggestion[];
  candidate_namespaces: string[];
  related_entries: ExtractRelatedEntry[];
  capture_warnings: string[];
  redacted_sources?: RedactedSourcesSummary;
}

export interface NarrativeSignal {
  category: "time_in_phase" | "blocker_age" | "reversal_pattern" | "decision_churn" | "long_gap";
  severity: "high" | "medium" | "low";
  summary: string;
  reason: string;
  source_entry_ids: string[];
  source_audit_ids: number[];
  /** Set when the summary echoes instruction-shaped or tagged-untrusted status content. (#152) */
  untrusted_content?: boolean;
}

export interface NarrativeTimelineItem {
  timestamp: string;
  category: "status" | "log" | "audit";
  summary: string;
  source_entry_id?: string;
  source_audit_id?: number;
  /** Set when the source entry is instruction-shaped or tagged `untrusted`/`source:external`. (#150) */
  untrusted_content?: boolean;
}

export interface NarrativeSource {
  kind: "entry" | "audit";
  id: string | number;
  namespace: string;
  key?: string | null;
  timestamp: string;
  preview: string;
  /** Set when the source entry is instruction-shaped or tagged `untrusted`/`source:external`. (#150) */
  untrusted_content?: boolean;
}

export interface NarrativeResponse {
  namespace: string;
  summary: string;
  signals: NarrativeSignal[];
  timeline: NarrativeTimelineItem[];
  sources?: NarrativeSource[];
  redacted_sources?: RedactedSourcesSummary;
}

export interface CommitmentItem {
  id: string;
  namespace: string;
  text: string;
  due_at: string | null;
  status: CommitmentStatus;
  confidence: number;
  source_type: string;
  source_entry_id: string;
  source_key: string | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  source_excerpt?: string;
  source_classification?: ClassificationLevel;
  reason?: string;
  /** Set when the source entry is instruction-shaped or tagged `untrusted`/`source:external`. (#152) */
  untrusted_content?: boolean;
}

export interface CommitmentsResponse {
  open: CommitmentItem[];
  at_risk: CommitmentItem[];
  overdue: CommitmentItem[];
  completed_recently: CommitmentItem[];
  redacted_sources?: RedactedSourcesSummary;
}

export interface PatternItem {
  kind: "decision_theme" | "commitment_slip" | "blocked_followthrough" | "undated_next_steps" | "retrieved_unused" | "untracked_namespace";
  summary: string;
  confidence: number;
  source_entry_ids: string[];
  source_namespaces: string[];
}

export interface HeuristicItem {
  summary: string;
  rationale: string;
  source_entry_ids: string[];
}

export interface PatternSource {
  entry_id: string;
  namespace: string;
  key: string | null;
  preview: string;
  updated_at: string;
  /** Set when the source entry is instruction-shaped or tagged `untrusted`/`source:external`. (#150) */
  untrusted_content?: boolean;
}

export interface PatternsResponse {
  patterns: PatternItem[];
  heuristics: HeuristicItem[];
  supporting_sources: PatternSource[];
  redacted_sources?: RedactedSourcesSummary;
}

export interface HandoffDecision {
  timestamp: string;
  summary: string;
  source_entry_id: string;
  /** Set when the source entry is instruction-shaped or tagged `untrusted`/`source:external`. (#150) */
  untrusted_content?: boolean;
}

export interface HandoffActor {
  principal_id: string;
  last_seen_at: string;
  actions: string[];
}

export interface HandoffState {
  namespace: string;
  summary: string;
  updated_at: string;
  source_entry_id?: string;
  /** Set when the source entry is instruction-shaped or tagged `untrusted`/`source:external`. (#150) */
  untrusted_content?: boolean;
}

export interface HandoffResponse {
  found: boolean;
  namespace: string;
  current_state: HandoffState | null;
  recent_decisions: HandoffDecision[];
  open_loops: string[];
  recent_actors: HandoffActor[];
  recommended_next_actions: string[];
  redacted_sources?: RedactedSourcesSummary;
}

// Retrieval insights types

export interface InsightsParams {
  namespace?: string;
  min_impressions?: number;
  limit?: number;
}

export interface EntryInsight {
  entry_id: string;
  namespace: string | null;
  key: string | null;
  content_preview: string | null;
  impressions: number;
  opens: number;
  followthrough_rate: number;
  staleness_pressure: number;
  learned_signals: string[];
  /** Set when content_preview is instruction-shaped or the entry is tagged `untrusted`/`source:external`. (#152) */
  untrusted_content?: boolean;
}

export interface InsightsResponse {
  entries: EntryInsight[];
  total: number;
  min_impressions: number;
  aggregates?: RetrievalAggregates;
}

// Retrieval feedback types

export type RetrievalFeedbackType =
  | "bad_results"
  | "missing_result"
  | "wrong_order"
  | "stale_results"
  | "good_results";

export interface RetrievalFeedbackParams {
  feedback_type: RetrievalFeedbackType;
  query?: string;
  expected_namespace?: string;
  expected_key?: string;
  expected_entry_id?: string;
  detail?: string;
}

export interface RetrievalFeedbackRow {
  id: string;
  retrieval_event_id: string | null;
  session_id: string;
  feedback_type: RetrievalFeedbackType;
  query_text: string | null;
  expected_namespace: string | null;
  expected_key: string | null;
  expected_entry_id: string | null;
  detail: string | null;
  created_at: string;
}

export interface RetrievalAggregates {
  /** These aggregates cover all retrieval events and are not namespace-filtered. */
  scope: "global";
  period_start: string;
  period_end: string;
  total_events: number;
  total_outcomes: number;
  reformulation_rate: number;
  reformulation_rate_adjusted: number;
  reformulation_explanation: string;
  positive_outcome_rate: number;
  feedback_counts: Record<RetrievalFeedbackType, number>;
  total_feedback: number;
  total_sessions: number;
  multi_event_sessions: number;
}

// Security types

export interface SecurityResult {
  valid: boolean;
  error?: string;
}

// Audit history tool params
export interface AuditHistoryParams {
  namespace?: string;
  since?: string;
  action?: AuditAction | "delete_namespace" | "log";
  limit?: number;
  cursor?: number;
  older_cursor?: number;
}

// Intake / quality-gate types

export type IntakeMode = "strict" | "advisory" | "passthrough";

export interface IntakeFlag {
  check:
    | "duplicate_key"
    | "content_overlap"
    | "consolidation_candidate"
    | "low_relevance"
    | "tag_inconsistency"
    | "namespace_depth";
  severity: "error" | "warning" | "info";
  message: string;
  related_entry_id?: string;
}

export interface RelatedKeyRef {
  namespace: string;
  key: string | null;
  relationship: string;
}

export interface RedundancyInfo {
  existing_key: string | null;
  similarity: number;
}

export interface IntakeMetadata {
  intake_score: number;
  intake_mode: IntakeMode;
  /** Number of authorized visible entries actually analyzed, when readable. */
  candidate_count?: number;
  /** Maximum number of entries analyzed for related-entry checks. */
  candidate_cap?: number;
  /** True when more eligible visible entries existed than the analyzed sample. */
  candidates_truncated?: boolean;
  related_keys: RelatedKeyRef[];
  redundancy_flag: RedundancyInfo | null;
  intake_timestamp: string;
}

export interface IntakeResult {
  status: "accepted" | "flagged" | "rejected";
  flags: IntakeFlag[];
  metadata: IntakeMetadata;
  rejection_reason?: string;
}

// Consolidation types

export interface ConsolidationMetadata {
  namespace: string;
  last_consolidated_at: string;
  last_log_id: string | null;
  last_log_created_at: string | null;
  synthesis_model: string;
  synthesis_token_count: number | null;
  run_duration_ms: number | null;
  /** 1 while a capped backlog is still draining over successive runs, else 0. */
  drain_in_progress: number;
  created_at: string;
  updated_at: string;
}

export interface CrossReference {
  id: string;
  source_namespace: string;
  target_namespace: string;
  reference_type: "depends_on" | "blocks" | "related_to" | "supersedes" | "feeds_into";
  context: string | null;
  confidence: number;
  extracted_at: string;
  source_synthesis_id: string | null;
}

export type CrossReferenceType = CrossReference["reference_type"];

export interface ConsolidationCandidate {
  namespace: string;
  unincorporated_log_count: number;
  last_consolidated_at: string | null;
}

export interface SynthesisResult {
  status_content: string;
  tags: string[];
  /**
   * Optional structured evidence emitted for a manual strict-grounding preview.
   * `text` must be a verbatim excerpt from each cited log; this is deliberately
   * extractive, so a model cannot promote an unsupported paraphrase into memory.
   */
  claims?: Array<{
    text: string;
    source_log_ids: string[];
  }>;
  cross_references: Array<{
    target_namespace: string;
    reference_type: CrossReferenceType;
    context: string;
    confidence: number;
  }>;
}

export interface ConsolidationRunResult {
  namespace: string;
  logs_processed: number;
  synthesis_model: string;
  token_count: number | null;
  provider_cost_usd?: number | null;
  duration_ms: number;
  cross_references_found: number;
  orphans_discovered: number;
  /** Present only for a non-persisting, manually reviewed consolidation. */
  preview?: SynthesisResult;
  /** SHA-256 binding the reviewed preview to its exact unincorporated log window. */
  source_fingerprint?: string;
  error?: string;
}

// Audit log entry
export interface AuditEntry {
  id: number;
  timestamp: string;
  agent_id: string;
  action: AuditAction | "delete_namespace" | "log";
  namespace: string;
  key: string | null;
  entry_id: string | null;
  detail: string | null;
  classification?: ClassificationLevel;
  redacted?: boolean;
  redaction_reason?: string;
  provenance?: EntryProvenance;
  /** Set when the audit detail echoes instruction-shaped stored content. (#150) */
  untrusted_detail?: boolean;
}

export interface AuditHistoryResponse {
  generated_at: string;
  count: number;
  entries: AuditEntry[];
  next_cursor: number | null;
  older_cursor: number | null;
  sync_cursor: number | null;
  has_more: boolean;
  has_newer: boolean;
  has_older: boolean;
}
