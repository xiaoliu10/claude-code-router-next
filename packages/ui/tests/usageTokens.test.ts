import { test } from "node:test";
import assert from "node:assert/strict";
import { buildUsageChartSeries, displayedSummaryTotal, displayedUsageTotal, isBreakdownPartial, isSummaryTotalPartial, partialSummary, displayedUsageBreakdown, usageTokens } from "../src/utils/usageTokens.ts";

const row = { inputTokens: 100, cacheReadInputTokens: 40, cacheCreationInputTokens: 60, outputTokens: 10 };

test("identical raw counters use the gateway's inclusive count and retain cache writes in miss input", () => {
  assert.deepEqual(usageTokens({ ...row, effectiveInputTokens: 100 }), { cacheMissInput: 60, total: 110, hitRate: 0.4 });
  assert.deepEqual(usageTokens({ ...row, effectiveInputTokens: 200 }), { cacheMissInput: 160, total: 210, hitRate: 0.2 });
});

test("ambiguous legacy cache leaves derived metrics unavailable", () => {
  const unknown = { cacheMissInput: null, total: null, hitRate: null };
  assert.deepEqual(usageTokens(row), unknown);
  assert.deepEqual(usageTokens({ inputTokens: 1000, outputTokens: 5, effectiveInputTokens: null }), unknown);
  assert.deepEqual(usageTokens({ ...row, effectiveInputTokens: null }), unknown);
});

test("legacy counts without cached tokens are usable and zero input has no hit rate", () => {
  assert.deepEqual(usageTokens({ inputTokens: 100, outputTokens: 10 }), { cacheMissInput: 100, total: 110, hitRate: 0 });
  assert.deepEqual(usageTokens({ inputTokens: 0, effectiveInputTokens: 0, outputTokens: 10 }), { cacheMissInput: 0, total: 10, hitRate: null });
});

test("77k inclusive input with 76k cache reads displays 1k misses and a 98.7% hit rate", () => {
  const tokens = usageTokens({ inputTokens: 750, effectiveInputTokens: 77000, cacheReadInputTokens: 76000, cacheCreationInputTokens: 250, outputTokens: 200 });
  assert.equal(tokens.cacheMissInput, 1000);
  assert.equal(tokens.total, 77200);
  assert.equal(((tokens.hitRate ?? 0) * 100).toFixed(1), "98.7");
});

test("mixed window and bucket totals add output to the gateway's row-level historical sum", () => {
  const mixed = { effectiveInputTokens: null, inputTokens: 113, cacheReadInputTokens: 160, cacheCreationInputTokens: 15, outputTokens: 7 };
  assert.equal(displayedUsageTotal({ ...mixed, historicalInputTokens: 180 }), 187);
  assert.equal(displayedUsageTotal(mixed), null);
  assert.equal(displayedUsageTotal({ ...mixed, historicalInputTokens: null }), null);
  assert.equal(displayedUsageTotal({ ...mixed, historicalInputTokens: NaN }), null);
  assert.equal(displayedUsageTotal({ ...row, effectiveInputTokens: 100, historicalInputTokens: 200 }), 110);
  assert.equal(displayedUsageTotal({ ...row, effectiveInputTokens: 0, outputTokens: 0 }), 0);
});

test("mixed summaries use only matched request or date counters", () => {
  const s = { successCount: 4, byDay: {
    "day-a": { ...row, effectiveInputTokens: 80 }, "day-b": { ...row, inputTokens: 1000, effectiveInputTokens: null }
  } };
  // Every branch now exposes the same-scope per-metric numbers the summary
  // cards render; cache writes ride along when the source carries them.
  assert.deepEqual(partialSummary(s), { total: 90, hitRate: 0.5, cacheMissInput: 40, output: 10, cacheRead: 40, cacheWrite: 60, estimated: false, requests: null, days: ["day-a"] });
  assert.deepEqual(partialSummary({ ...s, coveredRequests: 2, coveredInputTokens: 100, coveredOutputTokens: 22,
    coveredCacheReadTokens: 75, coveredCacheCreationTokens: 9, coveredEstimatedCount: 0, estimatedCount: 1 }),
    { total: 122, hitRate: 0.75, cacheMissInput: 25, output: 22, cacheRead: 75, cacheWrite: 9, estimated: false, requests: 2, days: [] });
  // Legacy gateways without covered cache writes: subset stays usable, the
  // write metric is reported as unknown instead of mixing scopes.
  assert.deepEqual(partialSummary({ ...s, coveredRequests: 2, coveredInputTokens: 100, coveredOutputTokens: 22,
    coveredCacheReadTokens: 75, coveredEstimatedCount: 0 }),
    { total: 122, hitRate: 0.75, cacheMissInput: 25, output: 22, cacheRead: 75, cacheWrite: null, estimated: false, requests: 2, days: [] });
  assert.equal(partialSummary({ ...s, byDay: { b: s.byDay["day-b"] } }), null);
  assert.deepEqual(partialSummary({ ...s, estimatedCount: 1, byDay: { b: s.byDay["day-b"],
    a: { inputTokens: 0, effectiveInputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 } } }),
    { total: 0, hitRate: null, cacheMissInput: 0, output: 0, cacheRead: 0, cacheWrite: null, estimated: false, requests: null, days: ["a"] });
});

