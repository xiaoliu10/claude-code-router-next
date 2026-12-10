import { test } from "node:test";
import assert from "node:assert/strict";
import { displayedSummaryTotal, displayedUsageTotal, partialSummary, usageTokens } from "../src/utils/usageTokens.ts";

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
  assert.deepEqual(partialSummary(s), { total: 90, hitRate: 0.5, estimated: false, requests: null, days: ["day-a"] });
  assert.deepEqual(partialSummary({ ...s, coveredRequests: 2, coveredInputTokens: 100, coveredOutputTokens: 22,
    coveredCacheReadTokens: 75, coveredEstimatedCount: 0, estimatedCount: 1 }),
    { total: 122, hitRate: 0.75, estimated: false, requests: 2, days: [] });
  assert.equal(partialSummary({ ...s, byDay: { b: s.byDay["day-b"] } }), null);
  assert.deepEqual(partialSummary({ ...s, estimatedCount: 1, byDay: { b: s.byDay["day-b"],
    a: { inputTokens: 0, effectiveInputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 } } }),
    { total: 0, hitRate: null, estimated: false, requests: null, days: ["a"] });
});

test("a fully covered but fail-closed window also uses the subset (covered == success)", () => {
  // The gateway fails closed on the inclusive-input aggregate whenever ANY
  // record lacks effective_input_tokens, even if that record is itself
  // covered; a window can therefore be 100% covered (coveredRequests ===
  // successCount) while totalEffectiveInputTokens is still null. The subset
  // is then complete, not partial — but it is still the only accountable
  // number and must stand in for the dash.
  const s = {
    successCount: 4, coveredRequests: 4,
    coveredInputTokens: 500, coveredOutputTokens: 20, coveredCacheReadTokens: 300,
    byDay: {},
  };
  const partial = partialSummary(s);
  assert.ok(partial);
  assert.equal(partial.total, 520);
  assert.equal(partial.requests, 4);
  assert.equal(displayedSummaryTotal(
    { inputTokens: 113, effectiveInputTokens: null, historicalInputTokens: null, cacheReadInputTokens: 160, cacheCreationInputTokens: 15, outputTokens: 7 },
    partial,
  ), 520);
});

test("the summary total falls back to the covered subset only when the window is unaccountable", () => {
  const unaccountable = { inputTokens: 113, effectiveInputTokens: null, historicalInputTokens: null, cacheReadInputTokens: 160, cacheCreationInputTokens: 15, outputTokens: 7 };
  const partial = partialSummary({
    successCount: 4, coveredRequests: 3, coveredInputTokens: 500, coveredOutputTokens: 20, coveredCacheReadTokens: 300,
    byDay: {},
  });
  assert.ok(partial);
  // Exact accounting always wins over the subset.
  assert.equal(displayedSummaryTotal({ ...unaccountable, effectiveInputTokens: 500 }, partial), 507);
  assert.equal(displayedSummaryTotal({ ...unaccountable, historicalInputTokens: 180 }, partial), 187);
  // Unaccountable window shows the covered subset total, marked by the caller.
  assert.equal(displayedSummaryTotal(unaccountable, partial), 520);
  // No coverage information at all still yields the honest dash.
  assert.equal(displayedSummaryTotal(unaccountable, null), null);
  assert.equal(displayedSummaryTotal(unaccountable, partialSummary({ successCount: 4, coveredRequests: 0, byDay: {} })), null);
});
