import { namespaceMatchesPattern } from "./access.js";

/**
 * Namespaces whose traffic is not recorded in usage analytics.
 *
 * `tasks/*` is a work queue that a dispatcher polls around the clock. Recording
 * every poll made usage analytics about 94 % of a production database while
 * saying nothing about how agents use memory (MUNIN-490).
 */
const DEFAULT_EXCLUDED_PATTERNS = ["tasks/*"];

/** Comma-separated patterns; an empty value records everything. */
function excludedPatterns(): string[] {
  const configured = process.env.MUNIN_ANALYTICS_EXCLUDE_NAMESPACES;
  if (configured === undefined) return DEFAULT_EXCLUDED_PATTERNS;
  return configured.split(",").map((pattern) => pattern.trim()).filter(Boolean);
}

/** Accepts stored namespaces as well as query filters such as `tasks` or `tasks/`. */
export function isAnalyticsExcludedNamespace(namespace: string | null | undefined): boolean {
  if (!namespace) return false;
  const exact = namespace.replace(/\/+$/, "");
  return excludedPatterns().some(
    (pattern) =>
      namespaceMatchesPattern(exact, pattern) || namespaceMatchesPattern(`${exact}/`, pattern),
  );
}

/**
 * True when every namespace a tool call names is excluded. Calls that name no
 * namespace, or mix excluded and ordinary ones, are recorded.
 */
export function isAnalyticsExcludedCall(args: unknown): boolean {
  if (typeof args !== "object" || args === null) return false;
  const { namespace, reads } = args as { namespace?: unknown; reads?: unknown };
  if (typeof namespace === "string") return isAnalyticsExcludedNamespace(namespace);
  if (!Array.isArray(reads) || reads.length === 0) return false;
  return reads.every((read: unknown) => {
    const target = (read as { namespace?: unknown } | null)?.namespace;
    return typeof target === "string" && isAnalyticsExcludedNamespace(target);
  });
}
