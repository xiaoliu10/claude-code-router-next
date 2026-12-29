
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureRateLimitHeaders } from "../services/rate-limit";
import Server from "../server";
import { registerAdminRoutes } from "../ccr/admin-routes";
import { getQuotaAdapter } from "../services/quota-adapters";
import { clearQuotaStore, storeQuotaResult } from "../services/quota-store";
import type { LLMProvider } from "../types/llm";

// Dedicated CCR_CONFIG_DIR for this test file so parallel vitest workers do
// not share a usage.sqlite file and race on schema creation (SQLITE_BUSY).
const testHome = vi.hoisted(() => {
  const dir = (process.env.TMPDIR || "/tmp") + "/ccr-kimi-plan-api-" + process.pid;
  process.env.CCR_CONFIG_DIR = dir;
  // Create eagerly (synchronous node builtin is available inside hoisted) so
  // HOME_DIR-relative writes always have their directory.
  require("node:fs").mkdirSync(dir, { recursive: true });
  return dir;
});

const { readConfigFileMock } = vi.hoisted(() => ({ readConfigFileMock: vi.fn() }));
vi.mock("../ccr/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ccr/config")>();
  return { ...actual, readConfigFile: readConfigFileMock };
});

const originalFetch = globalThis.fetch;
const future5h = new Date(Date.now() + 5 * 3600_000).toISOString();
const future7d = new Date(Date.now() + 7 * 86400_000).toISOString();
const future30d = new Date(Date.now() + 30 * 86400_000).toISOString();

async function buildRuntime(providers: any[]) {
  const config = { PORT: 0, APIKEY: "secret", Providers: providers, Router: {} };
  readConfigFileMock.mockResolvedValue({ Providers: providers, Router: {} });
  const server: any = new Server({
    logger: false,
    useJsonFile: false,
    initialConfig: {
      providers: providers as any,
      Router: {},
      HOST: "127.0.0.1",
      PORT: 0,
      ACTIVE_PROBE_ENABLED: false,
    },
  });
  await server.ready();
  await registerAdminRoutes(server, config);
  await server.registerNamespace("/");
  await server.app.ready();
  return server;
}

async function probeKimi(body: unknown): Promise<any> {
  globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
  const provider = {
    name: "kimi", baseUrl: "https://api.kimi.com/coding/v1", apiKey: "test-key", models: [],
  } as LLMProvider;
  const result = await getQuotaAdapter(provider.baseUrl, provider)!.queryQuota(provider, 1000);
  expect(result).not.toBeNull();
  return result!;
}

describe("quota-store restore guard against a real pre-upgrade persistence file", () => {
  const persistFile = join(testHome, "runtime", "quota-store.json");
  const future = new Date(Date.now() + 6 * 86400_000).toISOString();
  const kimiLegacy = { provider: "kimi", capturedAt: Date.now() - 60_000,
    limitDaily: 100, usedDailyBalance: 31, resetTime: future,
    totalBalance: 100, usedBalance: 0, remainingBalance: 100, resetTime7d: future };
  const zhipu = { provider: "zhipu", capturedAt: Date.now() - 60_000, totalBalance: 48.04, currency: "CNY" };

  it("drops the fake-7d Kimi entry (no quotaKind) through the config resolver", async () => {
    mkdirSync(join(testHome, "runtime"), { recursive: true });
    writeFileSync(persistFile, JSON.stringify([kimiLegacy, zhipu]));
    vi.resetModules();
    const store = await import("../services/quota-store");
    store.initQuotaStorePersistence((name) => (name === "kimi" ? "kimi" : undefined));
    expect(store.getQuotaResult("kimi")).toBeUndefined();
    expect(store.getQuotaResult("zhipu")).toMatchObject({ totalBalance: 48.04 });
    // The seeded pre-upgrade fixture must not contain provider endpoints.
    expect(JSON.stringify([kimiLegacy, zhipu])).not.toContain("api.kimi.com");
  });

  it("keeps the entry best-effort when no resolver identifies the provider", async () => {
    // Independent fixture for THIS case — never rely on the previous test's
    // file side effects.
    mkdirSync(join(testHome, "runtime"), { recursive: true });
    writeFileSync(persistFile, JSON.stringify([kimiLegacy, zhipu]));
    vi.resetModules();
    const store = await import("../services/quota-store");
    store.initQuotaStorePersistence();
    // Pre-upgrade entry without quotaKind and without a resolver cannot be
    // classified — it is restored rather than guessed away. (The quota route
    // still renders its stale figures for ONE probe cycle, which is the
    // documented best-effort boundary.)
    expect(store.getQuotaResult("kimi")).toMatchObject({ totalBalance: 100 });
  });
});

