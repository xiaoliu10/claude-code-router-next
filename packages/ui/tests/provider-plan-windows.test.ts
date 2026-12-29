
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import i18next from "i18next";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { runnerImport } from "vite";
import type { ProviderQuotaUsage } from "../src/types.ts";

const source = fileURLToPath(new URL("../src/", import.meta.url));
const { module: { ProviderList } } = await runnerImport<typeof import("../src/components/ProviderList.tsx")>(
  source + "components/ProviderList.tsx",
  {
    root: fileURLToPath(new URL("../", import.meta.url)),
    esbuild: { jsx: "automatic" },
    resolve: { alias: { "@": source.replace(/\/$/, "") } },
  },
);

const resources = Object.fromEntries(["en", "zh"].map(lang => [lang, {
  translation: JSON.parse(readFileSync(new URL("../src/locales/" + lang + ".json", import.meta.url), "utf8")),
}]));

async function renderRows(rows: ProviderQuotaUsage[], lang = "en") {
  const i18n = i18next.createInstance();
  await i18n.init({ lng: lang, resources, interpolation: { escapeValue: false } });
  return renderToStaticMarkup(createElement(I18nextProvider, {
    i18n,
    children: createElement(ProviderList, {
      providers: [{ name: "kimi", api_base_url: "https://api.kimi.com/coding/v1", api_key: "", models: ["kimi-for-coding"] }],
      quotaUsages: rows,
      onEdit: () => {}, onRemove: () => {}, onReorder: () => {},
    }),
  }));
}

const future5h = "2099-01-01T05:00:00.000Z";
const future30d = "2099-01-30T05:00:00.000Z";

test("legacy Kimi planWindows 5h+30d renders 5-hour and 30-day and never renders 7-day", async () => {
  const en = await renderRows([{
    provider: "kimi",
    used5h: 31, limit5h: 100, reset5h: future5h, type5h: "rateLimit",
    used7d: 12345,
    used30d: 7.94, limit30d: 100, reset30d: future30d, type30d: "rateLimit",
    planWindows: ["5h", "30d"],
  }]);
  assert.match(en, /5-hour/);
  assert.match(en, /30-day/);
  assert.match(en, /31\.0%/);
  assert.match(en, /7\.9%/);
  assert.doesNotMatch(en, /7-day/);

  const zh = await renderRows([{
    provider: "kimi", used5h: 31, limit5h: 100, used30d: 7.94, limit30d: 100,
    planWindows: ["5h", "30d"],
  }], "zh");
  assert.match(zh, /5小时/);
  assert.match(zh, /30天/);
  assert.doesNotMatch(zh, /7天/);
});

test("new Kimi planWindows 5h+7d renders 5-hour and 7-day and never renders 30-day", async () => {
  const html = await renderRows([{
    provider: "kimi",
    used5h: 12, limit5h: 100,
    used7d: 40, limit7d: 100,
    used30d: 9, limit30d: 100,
    planWindows: ["5h", "7d"],
  }]);
  assert.match(html, /5-hour[\s\S]*12\.0%[\s\S]*7-day[\s\S]*40\.0%/);
  assert.doesNotMatch(html, /30-day/);
});

test("providers without planWindows keep legacy 5h/7d rendering", async () => {
  const html = await renderRows([{
    provider: "kimi", used5h: 10, limit5h: 100, used7d: 20, limit7d: 100,
  }]);
  assert.match(html, /5-hour[\s\S]*10\.0%[\s\S]*7-day[\s\S]*20\.0%/);
  assert.doesNotMatch(html, /30-day/);
});

test("declared slot without a usable pair is hidden like the desktop popup (expired 5h)", async () => {
  const html = await renderRows([{
    provider: "kimi",
    used5h: 0, limit5h: undefined, // atomically cleared: reset passed, no fresh pair
    used30d: 10, limit30d: 100,
    planWindows: ["5h", "30d"],
  }]);
  assert.match(html, /30-day/);
  assert.doesNotMatch(html, /5-hour|--/);
});
