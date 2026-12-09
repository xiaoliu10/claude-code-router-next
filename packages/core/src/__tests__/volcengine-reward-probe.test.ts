import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActiveProbeService } from "../services/active-probe";
import { getHealthStore } from "../services/provider-health";
import { getQuotaResult } from "../services/quota-store";

// End-to-end consequence of the Volcengine reward-campaign Cap. The adapter
// tests pin the parsed limit, but the actual defect was the probe's
// exhaustion rule (used >= limit) force-opening the breaker at 100% and
// skipping recovery for the rest of the window. Drive the real probe so the
// health-store outcome is asserted rather than re-deriving the rule inline.

const CODING_BASE_URL =
  "https://ark.cn-beijing.volces.com/api/coding/v3/chat/completions";
const SESSION_RESET_SECONDS = Math.floor(Date.now() / 1000) + 3600;

function volcProvider() {
  return {
    name: "volc-reward",
    baseUrl: CODING_BASE_URL,
    apiKey: "test-key",
    quotaAccessKey: "test-ak",
    quotaSecretKey: "test-sk",
    models: ["ark-code-latest"],
    enabled: true,
  } as any;
}

function campaignPayload(percent: number, cap: number) {
  return {
    ResponseMetadata: { RequestId: "fake-request-id" },
    Result: {
      Status: "Running",
      HasReward: true,
      QuotaUsage: [
        {
          Level: "session",
          Percent: percent,
          ResetTimestamp: SESSION_RESET_SECONDS,
          Cap: cap,
          RewardTotalPercent: cap - 100,
        },
      ],
    },
  };
}

function createService(): ActiveProbeService {
  return new ActiveProbeService(
    () => [volcProvider()],
    {
      enabled: true,
      probeTimeoutMs: 15000,
      slowThresholdMs: 3000,
      // Never start() the service; keep timers out of the picture.
      initialDelayMs: 60 * 60 * 1000,
    },
    undefined,
    { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    () => undefined
  );
}

/** Models list probe succeeds; the quota call returns the campaign payload. */
function mockFetchWithQuota(percent: number, cap: number) {
  vi.stubGlobal("fetch", vi.fn(async (input: any) => {
    const url = String(input?.url ?? input);
    if (url.includes("GetCodingPlanUsage")) {
      return new Response(JSON.stringify(campaignPayload(percent, cap)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  }));
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  const store = getHealthStore();
  store.recover("volc-reward", "ark-code-latest");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  const store = getHealthStore();
  store.recover("volc-reward", "ark-code-latest");
});

describe("Volcengine reward-campaign quota exhaustion through the real probe", () => {
  it("does not open the breaker at 104% of the nominal plan when Cap is 130", async () => {
    mockFetchWithQuota(104.268281, 130);
    const service = createService();

    // runQuotaProbe is the real periodic path that queries the quota adapter
    // and force-opens the breaker on exhaustion; probeProviderManually only
    // checks health and never consults quota.
    await (service as any).runQuotaProbe();

    const state = getHealthStore().getState("volc-reward", "ark-code-latest");
    expect(state?.status).not.toBe("open");
    expect(state?.lastError ?? "").not.toContain("Quota exhausted");

    // The stored ceiling is the campaign cap, not the hard-coded 100.
    const stored = getQuotaResult("volc-reward");
    expect(stored?.limitDaily).toBe(130);
    expect(stored?.usedDailyBalance).toBeCloseTo(104.268281, 6);
  });

  it("opens the breaker once the campaign Cap itself is reached", async () => {
    mockFetchWithQuota(130, 130);
    const service = createService();

    // runQuotaProbe is the real periodic path that queries the quota adapter
    // and force-opens the breaker on exhaustion; probeProviderManually only
    // checks health and never consults quota.
    await (service as any).runQuotaProbe();

    const state = getHealthStore().getState("volc-reward", "ark-code-latest");
    expect(state?.status).toBe("open");
    expect(state?.lastError).toContain("Quota exhausted: 5h limit reached (130/130)");
  });
});
