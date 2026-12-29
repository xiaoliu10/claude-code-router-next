import { afterEach, describe, expect, it, vi } from "vitest";
import { getQuotaAdapter, getQuotaWindowExhaustion } from "../services/quota-adapters";
import type { LLMProvider } from "../types/llm";
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; vi.restoreAllMocks(); });
const provider = { name: "fixture", baseUrl: "https://example.com", apiKey: "test-key", models: [] } as LLMProvider;
async function query(detail: Record<string, unknown>) {
  globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
    limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { ...detail, resetTime: "2100-01-01T05:00:00Z" } }],
    usage: { limit: "100", used: "20", resetTime: "2100-01-08T00:00:00Z" },
  }))) as typeof fetch;
  return getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
}
it("keeps the exhausted 5h window when remaining is omitted", async () => {
  expect(await query({ limit: "100", used: "100" })).toMatchObject({
    limitDaily: 100, usedDailyBalance: 100,
    resetTime: "2100-01-01T05:00:00.000Z",
  });
  // The windowless legacy top-level usage object never becomes a 7d
  // allowance: Kimi removed weekly caps from personal plans entirely.
  const result = await query({ limit: "100", used: "100" });
  expect(result?.totalBalance).toBeUndefined();
  expect(result?.usedBalance).toBeUndefined();
  expect(result?.resetTime7d).toBeUndefined();
});
it.each([0, 25, 120])("uses explicit short-window usage %i", async used => {
  expect(await query({ limit: "100", used: String(used), remaining: "90" })).toMatchObject({ limitDaily: 100, usedDailyBalance: used });
});
it("retains remaining-based compatibility", async () => {
  expect(await query({ limit: "100", remaining: "75" })).toMatchObject({ limitDaily: 100, usedDailyBalance: 25 });
});
it("does not invent usage when only the limit is known", async () => {
  const result = await query({ limit: "100" });
  expect(result?.limitDaily).toBe(100);
  expect(result?.usedDailyBalance).toBeUndefined();
});

