import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Server from "../server";
import { registerAdminRoutes } from "../ccr/admin-routes";
import { loadInstalledPlugins } from "../provider-plugins/loader";
import { ActiveProbeService } from "../services/active-probe";
import { clearQuotaStore, getAllQuotaResults, storeQuotaResult } from "../services/quota-store";
import { parseAliyunTokenPlanUsage } from "../services/quota-adapters";
import {
  hasFreshPluginQuota,
  pollPluginQuota,
  resetPluginQuotaCache,
} from "../services/plugin-quota";

/**
 * The managed-runtime fetchQuota seam: figures returned by a plugin runtime
 * must reach /api/providers/quota through the SAME quota store and 5h/7d
 * mapping as the built-in adapters, with a per-provider 60s TTL so UI refreshes
 * cannot turn into upstream request storms.
 */

const log = { info() {}, warn() {}, error() {} };

// Minimal plugin entry: one managed runtime whose fetchQuota reports whatever
// the test parked on globalThis and counts every invocation. isManaged accepts
// both provider shapes (camelCase LLMProvider and snake_case config entry),
// exactly like the real gemini-oauth runtime detection does.
const PLUGIN_ENTRY = `
const runtime = {
  name: "fake-quota",
  isManaged: (p) => p?.apiKey === "ccr-managed-fake-quota" || p?.api_key === "ccr-managed-fake-quota",
  signRequest: async ({ headers }) => headers,
  fetchQuota: async () => {
    globalThis.__quotaCalls = (globalThis.__quotaCalls || 0) + 1;
    if (globalThis.__quotaThrow) throw new Error("upstream quota boom");
    if (globalThis.__quotaHang) return new Promise(() => {});
    return globalThis.__quotaFigures ?? null;
  },
};
async function activate(ctx) {
  ctx.registerManagedRuntime(runtime);
}
module.exports = { activate };
module.exports.default = { activate };
`;

const FUTURE_ISO = new Date(Date.now() + 60 * 60 * 1000).toISOString();
const FUTURE_ISO_7D = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

const FULL_FIGURES = {
  usedDailyBalance: 30,
  limitDaily: 100,
  resetTime: FUTURE_ISO,
  usedBalance: 12.5,
  totalBalance: 50,
  resetTime7d: FUTURE_ISO_7D,
  currency: "USD",
};

function writePlugin(configDir: string) {
  const dir = join(configDir, "plugins", "fake-quota");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(configDir, "plugins", "plugins.json"),
    JSON.stringify([{ name: "fake-quota", enabled: true }])
  );
  writeFileSync(
    join(dir, "plugin.json"),
    JSON.stringify({ name: "fake-quota", version: "1.0.0", coreApi: "1" })
  );
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "commonjs" }));
  writeFileSync(join(dir, "plugin.js"), PLUGIN_ENTRY);
}

const { readConfigFileMock } = vi.hoisted(() => ({
  readConfigFileMock: vi.fn(),
}));

vi.mock("../ccr/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ccr/config")>();
  return { ...actual, readConfigFile: readConfigFileMock };
});

