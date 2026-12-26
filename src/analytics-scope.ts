import { namespaceMatchesPattern } from "./access.js";

/** Same shape as the namespace tool schema, bounded so junk input is not stored. */
const NAMESPACE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9/_-]{0,199}$/;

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
  const exact = namespace.endsWith("/") ? namespace.slice(0, -1) : namespace;
  return excludedPatterns().some(
    (pattern) =>
      namespaceMatchesPattern(exact, pattern) || namespaceMatchesPattern(`${exact}/`, pattern),
  );
}

/** Namespaces a tool call names, or undefined when it names none or is malformed. */
function namedNamespaces(args: unknown): string[] | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const { namespace, reads } = args as { namespace?: unknown; reads?: unknown };
  if (typeof namespace === "string") return [namespace];
  if (!Array.isArray(reads) || reads.length === 0) return undefined;
  const targets = reads.map((read: unknown) => (read as { namespace?: unknown } | null)?.namespace);
  return targets.every((target) => typeof target === "string") ? targets : undefined;
}

/**
 * True when every namespace a tool call names is excluded. Calls that name no
 * namespace, or mix excluded and ordinary ones, are recorded.
 */
export function isAnalyticsExcludedCall(args: unknown): boolean {
  return namedNamespaces(args)?.every(isAnalyticsExcludedNamespace) ?? false;
}

/** The valid namespace a call names, when it names exactly one. */
export function analyticsNamespace(args: unknown): string | undefined {
  const named = new Set(namedNamespaces(args));
  const [namespace] = named;
  return named.size === 1 && NAMESPACE_PATTERN.test(namespace) ? namespace : undefined;
}
