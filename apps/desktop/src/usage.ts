export interface UsageTotal {
  in: number;
  out: number;
  cache: number;
  // Only input from events that reported cache reads. Older totals have no breakdown.
  measuredInput?: { uncached: number; read: number; created: number };
}

export const EMPTY_USAGE: UsageTotal = { in: 0, out: 0, cache: 0 };

function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function usageFromEvent(event: Record<string, unknown>): UsageTotal | null {
  const { inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens } = event;
  const input = isTokenCount(inputTokens) ? inputTokens : 0;
  const output = isTokenCount(outputTokens) ? outputTokens : 0;
  const read = isTokenCount(cacheReadTokens) ? cacheReadTokens : 0;
  const created = isTokenCount(cacheCreateTokens) ? cacheCreateTokens : 0;
  if (input + output + read + created === 0) return null;
  const delta: UsageTotal = { in: input, out: output, cache: read + created };
  if (isTokenCount(inputTokens) && isTokenCount(cacheReadTokens)
    && (cacheCreateTokens === undefined || isTokenCount(cacheCreateTokens))) {
    delta.measuredInput = { uncached: input, read, created };
  }
  return delta;
}

export function addUsage(current: UsageTotal = EMPTY_USAGE, delta: UsageTotal): UsageTotal {
  const total: UsageTotal = { in: current.in + delta.in, out: current.out + delta.out, cache: current.cache + delta.cache };
  const previous = current.measuredInput;
  const sample = delta.measuredInput;
  if (previous && sample) {
    total.measuredInput = {
      uncached: previous.uncached + sample.uncached,
      read: previous.read + sample.read,
      created: previous.created + sample.created,
    };
  } else if (previous || sample) total.measuredInput = previous ?? sample;
  return total;
}

export function groupUsage(
  totals: Record<string, UsageTotal> | undefined,
  groupOf: (agentId: string) => string,
): Map<string, UsageTotal> {
  const groups = new Map<string, UsageTotal>();
  for (const [key, total] of Object.entries(totals ?? {})) {
    const separator = key.lastIndexOf(":");
    if (separator < 0) continue;
    const group = groupOf(key.slice(separator + 1));
    groups.set(group, addUsage(groups.get(group), total));
  }
  return groups;
}

export function cacheHitRate(usage: UsageTotal): number | null {
  const input = usage.measuredInput;
  if (!input) return null;
  const tokens = input.uncached + input.read + input.created;
  return tokens > 0 ? input.read / tokens : null;
}