async function buildAdminRuntime(configDir: string) {
  const config = {
    PORT: 0,
    APIKEY: "secret",
    Providers: [
      {
        name: "fake-sub",
        api_base_url: "https://fake-quota.example/v1/messages",
        api_key: "ccr-managed-fake-quota",
        models: ["m1"],
      },
    ],
    Router: {},
  };

  const server: any = new Server({
    logger: false,
    useJsonFile: false,
    initialConfig: {
      providers: config.Providers,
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

  const result = await loadInstalledPlugins({
    configDir,
    log,
    getServer: () => server,
  });
  expect(result.loaded).toEqual(["fake-quota"]);
  expect(result.failed).toEqual([]);

  readConfigFileMock.mockResolvedValue({ Providers: config.Providers, Router: {} });
  return { server };
}

describe("managed runtime fetchQuota seam", () => {
  let configDir: string;
  let server: Server;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "ccr-plugin-quota-"));
    writePlugin(configDir);
    resetPluginQuotaCache();
    clearQuotaStore();
    (globalThis as any).__quotaCalls = 0;
    (globalThis as any).__quotaFigures = FULL_FIGURES;
    (globalThis as any).__quotaThrow = false;
    readConfigFileMock.mockReset();
  });

  afterEach(async () => {
    await server?.app.close();
    rmSync(configDir, { recursive: true, force: true });
    resetPluginQuotaCache();
    clearQuotaStore();
    delete (globalThis as any).__quotaCalls;
    delete (globalThis as any).__quotaFigures;
    delete (globalThis as any).__quotaThrow;
    delete (globalThis as any).__quotaHang;
  });

  it("merges plugin figures into /api/providers/quota 5h and 7d slots", async () => {
    ({ server } = await buildAdminRuntime(configDir));

    const res = await server.app.inject({
      method: "GET",
      url: "/api/providers/quota",
    });
    expect(res.statusCode).toBe(200);
    expect((globalThis as any).__quotaCalls).toBe(1);

    const quota = res.json().quotas.find((q: any) => q.provider === "fake-sub");
    expect(quota).toBeDefined();
    // Daily figures map to the short (5h) window.
    expect(quota.used5h).toBe(30);
    expect(quota.limit5h).toBe(100);
    expect(quota.reset5h).toBe(FUTURE_ISO);
    expect(quota.type5h).toBe("rateLimit");
    // Balance figures map to the 7d window.
    expect(quota.used7d).toBe(12.5);
    expect(quota.limit7d).toBe(50);
    expect(quota.reset7d).toBe(FUTURE_ISO_7D);
    expect(quota.currency).toBe("USD");
    expect(quota.type7d).toBe("balance");
  });

  it("maps monthly figures into the 30d slot and drops expired monthly samples", async () => {
    ({ server } = await buildAdminRuntime(configDir));
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const future = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    // An expired monthly sample is dropped entirely while the live 7d window
    // stays visible — a stale 100/100 must not read as exhausted.
    (globalThis as any).__quotaFigures = {
      limitMonthly: 100,
      usedMonthlyBalance: 100,
      resetTimeMonthly: past,
      usedBalance: 12.5,
      totalBalance: 50,
      resetTime7d: FUTURE_ISO_7D,
    };
    resetPluginQuotaCache();
    let res = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
    let quota = res.json().quotas.find((q: any) => q.provider === "fake-sub");
    expect(quota.limit30d).toBeUndefined();
    expect(quota.used30d).toBeUndefined();
    expect(quota.reset30d).toBeUndefined();
    expect(quota.used7d).toBe(12.5);
    expect(quota.limit7d).toBe(50);

    // A live monthly-only balance keeps its currency through the route.
    (globalThis as any).__quotaFigures = {
      limitMonthly: 100,
      usedMonthlyBalance: 20,
      currency: "USD",
      resetTimeMonthly: future,
    };
    resetPluginQuotaCache();
    res = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
    quota = res.json().quotas.find((q: any) => q.provider === "fake-sub");
    expect(quota.limit30d).toBe(100);
    expect(quota.used30d).toBe(20);
    expect(quota.type30d).toBe("balance");
    expect(quota.currency).toBe("USD");
    expect(quota.reset30d).toBe(future);
  });

  it("projects keyBudget onto its own field and drops expired samples", async () => {
    ({ server } = await buildAdminRuntime(configDir));
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const future = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    // A live key budget (LiteLLM key 30-day cap) lands on the dedicated
    // keyBudget field with used/limit/reset/currency verbatim — the 5h/7d/30d
    // slots stay untouched so it is never misread as balance or local tokens.
    (globalThis as any).__quotaFigures = {
      keyBudget: { limit: 200, used: 46.5, duration: "30d", resetAt: future, currency: "CNY" },
    };
    resetPluginQuotaCache();
    let res = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
    let quota = res.json().quotas.find((q: any) => q.provider === "fake-sub");
    expect(quota.keyBudget).toEqual({
      limit: 200,
      used: 46.5,
      duration: "30d",
      resetAt: future,
      currency: "CNY",
    });
    expect(quota.limit7d).toBeUndefined();
    expect(quota.limit30d).toBeUndefined();
    expect(quota.currency).toBeUndefined();

    // The real LiteLLM key adapter also mirrors the cap into the shared
    // windows (totalBalance/usedBalance/limitMonthly) for the probe's
    // budget-exhaustion check. The projection must keep them out of the
    // display slots — otherwise the same budget renders once per slot.
    (globalThis as any).__quotaFigures = {
      totalBalance: 200,
      usedBalance: 46.5,
      currency: "CNY",
      limitMonthly: 200,
      usedMonthlyBalance: 46.5,
      resetTimeMonthly: future,
      keyBudget: { limit: 200, used: 46.5, duration: "30d", resetAt: future, currency: "CNY" },
    };
    resetPluginQuotaCache();
    res = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
    quota = res.json().quotas.find((q: any) => q.provider === "fake-sub");
    expect(quota.keyBudget).toEqual({
      limit: 200,
      used: 46.5,
      duration: "30d",
      resetAt: future,
      currency: "CNY",
    });
    expect(quota.limit7d).toBeUndefined();
    expect(quota.used7d).toBe(0);
    expect(quota.limit30d).toBeUndefined();
    expect(quota.reset30d).toBeUndefined();

    // An expired key-budget reset drops the sample: the window already rolled
    // over, so its used figure must not render as a stale exhaustion.
    (globalThis as any).__quotaFigures = {
      keyBudget: { limit: 200, used: 200, resetAt: past },
    };
    resetPluginQuotaCache();
    res = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
    quota = res.json().quotas.find((q: any) => q.provider === "fake-sub");
    expect(quota.keyBudget).toBeUndefined();

    // No currency is guessed: a budget without one stays unitless, and junk
    // fields (non-positive limit, unparsable reset) never reach the response.
    (globalThis as any).__quotaFigures = {
      keyBudget: { limit: 50, used: 10, resetAt: "not-a-date" },
    };
    resetPluginQuotaCache();
    res = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
    quota = res.json().quotas.find((q: any) => q.provider === "fake-sub");
    expect(quota.keyBudget).toEqual({ limit: 50, used: 10, currency: undefined });

    (globalThis as any).__quotaFigures = {
      keyBudget: { limit: 0, used: 10 },
    };
    resetPluginQuotaCache();
    res = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
    quota = res.json().quotas.find((q: any) => q.provider === "fake-sub");
    expect(quota.keyBudget).toBeUndefined();
  });

  it("serves the second UI request from the 60s TTL cache without polling again", async () => {
    ({ server } = await buildAdminRuntime(configDir));

    const first = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
    expect(first.statusCode).toBe(200);
    const second = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
    expect(second.statusCode).toBe(200);

    expect((globalThis as any).__quotaCalls).toBe(1);
    // Figures stay served from the quota store even on the cached request.
    const quota = second.json().quotas.find((q: any) => q.provider === "fake-sub");
    expect(quota.used5h).toBe(30);

    // After the cache is dropped (e.g. TTL expiry) the next request polls again.
    resetPluginQuotaCache();
    const third = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
    expect(third.statusCode).toBe(200);
    expect((globalThis as any).__quotaCalls).toBe(2);
  });

  it("degrades to no data when the seam returns null or rejects, without failing the route", async () => {
    ({ server } = await buildAdminRuntime(configDir));

    (globalThis as any).__quotaFigures = null;
    const nullRes = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
    expect(nullRes.statusCode).toBe(200);
    const nullQuota = nullRes.json().quotas.find((q: any) => q.provider === "fake-sub");
    // computeProviderQuota still lists the provider, but no plugin figures
    // leaked into the limit/reset slots.
    expect(nullQuota).toBeDefined();
    expect(nullQuota.limit5h).toBeUndefined();
    expect(nullQuota.reset5h).toBeUndefined();
    expect(nullQuota.limit7d).toBeUndefined();

    resetPluginQuotaCache();
    (globalThis as any).__quotaThrow = true;
    const throwRes = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
    expect(throwRes.statusCode).toBe(200);
    const throwQuota = throwRes.json().quotas.find((q: any) => q.provider === "fake-sub");
    expect(throwQuota.limit5h).toBeUndefined();
    expect(throwQuota.limit7d).toBeUndefined();
  });

  it("polls the seam from the active-probe quota loop into the shared store", async () => {
    ({ server } = await buildAdminRuntime(configDir));

    // LLMProvider-shaped entry, exactly what providerService.getProviders()
    // hands the probe loop in production.
    const managedProvider = {
      name: "fake-sub",
      baseUrl: "https://fake-quota.example/v1/messages",
      apiKey: "ccr-managed-fake-quota",
      models: ["m1"],
    };
    const runtime = server.pluginRegistry.getManagedRuntimeFor(managedProvider);
    expect(runtime?.fetchQuota).toBeTypeOf("function");

    const service = new ActiveProbeService(
      () => [managedProvider as any],
      { enabled: true, quotaProbeIntervalMinutes: 10 },
      undefined,
      log,
      undefined,
      () => runtime
    );

    // runQuotaProbe is private by design; the periodic timer calls it, the test
    // drives one tick directly.
    await (service as any).runQuotaProbe();

    const stored = getAllQuotaResults().find((q) => q.provider === "fake-sub");
    expect(stored).toBeDefined();
    expect(stored?.usedDailyBalance).toBe(30);
    expect(stored?.totalBalance).toBe(50);
    expect((globalThis as any).__quotaCalls).toBe(1);

    // A second tick inside the TTL must not poll again.
    await (service as any).runQuotaProbe();
    expect((globalThis as any).__quotaCalls).toBe(1);
  });

  it("serves stored figures within the inline budget when the seam hangs", async () => {
    ({ server } = await buildAdminRuntime(configDir));

    // Seed the store so the budget path has figures to serve while the poll
    // is still in flight.
    storeQuotaResult("fake-sub", FULL_FIGURES);
    (globalThis as any).__quotaHang = true;
    resetPluginQuotaCache();

    const started = Date.now();
    const res = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
    const elapsed = Date.now() - started;
    expect(res.statusCode).toBe(200);
    // The route must not wait out a hung seam: inline budget plus margin.
    expect(elapsed).toBeLessThan(4_000);
    const quota = res.json().quotas.find((q: any) => q.provider === "fake-sub");
    expect(quota.used5h).toBe(FULL_FIGURES.usedDailyBalance);
  });
});

