import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const uiRoot = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(uiRoot, "../..");
const esbuildBin = path.join(repoRoot, "node_modules/.bin/esbuild");

function loadCompiledSummaryRenderer(): {
  renderSummaryCards: (summary: Record<string, unknown>, lang?: "en" | "zh") => string;
  cleanup: () => void;
} {
  const tmpDir = fs.mkdtempSync(path.join(uiRoot, ".tmp-render-"));
  const stubApiPath = path.join(tmpDir, "api-stub.ts");
  const entryPath = path.join(tmpDir, "entry.tsx");
  const outPath = path.join(tmpDir, "bundle.mjs");

  fs.writeFileSync(
    stubApiPath,
    `export const api = {};\nexport class ApiClient {}\n`,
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
import { UsageSummaryCards, type UsageSummary } from ${JSON.stringify(path.join(uiRoot, "src/components/UsageStats.tsx"))};

export function renderSummaryCards(summary: UsageSummary, lang: "en" | "zh" = "en"): string {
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
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(UsageSummaryCards, { summary }),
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
      `--outfile=${outPath}`,
    ],
    { cwd: uiRoot, stdio: "pipe" },
  );

  return {
    renderSummaryCards: (summary, lang = "en") => {
      // Dynamic import is async; caller awaits loadModule instead.
      throw new Error(`unused sync ${summary} ${lang}`);
    },
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
    outPath,
  } as unknown as {
    renderSummaryCards: (summary: Record<string, unknown>, lang?: "en" | "zh") => string;
    cleanup: () => void;
    outPath: string;
  };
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
  const ctx = loadCompiledSummaryRenderer() as unknown as { outPath: string; cleanup: () => void };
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
