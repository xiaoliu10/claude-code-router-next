import { test } from "node:test";
import assert from "node:assert/strict";
import { displayedSummaryTotal, displayedUsageTotal, isSummaryTotalPartial, partialSummary, usageTokens } from "../src/utils/usageTokens.ts";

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