test("displayedSummaryTotal reports the value together with its source", () => {
  // The component keys "partial" marking on the SOURCE, so the helper must
  // report it, not leave the caller to re-derive it (a re-derived predicate
  // can drift from the actual fallback chain -- the #258 review's MINOR).
  const historicalRow = { inputTokens: 113, effectiveInputTokens: null, historicalInputTokens: 180, cacheReadInputTokens: 160, cacheCreationInputTokens: 15, outputTokens: 7 };
  const subsetRow = { ...historicalRow, historicalInputTokens: null };
  const exactRow = { ...historicalRow, effectiveInputTokens: 500 };
  const noCoverage = partialSummary({ successCount: 4, coveredRequests: 0, byDay: {} });
  const partial = partialSummary({ successCount: 4, coveredRequests: 1, coveredInputTokens: 5, coveredOutputTokens: 2, coveredCacheReadTokens: 0, byDay: {} });
  assert.ok(partial);
  assert.deepEqual(displayedSummaryTotal(exactRow, partial), { value: 507, source: "exact" });
  // A historical value of 0 is a valid complete sum, not a fallback trigger.
  assert.deepEqual(displayedSummaryTotal({ ...historicalRow, historicalInputTokens: 0 }, partial), { value: 7, source: "historical" });
  assert.deepEqual(displayedSummaryTotal(historicalRow, partial), { value: 187, source: "historical" });
  assert.deepEqual(displayedSummaryTotal(subsetRow, partial), { value: 7, source: "covered-subset" });
  assert.deepEqual(displayedSummaryTotal(subsetRow, null), { value: null, source: "none" });
  assert.deepEqual(displayedSummaryTotal(subsetRow, noCoverage), { value: null, source: "none" });
});

test("isSummaryTotalPartial is true only for the covered-subset source", () => {
  // The component keys marker/label/tooltip on this predicate. Extracted as
  // a pure function so THIS suite can catch a mislabel regression: marking
  // keyed on `partial != null` (the pre-4e73fa1 bug) fails these exact or
  // historical assertions instead of passing silently.
  assert.equal(isSummaryTotalPartial({ value: 507, source: "exact" }), false);
  assert.equal(isSummaryTotalPartial({ value: 187, source: "historical" }), false);
  assert.equal(isSummaryTotalPartial({ value: 7, source: "covered-subset" }), true);
  assert.equal(isSummaryTotalPartial({ value: null, source: "none" }), false);
});

test("a historical-recovered total is complete and must not inherit partial marking", () => {
  // Live-reachable case (core usage-summary-sql.test.ts "recovers mixed
  // historical inputs"): effective null, historical sum present, coverage
  // 1/2. The tile shows the COMPLETE historical total, so the marker, the
  // "(partial)" label and the covered-requests tooltip must all be absent —
  // they describe the subset, which is not what is being displayed.
  assert.deepEqual(displayedSummaryTotal(
    { inputTokens: 113, effectiveInputTokens: null, historicalInputTokens: 180, cacheReadInputTokens: 160, cacheCreationInputTokens: 15, outputTokens: 7 },
    partialSummary({ successCount: 4, coveredRequests: 1, coveredInputTokens: 5, coveredOutputTokens: 2, coveredCacheReadTokens: 0, byDay: {} }),
  ), { value: 187, source: "historical" });
  // Only when the displayed number actually comes from the subset (no
  // historical recovery) do the marker, label and tooltip apply.
  assert.deepEqual(displayedSummaryTotal(
    { inputTokens: 113, effectiveInputTokens: null, historicalInputTokens: null, cacheReadInputTokens: 160, cacheCreationInputTokens: 15, outputTokens: 7 },
    partialSummary({ successCount: 4, coveredRequests: 1, coveredInputTokens: 5, coveredOutputTokens: 2, coveredCacheReadTokens: 0, byDay: {} }),
  ), { value: 7, source: "covered-subset" });
});

