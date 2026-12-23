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

export interface UsageBreakdownRow {
  inputTokens: number;
  effectiveInputTokens?: number | null;
  historicalInputTokens?: number | null;
  outputTokens: number;
  cacheReadInputTokens?: number | null;
  cacheCreationInputTokens?: number | null;
  coveredRequests?: number;
  successCount?: number;
  coveredInputTokens?: number;
  coveredOutputTokens?: number;
  coveredCacheReadTokens?: number;
}

export interface UsageBreakdown {
  cacheMissInput: number | null;
  cacheRead: number | null;
  output: number | null;
  total: number | null;
  scope: "exact" | "historical" | "covered-subset" | "none";
  /** Present only for the covered-subset scope, for the tooltip coverage note. */
  coverage?: { requests: number; total: number };
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * Whether the values a bucket displays are the complete figures for that
 * bucket or only the confirmable covered subset. This is the single source of
 * truth for the "*" marker: it follows the CALIBER that produced the number,
 * never the mere absence of an input total. A bucket that cannot resolve input
 * at all still reports complete cache reads and output, so it is not partial.
 */
export function isBreakdownPartial(breakdown: UsageBreakdown): boolean {
  return breakdown.scope === "covered-subset";
}

/**
 * One display caliber for a single summary bucket (day / model / provider ...).
 * All four values always come from the SAME caliber, in this priority order:
 *
 * 1. "exact" -- the gateway's per-bucket effective input sum is available.
 * 2. "historical" -- the historical input sum recovered the bucket; this is a
 *    COMPLETE total and must never be marked partial.
 * 3. "covered-subset" -- fall back to the covered-request sums. When
 *    coveredRequests === successCount the subset is actually the whole bucket,
 *    yet the backend still reports effective as NULL, which is a contradictory
 *    state we cannot resolve on the frontend; showing the subset numbers with
 *    the partial marker is the conservative, honest choice there.
 * 4. "none" -- everything null, rendered as an honest dash.
 *
 * Unknown is never treated as 0: a missing/invalid required field degrades the
 * whole bucket to the next caliber (or none). A gateway that predates the
 * inclusive column sends neither the effective nor the historical field;
 * mirroring usageTokens(), such a row keeps the legacy convention -- with no
 * cache activity both conventions agree, so inputTokens IS the inclusive total
 * -- instead of losing numbers the previous chart used to render.
 */
export function displayedUsageBreakdown(row: UsageBreakdownRow): UsageBreakdown {
  const output = row.outputTokens;
  // Mirror usageTokens(): an absent cache bucket means no cache activity was
  // recorded rather than unknown, so the legacy convention can still apply.
  const read = row.cacheReadInputTokens ?? 0;
  const write = row.cacheCreationInputTokens ?? 0;
  if (isCount(output) && isCount(read)) {
    // Gate kept identical to usageTokens() on purpose: diverging here would let
    // the chart and the summary card report two different totals for one row.
    if (
      row.effectiveInputTokens === undefined &&
      read === 0 && write === 0 && isCount(row.inputTokens)
    ) {
      return {
        cacheMissInput: row.inputTokens,
        cacheRead: 0,
        output,
        total: row.inputTokens + output,
        scope: "exact",
      };
    }
    if (isCount(row.effectiveInputTokens) && read <= row.effectiveInputTokens) {
      return {
        cacheMissInput: row.effectiveInputTokens - read,
        cacheRead: read,
        output,
        total: row.effectiveInputTokens + output,
        scope: "exact",
      };
    }
    if (isCount(row.historicalInputTokens) && read <= row.historicalInputTokens) {
      return {
        cacheMissInput: row.historicalInputTokens - read,
        cacheRead: read,
        output,
        total: row.historicalInputTokens + output,
        scope: "historical",
      };
    }
  }
  const { coveredRequests: n, coveredInputTokens: input, coveredOutputTokens: covOut, coveredCacheReadTokens: covRead, successCount } = row;
  if (isCount(n) && n > 0 && isCount(input) && isCount(covOut) && isCount(covRead) && covRead <= input) {
    return {
      cacheMissInput: input - covRead,
      cacheRead: covRead,
      output: covOut,
      total: input + covOut,
      scope: "covered-subset",
      // The coverage note needs the bucket's request total; omit it when the
      // gateway did not send a usable successCount rather than inventing one.
      ...(isCount(successCount) ? { coverage: { requests: n, total: successCount } } : {}),
    };
  }
  // Nothing on the input side is confirmable. Keep the raw cache read and
  // output the chart can still honestly draw (the previous tooltip showed
  // them) and dash only the two columns that are genuinely unknown.
  return {
    cacheMissInput: null,
    cacheRead: isCount(read) ? read : null,
    output: isCount(output) ? output : null,
    total: null,
    scope: "none",
  };
}

export interface ChartSeriesEntry {
  key: string;
  breakdown: UsageBreakdown;
  /** Bar height / ranking value in the chart's single unit. Null means the
   *  bucket cannot be measured in that unit at all -- never a fabricated 0. */
  chartValue: number | null;
}

/**
 * The one quantity a chart is drawn in.
 *
 * `total` is the preferred caliber. The other two are the raw calibers the two
 * charts historically fell back to, and BOTH are complete per-bucket figures
 * (the gateway sums every success row's output / cache read regardless of
 * whether its input is confirmable), so a fallback value is never a subset.
 */
export type ChartUnit = "total" | "output" | "cache-read-plus-output";

/**
 * Chart series for a bucket map, keeping the "one unit per chart" invariant:
 * if EVERY bucket can produce a total (exact, historical or covered-subset),
 * the whole chart is drawn in total-token caliber; otherwise the whole chart
 * falls back to the given raw caliber. Mixed units within one chart are never
 * allowed, and the fallback deliberately reads RAW bucket fields rather than a
 * bucket's own caliber, so one bucket's covered subset can never be compared
 * against another bucket's full total.
 */
export function buildUsageChartSeries(
  buckets: Record<string, UsageBreakdownRow>,
  fallback: Exclude<ChartUnit, "total"> = "output",
): {
  series: ChartSeriesEntry[];
  unit: ChartUnit;
} {
  const entries = Object.entries(buckets || {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, row]) => ({ key, row, breakdown: displayedUsageBreakdown(row) }));
  const unit: ChartUnit = entries.every(entry => entry.breakdown.total !== null) ? "total" : fallback;
  const series: ChartSeriesEntry[] = entries.map(({ key, row, breakdown }) => {
    if (unit === "total") return { key, breakdown, chartValue: breakdown.total };
    const output = isCount(row?.outputTokens) ? row.outputTokens : null;
    // Mirror displayedUsageBreakdown(): an absent cache bucket means no cache
    // activity was recorded, while a present-but-unusable one stays unknown
    // instead of being summed as 0.
    const read = row?.cacheReadInputTokens === undefined || row?.cacheReadInputTokens === null
      ? 0
      : isCount(row.cacheReadInputTokens) ? row.cacheReadInputTokens : null;
    const chartValue = output === null || read === null
      ? null
      : unit === "cache-read-plus-output" ? read + output : output;
    return { key, breakdown, chartValue };
  });
  return { series, unit };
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