describe("plugin quota TTL cache (unit)", () => {
  const provider = { name: "p", apiKey: "ccr-managed-p" } as any;

  beforeEach(() => {
    resetPluginQuotaCache();
    clearQuotaStore();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    resetPluginQuotaCache();
    clearQuotaStore();
  });

  it("reports freshness only inside the TTL window and stores figures on success", async () => {
    const fetchQuota = vi.fn(async () => ({ usedDailyBalance: 1, limitDaily: 2 }));
    const runtime = { fetchQuota };

    await pollPluginQuota("p", provider, runtime);
    expect(hasFreshPluginQuota("p")).toBe(true);
    vi.advanceTimersByTime(59_999);
    expect(hasFreshPluginQuota("p")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(hasFreshPluginQuota("p")).toBe(false);
    expect(fetchQuota).toHaveBeenCalledTimes(1);

    // Fresh entry: no second upstream call even when polled again.
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    await pollPluginQuota("p", provider, runtime);
    expect(fetchQuota).toHaveBeenCalledTimes(1);

    // Expired entry: polls again.
    vi.advanceTimersByTime(60_000);
    await pollPluginQuota("p", provider, runtime);
    expect(fetchQuota).toHaveBeenCalledTimes(2);

    const stored = getAllQuotaResults().find((q) => q.provider === "p");
    expect(stored?.usedDailyBalance).toBe(1);
    expect(stored?.limitDaily).toBe(2);
  });

  it("coalesces concurrent polls and backs off after a rejection", async () => {
    let resolveQuota: (value: any) => void = () => {};
    const fetchQuota = vi.fn(
      () => new Promise<any>((resolve) => { resolveQuota = resolve; })
    );
    const runtime = { fetchQuota };

    const first = pollPluginQuota("p", provider, runtime);
    const second = pollPluginQuota("p", provider, runtime);
    resolveQuota({ usedBalance: 5 });
    await Promise.all([first, second]);

    // One upstream call served both callers.
    expect(fetchQuota).toHaveBeenCalledTimes(1);
    expect(hasFreshPluginQuota("p")).toBe(true);
    expect(getAllQuotaResults().find((q) => q.provider === "p")?.usedBalance).toBe(5);

    // A rejected seam still stamps the TTL and never throws to the caller.
    resetPluginQuotaCache();
    const failing = { fetchQuota: vi.fn(async () => Promise.reject(new Error("boom"))) };
    await expect(pollPluginQuota("p", provider, failing)).resolves.toBeUndefined();
    expect(hasFreshPluginQuota("p")).toBe(true);
    await pollPluginQuota("p", provider, failing);
    expect(failing.fetchQuota).toHaveBeenCalledTimes(1);
  });

  it("ignores runtimes without the seam and empty provider names", async () => {
    const fetchQuota = vi.fn(async () => null);
    await pollPluginQuota("p", provider, {});
    expect(fetchQuota).not.toHaveBeenCalled();
    await pollPluginQuota("", provider, { fetchQuota });
    expect(fetchQuota).not.toHaveBeenCalled();
    // A null result stamps the TTL (failure/no-data backoff) but stores nothing.
    await pollPluginQuota("p", provider, { fetchQuota });
    expect(fetchQuota).toHaveBeenCalledTimes(1);
    expect(getAllQuotaResults().find((q) => q.provider === "p")).toBeUndefined();
    expect(hasFreshPluginQuota("p")).toBe(true);
  });
});

describe("Aliyun monthly reset does not leak into 5h/7d projections", () => {
  let configDir: string;
  let server: Server;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "ccr-aliyun-monthly-"));
    writePlugin(configDir);
    resetPluginQuotaCache();
    clearQuotaStore();
    (globalThis as any).__quotaCalls = 0;
    (globalThis as any).__quotaThrow = false;
    readConfigFileMock.mockReset();
  });

  afterEach(async () => {
    await server?.app.close();
    rmSync(configDir, { recursive: true, force: true });
    resetPluginQuotaCache();
    clearQuotaStore();
    delete (globalThis as any).__quotaCalls;
    delete (globalThis as any).__quotaFigures;
    delete (globalThis as any).__quotaThrow;
  });

  // Feed the REAL Aliyun parser, then the store, then the route — the same path
  // the adapter uses. Injecting hand-built figures would bypass the parser and
  // let a monthly->resetTime leak pass unnoticed.
  const rowFromUsage = async (usage: Record<string, unknown>) => {
    const parsed = parseAliyunTokenPlanUsage({ data: { DataV2: { data: { data: usage } } } });
    (globalThis as any).__quotaFigures = parsed;
    ({ server } = await buildAdminRuntime(configDir));
    const res = await server.app.inject({ method: "GET", url: "/api/providers/quota" });
    expect(res.statusCode).toBe(200);
    return res.json().quotas.find((q: any) => q.provider === "fake-sub");
  };

  it("publishes a monthly-only reset as reset30d, never as reset7d", async () => {
    const monthlyMs = Date.now() + 20 * 24 * 60 * 60 * 1000;
    const monthly = new Date(monthlyMs).toISOString();
    const quota = await rowFromUsage({ per1MonthPercentage: 0.5, per1MonthResetTime: monthlyMs });
    expect(quota.used30d).toBe(50);
    expect(quota.limit30d).toBe(100);
    expect(quota.reset30d).toBe(monthly);
    expect(quota.reset7d).toBeUndefined();
    expect(quota.reset5h).toBeUndefined();
  });

  it("never publishes a monthly reset as reset5h for a 5h sample without its own reset", async () => {
    const monthlyMs = Date.now() + 20 * 24 * 60 * 60 * 1000;
    const monthly = new Date(monthlyMs).toISOString();
    const quota = await rowFromUsage({ per5HourPercentage: 0.25, per1MonthPercentage: 0.5, per1MonthResetTime: monthlyMs });
    expect(quota.used5h).toBe(25);
    expect(quota.limit5h).toBe(100);
    expect(quota.reset5h).toBeUndefined();
    expect(quota.reset30d).toBe(monthly);
  });

  it("keeps 5h usage alive when the monthly window has already expired", async () => {
    const pastMs = Date.now() - 24 * 60 * 60 * 1000;
    const quota = await rowFromUsage({ per5HourPercentage: 0.25, per1MonthPercentage: 1, per1MonthResetTime: pastMs });
    // The expired monthly sample is dropped, but it must not age out the 5h row.
    expect(quota.used5h).toBe(25);
    expect(quota.limit5h).toBe(100);
    expect(quota.used30d).toBeUndefined();
    expect(quota.limit30d).toBeUndefined();
  });
});
