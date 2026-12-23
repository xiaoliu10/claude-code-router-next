import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const uiRoot = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(uiRoot, "../..");
const esbuildBin = path.join(repoRoot, "node_modules/.bin/esbuild");

/**
 * Compiles UsageStats.tsx with esbuild so its real components can be rendered
 * through react-dom/server.
 *
 * Two source files are aliased out, and only those:
 * - `@/lib/api` has no meaning outside the running gateway;
 * - the Radix tooltip shell mounts TooltipContent in a portal on hover, which
 *   static rendering cannot observe at all. The stub is a pass-through that
 *   keeps children in the DOM, so the chart's tooltip body is asserted exactly
 *   as the component builds it. Nothing about the displayed numbers, the
 *   ordering or the partial markers is stubbed.
 */
function compileUsageRenderer(): { outPath: string; cleanup: () => void } {
  const tmpDir = fs.mkdtempSync(path.join(uiRoot, ".tmp-render-"));
  const stubApiPath = path.join(tmpDir, "api-stub.ts");
  const stubTooltipPath = path.join(tmpDir, "tooltip-stub.tsx");
  const entryPath = path.join(tmpDir, "entry.tsx");
  const outPath = path.join(tmpDir, "bundle.mjs");

  fs.writeFileSync(
    stubApiPath,
    `export const api = {};\nexport class ApiClient {}\n`,
    "utf8",
  );
  fs.writeFileSync(
    stubTooltipPath,
    `import React from "react";
export const TooltipProvider = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
export const Tooltip = ({ children }: { children?: React.ReactNode }) => <div data-tooltip="true">{children}</div>;
export const TooltipTrigger = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
export const TooltipContent = ({ children }: { children?: React.ReactNode }) => <div data-tooltip-body="true">{children}</div>;
`,
    "utf8",
  );
  fs.writeFileSync(
    entryPath,
    `import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import en from ${JSON.stringify(path.join(uiRoot, "src/locales/en.json"))};
import zh from ${JSON.stringify(path.join(uiRoot, "src/locales/zh.json"))};
import { UsageSummaryCards, UsageCharts, type UsageSummary } from ${JSON.stringify(path.join(uiRoot, "src/components/UsageStats.tsx"))};

function i18nFor(lang: "en" | "zh") {
  const i18n = i18next.createInstance();
  i18n.init({
    lng: lang,
    resources: {
      en: { translation: en },
      zh: { translation: zh },
    },
    interpolation: { escapeValue: false },
    initImmediate: false,
  });
  return i18n;
}

export function renderSummaryCards(summary: UsageSummary, lang: "en" | "zh" = "en"): string {
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n: i18nFor(lang) },
      React.createElement(UsageSummaryCards, { summary }),
    ),
  );
}

export function renderCharts(
  summary: UsageSummary,
  view: "daily" | "model",
  modelLimit = 10,
  lang: "en" | "zh" = "en",
): string {
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n: i18nFor(lang) },
      React.createElement(UsageCharts, { summary, view, modelLimit }),
    ),
  );
}
`,
    "utf8",
  );

  execFileSync(
    esbuildBin,
    [
      entryPath,
      "--bundle",
      "--format=esm",
      "--platform=node",
      "--packages=external",
      "--jsx=automatic",
      `--tsconfig=${path.join(uiRoot, "tsconfig.json")}`,
      `--alias:@/lib/api=${stubApiPath}`,
      `--alias:@/components/ui/tooltip=${stubTooltipPath}`,
      `--outfile=${outPath}`,
    ],
    { cwd: uiRoot, stdio: "pipe" },
  );

  return { outPath, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
}

type ChartsRenderer = (
  summary: Record<string, unknown>,
  view: "daily" | "model",
  modelLimit?: number,
  lang?: "en" | "zh",
) => string;

/** Compiles once per case: the bundle is small and the isolation is worth it. */
async function withCharts(run: (render: ChartsRenderer) => void | Promise<void>): Promise<void> {
  const ctx = compileUsageRenderer();
  try {
    const mod = await import(pathToFileURL(ctx.outPath).href);
    await run(mod.renderCharts as ChartsRenderer);
  } finally {
    ctx.cleanup();
  }
}

function makeSummary(overrides: Record<string, unknown> = {}) {
  return {
    totalRequests: 2,
    successCount: 2,
    errorCount: 0,
    totalInputTokens: 113,
    totalEffectiveInputTokens: null,
    totalHistoricalInputTokens: 180,
    totalOutputTokens: 7,
    totalCacheReadInputTokens: 160,
    totalCacheCreationInputTokens: 15,
    avgTtft: 120,
    avgTokensPerSecond: 45,
    byModel: {},
    byProvider: {},
    byScenario: {},
    byFamily: {},
    byDay: {},
    byClient: {},
    coveredRequests: 1,
    coveredInputTokens: 110,
    coveredOutputTokens: 2,
    coveredCacheReadTokens: 100,
    coveredCacheCreationTokens: 12,
    ...overrides,
  };
}

test("UsageSummaryCards marks total tile ONLY when total comes from covered-subset, while preserving subset hit rate", async () => {
  const ctx = compileUsageRenderer();
  try {
    const mod = await import(pathToFileURL(ctx.outPath).href);
    const render = mod.renderSummaryCards as (s: Record<string, unknown>, lang?: "en" | "zh") => string;

    // 1. Historical-recovered complete total (187) + covered subset (1/2)
    //    Total tile must NOT show "*", "(partial)", or covered tooltip;
    //    Hit-rate tile MUST still show 90.91% WITH the coverage tooltip.
    const histHtml = render(makeSummary(), "en");
    assert.match(histHtml, /<div class="text-lg font-bold text-indigo-600">187<\/div>/);
    assert.doesNotMatch(histHtml, /187 \*/);
    assert.match(histHtml, />Total Tokens<\/div>/);
    assert.doesNotMatch(histHtml, /Total Tokens \(partial\)/);
    // Total tile wrapper must not have a title attribute in historical mode
    assert.match(
      histHtml,
      /<div class="rounded-lg border bg-indigo-50 p-2 text-center"><div class="text-lg font-bold text-indigo-600">187<\/div>/,
    );
    // Hit-rate tile preserves 90.91% with coverage tooltip
    assert.match(
      histHtml,
      /<div class="rounded-lg border bg-cyan-50 p-2 text-center" title="Covered requests: 1 \/ 2"><div class="text-lg font-bold text-cyan-600">90\.91%<\/div>/,
    );

    // 2. Invalid historical value (-1) falls back to covered subset (112)
    //    Total tile MUST show "112 *", "(partial)", and the coverage tooltip;
    //    Hit-rate tile MUST still show 90.91% with coverage tooltip.
    const subsetHtml = render(makeSummary({ totalHistoricalInputTokens: -1 }), "en");
    assert.match(
      subsetHtml,
      /<div class="rounded-lg border bg-indigo-50 p-2 text-center" title="Covered requests: 1 \/ 2"><div class="text-lg font-bold text-indigo-600">112 \*<\/div><div class="text-xs text-gray-500">Total Tokens \(partial\)<\/div><\/div>/,
    );
    assert.match(
      subsetHtml,
      /<div class="rounded-lg border bg-cyan-50 p-2 text-center" title="Covered requests: 1 \/ 2"><div class="text-lg font-bold text-cyan-600">90\.91%<\/div>/,
    );

    // 2b. The whole covered-subset card shares one scope: input, output, cache
    // read and cache write tiles all come from the subset, each marked "*",
    // and the note surfaces the FULL-window cache reads for orientation.
    assert.match(
      subsetHtml,
      /<div class="rounded-lg border bg-green-50 p-2 text-center" title="Covered requests: 1 \/ 2"><div class="text-lg font-bold text-green-600">10 \*<\/div><div class="text-xs text-gray-500">Input \(miss\) \(partial\)<\/div><\/div>/,
    );
    assert.match(
      subsetHtml,
      /<div class="rounded-lg border bg-yellow-50 p-2 text-center" title="Covered requests: 1 \/ 2"><div class="text-lg font-bold text-yellow-600">2 \*<\/div><div class="text-xs text-gray-500">Output \(partial\)<\/div><\/div>/,
    );
    assert.match(
      subsetHtml,
      /<div class="rounded-lg border bg-emerald-50 p-2 text-center" title="Covered requests: 1 \/ 2"><div class="text-lg font-bold text-emerald-600">100 \*<\/div><div class="text-xs text-gray-500">Cache Hit \(partial\)<\/div><\/div>/,
    );
    assert.match(
      subsetHtml,
      /<div class="rounded-lg border bg-teal-50 p-2 text-center" title="Covered requests: 1 \/ 2"><div class="text-lg font-bold text-teal-600">12 \*<\/div><div class="text-xs text-gray-500">Cache Create \(partial\)<\/div><\/div>/,
    );
    assert.match(subsetHtml, /cache reads across all successes are <strong>160<\/strong>|are 160/);

    // 2c. Legacy gateways without covered cache writes render the write tile
    // as an honest dash instead of mixing scopes.
    const noWriteHtml = render(
      makeSummary({ totalHistoricalInputTokens: -1, coveredCacheCreationTokens: undefined }),
      "en",
    );
    assert.match(
      noWriteHtml,
      /<div class="rounded-lg border bg-teal-50 p-2 text-center" title="Covered requests: 1 \/ 2"><div class="text-lg font-bold text-teal-600">—<\/div>/,
    );

    // 3. Exact accounting (effectiveInputTokens present): unmarked total, exact hit rate, no coverage tooltip
    const exactHtml = render(makeSummary({ totalEffectiveInputTokens: 160 }), "en");
    assert.match(
      exactHtml,
      /<div class="rounded-lg border bg-indigo-50 p-2 text-center"><div class="text-lg font-bold text-indigo-600">167<\/div><div class="text-xs text-gray-500">Total Tokens<\/div><\/div>/,
    );
    assert.match(
      exactHtml,
      /<div class="rounded-lg border bg-cyan-50 p-2 text-center"><div class="text-lg font-bold text-cyan-600">100\.00%<\/div>/,
    );

    // 4. Unaccountable & no covered subset: honest dash on both total and hit-rate tiles, no markers
    const noneHtml = render(
      makeSummary({ totalHistoricalInputTokens: null, coveredRequests: 0 }),
      "en",
    );
    assert.match(
      noneHtml,
      /<div class="rounded-lg border bg-indigo-50 p-2 text-center"><div class="text-lg font-bold text-indigo-600">—<\/div><div class="text-xs text-gray-500">Total Tokens<\/div><\/div>/,
    );
    assert.match(
      noneHtml,
      /<div class="rounded-lg border bg-cyan-50 p-2 text-center"><div class="text-lg font-bold text-cyan-600">—<\/div>/,
    );
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Charts. Fixtures mirror the live gateway shape: every raw sum is a plain
// number (the SQL COALESCEs it), while effectiveInputTokens /
// historicalInputTokens are the nullable fail-closed columns.
// ---------------------------------------------------------------------------

/** Gateway-resolved inclusive sum: complete, must never carry a "*" marker. */
const exactBucket = {
  inputTokens: 100, effectiveInputTokens: 200, cacheReadInputTokens: 50,
  outputTokens: 10, count: 3, successCount: 3,
};
/** Recovered historical sum: also complete, also never marked. */
const historicalBucket = {
  inputTokens: 90, effectiveInputTokens: null, historicalInputTokens: 120,
  cacheReadInputTokens: 5, outputTokens: 20, count: 2, successCount: 2,
};
// Live evidence shape: 2 of 1137 successes had no confirmable input, so the
// bucket's effective sum is NULL while the covered subset carries the numbers.
// Raw output / cache reads deliberately DIFFER from the covered subset so a
// test can tell which caliber it is looking at.
const subsetBucket = {
  inputTokens: 0, effectiveInputTokens: null, historicalInputTokens: null,
  outputTokens: 730000, cacheReadInputTokens: 259000000, count: 1137,
  coveredRequests: 1135, successCount: 1137,
  coveredInputTokens: 268437549, coveredOutputTokens: 729773, coveredCacheReadTokens: 258922025,
};
/** Input unknown and no subset at all: cache reads + output stay complete. */
const unknownInputBucket = {
  inputTokens: 1, effectiveInputTokens: null, historicalInputTokens: null,
  cacheReadInputTokens: 40, outputTokens: 5, count: 1, coveredRequests: 0,
};
/** OutputTokens missing outright: must render as a dash, never as 0. */
const unmeasurableBucket = {
  inputTokens: 1, effectiveInputTokens: null, historicalInputTokens: null,
  cacheReadInputTokens: 9, count: 1, coveredRequests: 0,
};

const summaryWith = (byDay: Record<string, unknown>, byModel: Record<string, unknown> = {}) =>
  makeSummary({ byDay, byModel });

/**
 * The tooltip body belonging to one bucket. The breakdown always opens with the
 * bucket title as its first child, so anchoring on that (rather than searching
 * for the key anywhere in a block) keeps the row's own trigger text out of it.
 */
function tooltipFor(html: string, key: string): string {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`data-tooltip-body="true"><div[^>]*>${escaped}</div>`).exec(html);
  assert.ok(match, `no tooltip rendered for ${key}`);
  const body = html.slice(match.index + match[0].length).split("</div></div>")[0];
  return body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

/** The compact value printed next to a model ranking row. */
function inlineValueFor(html: string, model: string): { text: string; title: string | undefined } {
  const row = html.split(`title="${model}"`).slice(1)[0];
  assert.ok(row, `no ranking row rendered for ${model}`);
  const cell = /text-gray-500 text-right"(?: title="([^"]*)")?>([^<]*)</.exec(row);
  assert.ok(cell, `no inline value rendered for ${model}`);
  return { title: cell[1], text: cell[2] };
}

test("daily chart states the raw unit it fell back to and marks only the subset bucket", async () => {
  await withCharts(render => {
    const html = render(
      summaryWith({
        "2026-12-19": exactBucket,
        "2026-12-20": subsetBucket,
        "2026-12-21": unknownInputBucket,
      }),
      "daily",
    );

    // One bucket has no total, so the whole chart is drawn in RAW OUTPUT and
    // says so above the bars.
    assert.match(html, /<span>Output<\/span>/);
    assert.doesNotMatch(html, /<span>Total Tokens<\/span>/);

    // Exact bucket: complete figures, so nothing about it may look partial.
    const exact = tooltipFor(html, "2026-12-19");
    assert.equal(exact.includes("*"), false, `exact bucket must not be marked: ${exact}`);
    assert.match(exact, /Input \(cache miss\): 150/);
    assert.match(exact, /Cache Hit: 50/);
    assert.match(exact, /Output: 10/);
    assert.match(exact, /Total Tokens: 210/);
    // Covered-subset bucket: the subset rows carry "*", the raw bar value does not.
    const subset = tooltipFor(html, "2026-12-20");
    assert.match(subset, /Chart value \(Output\): 730\.0k(?!\*)/);
    assert.match(subset, /Input \(cache miss\): 9\.5M \*/);
    assert.match(subset, /Cache Hit: 258\.9M \*/);
    assert.match(subset, /Output: 729\.8k \*/);
    assert.match(subset, /Total Tokens: 269\.2M \*/);
    // The subset is labelled separately with the coverage the gateway reported.
    assert.match(subset, /Covered requests: 1135 \/ 1137/);
    // 730.0k is the largest raw output, so this bucket defines the 100% bar.
    assert.match(html, /style="height:100%"/);

    // Input unknown, no subset: cache reads and output are COMPLETE raw figures,
    // so they must not be marked partial just because the total is missing.
    const unknown = tooltipFor(html, "2026-12-21");
    assert.equal(unknown.includes("*"), false, `unaccountable bucket must not be marked: ${unknown}`);
    assert.match(unknown, /Input \(cache miss\): —/);
    assert.match(unknown, /Cache Hit: 40/);
    assert.match(unknown, /Output: 5/);
    assert.match(unknown, /Total Tokens: —/);
    assert.match(unknown, /Chart value \(Output\): 5(?!\*)/);
    assert.doesNotMatch(unknown, /Covered/);
  });
});

test("daily chart keeps the total unit when every bucket is displayable", async () => {
  await withCharts(render => {
    const html = render(
      summaryWith({ "2026-12-19": exactBucket, "2026-12-20": historicalBucket }),
      "daily",
    );
    assert.match(html, /<span>Total Tokens<\/span>/);
    assert.doesNotMatch(html, /Chart value \(/);
    // A historical-recovered total is complete: no subset marker anywhere.
    assert.equal(html.includes("*"), false, "exact and historical buckets must not be marked");
    assert.match(tooltipFor(html, "2026-12-20"), /Total Tokens: 140/);
  });
});

// Raw caliber and total caliber are only separable here by ratio: the exact
// bucket leads on both (output 10 of 10, total 1010 of 1010), but the subset
// bucket is 50% of the raw maximum and 89% of the total maximum.
const bigTotalSmallOutput = {
  inputTokens: 100, effectiveInputTokens: 1000, cacheReadInputTokens: 0,
  outputTokens: 10, count: 1, successCount: 1,
};
const smallTotalBigCoveredOutput = {
  inputTokens: 0, effectiveInputTokens: null, historicalInputTokens: null,
  cacheReadInputTokens: 2, outputTokens: 5, count: 2,
  coveredRequests: 2, successCount: 2,
  coveredInputTokens: 895, coveredOutputTokens: 4, coveredCacheReadTokens: 1,
};

test("fallback bar heights read the raw unit, not each bucket total", async () => {
  await withCharts(render => {
    const html = render(
      summaryWith({
        "2026-12-19": bigTotalSmallOutput,
        "2026-12-20": smallTotalBigCoveredOutput,
        // The bucket that forces the fallback: no total at all.
        "2026-12-21": unmeasurableBucket,
      }),
      "daily",
    );
    // Bars are ordered like the dates, so the heights come out in the same order.
    const heights = [...html.matchAll(/height:([\d.]+)%/g)].map(m => m[1]);
    assert.deepEqual(heights, ["100", "50", "0"]);
    // Drawing each bucket's own total instead would have put 12-20 at
    // 899/1010 = 89.01%, so the two calibers are provably distinct here.
    assert.equal(tooltipFor(html, "2026-12-19").includes("*"), false);
    assert.match(tooltipFor(html, "2026-12-20"), /Total Tokens: 899 \*/);
  });
});

test("model chart never claims its complete raw fallback value is a subset", async () => {
  await withCharts(render => {
    const html = render(
      summaryWith({}, {
        "m-exact": exactBucket,
        "m-subset": subsetBucket,
        "m-unknown": unknownInputBucket,
        "m-unmeasurable": unmeasurableBucket,
      }),
      "model",
    );

    // The heading already names the raw caliber the ranking is drawn in.
    assert.match(html, /Ranked by cache reads \+ output \(historical input totals unavailable\)/);

    // m-subset ranks first on 259000000 + 730000 = 259.7M, a COMPLETE raw
    // figure: the inline value it is ranked and read by must not carry "*".
    assert.equal(inlineValueFor(html, "m-subset").text, "259.7M");
    assert.equal(inlineValueFor(html, "m-subset").title, "259,730,000");
    // ...while its tooltip still labels the covered subset separately, marked.
    const subset = tooltipFor(html, "m-subset");
    assert.match(subset, /Chart value \(cache reads \+ output\): 259\.7M(?!\*)/);
    assert.match(subset, /Total Tokens: 269\.2M \*/);
    assert.match(subset, /Covered requests: 1135 \/ 1137/);
    assert.match(subset, /Requests: 1137/);

    // Complete buckets render unmarked.
    assert.equal(inlineValueFor(html, "m-exact").text, "60");
    assert.equal(tooltipFor(html, "m-exact").includes("*"), false);
    assert.match(tooltipFor(html, "m-exact"), /Total Tokens: 210/);

    // Unknown is a dash, never a fabricated 0.
    const unmeasurable = inlineValueFor(html, "m-unmeasurable");
    assert.equal(unmeasurable.text, "—");
    assert.equal(unmeasurable.title, undefined);
    assert.doesNotMatch(html, /text-right"[^>]*>0</);
    const unknownTip = tooltipFor(html, "m-unknown");
    assert.match(unknownTip, /Input \(cache miss\): —/);
    assert.match(unknownTip, /Cache Hit: 40/);
    assert.equal(unknownTip.includes("*"), false, `raw figures must not be marked: ${unknownTip}`);
    const unmeasurableTip = tooltipFor(html, "m-unmeasurable");
    assert.match(unmeasurableTip, /Output: —/);
    assert.match(unmeasurableTip, /Cache Hit: 9/);
    assert.match(unmeasurableTip, /Chart value \(cache reads \+ output\): —/);
  });
});

test("model chart marks the inline value only when the bar itself is a subset", async () => {
  await withCharts(render => {
    // Every bucket can produce a total, so the chart stays in total caliber and
    // the bar height really is the covered subset -> the inline value is marked.
    const html = render(
      summaryWith({}, { "m-subset": subsetBucket, "m-exact": exactBucket }),
      "model",
    );
    assert.match(html, /<h2[^>]*>Total Tokens<\/h2>/);
    assert.equal(inlineValueFor(html, "m-subset").text, "269.2M *");
    assert.equal(inlineValueFor(html, "m-subset").title, "269,167,322");
    assert.equal(inlineValueFor(html, "m-exact").text, "210");
    // No chart-value row needed: the total row already is the bar value.
    assert.doesNotMatch(html, /Chart value \(/);
  });
});

test("a covered subset without a denominator is still labelled as a subset", async () => {
  await withCharts(render => {
    const { successCount: _omit, ...noDenominator } = subsetBucket;
    const html = render(
      summaryWith({ "2026-12-20": noDenominator, "2026-12-21": unknownInputBucket }),
      "daily",
    );
    const tip = tooltipFor(html, "2026-12-20");
    // Marking survives the missing denominator...
    assert.match(tip, /Total Tokens: 269\.2M \*/);
    // ...and is explained without inventing a ratio.
    assert.match(tip, /Marked values cover only the confirmable requests/);
    assert.doesNotMatch(tip, /Covered requests:/);
  });
});

test("chart subset wording is translated", async () => {
  await withCharts(render => {
    const { successCount: _omit, ...noDenominator } = subsetBucket;
    const en = render(summaryWith({ "2026-12-20": subsetBucket, "2026-12-21": unknownInputBucket }), "daily");
    const zh = render(summaryWith({ "2026-12-20": noDenominator, "2026-12-21": unknownInputBucket }), "daily", 10, "zh");
    assert.match(tooltipFor(en, "2026-12-20"), /Chart value \(Output\)/);
    assert.match(tooltipFor(zh, "2026-12-20"), /图表数值（输出）/);
    assert.match(tooltipFor(zh, "2026-12-20"), /标记 \* 的数值仅覆盖可核算的请求/);
    assert.match(tooltipFor(zh, "2026-12-20"), /总 Token: 269\.2M \*/);
    assert.match(tooltipFor(zh, "2026-12-21"), /缓存命中: 40/);
    // The zh marker wording uses the same ASCII asterisk the DOM prints.
    assert.doesNotMatch(zh, /＊/);
  });
});

test("a model bucket without a request count omits the count row instead of printing 0", async () => {
  await withCharts(render => {
    const { count: _omit, ...noCount } = subsetBucket;
    const html = render(summaryWith({}, { "model-no-count": noCount, "model-exact": exactBucket }), "model");
    // "unknown" must not be dressed up as "0 requests", which would read as a
    // real measurement on a gateway that never reported one.
    assert.doesNotMatch(tooltipFor(html, "model-no-count"), /Requests:/);
    assert.match(tooltipFor(html, "model-exact"), /Requests: 3/);
  });
});

test("empty buckets render nothing instead of a zeroed chart", async () => {
  await withCharts(render => {
    assert.equal(render(summaryWith({}, {}), "daily"), "");
    assert.match(render(summaryWith({}, {}), "model"), /No model usage for the selected filters/);
    assert.doesNotMatch(render(summaryWith({}, {}), "model"), /text-right"[^>]*>0/);
  });
});

/**
 * Wiring guard. `UsageStats` only reaches a summary through a gateway fetch, and
 * react-dom/server never runs effects, so no static render can observe the
 * parent passing its own state into the chart. Asserting the call site here keeps
 * the chart from being silently re-inlined (which is where the wrong partial
 * marker came from in the first place).
 */
test("UsageStats delegates both charts to the tested component instead of inlining them", () => {
  const source = fs.readFileSync(path.join(uiRoot, "src/components/UsageStats.tsx"), "utf8");
  assert.match(
    source,
    /<UsageCharts\s+summary=\{summary\}\s+view=\{chartView\}\s+modelLimit=\{modelLimit\}\s*\/>/,
  );
  // The only caliber logic lives in the helper / UsageCharts, not at the call site.
  assert.equal((source.match(/buildUsageChartSeries\(/g) ?? []).length, 2, "one helper call per chart, no more");
  assert.doesNotMatch(source, /usesTotalUnit|chartTokens/);
});
