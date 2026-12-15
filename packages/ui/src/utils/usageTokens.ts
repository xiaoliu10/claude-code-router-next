interface UsageTokenCounts {
  inputTokens: number;
  effectiveInputTokens?: number | null;
  historicalInputTokens?: number | null;
  outputTokens: number;
  cacheReadInputTokens?: number | null;
  cacheCreationInputTokens?: number | null;
}

export function usageTokens(row: UsageTokenCounts) {
  const read = row.cacheReadInputTokens ?? 0;
  const write = row.cacheCreationInputTokens ?? 0;
  // With no recorded cache activity both historical input conventions agree.
  const inclusive = row.effectiveInputTokens === undefined && read === 0 && write === 0
    ? row.inputTokens : row.effectiveInputTokens;
  return {
    cacheMissInput: inclusive == null ? null : inclusive - read,
    total: inclusive == null ? null : inclusive + row.outputTokens,
    hitRate: inclusive != null && inclusive > 0 ? read / inclusive : null,
  };
}

interface SummaryCoverage {
  successCount: number;
  coveredRequests?: number;
  coveredInputTokens?: number;
  coveredOutputTokens?: number;
  coveredCacheReadTokens?: number;
  coveredCacheCreationTokens?: number;
  coveredEstimatedCount?: number;
  estimatedCount?: number;
  byDay: Record<string, UsageTokenCounts>;
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// Only the gateway can distinguish inclusive and net input within a mixed bucket.
export function displayedUsageTotal(row: UsageTokenCounts) {
  const { total } = usageTokens(row);
  if (total !== null) return total;
  if (!isCount(row.historicalInputTokens) || !isCount(row.outputTokens)) return null;
  const historicalTotal = row.historicalInputTokens + row.outputTokens;
  return isCount(historicalTotal) ? historicalTotal : null;
}

/**
 * The summary card's total tile. A fully accountable window wins; otherwise
 * the confirmable covered subset stands in, exactly like the desktop usage
 * tables, so a single unknown-caliber record cannot blank the whole card.
 *
 * Returns the value TOGETHER WITH its source so the caller can mark the tile
 * honestly: "partial" markers belong only to numbers actually taken from the
 * covered subset, never to exact or historical-recovered totals (which are
 * complete even when other tiles in the same window are unaccountable).
 */
export type SummaryTotal =
  | { value: number; source: "exact" }
  | { value: number; source: "historical" }
  | { value: number; source: "covered-subset" }
  | { value: null; source: "none" };

export function displayedSummaryTotal(
  row: UsageTokenCounts,
  partial: ReturnType<typeof partialSummary>
): SummaryTotal {
  const exact = displayedUsageTotal(row);
  if (exact !== null) {
    // The exact branch subsumes the historical recovery (it falls back to
    // the historical sums internally), so report whichever fired by probing
    // the same gates it uses.
    const { total } = usageTokens(row);
    return total !== null
      ? { value: exact, source: "exact" }
      : { value: exact, source: "historical" };
  }
  return partial ? { value: partial.total, source: "covered-subset" } : { value: null, source: "none" };
}

/**
 * Whether the total tile needs "partial" marking: true only when the
 * displayed number actually comes from the covered subset. A component
 * that keys its marker/label/tooltip on this predicate instead of on
 * `partial != null` will never mislabel a complete (exact or
 * historical-recovered) total as partial.
 */
export function isSummaryTotalPartial(total: SummaryTotal): boolean {
  return total.source === "covered-subset";
}

// Legacy gateways only expose a normalized sum for fully accounted day buckets.
// Use the same subset for output, cache reads and the hit-rate denominator.
export function partialSummary(s: SummaryCoverage) {
  const { coveredRequests: n, coveredInputTokens: input, coveredOutputTokens: output, coveredCacheReadTokens: read } = s;
  if (isCount(n) && n > 0 && n < s.successCount && isCount(input) && isCount(output) && isCount(read) && read <= input) {
    // The whole covered-subset card must share one accounting scope: input,
    // output and cache read are required; cache write may be absent on older
    // gateways, in which case it is reported as unknown rather than falling
    // back to the full-window number.
    const write = s.coveredCacheCreationTokens;
    return { total: input + output, hitRate: input > 0 ? read / input : null,
      cacheMissInput: input - read, output, cacheRead: read,
      cacheWrite: isCount(write) ? write : null,
      estimated: (s.coveredEstimatedCount ?? s.estimatedCount ?? 0) > 0, requests: n, days: [] as string[] };
  }
  let inputs = 0, outputs = 0, reads = 0, writes = 0;
  let writesKnown = true;
  const days: string[] = [];
  for (const [day, row] of Object.entries(s.byDay || {}).sort(([a], [b]) => a.localeCompare(b))) {
    const effective = row.effectiveInputTokens;
    const cached = row.cacheReadInputTokens;
    if (!isCount(effective) || !isCount(row.outputTokens) || !isCount(cached) || cached > effective) continue;
    const written = row.cacheCreationInputTokens;
    if (!isCount(written)) writesKnown = false; else writes += written;
    days.push(day);
    inputs += effective;
    outputs += row.outputTokens;
    reads += cached;
  }
  if (!days.length) return null;
  return { total: inputs + outputs, hitRate: inputs > 0 ? reads / inputs : null,
    cacheMissInput: inputs - reads, output: outputs, cacheRead: reads,
    cacheWrite: writesKnown ? writes : null,
    estimated: false, requests: null, days };
}
