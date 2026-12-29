
import { describe, expect, it } from "vitest";
import { getQuotaWindowExhaustion } from "../services/quota-adapters";
import { shouldRestorePersistedQuota } from "../services/quota-store";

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

  it("reports 30d exhaustion for legacy monthly caps", () => {
    expect(getQuotaWindowExhaustion({
      limitMonthly: 100, usedMonthlyBalance: 100, resetTimeMonthly: future(60_000),
    }, NOW)?.window).toBe("30d");
    expect(getQuotaWindowExhaustion({
      limitMonthly: 100, usedMonthlyBalance: 100, resetTimeMonthly: past(60_000),
    }, NOW)).toBeNull();
  });

  it("drops pre-upgrade Kimi disk entries lacking planWindows while keeping new or other-provider entries", () => {
    const base = { provider: "k", capturedAt: NOW - 60_000, totalBalance: 100, usedBalance: 100 };
    expect(shouldRestorePersistedQuota({ ...base, baseUrl: "https://api.kimi.com/coding/v1" }, NOW)).toBe(false);
    expect(shouldRestorePersistedQuota({ ...base, baseUrl: "https://api.moonshot.cn/v1" }, NOW)).toBe(false);
    expect(shouldRestorePersistedQuota({ ...base, baseUrl: "https://api.kimi.com/v1", planWindows: ["5h", "30d"] }, NOW)).toBe(true);
    expect(shouldRestorePersistedQuota({ ...base, baseUrl: "https://api.example.com/v1" }, NOW)).toBe(true);
    expect(shouldRestorePersistedQuota({ ...base, baseUrl: "https://api.kimi.com/v1", planWindows: ["5h"], capturedAt: NOW - 25 * 3600_000 }, NOW)).toBe(false);

    // The REAL pre-upgrade shape has no baseUrl field at all — identification
    // then runs through the caller-supplied resolver (current config).
    const kimiResolver = (name: string) => (name === "k" ? "https://api.kimi.com/coding/v1" : undefined);
    expect(shouldRestorePersistedQuota(base, NOW, kimiResolver)).toBe(false);
    // Without a resolver (or with one that cannot map the provider) the
    // entry is kept best-effort — never guessed from the provider name.
    expect(shouldRestorePersistedQuota(base, NOW)).toBe(true);
    expect(shouldRestorePersistedQuota(base, NOW, () => undefined)).toBe(true);
    // Other providers resolve to non-Kimi hosts and stay untouched.
    expect(
      shouldRestorePersistedQuota(
        { provider: "z", capturedAt: NOW - 60_000, totalBalance: 50 },
        NOW,
        () => "https://api.z.ai/api/paas/v4"
      )
    ).toBe(true);
    // A resolver-supplied Kimi host with planWindows present restores normally.
    expect(
      shouldRestorePersistedQuota(
        { provider: "k", capturedAt: NOW - 60_000, totalBalance: 100, usedBalance: 100, planWindows: ["5h", "7d"] },
        NOW,
        kimiResolver
      )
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
