
import { afterEach, describe, expect, it, vi } from "vitest";
import Server from "../server";
import { registerAdminRoutes } from "../ccr/admin-routes";
import { getQuotaAdapter } from "../services/quota-adapters";
import { clearQuotaStore, storeQuotaResult } from "../services/quota-store";
import type { LLMProvider } from "../types/llm";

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

describe("GET /api/providers/quota with upstream-declared planWindows", () => {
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
      storeQuotaResult("kimi", figures);

      const res = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
      expect(res.statusCode).toBe(200);
      const row = res.json().quotas.find((q: any) => q.provider === "kimi");
      expect(row.planWindows).toEqual(["5h", "30d"]);
      expect(row.limit5h).toBe(100);
      expect(row.used5h).toBe(31);
      expect(row.reset5h).toBe(future5h);
      expect(row.limit30d).toBe(100);
      expect(row.used30d).toBe(7.94);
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
      storeQuotaResult("kimi", figures);

      const res = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
      const row = res.json().quotas.find((q: any) => q.provider === "kimi");
      expect(row.planWindows).toEqual(["5h", "7d"]);
      expect(row.used5h).toBe(12);
      expect(row.limit5h).toBe(100);
      expect(row.used7d).toBe(40);
      expect(row.limit7d).toBe(100);
      expect(row.reset7d).toBe(future7d);
      expect(row.limit30d).toBeUndefined();
      expect(row.used30d).toBeUndefined();
    } finally {
      await server.app.close();
    }
  });
});