describe("GET /api/providers/quota with upstream-declared planWindows", () => {
  beforeAll(() => {
    mkdirSync(testHome, { recursive: true });
  });

  afterAll(() => {
    rmSync(testHome, { recursive: true, force: true });
  });
  afterEach(async () => {
    globalThis.fetch = originalFetch;
    clearQuotaStore();
    vi.restoreAllMocks();
  });

  it("projects legacy 5h+30d plans without 7d leakage from local tokens or local config limits", async () => {
    const providers = [{
      name: "kimi",
      api_base_url: "https://api.kimi.com/coding/v1/chat/completions",
      api_key: "test-key",
      models: ["kimi-for-coding"],
      quota: { limit5h: 50, limit7d: 999, limit30d: 777 },
    }];
    const server = await buildRuntime(providers);
    try {
      const figures = await probeKimi({
        limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", used: "31", remaining: "69", resetTime: future5h } }],
        usage: { limit: "100", remaining: "100", resetTime: future7d },
        usages: {
          limit_5h: { used_ratio: 0.3113, reset_time: future5h },
          limit_month_total: { used_ratio: 0.0794, reset_time: future30d },
        },
      });
      storeQuotaResult("kimi", figures, "kimi");

      const res = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
      expect(res.statusCode).toBe(200);
      const row = res.json().quotas.find((q: any) => q.provider === "kimi");
      expect(row.planWindows).toEqual(["5h", "30d"]);
      expect(row.limit5h).toBe(100);
      expect(row.used5h).toBe(31);
      expect(row.reset5h).toBe(future5h);
      expect(row.limit30d).toBe(100);
      expect(row.used30d).toBeCloseTo(7.94, 6);
      expect(row.reset30d).toBe(future30d);
      expect(row.limit7d).toBeUndefined();
      expect(row.reset7d).toBeUndefined();
      expect(row.type7d).toBeUndefined();
      expect(row.used7d).toBe(0);
    } finally {
      await server.app.close();
    }
  });

  it("projects 5h+7d plans for new subscriptions and hides stale 30d/local 30d slots", async () => {
    const providers = [{
      name: "kimi",
      api_base_url: "https://api.kimi.com/coding/v1/chat/completions",
      api_key: "test-key",
      models: ["kimi-for-coding"],
      quota: { limit30d: 123 },
    }];
    const server = await buildRuntime(providers);
    try {
      const figures = await probeKimi({
        limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", used: "12", resetTime: future5h } }],
        usages: {
          limit_5h: { used_ratio: 0.12, reset_time: future5h },
          limit_7d: { used_ratio: 0.4, reset_time: future7d },
        },
      });
      storeQuotaResult("kimi", figures, "kimi");

      const res = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
      expect(res.statusCode).toBe(200);
      const row = res.json().quotas.find((q: any) => q.provider === "kimi");
      expect(row.planWindows).toEqual(["5h", "7d"]);
      expect(row.used5h).toBe(12);
      expect(row.limit5h).toBe(100);
      expect(row.used7d).toBe(40);
      expect(row.limit7d).toBe(100);
      expect(row.reset7d).toBe(future7d);
      expect(row.limit30d).toBeUndefined();
      expect(row.used30d).toBeUndefined();

      // An expired monthly sample is declared but not publishable: the 30d
      // slot must be cleared atomically, never rendered as 0%.
      const staleMonthly = { ...figures, limitMonthly: 100, usedMonthlyBalance: 100,
        resetTimeMonthly: new Date(Date.now() - 3600_000).toISOString(),
        planWindows: ["5h", "7d", "30d"] } as any;
      storeQuotaResult("kimi", staleMonthly);
      const res2 = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
      const row2 = res2.json().quotas.find((q: any) => q.provider === "kimi");
      expect(row2.planWindows).toEqual(["5h", "7d", "30d"]);
      expect(row2.limit30d).toBeUndefined();
      expect(row2.used30d).toBeUndefined();
      expect(row2.reset30d).toBeUndefined();
      expect(row2.limit7d).toBe(100);
      expect(row2.used7d).toBe(40);
    } finally {
      await server.app.close();
    }
  });

  it("never mixes header usage with an upstream limit on another scale when upstream omits usage", async () => {
    const server = await buildRuntime([{
      name: "kimi", api_base_url: "https://api.kimi.com/coding/v1/chat/completions",
      api_key: "test-key", models: ["kimi-for-coding"], quota: { limit5h: 77, limit7d: 888 },
    }]);
    try {
      captureRateLimitHeaders("kimi", "https://api.kimi.com/coding/v1", {
        "x-ratelimit-limit": "1000",
        "x-ratelimit-remaining": "900",
        "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
      });
      // 5h detail only carries limit=50 (usage omitted); limit_5h usage entry has none.
      const figures = await probeKimi({
        limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "50", resetTime: future5h } }],
        usages: {
          limit_5h: { reset_time: future5h },
          limit_month_total: { used_ratio: 0.1, reset_time: future30d },
        },
      });
      storeQuotaResult("kimi", figures, "kimi");
      const res = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
      const row = res.json().quotas.find((q: any) => q.provider === "kimi");
      // 5h must publish NOTHING (not header 100/1000, not header-100 with limit 50,
      // not local config limit 77); 30d pair is complete and stays visible.
      expect(row.limit5h).toBeUndefined();
      expect(row.used5h).toBe(0);
      expect(row.reset5h).toBeUndefined();
      expect(row.limit7d).toBeUndefined();
      expect(row.limit30d).toBe(100);
      expect(row.used30d).toBe(10);
    } finally {
      await server.app.close();
    }
  });

  it("never copies a 5h reset into a 7d window that has no reset of its own", async () => {
    const server = await buildRuntime([{
      name: "kimi", api_base_url: "https://api.kimi.com/coding/v1/chat/completions",
      api_key: "test-key", models: ["kimi-for-coding"],
    }]);
    try {
      const figures = await probeKimi({
        limits: [],
        usages: {
          limit_5h: { used_ratio: 0.2, reset_time: future5h },
          limit_7d: { used_ratio: 0.4 },
        },
      });
      expect(figures.resetTime).toBe(future5h);
      expect(figures.resetTime7d).toBeUndefined();
      storeQuotaResult("kimi", figures, "kimi");
      const res = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
      const row = res.json().quotas.find((q: any) => q.provider === "kimi");
      expect(row.planWindows).toEqual(["5h", "7d"]);
      expect(row.used7d).toBe(40);
      expect(row.reset7d).toBeUndefined();
      expect(row.reset5h).toBe(future5h);
    } finally {
      await server.app.close();
    }
  });
});