test("the summary total falls back to the covered subset only when the window is unaccountable", () => {
  const unaccountable = { inputTokens: 113, effectiveInputTokens: null, historicalInputTokens: null, cacheReadInputTokens: 160, cacheCreationInputTokens: 15, outputTokens: 7 };
  const partial = partialSummary({
    successCount: 4, coveredRequests: 3, coveredInputTokens: 500, coveredOutputTokens: 20, coveredCacheReadTokens: 300,
    byDay: {},
  });
  assert.ok(partial);
  // Exact accounting always wins over the subset.
  assert.deepEqual(displayedSummaryTotal({ ...unaccountable, effectiveInputTokens: 500 }, partial), { value: 507, source: "exact" });
  assert.deepEqual(displayedSummaryTotal({ ...unaccountable, historicalInputTokens: 180 }, partial), { value: 187, source: "historical" });
  // Unaccountable window shows the covered subset total, marked by the caller.
  assert.deepEqual(displayedSummaryTotal(unaccountable, partial), { value: 520, source: "covered-subset" });
  // No coverage information at all still yields the honest dash.
  assert.deepEqual(displayedSummaryTotal(unaccountable, null), { value: null, source: "none" });
  assert.deepEqual(displayedSummaryTotal(unaccountable, partialSummary({ successCount: 4, coveredRequests: 0, byDay: {} })), { value: null, source: "none" });
});

// Live evidence sample: 1137 successes, 2 records without effective input
// measurement, backend fail-closed to NULL; the covered subset carries the
// honest numbers (all values plain integers, no secrets).
// Raw output deliberately DIFFERS from covered output (the unaccountable rows
// still reported their output), so a test can tell the two calibers apart.
const liveRow = {
  inputTokens: 0, effectiveInputTokens: null, historicalInputTokens: null,
  outputTokens: 730000, cacheReadInputTokens: 259000000, cacheCreationInputTokens: 0,
  count: 1137,
  coveredRequests: 1135, successCount: 1137,
  coveredInputTokens: 268437549, coveredOutputTokens: 729773, coveredCacheReadTokens: 258922025,
};

test("displayedUsageBreakdown computes the live covered-subset sample", () => {
  assert.deepEqual(displayedUsageBreakdown(liveRow), {
    cacheMissInput: 9515524,
    cacheRead: 258922025,
    output: 729773,
    total: 269167322,
    scope: "covered-subset",
    coverage: { requests: 1135, total: 1137 },
  });
});

test("a covered subset stays marked even when the gateway omits the denominator", () => {
  // The partial marker is derived from the scope, not from the presence of a
  // coverage note: omitting successCount must not let subset numbers pass as
  // complete ones.
  const { successCount, ...noDenominator } = liveRow;
  assert.equal(successCount, 1137);
  const b = displayedUsageBreakdown(noDenominator);
  assert.equal(b.scope, "covered-subset");
  assert.equal(b.coverage, undefined);
  assert.equal(b.total, 269167322);
});

test("exact and historical calibers win over the covered subset and are never partial", () => {
  const exact = displayedUsageBreakdown({ ...liveRow, effectiveInputTokens: 300000000, cacheReadInputTokens: 100 });
  assert.equal(exact.scope, "exact");
  assert.deepEqual({ ...exact, coverage: undefined }, { cacheMissInput: 299999900, cacheRead: 100, output: 730000, total: 300730000, scope: "exact", coverage: undefined });
  const historical = displayedUsageBreakdown({ ...liveRow, historicalInputTokens: 280000000, cacheReadInputTokens: 5 });
  assert.equal(historical.scope, "historical");
  assert.equal(historical.total, 280730000);
  assert.equal(historical.cacheMissInput, 279999995);
  assert.equal("coverage" in historical, false);
  assert.equal("coverage" in exact, false);
});

