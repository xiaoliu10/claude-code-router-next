
import { describe, expect, it } from "vitest";
import { getQuotaWindowExhaustion, parseAliyunTokenPlanUsage } from "../services/quota-adapters";
import { shouldRestorePersistedQuota, storeQuotaResult, getQuotaResult, clearQuotaStore } from "../services/quota-store";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const future = (ms: number) => new Date(NOW + ms).toISOString();
const past = (ms: number) => new Date(NOW - ms).toISOString();

describe("getQuotaWindowExhaustion", () => {
  it("reports 5h exhaustion only when used >= limit and reset is live", () => {
    expect(getQuotaWindowExhaustion({
      limitDaily: 100, usedDailyBalance: 100, resetTime: future(60_000),
    }, NOW)?.window).toBe("5h");
    expect(getQuotaWindowExhaustion({
      limitDaily: 100, usedDailyBalance: 99.996, resetTime: future(60_000),
    }, NOW)).toBeNull();
    // Stale 5h window: reset already passed — must NOT count as exhausted.
    expect(getQuotaWindowExhaustion({
      limitDaily: 100, usedDailyBalance: 100, resetTime: past(60_000),
    }, NOW)).toBeNull();
    // No reset timestamp cannot be aged out: exhaustion stands.
    expect(getQuotaWindowExhaustion({
      limitDaily: 100, usedDailyBalance: 100,
    }, NOW)?.window).toBe("5h");
  });

  it("reports 7d exhaustion with expiry short-circuit", () => {
    expect(getQuotaWindowExhaustion({
      totalBalance: 500, usedBalance: 500, resetTime7d: future(60_000),
    }, NOW)?.window).toBe("7d");
    expect(getQuotaWindowExhaustion({
      totalBalance: 500, usedBalance: 500, resetTime7d: past(1_000),
    }, NOW)).toBeNull();
    expect(getQuotaWindowExhaustion({ totalBalance: 500, usedBalance: 499 }, NOW)).toBeNull();
  });

  it("reports 30d exhaustion only when the plan declares a 30d window", () => {
    expect(getQuotaWindowExhaustion({
      limitMonthly: 100, usedMonthlyBalance: 100, resetTimeMonthly: future(60_000),
      planWindows: ["5h", "30d"],
    }, NOW)?.window).toBe("30d");
    expect(getQuotaWindowExhaustion({
      limitMonthly: 100, usedMonthlyBalance: 100, resetTimeMonthly: past(60_000),
      planWindows: ["5h", "30d"],
    }, NOW)).toBeNull();
    // Undeclared monthly mirrors (budget adapters) keep pre-existing semantics.
    expect(getQuotaWindowExhaustion({
      limitMonthly: 100, usedMonthlyBalance: 100, resetTimeMonthly: future(60_000),
    }, NOW)).toBeNull();
  });

  it("keeps undeclared windows out of the exhaustion check for metadata-carrying samples", () => {
    // A Kimi sample that declares only 5h+30d must not be gated by a stale
    // 7d pair (e.g. a pre-upgrade mirror) hiding in the same object.
    expect(getQuotaWindowExhaustion({
      planWindows: ["5h", "30d"],
      totalBalance: 100, usedBalance: 100,
      limitDaily: 100, usedDailyBalance: 99,
    }, NOW)).toBeNull();
    // Declared and exhausted → gated.
    expect(getQuotaWindowExhaustion({
      planWindows: ["5h", "30d"],
      limitDaily: 100, usedDailyBalance: 100, resetTime: future(60_000),
    }, NOW)?.window).toBe("5h");
    // With no planWindows metadata the 5h/7d checks keep their original
    // unconditional semantics (header/token adapters never declared windows).
    expect(getQuotaWindowExhaustion({
      totalBalance: 100, usedBalance: 100,
    }, NOW)?.window).toBe("7d");
  });

  it("never turns Aliyun percentage monthly caps into routing or breaker gates", () => {
    // fractionToPercent's 2dp rounding maps 0.99996 onto exactly 100 — the
    // declaration gate must keep this pre-existing adapter behaviour from
    // becoming a NEW exhaustion surface (review finding R3).
    const ali = parseAliyunTokenPlanUsage({
      per5HourPercentage: 0.1,
      per1WeekPercentage: 0.2,
      per1MonthPercentage: 0.99996,
      per1MonthResetTime: NOW + 3_600_000,
    });
    expect(ali).toBeTruthy();
    expect(ali?.planWindows).toBeUndefined();
    expect(getQuotaWindowExhaustion(ali, NOW)).toBeNull();
  });

  it("stores only the coarse quota kind, never the provider URL", () => {
    storeQuotaResult("k", { limitDaily: 1 }, "kimi");
    try {
      const stored = getQuotaResult("k");
      expect(stored?.quotaKind).toBe("kimi");
      expect((stored as any)?.baseUrl).toBeUndefined();
      expect(JSON.stringify(stored)).not.toContain("api.kimi.com");
    } finally {
      clearQuotaStore();
    }
  });

  it("drops pre-upgrade Kimi disk entries lacking planWindows while keeping new or other-provider entries", () => {
    const base = { provider: "k", capturedAt: NOW - 60_000, totalBalance: 100, usedBalance: 100 };
    expect(shouldRestorePersistedQuota({ ...base, quotaKind: "kimi" }, NOW)).toBe(false);
    expect(shouldRestorePersistedQuota({ ...base, quotaKind: "kimi", planWindows: ["5h", "30d"] }, NOW)).toBe(true);
    expect(shouldRestorePersistedQuota({ ...base, quotaKind: "other" }, NOW)).toBe(true);
    expect(shouldRestorePersistedQuota({ ...base, quotaKind: "kimi", capturedAt: NOW - 25 * 3600_000 }, NOW)).toBe(false);

    // The REAL pre-upgrade shape has no quotaKind field at all —
    // identification then runs through the caller-supplied resolver.
    const kimiResolver = (name: string) => (name === "k" ? ("kimi" as const) : undefined);
    expect(shouldRestorePersistedQuota(base, NOW, kimiResolver)).toBe(false);
    // Without a resolver (or with one that cannot map the provider) the
    // entry is kept best-effort — never guessed from the provider name.
    expect(shouldRestorePersistedQuota(base, NOW)).toBe(true);
    expect(shouldRestorePersistedQuota(base, NOW, () => undefined)).toBe(true);
    // Other providers resolve to a non-Kimi kind and stay untouched.
    expect(shouldRestorePersistedQuota({ ...base, provider: "z" }, NOW, () => undefined)).toBe(true);
    // A resolver-supplied Kimi kind with planWindows present restores normally.
    expect(
      shouldRestorePersistedQuota({ ...base, planWindows: ["5h", "7d"] }, NOW, kimiResolver)
    ).toBe(true);
  });

  it("never fabricates exhaustion from missing figures", () => {
    expect(getQuotaWindowExhaustion({ limitDaily: 100 }, NOW)).toBeNull();
    expect(getQuotaWindowExhaustion({ usedDailyBalance: 100 }, NOW)).toBeNull();
    expect(getQuotaWindowExhaustion({ limitDaily: 0, usedDailyBalance: 0 }, NOW)).toBeNull();
    expect(getQuotaWindowExhaustion(null, NOW)).toBeNull();
    expect(getQuotaWindowExhaustion(undefined, NOW)).toBeNull();
  });
});