describe("KimiCodingPlanQuotaAdapter plan windows (5h / 7d / 30d)", () => {
  const RESET_5H = "2027-01-01T05:00:00.000Z";
  const RESET_7D = "2027-01-08T00:00:00.000Z";
  const RESET_30D = "2027-01-28T07:51:58.000Z";

  function mockPayload(payload: unknown) {
    const spy = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 }));
    globalThis.fetch = spy as unknown as typeof fetch;
    return spy;
  }

  const legacyPlanPayload = {
    limits: [{
      window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
      detail: { limit: "100", used: "31", remaining: "69", resetTime: RESET_5H },
    }],
    // Legacy top-level object on 5h+30d plans is NOT a 7-day allowance.
    usage: { limit: "100", remaining: "100", resetTime: "2027-01-01T06:00:00.000Z" },
    usages: {
      limit_5h: { used_ratio: 0.3113, reset_time: RESET_5H },
      limit_month_total: { used_ratio: 0.0794, reset_time: RESET_30D },
      limit_month_code: { used_ratio: 0.0812, reset_time: RESET_30D },
    },
  };

  it("maps legacy 5h+30d plans without fabricating a 7d window from top-level usage", async () => {
    mockPayload(legacyPlanPayload);
    const result = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
    expect(result).toMatchObject({
      limitDaily: 100,
      usedDailyBalance: 31,
      resetTime: RESET_5H,
      limitMonthly: 100,
      usedMonthlyBalance: expect.closeTo(7.94, 6),
      resetTimeMonthly: RESET_30D,
      planWindows: ["5h", "30d"],
    });
    expect(result?.totalBalance).toBeUndefined();
    expect(result?.usedBalance).toBeUndefined();
    expect(result?.remainingBalance).toBeUndefined();
    expect(result?.resetTime7d).toBeUndefined();
  });

  it("falls back to limit_month_code when limit_month_total is absent", async () => {
    const payload = structuredClone(legacyPlanPayload) as Record<string, any>;
    delete payload.usages.limit_month_total;
    mockPayload(payload);
    const result = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
    expect(result).toMatchObject({ limitMonthly: 100, usedMonthlyBalance: expect.closeTo(8.12, 6), planWindows: ["5h", "30d"] });
    expect(result?.totalBalance).toBeUndefined();
  });

  it("fills 5h usage from usages.limit_5h ratio when detail usage is omitted and keeps 100% ratio", async () => {
    const partial = structuredClone(legacyPlanPayload) as Record<string, any>;
    partial.limits[0].detail = { limit: "100", resetTime: RESET_5H };
    mockPayload(partial);
    const r1 = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
    expect(r1).toMatchObject({ limitDaily: 100, usedDailyBalance: expect.closeTo(31.13, 6), planWindows: ["5h", "30d"] });

    const full = structuredClone(partial) as Record<string, any>;
    full.usages.limit_5h = { used_ratio: 1, reset_time: RESET_5H };
    mockPayload(full);
    const r2 = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
    expect(r2).toMatchObject({ limitDaily: 100, usedDailyBalance: 100 });
  });

  it.each(["limit_7d", "limit_week"])("maps new plans with 7d in usages.%s and ignores conflicting legacy usage", async (key) => {
    const payload = structuredClone(legacyPlanPayload) as Record<string, any>;
    delete payload.usages.limit_month_total;
    delete payload.usages.limit_month_code;
    payload.usages[key] = { used_ratio: 0.42, reset_time: RESET_7D };
    payload.usage = { limit: "100", remaining: "100", used: "0", resetTime: RESET_7D };
    mockPayload(payload);
    const result = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
    expect(result).toMatchObject({
      totalBalance: 100,
      usedBalance: 42,
      resetTime7d: RESET_7D,
      planWindows: ["5h", "7d"],
    });
    expect(result?.limitMonthly).toBeUndefined();
    expect(result?.usedMonthlyBalance).toBeUndefined();
  });

  it("matches windows by duration regardless of limits[] order and keeps real 30d alongside 7d", async () => {
    mockPayload({
      limits: [
        { window: { duration: 10080, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "1000", used: "250", resetTime: RESET_7D } },
        { window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", used: "10", resetTime: RESET_5H } },
      ],
      usages: { limit_month_total: { used_ratio: 0.05, reset_time: RESET_30D } },
    });
    const result = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
    expect(result).toMatchObject({
      limitDaily: 100, usedDailyBalance: 10, resetTime: RESET_5H,
      totalBalance: 1000, usedBalance: 250, resetTime7d: RESET_7D,
      limitMonthly: 100, usedMonthlyBalance: expect.closeTo(5, 6), resetTimeMonthly: RESET_30D,
      planWindows: ["5h", "7d", "30d"],
    });
  });

  it("does not attribute the windowless legacy usage object to any plan window", async () => {
    mockPayload({
      limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", remaining: "80", resetTime: RESET_5H } }],
      usage: { limit: "500", used: "50", resetTime: RESET_7D },
    });
    const result = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
    expect(result).toMatchObject({ limitDaily: 100, usedDailyBalance: 20, planWindows: ["5h"] });
    expect(result?.totalBalance).toBeUndefined();
    expect(result?.usedBalance).toBeUndefined();
    expect(result?.remainingBalance).toBeUndefined();
    expect(result?.resetTime7d).toBeUndefined();
  });

  it("does not round used_ratio into a false exhaustion (0.99996 stays below the cap)", async () => {
    const payload = structuredClone(legacyPlanPayload) as Record<string, any>;
    payload.limits = [];
    delete payload.usages.limit_month_total;
    delete payload.usages.limit_month_code;
    payload.usages.limit_5h = { used_ratio: 0.99996, reset_time: RESET_5H };
    mockPayload(payload);
    const result = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
    expect(result?.limitDaily).toBe(100);
    expect(result?.usedDailyBalance).toBeCloseTo(99.996, 6);
    expect(result?.usedDailyBalance).toBeLessThan(100);
  });

  it("treats empty and non-positive reset timestamps as absent and falls back to usages reset_time", async () => {
    const payload = structuredClone(legacyPlanPayload) as Record<string, any>;
    payload.limits[0].detail = { limit: "100", used: "20", resetTime: "  " };
    payload.usages.limit_5h = { used_ratio: 0.2, reset_time: RESET_5H };
    payload.usages.limit_month_total = { used_ratio: 0.3, reset_time: "" };
    payload.usages.limit_month_code = { used_ratio: 0.3, reset_time: RESET_30D };
    mockPayload(payload);
    const result = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
    expect(result).toMatchObject({
      limitDaily: 100,
      usedDailyBalance: 20,
      resetTime: RESET_5H,
      limitMonthly: 100,
      usedMonthlyBalance: expect.closeTo(30, 6),
    });
    // A blank reset on limit_month_total is left absent (never epoch 1970 and
    // never borrowed from a different sub-window limit_month_code).
    expect(result?.resetTimeMonthly).toBeUndefined();
  });

  it("does not let an empty placeholder usage entry shadow a valid fallback key", async () => {
    const payload = structuredClone(legacyPlanPayload) as Record<string, any>;
    delete payload.usages.limit_month_total;
    delete payload.usages.limit_month_code;
    payload.usages.limit_month_total = { used_ratio: null };
    payload.usage = { limit: "500", used: "50", resetTime: RESET_7D };
    mockPayload(payload);
    const result = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
    // The windowless legacy usage object is never a weekly allowance, so
    // shadowing it is impossible by construction.
    expect(result?.totalBalance).toBeUndefined();
    expect(result?.usedBalance).toBeUndefined();
    expect(result?.limitMonthly).toBeUndefined();
    expect(result?.planWindows).toEqual(["5h"]);
  });

  it("reports an exhausted monthly cap to exhaustion checks without populating 7d balance fields", async () => {
    const payload = structuredClone(legacyPlanPayload) as Record<string, any>;
    delete payload.usages.limit_month_code;
    payload.usages.limit_month_total = { used_ratio: 1, reset_time: RESET_30D };
    mockPayload(payload);
    const result = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
    expect(result).toMatchObject({
      limitMonthly: 100,
      usedMonthlyBalance: 100,
      planWindows: ["5h", "30d"],
    });
    expect(result?.totalBalance).toBeUndefined();
    expect(result?.usedBalance).toBeUndefined();
    expect(getQuotaWindowExhaustion(result, Date.parse(RESET_30D) - 60_000)?.window).toBe("30d");
    expect(getQuotaWindowExhaustion(result, Date.parse(RESET_30D) + 1)).toBeNull();
  });

  it("does not fabricate 7d when the monthly window arrives ONLY through limits[]", async () => {
    mockPayload({
      limits: [
        { window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", used: "31", resetTime: RESET_5H } },
        { window: { duration: 43200, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", used: "8", resetTime: RESET_30D } },
      ],
      // Legacy top-level object with fully-depleted figures: must never be
      // reinterpreted as a weekly allowance once a real monthly window exists.
      usage: { limit: "100", remaining: "0" },
    });
    const result = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
    expect(result).toMatchObject({
      limitDaily: 100, usedDailyBalance: 31,
      limitMonthly: 100, usedMonthlyBalance: expect.closeTo(8, 6), resetTimeMonthly: RESET_30D,
      planWindows: ["5h", "30d"],
    });
    expect(result?.totalBalance).toBeUndefined();
    expect(result?.usedBalance).toBeUndefined();
    expect(result?.remainingBalance).toBeUndefined();
    expect(result?.resetTime7d).toBeUndefined();
    // 8/100 is a healthy declared monthly window — never a fake 7d row and
    // never an exhaustion gate.
    expect(getQuotaWindowExhaustion(result, Date.parse(RESET_30D) - 60_000)).toBeNull();
  });

  it("gates the declared monthly exhaustion (limits[]-only shape) and clears it past the reset", async () => {
    mockPayload({
      limits: [
        { window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", used: "31", resetTime: RESET_5H } },
        { window: { duration: 43200, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", used: "100", resetTime: RESET_30D } },
      ],
      usage: { limit: "100", remaining: "0" },
    });
    const result = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
    expect(result).toMatchObject({ planWindows: ["5h", "30d"] });
    expect(result?.totalBalance).toBeUndefined();
    // A truly exhausted declared monthly window IS the exhaustion signal…
    expect(getQuotaWindowExhaustion(result, Date.parse(RESET_30D) - 60_000)?.window).toBe("30d");
    // …and it clears once the reset passed, before any fresh probe.
    expect(getQuotaWindowExhaustion(result, Date.parse(RESET_30D) + 1)).toBeNull();
  });

  it("prefers the most complete candidate instead of letting limit-only keys shadow usable figures", async () => {
    const payload = structuredClone(legacyPlanPayload) as Record<string, any>;
    payload.usages.limit_month_total = { limit: "100" };
    payload.usages.limit_month_code = { used_ratio: 0.2, reset_time: RESET_30D };
    payload.usages.limit_7d = { limit: "500" };
    payload.usages.limit_week = { used_ratio: 0.4, reset_time: RESET_7D };
    mockPayload(payload);
    const result = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
    expect(result).toMatchObject({
      limitMonthly: 100, usedMonthlyBalance: expect.closeTo(20, 6), resetTimeMonthly: RESET_30D,
      totalBalance: 100, usedBalance: 40, resetTime7d: RESET_7D,
      planWindows: ["5h", "7d", "30d"],
    });
  });

  it("keeps every representable ratio < 1 strictly below the cap; only ratio >= 1 reaches it", async () => {
    for (const [ratio, expectedUsed] of [[0.99996, 99.996], [0.999999999, 99.9999999], [0.99999999999, 99.999999999]] as const) {
      const below = structuredClone(legacyPlanPayload) as Record<string, any>;
      below.limits = [];
      below.usages = { limit_5h: { used_ratio: ratio } };
      mockPayload(below);
      const r1 = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
      expect(r1?.usedDailyBalance).toBe(expectedUsed);
      expect(r1?.usedDailyBalance).toBeLessThan(100);
      expect(getQuotaWindowExhaustion(r1)).toBeNull();
    }

    const cap = structuredClone(legacyPlanPayload) as Record<string, any>;
    cap.limits = [];
    cap.usages = { limit_5h: { used_ratio: 1 } };
    mockPayload(cap);
    const r2 = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
    expect(r2).toMatchObject({ limitDaily: 100, usedDailyBalance: 100 });
    expect(getQuotaWindowExhaustion(r2)?.window).toBe("5h");
  });

  it("treats negative figures as absent instead of fabricating 0% usage or exhaustion", async () => {
    const payload = structuredClone(legacyPlanPayload) as Record<string, any>;
    payload.limits = [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", used: "-5" } }];
    payload.usages.limit_5h = { used_ratio: -0.2 };
    payload.usage = { limit: "500", remaining: "-10" };
    mockPayload(payload);
    const result = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000);
    // Negative usage (any channel) is absent data: the known limit stays, no
    // usage is invented, and the windowless usage object is not promoted.
    expect(result?.usedDailyBalance).toBeUndefined();
    expect(result?.limitDaily).toBe(100);
    expect(result?.usedBalance).toBeUndefined();
    expect(result?.totalBalance).toBeUndefined();
    expect(result?.planWindows).toEqual(["5h", "30d"]);
    expect(getQuotaWindowExhaustion(result)).toBeNull();
  });

  it("requests identity encoding and tolerates malformed reset timestamps", async () => {
    const spy = mockPayload({
      ...legacyPlanPayload,
      limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", used: "20", resetTime: "not-a-date" } }],
    });
    const result = await getQuotaAdapter("https://api.kimi.com/coding/v1")!.queryQuota(provider, 1000, "http://127.0.0.1:7897");
    const init = (spy.mock.calls[0] as unknown[])[1] as RequestInit;
    expect((init.headers as Record<string, string>)["Accept-Encoding"]).toBe("identity");
    expect(result?.limitDaily).toBe(100);
    expect(result?.usedDailyBalance).toBe(20);
    expect(result?.planWindows).toEqual(["5h", "30d"]);
  });
});