test("a gateway without the inclusive column keeps the legacy inputTokens convention", () => {
  // Field ABSENT (undefined), no cache activity: both conventions agree, so the
  // pre-existing chart numbers must survive instead of collapsing to a dash.
  assert.deepEqual(displayedUsageBreakdown({ inputTokens: 100, outputTokens: 10 } as never), {
    cacheMissInput: 100, cacheRead: 0, output: 10, total: 110, scope: "exact",
  });
  // A gateway that DOES send the column but reports it unknown stays unaccountable.
  const legacy = { inputTokens: 100, effectiveInputTokens: null, historicalInputTokens: null, outputTokens: 10, cacheReadInputTokens: 0 };
  assert.deepEqual(displayedUsageBreakdown(legacy), { cacheMissInput: null, cacheRead: 0, output: 10, total: null, scope: "none" });
});

test("invalid covered fields degrade safely: unknown is never zero", () => {
  const base = { ...liveRow, coveredRequests: undefined, successCount: undefined, coveredInputTokens: undefined, coveredOutputTokens: undefined, coveredCacheReadTokens: undefined };
  const degraded = displayedUsageBreakdown(base);
  assert.equal(degraded.scope, "none");
  // The honest raw numbers stay visible; only the unknown columns dash.
  assert.equal(degraded.output, 730000);
  assert.equal(degraded.total, null);
  // read exceeds input: contradictory, fall through
  assert.equal(displayedUsageBreakdown({ ...liveRow, coveredCacheReadTokens: 268437550 }).scope, "none");
  // negative, non-integer, NaN, string
  assert.equal(displayedUsageBreakdown({ ...liveRow, coveredInputTokens: -1 }).scope, "none");
  assert.equal(displayedUsageBreakdown({ ...liveRow, coveredInputTokens: 1.5 }).scope, "none");
  assert.equal(displayedUsageBreakdown({ ...liveRow, coveredOutputTokens: Number.NaN }).scope, "none");
  assert.equal(displayedUsageBreakdown({ ...liveRow, coveredRequests: "1135" as unknown as number }).scope, "none");
  // zero coverage is not a displayable subset
  assert.equal(displayedUsageBreakdown({ ...liveRow, coveredRequests: 0 }).scope, "none");
});

test("buildUsageChartSeries keeps one unit per chart and falls back to output caliber", () => {
  const exactDay = { inputTokens: 100, effectiveInputTokens: 200, cacheReadInputTokens: 50, outputTokens: 10 };
  // All buckets displayable -> total caliber for every entry.
  const all = buildUsageChartSeries({ "a": exactDay, "b": liveRow });
  assert.equal(all.unit, "total");
  assert.deepEqual(all.series.map(s => [s.key, s.chartValue]), [["a", 210], ["b", 269167322]]);
  // One unaccountable bucket -> whole chart falls back to RAW output for every
  // bucket, so a covered subset is never compared against a full total.
  const mixed = buildUsageChartSeries({ "a": exactDay, "b": liveRow, "c": { inputTokens: 1, effectiveInputTokens: null, historicalInputTokens: null, outputTokens: 3, cacheReadInputTokens: 0 } });
  assert.equal(mixed.unit, "output");
  assert.deepEqual(mixed.series.map(s => [s.key, s.chartValue]), [["a", 10], ["b", 730000], ["c", 3]]);
  // The tooltip still shows the bucket's own caliber, which is deliberately
  // different from the bar value above.
  assert.deepEqual(mixed.series.map(s => s.breakdown.output), [10, 729773, 3]);
  assert.equal(mixed.series.find(s => s.key === "b")!.breakdown.scope, "covered-subset");
  assert.equal(mixed.series.find(s => s.key === "c")!.breakdown.scope, "none");
});

test("the model chart fallback ranks by cache reads plus output", () => {
  const exactDay = { inputTokens: 100, effectiveInputTokens: 200, cacheReadInputTokens: 50, outputTokens: 10 };
  const unaccountable = { inputTokens: 1, effectiveInputTokens: null, historicalInputTokens: null, outputTokens: 3, cacheReadInputTokens: 0 };
  const buckets = { "a": exactDay, "b": liveRow, "c": unaccountable };
  const asOutput = buildUsageChartSeries(buckets, "output");
  const asCache = buildUsageChartSeries(buckets, "cache-read-plus-output");
  assert.equal(asOutput.unit, "output");
  assert.equal(asCache.unit, "cache-read-plus-output");
  assert.deepEqual(asOutput.series.map(s => s.chartValue), [10, 730000, 3]);
  assert.deepEqual(asCache.series.map(s => s.chartValue), [60, 730000 + 259000000, 3]);
});

