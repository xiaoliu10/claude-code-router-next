
import { afterEach, describe, expect, it, vi } from "vitest";
import Server from "../server";
import { registerAdminRoutes } from "../ccr/admin-routes";
import { getQuotaAdapter } from "../services/quota-adapters";
import { clearQuotaStore, storeQuotaResult } from "../services/quota-store";
import { getHealthStore } from "../services/provider-health";
import type { LLMProvider } from "../types/llm";

const { readConfigFileMock } = vi.hoisted(() => ({ readConfigFileMock: vi.fn() }));
vi.mock("../ccr/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ccr/config")>();
  return { ...actual, readConfigFile: readConfigFileMock };
});

const testHome = vi.hoisted(() => {
  const dir = (process.env.TMPDIR || "/tmp") + "/ccr-stale-quota-router-" + process.pid;
  process.env.CCR_CONFIG_DIR = dir;
  require("node:fs").mkdirSync(dir, { recursive: true });
  return dir;
});

const originalFetch = globalThis.fetch;

async function buildRuntime() {
  const providers = [
    {
      name: "kimi",
      api_base_url: "https://api.kimi.com/coding/v1/chat/completions",
      api_key: "test-key",
      models: ["kimi-for-coding"],
    },
    {
      name: "backup",
      api_base_url: "https://api.example.com/v1/messages",
      api_key: "test-key",
      models: ["backup-model"],
    },
  ];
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

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearQuotaStore();
  vi.restoreAllMocks();
});

describe("routing resumes across a quota window reset without a fresh probe", () => {
  it("lifts an exhaustion breaker once the declared window reset has passed", async () => {
    const server = await buildRuntime();
    try {
      const health = getHealthStore();
      const past30d = new Date(Date.now() - 3600_000).toISOString();
      const live5h = new Date(Date.now() + 3600_000).toISOString();

      // Probe sample: 5h healthy, monthly exhausted-but-already-reset.
      const figures = await probeKimi({
        limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", used: "10", resetTime: live5h } }],
        usages: {
          limit_5h: { used_ratio: 0.1, reset_time: live5h },
          limit_month_total: { used_ratio: 1, reset_time: past30d },
        },
      });
      // Sanity: the sample itself must NOT read as exhausted (reset passed).
      const { getQuotaWindowExhaustion } = await import("../services/quota-adapters");
      expect(getQuotaWindowExhaustion(figures)).toBeNull();

      // A breaker opened earlier (e.g. when the window was still live).
      health.forceOpen("kimi", "kimi-for-coding", "Quota exhausted: monthly cap reached (100/100)");
      expect(health.isAvailable("kimi", "kimi-for-coding")).toBe(false);

      storeQuotaResult("kimi", figures, "kimi");
      // Real routing guard path: diagnoseResolutionFailure runs the same
      // provider/model resolution the router uses, including the quota guard
      // and the stale-breaker lift.
      const { diagnoseResolutionFailure } = await import("../utils/router");
      const providers = [{ name: "kimi", api_base_url: "https://api.kimi.com/coding/v1/chat/completions", api_key: "test-key", models: ["kimi-for-coding"] }];
      // diagnoseResolutionFailure always returns a diagnosis object (it is a
      // failure-explainer, not a validator) — the routing guard must NOT
      // classify this provider as quota-exhausted any more.
      const diagnosis = diagnoseResolutionFailure("kimi,kimi-for-coding", providers);
      expect(diagnosis?.code).not.toBe("quota_exhausted");
      // The stale breaker was lifted by the routing guard.
      expect(health.isAvailable("kimi", "kimi-for-coding")).toBe(true);
    } finally {
      await server.app.close();
      getHealthStore().recover("kimi", "kimi-for-coding");
      getHealthStore().recover("backup", "backup-model");
      require("node:fs").rmSync(testHome, { recursive: true, force: true });
    }
  });

  it("keeps independent cooldowns and non-quota failures untouched", async () => {
    const { liftExpiredQuotaBreaker } = await import("../utils/router");
    const health = getHealthStore();
    try {
      // Rate-limit cooldown must survive.
      health.markRateLimited("p", "m", 300, "429 too many requests");
      liftExpiredQuotaBreaker("p", "m", { planWindows: ["5h"] });
      expect(health.isAvailable("p", "m")).toBe(false);

      // Non-quota failure must survive.
      health.forceOpen("p2", "m", "HTTP 500 upstream failure");
      liftExpiredQuotaBreaker("p2", "m", { planWindows: ["5h"] });
      expect(health.isAvailable("p2", "m")).toBe(false);

      // Still-live exhaustion must survive.
      health.forceOpen("p3", "m", "Quota exhausted: 5h limit reached (100/100)");
      liftExpiredQuotaBreaker("p3", "m", {
        planWindows: ["5h"],
        limitDaily: 100, usedDailyBalance: 100,
        resetTime: new Date(Date.now() + 3600_000).toISOString(),
      });
      expect(health.isAvailable("p3", "m")).toBe(false);

      // Genuinely stale quota breaker IS lifted.
      health.forceOpen("p4", "m", "Quota exhausted: monthly cap reached (100/100)");
      liftExpiredQuotaBreaker("p4", "m", {
        planWindows: ["5h", "30d"],
        limitMonthly: 100, usedMonthlyBalance: 100,
        resetTimeMonthly: new Date(Date.now() - 3600_000).toISOString(),
      });
      expect(health.isAvailable("p4", "m")).toBe(true);

      // Every probe-written exhaustion format lifts, but an upstream error
      // that merely CONTAINS the phrase (a non-probe breaker) must not.
      for (const [provider, err] of [
        ["p5", "Quota exhausted: 5h limit reached (100/100)"],
        ["p6", "Quota exhausted: 7d balance depleted (100/100)"],
        ["p7", "Quota exhausted: monthly cap reached (100/100)"],
      ] as const) {
        health.forceOpen(provider, "m", err);
        liftExpiredQuotaBreaker(provider, "m", { planWindows: ["5h"] });
        expect(health.isAvailable(provider, "m")).toBe(true);
      }
      health.forceOpen("p8", "m", "upstream 503: Quota exhausted for this tenant, retry later");
      liftExpiredQuotaBreaker("p8", "m", { planWindows: ["5h"] });
      expect(health.isAvailable("p8", "m")).toBe(false);
    } finally {
      for (const [p, m] of [["p", "m"], ["p2", "m"], ["p3", "m"], ["p4", "m"], ["p5", "m"], ["p6", "m"], ["p7", "m"], ["p8", "m"]]) {
        health.recover(p, m);
      }
    }
  });
});