test("a fallback bar never silently turns an unusable raw field into 0", () => {
  const buckets = {
    // outputTokens absent entirely: the bar cannot be measured.
    a: { inputTokens: 1, effectiveInputTokens: null, historicalInputTokens: null, cacheReadInputTokens: 40 },
    // cacheReadInputTokens present but garbage: must not be summed as 0.
    b: { inputTokens: 1, effectiveInputTokens: null, historicalInputTokens: null, outputTokens: 5, cacheReadInputTokens: Number.NaN },
    c: { inputTokens: 1, effectiveInputTokens: null, historicalInputTokens: null, outputTokens: 5, cacheReadInputTokens: 7 },
  };
  const asCache = buildUsageChartSeries(buckets, "cache-read-plus-output");
  assert.deepEqual(asCache.series.map(s => s.chartValue), [null, null, 12]);
  // A legacy gateway that never had a cache column records no cache activity,
  // which is a real 0 rather than an unknown.
  assert.deepEqual(
    buildUsageChartSeries({ a: { inputTokens: 1, effectiveInputTokens: null, historicalInputTokens: null, outputTokens: 5 } }, "cache-read-plus-output").series[0].chartValue,
    5,
  );
  assert.deepEqual(
    buildUsageChartSeries({ a: { inputTokens: 1, effectiveInputTokens: null, historicalInputTokens: null, outputTokens: 5, cacheReadInputTokens: null } }, "cache-read-plus-output").series[0].chartValue,
    5,
  );
});

test("an unusable output count degrades to unknown instead of leaking into the breakdown", () => {
  // The whole PR rests on "unknown is never 0 and never a made-up number". That
  // has to hold for the output column too: skipping the guard on output / cache
  // read would let a NaN reach the tooltip and the bar.
  const badOutput = displayedUsageBreakdown({
    inputTokens: 100, effectiveInputTokens: 200, cacheReadInputTokens: 50, outputTokens: Number.NaN,
  });
  assert.equal(badOutput.scope, "none");
  assert.equal(badOutput.output, null);
  assert.equal(badOutput.total, null);
  const badRead = displayedUsageBreakdown({
    inputTokens: 100, effectiveInputTokens: 200, cacheReadInputTokens: -5, outputTokens: 10,
  });
  assert.equal(badRead.scope, "none");
  assert.equal(badRead.output, 10);
  // And the bar stays unmeasurable rather than being drawn from a bad sum.
  assert.equal(buildUsageChartSeries({ d: badOutput }, "output").series[0].chartValue, null);
});

test("isBreakdownPartial marks only numbers actually taken from the covered subset", () => {
  const exact = displayedUsageBreakdown({ ...liveRow, effectiveInputTokens: 300000000 });
  const historical = displayedUsageBreakdown({ ...liveRow, historicalInputTokens: 280000000 });
  // Input is unavailable here, yet cache reads and output are COMPLETE raw
  // figures, so this bucket is not partial and must not inherit a marker.
  const unaccountable = displayedUsageBreakdown({
    inputTokens: 1, effectiveInputTokens: null, historicalInputTokens: null,
    outputTokens: 3, cacheReadInputTokens: 40,
  });
  assert.equal(unaccountable.scope, "none");
  assert.equal(unaccountable.cacheRead, 40);
  assert.equal(unaccountable.output, 3);
  assert.equal(isBreakdownPartial(exact), false);
  assert.equal(isBreakdownPartial(historical), false);
  assert.equal(isBreakdownPartial(unaccountable), false);
  assert.equal(isBreakdownPartial(displayedUsageBreakdown(liveRow)), true);
});

test("the legacy gate matches usageTokens() so one row cannot get two totals", () => {
  // A row carrying a historical sum but no inclusive field must resolve the same
  // way in both helpers, otherwise the summary card and the chart disagree.
  const row = { inputTokens: 100, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 10, historicalInputTokens: 120 };
  assert.equal(displayedUsageBreakdown(row).total, usageTokens(row).total);
  assert.equal(displayedUsageBreakdown(row).total, displayedUsageTotal(row));
});
