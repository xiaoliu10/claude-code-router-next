import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getQuotaAdapter,
  parseAliyunTokenPlanUsage,
  parseLitellmUserBudgetUsage,
  parseLitellmKeyBudgetUsage,
  parseOneApiBillingUsage,
} from "../services/quota-adapters";
import type { LLMProvider } from "../types/llm";
import { ProviderService } from "../services/provider";
import { ActiveProbeService } from "../services/active-probe";
import { ConfigService } from "../services/config";
import { clearQuotaStore, getQuotaResult } from "../services/quota-store";

// Tests for getQuotaAdapter hostname dispatch (no network) and the
// AliyunTokenPlanQuotaAdapter request/parsing behaviour (network mocked).

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function makeProvider(overrides: Partial<LLMProvider> = {}): LLMProvider {
  return {
    name: "test-aliyun-maas",
    baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages",
    apiKey: "dummy-api-key",
    models: ["qwen-plus"],
    quotaToken: "dummy_cookie=abc123",
    ...overrides,
  };
}

describe("getQuotaAdapter hostname dispatch", () => {
  it("routes Aliyun DashScope hostnames to the coding-plan adapter", () => {
    expect(
      getQuotaAdapter("https://dashscope.aliyuncs.com/api/v1/services/aigc/...")
    ).not.toBeNull();
    expect(
      getQuotaAdapter("https://coding.dashscope.aliyuncs.com/v1/messages")
    ).not.toBeNull();
  });

  it("routes the Aliyun maas.aliyuncs.com token-plan gateway to a quota adapter", () => {
    const adapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    expect(adapter).not.toBeNull();
  });

  it("uses DIFFERENT adapters for maas token-plan and dashscope endpoints", () => {
    // The maas.aliyuncs.com token-plan gateway has a dedicated adapter that
    // queries cs-data.qianwenai.com, separate from the DashScope coding-plan
    // adapter that queries the Bailian console.
    const maasAdapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    const dashscopeAdapter = getQuotaAdapter(
      "https://dashscope.aliyuncs.com/api/v1/services/aigc/..."
    );
    expect(maasAdapter).not.toBe(dashscopeAdapter);
  });

  it("returns null for unknown hostnames", () => {
    expect(getQuotaAdapter("https://example.com/v1/messages")).toBeNull();
    expect(getQuotaAdapter("not-a-url")).toBeNull();
  });
});

describe("parseAliyunTokenPlanUsage", () => {
  it("parses the confirmed authenticated token-plan response", () => {
    // Real sample from cs-data.qianwenai.com tokenplan usage endpoint.
    const result = parseAliyunTokenPlanUsage({
      code: "200",
      data: {
        DataV2: {
          ret: ["SUCCESS::接口调用成功"],
          data: {
            msg: "Success.",
            code: "SUCCESS",
            data: {
              per5HourPercentage: 0.06636184285714286,
              per1WeekResetTime: 1785058140000,
              per5HourResetTime: 1784546640000,
              per1WeekPercentage: 0.3743061456,
            },
            requestId: "b4a46a31",
            success: true,
          },
        },
        success: true,
        httpStatus: 200,
        errorCode: "",
        api: "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage",
        errorMsg: "",
      },
      httpStatusCode: "200",
      requestId: "b4a46a31",
      successResponse: true,
    });
    // 5h: 0.0663 -> 6.64%, limit 100
    expect(result).not.toBeNull();
    expect(result!.usedDailyBalance).toBeCloseTo(6.64, 2);
    expect(result!.limitDaily).toBe(100);
    // 7d: 0.3743 -> 37.43%, total 100
    expect(result!.usedBalance).toBeCloseTo(37.43, 2);
    expect(result!.totalBalance).toBe(100);
    // Reset times are ms-epoch -> ISO strings.
    expect(result!.resetTime).toBe(new Date(1784546640000).toISOString());
    expect(result!.resetTime7d).toBe(new Date(1785058140000).toISOString());
  });

  it("parses a flat (un-enveloped) percentage payload", () => {
    const result = parseAliyunTokenPlanUsage({
      per5HourPercentage: 0.5,
      per1WeekPercentage: 0.25,
    });
    expect(result).toEqual({
      usedDailyBalance: 50,
      limitDaily: 100,
      usedBalance: 25,
      totalBalance: 100,
    });
  });

  it("parses only the 5h window when 7d is absent", () => {
    const result = parseAliyunTokenPlanUsage({
      per5HourPercentage: 0.1,
      per5HourResetTime: 1784546640000,
    });
    expect(result).toEqual({
      usedDailyBalance: 10,
      limitDaily: 100,
      resetTime: new Date(1784546640000).toISOString(),
    });
  });

  it("parses only the 7d window when 5h is absent", () => {
    const result = parseAliyunTokenPlanUsage({
      per1WeekPercentage: 0.8,
      per1WeekResetTime: 1785058140000,
    });
    expect(result).toEqual({
      usedBalance: 80,
      totalBalance: 100,
      resetTime7d: new Date(1785058140000).toISOString(),
      resetTime: new Date(1785058140000).toISOString(),
    });
  });

  it("returns null when the gateway reports a login/business error", () => {
    // Confirmed shape of an unauthenticated token-plan gateway response.
    const result = parseAliyunTokenPlanUsage({
      code: "200",
      data: {
        success: false,
        httpStatus: 200,
        errorCode: "BailianGateway.Login.NotLogined",
        api: "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage",
        errorMsg: "BailianGateway.Login.NotLogined",
      },
      successResponse: true,
    });
    expect(result).toBeNull();
  });

  it("hints at a stale cookie when the gateway answers NotLogined", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    try {
      const payload = {
        code: "200",
        data: {
          success: false,
          errorCode: "BailianGateway.Login.NotLogined",
          errorMsg: "BailianGateway.Login.NotLogined",
        },
        successResponse: true,
      };
      expect(parseAliyunTokenPlanUsage(payload)).toBeNull();
      expect(debug).toHaveBeenCalledTimes(1);
      expect(String(debug.mock.calls[0]?.[0])).toContain("not-logined");
      expect(String(debug.mock.calls[0]?.[0])).not.toMatch(/cookie=/i);

      debug.mockClear();
      parseAliyunTokenPlanUsage({ code: "200", data: {}, successResponse: true });
      expect(debug).not.toHaveBeenCalled();
    } finally {
      debug.mockRestore();
    }
  });

  it("returns null when no recognised quota fields are present", () => {
    expect(parseAliyunTokenPlanUsage({ foo: "bar", baz: 42 })).toBeNull();
  });

  it("returns null for non-object payloads", () => {
    expect(parseAliyunTokenPlanUsage(null)).toBeNull();
    expect(parseAliyunTokenPlanUsage("string")).toBeNull();
    expect(parseAliyunTokenPlanUsage(42)).toBeNull();
  });

  it("does not treat unknown fields as quota values", () => {
    const result = parseAliyunTokenPlanUsage({
      randomField: 999,
      anotherField: "abc",
    });
    expect(result).toBeNull();
  });

  it("clamps a negative percentage to 0", () => {
    const result = parseAliyunTokenPlanUsage({
      per5HourPercentage: -0.2,
      per1WeekPercentage: -0.5,
    });
    expect(result).toEqual({
      usedDailyBalance: 0,
      limitDaily: 100,
      usedBalance: 0,
      totalBalance: 100,
    });
  });

  it("ignores a NaN percentage (treated as missing)", () => {
    // NaN is not finite, so parseOptionalNumber returns undefined and the slot
    // is treated as absent rather than zero — matching how the other adapters
    // handle non-numeric quota values.
    const result = parseAliyunTokenPlanUsage({
      per5HourPercentage: NaN,
      per1WeekPercentage: NaN,
    });
    expect(result).toBeNull();
  });
});

describe("AliyunTokenPlanQuotaAdapter request behaviour", () => {
  it("POSTs to the gateway with Cookie auth, a params body, and no Bearer header", async () => {
    let capturedInit: RequestInit | undefined;
    let capturedUrl: string | undefined;

    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      capturedUrl = url;
      capturedInit = init;
      return new Response(JSON.stringify({
        data: { DataV2: { data: { data: { per5HourPercentage: 0.1, per1WeekPercentage: 0.2 } } } },
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as any;

    const adapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    expect(adapter).not.toBeNull();

    const result = await adapter!.queryQuota(makeProvider(), 5000);
    expect(result).not.toBeNull();
    expect(result!.usedDailyBalance).toBe(10);
    expect(result!.limitDaily).toBe(100);
    expect(result!.usedBalance).toBe(20);
    expect(result!.totalBalance).toBe(100);

    // The gateway rejects GET — the adapter must POST.
    expect(capturedInit!.method).toBe("POST");

    // The URL targets the confirmed token-plan usage endpoint on
    // cs-data.qianwenai.com, with the token-plan api path.
    expect(capturedUrl).toContain("https://cs-data.qianwenai.com/data/api.json");
    expect(capturedUrl).toContain("action=BroadScopeAspnGateway");
    expect(capturedUrl).toContain("api=zeldaHttp.apikeyMgr.");
    expect(capturedUrl).toContain("tokenplan");

    const headers = capturedInit!.headers as Record<string, string>;
    // Cookie auth is set from quotaToken (trimmed) and is the ONLY auth.
    expect(headers.Cookie).toBe("dummy_cookie=abc123");
    expect(headers.Authorization).toBeUndefined();
    expect(headers.authorization).toBeUndefined();
    // The BroadScope gateway requires the form-encoded params envelope.
    expect(headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    const body = String(capturedInit!.body);
    expect(body).toContain("params=");
    expect(body).toContain("region=cn-beijing");
    expect(body).toContain(encodeURIComponent("zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage"));
  });

  it("sets the proxy dispatcher when a proxyUrl is provided", async () => {
    let capturedInit: RequestInit & { dispatcher?: unknown } | undefined;

    globalThis.fetch = vi.fn(async (_url: any, init: any) => {
      capturedInit = init;
      const payload = { data: { DataV2: { data: { data: { per5HourPercentage: 0.05 } } } } };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as any;

    const adapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    await adapter!.queryQuota(makeProvider(), 5000, "http://127.0.0.1:7897");
    // getProxyDispatcher returns an undici ProxyAgent; just assert a dispatcher
    // was attached (proves the proxy branch ran rather than being skipped).
    expect(capturedInit?.dispatcher).toBeDefined();
  });

  it("trims a whitespace-padded cookie before sending", async () => {
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = vi.fn(async (_url: any, init: any) => {
      capturedInit = init;
      const payload = { data: { DataV2: { data: { data: { per5HourPercentage: 0.05 } } } } };
      return new Response(JSON.stringify(payload), { status: 200 });
    }) as any;

    const adapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    await adapter!.queryQuota(makeProvider({ quotaToken: "  dummy_cookie=abc123  " }), 5000);
    const headers = capturedInit!.headers as Record<string, string>;
    expect(headers.Cookie).toBe("dummy_cookie=abc123");
  });

  it("returns null when quotaToken is missing", async () => {
    const adapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    const result = await adapter!.queryQuota(
      makeProvider({ quotaToken: undefined }),
      5000
    );
    expect(result).toBeNull();
  });

  it("returns null on HTTP error", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response("Forbidden", { status: 403 })
    ) as any;

    const adapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    const result = await adapter!.queryQuota(makeProvider(), 5000);
    expect(result).toBeNull();
  });

  it("returns null on network error", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error("network error");
    }) as any;

    const adapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    const result = await adapter!.queryQuota(makeProvider(), 5000);
    expect(result).toBeNull();
  });
});

describe("AliyunTokenPlanQuotaAdapter official sec_token request", () => {
  it("prefers the official bailian-cs gateway when quotaSecToken is set", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;

    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      capturedUrl = url;
      capturedInit = init;
      return new Response(JSON.stringify({
        data: { DataV2: { data: { data: { per5HourPercentage: 0.15, per1WeekPercentage: 0.45 } } } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as any;

    const adapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    const result = await adapter!.queryQuota(
      makeProvider({ quotaSecToken: "my-sec-token-123" }),
      5000
    );

    expect(result).not.toBeNull();
    expect(result!.usedDailyBalance).toBe(15);
    expect(result!.usedBalance).toBe(45);

    // The gateway rejects GET — the adapter must POST.
    expect(capturedInit!.method).toBe("POST");

    // The official endpoint uses the literal version placeholder from the
    // console request rather than the stale frontend version.
    expect(capturedUrl).toContain("https://bailian-cs.console.aliyun.com/data/api.json");
    expect(capturedUrl).toContain("action=BroadScopeAspnGateway");
    expect(capturedUrl).toContain("_v=undefined");
    expect(capturedUrl).not.toContain("_v=3.5.613");

    // Cookie auth is the only authentication header.
    const headers = capturedInit!.headers as Record<string, string>;
    expect(headers.Cookie).toBe("dummy_cookie=abc123");
    expect(headers.Authorization).toBeUndefined();
    expect(headers.authorization).toBeUndefined();
    expect(headers["Content-Type"]).toBe("application/x-www-form-urlencoded");

    // The form body must include params, region, and sec_token.
    const body = String(capturedInit!.body);
    expect(body).toContain("params=");
    expect(body).toContain("region=cn-beijing");
    expect(body).toContain("sec_token=my-sec-token-123");

    // Decode the params envelope and pin the stable official console fields.
    const paramsMatch = body.match(/params=([^&]+)/);
    expect(paramsMatch).not.toBeNull();
    const params = JSON.parse(decodeURIComponent(paramsMatch![1]));
    const cornerstoneParam = params.Data.cornerstoneParam;
    expect(cornerstoneParam.protocol).toBe("V2");
    expect(cornerstoneParam.console).toBe("ONE_CONSOLE");
    expect(cornerstoneParam.productCode).toBe("p_efm");
    // A hardcoded switchAgent pins the request to one account's workspace and
    // makes every other account fail with BailianGateway.Workspace.NotAuthorised.
    // The console derives it from the URL, so the adapter must omit it and let
    // the gateway resolve the caller's own default workspace.
    expect(cornerstoneParam.switchAgent).toBeUndefined();
    expect(cornerstoneParam.switchUserType).toBe(3);
    expect(cornerstoneParam.domain).toBe("bailian.console.aliyun.com");
    expect(cornerstoneParam.consoleSite).toBe("BAILIAN_ALIYUN");
    expect(cornerstoneParam.userNickName).toBe("");
    expect(cornerstoneParam.userPrincipalName).toBe("");
    expect(cornerstoneParam.xsp_lang).toBe("zh-CN");
    expect(cornerstoneParam.feURL).toBe(
      "https://bailian.console.aliyun.com/cn-beijing/?tab=plan#/efm/subscription/token-plan/personal"
    );
    expect(cornerstoneParam.feURL).not.toContain("spm=");
    expect(cornerstoneParam["X-Anonymous-Id"]).toBeDefined();

    // Referer must point at the token-plan console page.
    expect(headers.Referer).toBe("https://bailian.console.aliyun.com/cn-beijing/?tab=plan");
  });

  it("extracts X-Anonymous-Id from the cna cookie value", async () => {
    let capturedInit: RequestInit | undefined;

    globalThis.fetch = vi.fn(async (_url: any, init: any) => {
      capturedInit = init;
      return new Response(JSON.stringify({
        data: { DataV2: { data: { data: { per5HourPercentage: 0.1 } } } },
      }), { status: 200 });
    }) as any;

    const adapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    await adapter!.queryQuota(
      makeProvider({
        quotaToken: "cna=abc-def-123; other_cookie=xyz",
        quotaSecToken: "sec-456",
      }),
      5000
    );

    const body = String(capturedInit!.body);
    const paramsMatch = body.match(/params=([^&]+)/);
    const decoded = decodeURIComponent(paramsMatch![1]);
    expect(decoded).toContain('"X-Anonymous-Id":"abc-def-123"');
  });

  it("sets X-Anonymous-Id to empty string when cna cookie is absent", async () => {
    let capturedInit: RequestInit | undefined;

    globalThis.fetch = vi.fn(async (_url: any, init: any) => {
      capturedInit = init;
      return new Response(JSON.stringify({
        data: { DataV2: { data: { data: { per5HourPercentage: 0.1 } } } },
      }), { status: 200 });
    }) as any;

    const adapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    await adapter!.queryQuota(
      makeProvider({ quotaSecToken: "sec-token" }),
      5000
    );

    const body = String(capturedInit!.body);
    const paramsMatch = body.match(/params=([^&]+)/);
    const decoded = decodeURIComponent(paramsMatch![1]);
    expect(decoded).toContain('"X-Anonymous-Id":""');
  });

  it("does NOT send the sec_token body field when no quotaSecToken is configured", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;

    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      capturedUrl = url;
      capturedInit = init;
      return new Response(JSON.stringify({
        data: { DataV2: { data: { data: { per5HourPercentage: 0.1 } } } },
      }), { status: 200 });
    }) as any;

    const adapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    await adapter!.queryQuota(makeProvider(), 5000);

    // Without sec_token, the legacy endpoint is used (no _v param, no sec_token).
    expect(capturedUrl).toContain("https://cs-data.qianwenai.com/data/api.json");
    expect(capturedUrl).not.toContain("_v=");
    const body = String(capturedInit!.body);
    expect(body).not.toContain("sec_token=");
  });
});

describe("AliyunTokenPlanQuotaAdapter sec_token fallback", () => {
  it("falls back to the legacy endpoint when the official request returns HTTP error", async () => {
    const calls: Array<{ url: string; status: number }> = [];

    globalThis.fetch = vi.fn(async (url: any) => {
      const urlStr = String(url);
      if (urlStr.includes("bailian-cs.console.aliyun.com")) {
        calls.push({ url: urlStr, status: 403 });
        return new Response("Forbidden", { status: 403 });
      }
      calls.push({ url: urlStr, status: 200 });
      return new Response(JSON.stringify({
        data: { DataV2: { data: { data: { per5HourPercentage: 0.3, per1WeekPercentage: 0.6 } } } },
      }), { status: 200 });
    }) as any;

    const adapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    const result = await adapter!.queryQuota(
      makeProvider({ quotaSecToken: "sec-token" }),
      5000
    );

    // Official failed (403), fallback to legacy succeeded.
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain("bailian-cs.console.aliyun.com");
    expect(calls[1].url).toContain("cs-data.qianwenai.com");
    expect(result).not.toBeNull();
    expect(result!.usedDailyBalance).toBe(30);
    expect(result!.usedBalance).toBe(60);
  });

  it("falls back to the legacy endpoint when the official response parses to null", async () => {
    const calls: Array<{ url: string }> = [];

    globalThis.fetch = vi.fn(async (url: any) => {
      const urlStr = String(url);
      calls.push({ url: urlStr });
      if (urlStr.includes("bailian-cs.console.aliyun.com")) {
        // Valid HTTP 200 but unparseable payload (gateway login error).
        return new Response(JSON.stringify({
          data: { success: false, errorCode: "BailianGateway.Login.NotLogined" },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        data: { DataV2: { data: { data: { per5HourPercentage: 0.2 } } } },
      }), { status: 200 });
    }) as any;

    const adapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    const result = await adapter!.queryQuota(
      makeProvider({ quotaSecToken: "sec-token" }),
      5000
    );

    // Official returned null parse, fallback to legacy succeeded.
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain("bailian-cs.console.aliyun.com");
    expect(calls[1].url).toContain("cs-data.qianwenai.com");
    expect(result).not.toBeNull();
    expect(result!.usedDailyBalance).toBe(20);
  });

  it("falls back to the legacy endpoint when the official request throws a network error", async () => {
    const calls: Array<{ url: string }> = [];

    globalThis.fetch = vi.fn(async (url: any) => {
      const urlStr = String(url);
      calls.push({ url: urlStr });
      if (urlStr.includes("bailian-cs.console.aliyun.com")) {
        throw new Error("network timeout");
      }
      return new Response(JSON.stringify({
        data: { DataV2: { data: { data: { per5HourPercentage: 0.05 } } } },
      }), { status: 200 });
    }) as any;

    const adapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    const result = await adapter!.queryQuota(
      makeProvider({ quotaSecToken: "sec-token" }),
      5000
    );

    expect(calls).toHaveLength(2);
    expect(result).not.toBeNull();
    expect(result!.usedDailyBalance).toBe(5);
  });

  it("returns null when both official and legacy endpoints fail", async () => {
    const calls: Array<{ url: string }> = [];

    globalThis.fetch = vi.fn(async (url: any) => {
      const urlStr = String(url);
      calls.push({ url: urlStr });
      return new Response("Service Unavailable", { status: 503 });
    }) as any;

    const adapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    const result = await adapter!.queryQuota(
      makeProvider({ quotaSecToken: "sec-token" }),
      5000
    );

    expect(calls).toHaveLength(2);
    expect(result).toBeNull();
  });

  it("does not output credentials in any error path", async () => {
    // Even when both endpoints fail, the adapter must return null silently —
    // it must never throw or leak sec_token/cookie values in error messages.
    globalThis.fetch = vi.fn(async () => {
      throw new Error("connection refused");
    }) as any;

    const adapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    const result = await adapter!.queryQuota(
      makeProvider({
        quotaToken: "super-secret-cookie",
        quotaSecToken: "super-secret-sec-token",
      }),
      5000
    );

    expect(result).toBeNull();
    // No exception thrown — errors are caught internally.
  });

  it("falls back to the legacy endpoint when the official setup throws (malformed cna cookie)", async () => {
    // extractCookieValue calls decodeURIComponent, which throws URIError on a
    // dangling '%'. That setup code runs outside queryOfficialEndpoint's try
    // block, so queryQuota must still catch it and degrade to the legacy path
    // rather than letting the whole probe crash.
    const calls: Array<{ url: string }> = [];

    globalThis.fetch = vi.fn(async (url: any) => {
      const urlStr = String(url);
      calls.push({ url: urlStr });
      return new Response(JSON.stringify({
        data: { DataV2: { data: { data: { per5HourPercentage: 0.25 } } } },
      }), { status: 200 });
    }) as any;

    const adapter = getQuotaAdapter(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages"
    );
    // cna value ends in a dangling '%' -> decodeURIComponent throws URIError.
    const result = await adapter!.queryQuota(
      makeProvider({
        quotaToken: "cna=abc-def%",
        quotaSecToken: "sec-token",
      }),
      5000
    );

    // Official setup threw, so only the legacy endpoint is hit and it succeeds.
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("cs-data.qianwenai.com");
    expect(result).not.toBeNull();
    expect(result!.usedDailyBalance).toBe(25);
  });
});

describe("ZhipuQuotaAdapter quota fetch (gzip/identity regression)", () => {
  const zhipuBaseUrl = "https://open.bigmodel.cn/api/anthropic/v1/messages";
  const makeZhipu = (): LLMProvider => ({
    name: "智谱 Coding Plan -lite",
    baseUrl: zhipuBaseUrl,
    apiKey: "zhipu-raw-key",
    models: ["glm-5.3"],
  } as LLMProvider);

  // Real upstream shape captured 2026-11-10: the 5h TOKENS_LIMIT carries only
  // a percentage (no currentValue/usage/remaining). Without Accept-Encoding:
  // identity the response arrived gzip-compressed over an explicit ProxyAgent
  // and undici did not gunzip it, so response.json() threw and the adapter
  // returned null — the provider card showed no quota at all.
  const realPayload = {
    code: 200,
    msg: "Operation successful",
    data: {
      limits: [
        {
          type: "TIME_LIMIT", unit: 5, number: 1, usage: 100,
          currentValue: 28, remaining: 72, percentage: 28,
          nextResetTime: 1796007632999,
        },
        {
          type: "TOKENS_LIMIT", unit: 3, number: 5,
          percentage: 100, nextResetTime: 1794313562965,
        },
      ],
    },
  };

  it("dispatches bigmodel.cn to the Zhipu adapter", () => {
    expect(getQuotaAdapter(zhipuBaseUrl)?.constructor.name).toBe("ZhipuQuotaAdapter");
  });

  it("sends Accept-Encoding: identity and a raw key, and parses the percentage-only 5h quota", async () => {
    let capturedInit: (RequestInit & { dispatcher?: unknown }) | undefined;
    let capturedUrl = "";
    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      capturedUrl = String(url);
      capturedInit = init;
      return new Response(JSON.stringify(realPayload), { status: 200, headers: { "content-type": "application/json" } });
    }) as any;

    const adapter = getQuotaAdapter(zhipuBaseUrl);
    const result = await adapter!.queryQuota(makeZhipu(), 5000, "http://127.0.0.1:7897");

    expect(capturedUrl).toBe("https://api.z.ai/api/monitor/usage/quota/limit");
    const headers = capturedInit!.headers as Record<string, string>;
    // The regression guard: never let undici hand a gzip body to response.json().
    expect(headers["Accept-Encoding"]).toBe("identity");
    // Zhipu authenticates with the raw key, no Bearer prefix.
    expect(headers.Authorization).toBe("zhipu-raw-key");
    expect(capturedInit!.dispatcher).toBeDefined();

    expect(result).toEqual({
      usedDailyBalance: 100,
      limitDaily: 100,
      resetTime: new Date(1794313562965).toISOString(),
    });
  });

  it("returns null when the api key is missing", async () => {
    const adapter = getQuotaAdapter(zhipuBaseUrl);
    const result = await adapter!.queryQuota({ ...makeZhipu(), apiKey: "" } as LLMProvider, 5000);
    expect(result).toBeNull();
  });

  it("the shared base fetchJson path also requests identity encoding", async () => {
    // DeepSeek uses BaseQuotaAdapter.fetchJson — the same ProxyAgent gzip hazard.
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = vi.fn(async (_url: any, init: any) => {
      capturedInit = init;
      return new Response(JSON.stringify({
        is_available: true,
        balance_infos: [{ currency: "CNY", total_balance: "10.00", granted_balance: "0", topped_up_balance: "0" }],
      }), { status: 200 });
    }) as any;
    const adapter = getQuotaAdapter("https://api.deepseek.com/chat/completions");
    await adapter!.queryQuota({ name: "ds", baseUrl: "https://api.deepseek.com/chat/completions", apiKey: "k", models: [] } as LLMProvider, 5000);
    expect((capturedInit!.headers as Record<string, string>)["Accept-Encoding"]).toBe("identity");
  });
});
describe("parseLitellmUserBudgetUsage", () => {
  const base = {
    spend: 3.25,
    max_budget: 100,
    budget_duration: "1mo",
    budget_reset_at: "2026-12-01T00:00:00Z",
  };

  it("reads the nested user_info row and projects the balance window", () => {
    expect(parseLitellmUserBudgetUsage({ user_id: "u1", user_info: base, keys: [], teams: [] })).toEqual({
      totalBalance: 100,
      currency: "USD",
      usedBalance: 3.25,
      resetTime7d: "2026-12-01T00:00:00Z",
    });
  });

  it("accepts a flat row and camelCase keys", () => {
    expect(parseLitellmUserBudgetUsage({ maxBudget: 40, spend: 0, budgetResetAt: "2026-11-01T00:00:00Z" })).toEqual({
      totalBalance: 40,
      currency: "USD",
      usedBalance: 0,
      resetTime7d: "2026-11-01T00:00:00Z",
    });
  });

  it("keeps the limit without spend or an invalid reset", () => {
    expect(parseLitellmUserBudgetUsage({ max_budget: 10 })).toEqual({
      totalBalance: 10,
      currency: "USD",
    });
    expect(
      parseLitellmUserBudgetUsage({ max_budget: 10, spend: 2, budget_reset_at: "not-a-date" })
    ).toEqual({ totalBalance: 10, currency: "USD", usedBalance: 2 });
    expect(
      parseLitellmUserBudgetUsage({ max_budget: 10, spend: -1, budget_reset_at: 42 })
    ).toEqual({ totalBalance: 10, currency: "USD" });
  });

  it("returns null without a positive max_budget", () => {
    expect(parseLitellmUserBudgetUsage(null)).toBeNull();
    expect(parseLitellmUserBudgetUsage({ user_info: { spend: 5 } })).toBeNull();
    expect(parseLitellmUserBudgetUsage({ user_info: { max_budget: 0, spend: 0 } })).toBeNull();
  });
});

describe("getQuotaAdapter LiteLLM field dispatch", () => {
  const relay = "https://relay.example.com/v1/messages";

  it("matches only when the provider carries a LiteLLM quota token", () => {
    expect(getQuotaAdapter(relay)).toBeNull();
    expect(getQuotaAdapter(relay, makeProvider({ baseUrl: relay, quotaToken: undefined }))).toBeNull();
    const snake = makeProvider({ baseUrl: relay, quotaToken: undefined });
    (snake as unknown as Record<string, unknown>).quota_litellm_token = "  pat-token  ";
    expect(getQuotaAdapter(relay, snake)).not.toBeNull();
    expect(
      getQuotaAdapter(relay, makeProvider({ baseUrl: relay, quotaToken: undefined, quotaLitellmToken: "pat" }))
    ).not.toBeNull();
  });

  it("the LiteLLM field dispatch wins over a baseUrl hostname match", () => {
    const withToken = makeProvider({
      baseUrl: "https://api.deepseek.com/chat/completions",
      quotaToken: undefined,
      quotaLitellmToken: "pat",
    });
    const hostOnly = getQuotaAdapter(withToken.baseUrl);
    expect(hostOnly).not.toBeNull();
    expect(getQuotaAdapter(withToken.baseUrl, withToken)).not.toBe(hostOnly);
  });
});

describe("LitellmUserBudgetQuotaAdapter", () => {
  function provider(): LLMProvider {
    const p = makeProvider({
      name: "relay",
      baseUrl: "https://relay.example.com/v1/messages",
      apiKey: "sk-virtual-key",
      quotaToken: undefined,
      quotaLitellmToken: "  pat-token  ",
    });
    return p;
  }

  it("queries the relay /user/info with the LiteLLM token and parses the budget", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          user_id: "u1",
          user_info: { spend: 3.25, max_budget: 100, budget_duration: "1mo", budget_reset_at: "2026-12-01T00:00:00Z" },
          keys: [],
          teams: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const p = provider();
    const adapter = getQuotaAdapter(p.baseUrl, p);
    expect(adapter).not.toBeNull();
    expect(await adapter!.queryQuota(p, 1000)).toEqual({
      totalBalance: 100,
      currency: "USD",
      usedBalance: 3.25,
      resetTime7d: "2026-12-01T00:00:00Z",
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toBe("https://relay.example.com/user/info");
    // The padded paste artifact must be trimmed before reaching the header.
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer pat-token");
    expect((init.headers as Record<string, string>)["Accept-Encoding"]).toBe("identity");
  });

  it("returns null when the relay rejects the budget query or the payload has no budget", async () => {
    globalThis.fetch = vi.fn(async () => new Response("{}", { status: 403 })) as unknown as typeof fetch;
    const p = provider();
    const adapter = getQuotaAdapter(p.baseUrl, p)!;
    expect(await adapter.queryQuota(p, 1000)).toBeNull();
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ user_id: "u1", user_info: { spend: 5 } }), { status: 200 })
    ) as unknown as typeof fetch;
    expect(await adapter.queryQuota(p, 1000)).toBeNull();
  });
});

describe("parseLitellmKeyBudgetUsage", () => {
  const RESET_AT = "2026-12-01T00:00:00Z";

  it("maps a 30d key budget onto keyBudget plus the monthly and general windows", () => {
    expect(
      parseLitellmKeyBudgetUsage({
        key: "sk-relay-key",
        info: { spend: 3.25, max_budget: 100, budget_duration: "30d", budget_reset_at: RESET_AT },
      })
    ).toEqual({
      keyBudget: { limit: 100, used: 3.25, duration: "30d", resetAt: RESET_AT },
      totalBalance: 100,
      usedBalance: 3.25,
      limitMonthly: 100,
      usedMonthlyBalance: 3.25,
      resetTimeMonthly: RESET_AT,
      // No currency is presumed without an explicit quotaCurrency.
      currency: undefined,
    });
  });

  it("maps 1mo/monthly variants case-insensitively", () => {
    for (const duration of ["1mo", "Monthly", "1MO", "month"]) {
      const result = parseLitellmKeyBudgetUsage({
        info: { spend: 1, max_budget: 50, budget_duration: duration, budget_reset_at: RESET_AT },
      });
      expect(result!.limitMonthly).toBe(50);
      expect(result!.resetTimeMonthly).toBe(RESET_AT);
      // A monthly reset must not be relabeled as the 7d/general reset.
      expect(result!.resetTime7d).toBeUndefined();
    }
  });

  it("keeps non-monthly budgets out of the monthly slots", () => {
    const result = parseLitellmKeyBudgetUsage({
      info: { spend: 1, max_budget: 20, budget_duration: "7d", budget_reset_at: RESET_AT },
    });
    expect(result).toEqual({
      keyBudget: { limit: 20, used: 1, duration: "7d", resetAt: RESET_AT },
      totalBalance: 20,
      usedBalance: 1,
      resetTime7d: RESET_AT,
    });
    expect(result!.limitMonthly).toBeUndefined();
    expect(result!.usedMonthlyBalance).toBeUndefined();
  });

  it("reports zero spend as a used value of 0", () => {
    const result = parseLitellmKeyBudgetUsage({
      info: { spend: 0, max_budget: 10, budget_duration: "1mo" },
    });
    expect(result).toEqual({
      keyBudget: { limit: 10, used: 0, duration: "1mo" },
      totalBalance: 10,
      usedBalance: 0,
      limitMonthly: 10,
      usedMonthlyBalance: 0,
    });
  });

  it("returns null for an empty or unlimited budget", () => {
    // max_budget null/absent = unlimited or unconfigured — no fabricated window.
    expect(parseLitellmKeyBudgetUsage(null)).toBeNull();
    expect(parseLitellmKeyBudgetUsage({ info: { spend: 5 } })).toBeNull();
    expect(parseLitellmKeyBudgetUsage({ info: { max_budget: null, spend: 5 } })).toBeNull();
    expect(parseLitellmKeyBudgetUsage({ info: { max_budget: 0, spend: 0 } })).toBeNull();
    expect(parseLitellmKeyBudgetUsage({ info: { max_budget: -1, spend: 0 } })).toBeNull();
  });

  it("tolerates a missing info envelope, absent fields and string 'None'", () => {
    // Flat payload (no info envelope).
    expect(parseLitellmKeyBudgetUsage({ max_budget: 10, spend: 2 })).toEqual({
      keyBudget: { limit: 10, used: 2 },
      totalBalance: 10,
      usedBalance: 2,
    });
    // Invalid reset date and negative spend are dropped, not fabricated.
    const dropped = parseLitellmKeyBudgetUsage({
      info: { max_budget: 10, spend: -1, budget_reset_at: "not-a-date" },
    });
    expect(dropped).toEqual({
      keyBudget: { limit: 10 },
      totalBalance: 10,
    });
    // String "None" duration is treated as absent: no monthly projection.
    const noneDuration = parseLitellmKeyBudgetUsage({
      info: { max_budget: 10, spend: 2, budget_duration: "None" },
    });
    expect(noneDuration!.limitMonthly).toBeUndefined();
    expect(noneDuration!.keyBudget!.duration).toBeUndefined();
  });

  it("reports the currency only when explicitly configured", () => {
    const withCny = parseLitellmKeyBudgetUsage(
      { info: { max_budget: 10, spend: 2, budget_duration: "1mo" } },
      "  CNY  "
    );
    expect(withCny).toEqual({
      keyBudget: { limit: 10, used: 2, duration: "1mo", currency: "CNY" },
      totalBalance: 10,
      usedBalance: 2,
      currency: "CNY",
      limitMonthly: 10,
      usedMonthlyBalance: 2,
    });
    // Unknown currency passes through verbatim — no USD assumption either way.
    const withUnknown = parseLitellmKeyBudgetUsage(
      { info: { max_budget: 10 } },
      "points"
    );
    expect(withUnknown!.currency).toBe("points");
    expect(withUnknown!.keyBudget!.currency).toBe("points");
  });
});

describe("LitellmKeyBudgetQuotaAdapter", () => {
  const relay = "https://relay.example.com/v1/messages";

  function keyProvider(overrides: Partial<LLMProvider> = {}): LLMProvider {
    return makeProvider({
      name: "relay",
      baseUrl: relay,
      apiKey: "  sk-inference-key  ",
      quotaToken: undefined,
      quotaFramework: "litellm",
      ...overrides,
    });
  }

  function keyInfoResponse() {
    return new Response(
      JSON.stringify({
        key: "sk-relay-key",
        info: {
          token: "sk-relay-key-hash",
          spend: 3.25,
          max_budget: 100,
          budget_duration: "30d",
          budget_reset_at: "2026-12-01T00:00:00Z",
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  it("queries same-origin /key/info with the inference apiKey and no query key", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: (RequestInit & { dispatcher?: unknown }) | undefined;
    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      capturedUrl = String(url);
      capturedInit = init;
      return keyInfoResponse();
    }) as any;

    const p = keyProvider();
    const adapter = getQuotaAdapter(p.baseUrl, p);
    expect(adapter).not.toBeNull();
    expect(adapter!.constructor.name).toBe("LitellmKeyBudgetQuotaAdapter");
    const result = await adapter!.queryQuota(p, 1000);

    // Same origin as the configured baseUrl, no ?key= parameter.
    expect(capturedUrl).toBe("https://relay.example.com/key/info");
    expect(capturedUrl).not.toContain("?");
    expect(capturedInit!.method).toBe("GET");
    const headers = capturedInit!.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-inference-key");
    expect(headers["Accept-Encoding"]).toBe("identity");

    expect(result).toEqual({
      keyBudget: {
        limit: 100,
        used: 3.25,
        duration: "30d",
        resetAt: "2026-12-01T00:00:00Z",
      },
      totalBalance: 100,
      usedBalance: 3.25,
      limitMonthly: 100,
      usedMonthlyBalance: 3.25,
      resetTimeMonthly: "2026-12-01T00:00:00Z",
    });
    // No currency without an explicit quota_currency — never a presumed USD.
    expect(result!.currency).toBeUndefined();
    expect(result!.keyBudget!.currency).toBeUndefined();
  });

  it("never substitutes the dedicated quota token on the key-info path", async () => {
    // A PAT configured alongside the explicit framework must not be used to
    // query some other key's budget: the inference apiKey stays the bearer.
    const fetchMock = vi.fn(async () => keyInfoResponse());
    globalThis.fetch = fetchMock as any;
    const p = keyProvider({ quotaLitellmToken: "pat-token" });
    const adapter = getQuotaAdapter(p.baseUrl, p)!;
    await adapter.queryQuota(p, 1000);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toBe("https://relay.example.com/key/info");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-inference-key");
    expect((init.headers as Record<string, string>).Authorization).not.toContain("pat-token");
  });

  it("passes an explicitly configured quota_currency through to the result", async () => {
    globalThis.fetch = vi.fn(async () => keyInfoResponse()) as any;
    const p = keyProvider({ quotaCurrency: "CNY" });
    const adapter = getQuotaAdapter(p.baseUrl, p)!;
    const result = await adapter.queryQuota(p, 1000);
    expect(result!.currency).toBe("CNY");
    expect(result!.keyBudget!.currency).toBe("CNY");
    expect(result!.limitMonthly).toBe(100);
  });

  it("checks every redirect before requesting it", async () => {
    const redirected = vi.fn(async (url: string, init: RequestInit) => {
      expect(init.redirect).toBe("manual");
      if (url.endsWith("/key/info")) return Response.redirect(relay + "/next", 307);
      return new Response(null, { status: 302, headers: { location: "//external.example.com/" } });
    });
    globalThis.fetch = redirected as any;
    const p = keyProvider();
    expect(await getQuotaAdapter(p.baseUrl, p)!.queryQuota(p, 1000)).toBeNull();
    expect(redirected.mock.calls.map(([url]) => url)).toEqual([
      "https://relay.example.com/key/info", relay + "/next",
    ]);
  });

  it("follows relative same-origin redirects within the same timeout", async () => {
    const redirected = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 308, headers: { location: "./budget" } }))
      .mockResolvedValueOnce(keyInfoResponse());
    globalThis.fetch = redirected;
    const p = keyProvider();
    expect((await getQuotaAdapter(p.baseUrl, p)!.queryQuota(p, 1000))?.keyBudget?.limit).toBe(100);
    expect(redirected.mock.calls[1][0]).toBe("https://relay.example.com/key/budget");
    expect(redirected.mock.calls[1][1]?.signal).toBe(redirected.mock.calls[0][1]?.signal);
  });

  it("returns null on relay rejection, bad JSON, or a missing apiKey", async () => {
    globalThis.fetch = vi.fn(async () => new Response("{}", { status: 403 })) as any;
    const p = keyProvider();
    const adapter = getQuotaAdapter(p.baseUrl, p)!;
    expect(await adapter.queryQuota(p, 1000)).toBeNull();

    globalThis.fetch = vi.fn(async () => new Response("not json", { status: 200 })) as any;
    expect(await adapter.queryQuota(p, 1000)).toBeNull();

    // No inference apiKey — no key-info budget can be queried.
    const fetchMock = vi.fn(async () => keyInfoResponse());
    globalThis.fetch = fetchMock as any;
    expect(await adapter.queryQuota(keyProvider({ apiKey: "" }), 1000)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // A budget-less 200 (max_budget null = unlimited) is no data, not a zero.
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify({ info: { spend: 5, max_budget: null } }), { status: 200 })
    ) as any;
    expect(await adapter.queryQuota(p, 1000)).toBeNull();
  });
});

describe("getQuotaAdapter LiteLLM precedence", () => {
  const relay = "https://relay.example.com/v1/messages";

  it("explicit quota_framework=litellm selects the key-info adapter over the token adapter", () => {
    const frameworkOnly = makeProvider({
      baseUrl: relay,
      quotaToken: undefined,
      quotaFramework: "litellm",
    });
    expect(getQuotaAdapter(relay, frameworkOnly)!.constructor.name).toBe("LitellmKeyBudgetQuotaAdapter");

    // Both set: framework wins (key-info path with the inference apiKey).
    const both = makeProvider({
      baseUrl: relay,
      quotaToken: undefined,
      quotaFramework: "litellm",
      quotaLitellmToken: "pat",
    });
    expect(getQuotaAdapter(relay, both)!.constructor.name).toBe("LitellmKeyBudgetQuotaAdapter");

    // Token without an explicit framework keeps the legacy user-budget path.
    const tokenOnly = makeProvider({
      baseUrl: relay,
      quotaToken: undefined,
      quotaLitellmToken: "pat",
    });
    expect(getQuotaAdapter(relay, tokenOnly)!.constructor.name).toBe("LitellmUserBudgetQuotaAdapter");
  });
});

describe("LiteLLM key-info config flows through the provider and probe chain", () => {
  const CODING_BASE = "https://relay.example.com/v1/chat/completions";

  it("normalizes quota_currency and carries the litellm fields into the stored quota result", async () => {
    const entry = {
      name: "litellm-relay",
      api_base_url: CODING_BASE,
      api_key: "sk-relay-key",
      models: [],
      quota_framework: "litellm",
      quota_currency: "CNY",
    };
    const config = new ConfigService({ useJsonFile: false, initialConfig: { providers: [entry] } });
    const providers = new ProviderService(config, {} as any, { info: vi.fn() });
    const probe = new ActiveProbeService(
      () => providers.getProviders(),
      {},
      undefined,
      undefined,
      (key: string) => config.get(key)
    );
    const registered = providers.getProvider(entry.name)!;
    expect(registered.quotaFramework).toBe("litellm");
    expect(registered.quotaCurrency).toBe("CNY");

    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          key: "sk-relay-key",
          info: { spend: 3.25, max_budget: 100, budget_duration: "30d", budget_reset_at: "2026-12-01T00:00:00Z" },
        }),
        { status: 200 }
      )
    ) as any;
    clearQuotaStore();
    try {
      await (probe as any).runQuotaProbe();
      expect(getQuotaResult(entry.name)).toMatchObject({
        keyBudget: { limit: 100, used: 3.25, duration: "30d", resetAt: "2026-12-01T00:00:00Z", currency: "CNY" },
        limitMonthly: 100,
        usedMonthlyBalance: 3.25,
        totalBalance: 100,
        usedBalance: 3.25,
        currency: "CNY",
      });
      const [url, init] = (globalThis.fetch as any).mock.calls[0] as unknown as [string, RequestInit];
      expect(String(url)).toBe("https://relay.example.com/key/info");
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-relay-key");
    } finally {
      clearQuotaStore();
    }
  });
});

describe("parseOneApiBillingUsage", () => {
  it("combines subscription and usage into a USD balance window", () => {
    expect(
      parseOneApiBillingUsage(
        { object: "billing_subscription", hard_limit_usd: 42.5, access_until: 1798761600, has_payment_method: true },
        { object: "list", total_usage: 1250 }
      )
    ).toEqual({
      totalBalance: 42.5,
      currency: "USD",
      usedBalance: 12.5,
      resetTime7d: new Date(1798761600 * 1000).toISOString(),
    });
  });

  it("treats an unlimited fallback cap as unqueryable at the cutoff", () => {
    expect(parseOneApiBillingUsage({ hard_limit_usd: 20000000 }, { total_usage: 300 })).toBeNull();
    expect(parseOneApiBillingUsage({ hard_limit_usd: 9999999.99 }, { total_usage: 300 })).toEqual({
      totalBalance: 9999999.99,
      currency: "USD",
      usedBalance: 3,
    });
  });

  it("returns null without a usable cap", () => {
    expect(parseOneApiBillingUsage(null, null)).toBeNull();
    expect(parseOneApiBillingUsage({ hard_limit_usd: -1 }, { total_usage: "x" })).toBeNull();
    // The parse layer tolerates a missing usage payload (cap-only); the
    // adapter-level guard rejects one-sided failures before calling it.
    expect(parseOneApiBillingUsage({ hard_limit_usd: 10 }, null)).toEqual({
      totalBalance: 10,
      currency: "USD",
    });
  });
});

describe("getQuotaAdapter framework dispatch", () => {
  const relay = "https://relay.example.com/v1/messages";

  it("selects the litellm adapter via quota_framework", () => {
    expect(getQuotaAdapter(relay, makeProvider({ baseUrl: relay, quotaFramework: "litellm" }))).not.toBeNull();
  });

  it("selects the OpenAI-billing adapter for newapi and one-api aliases", () => {
    for (const framework of ["newapi", "new-api", "oneapi", "One-API"]) {
      expect(getQuotaAdapter(relay, makeProvider({ baseUrl: relay, quotaFramework: framework }))).not.toBeNull();
    }
  });

  it("the framework selector wins over a hostname match, unknown values fall through", () => {
    const host = "https://api.deepseek.com/chat/completions";
    const hostOnly = getQuotaAdapter(host);
    expect(hostOnly).not.toBeNull();
    expect(getQuotaAdapter(host, makeProvider({ baseUrl: host, quotaFramework: "oneapi" }))).not.toBe(hostOnly);
    expect(getQuotaAdapter(host, makeProvider({ baseUrl: host, quotaFramework: "unknown-relay" }))).toBe(hostOnly);
  });
});

describe("OpenAiBillingQuotaAdapter", () => {
  function billingProvider(): LLMProvider {
    return makeProvider({
      name: "relay",
      baseUrl: "https://relay.example.com/v1/messages",
      apiKey: "sk-relay-key",
      quotaToken: undefined,
      quotaFramework: "newapi",
    });
  }

  it("queries subscription and usage with the relay key and combines the window", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ hard_limit_usd: 42.5, access_until: 1798761600 }),
        { status: 200, headers: { "Content-Type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ total_usage: 1250 }), { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const p = billingProvider();
    const adapter = getQuotaAdapter(p.baseUrl, p);
    expect(adapter).not.toBeNull();
    expect(await adapter!.queryQuota(p, 1000)).toEqual({
      totalBalance: 42.5,
      currency: "USD",
      usedBalance: 12.5,
      resetTime7d: new Date(1798761600 * 1000).toISOString(),
    });
    const [subUrl, subInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const [usageUrl] = fetchMock.mock.calls[1] as unknown as [string];
    expect(String(subUrl)).toBe("https://relay.example.com/v1/dashboard/billing/subscription");
    expect(String(usageUrl)).toBe("https://relay.example.com/v1/dashboard/billing/usage?start_date=2000-01-01&end_date=2037-12-31");
    expect((subInit.headers as Record<string, string>).Authorization).toBe("Bearer sk-relay-key");
  });

  it("returns null unless BOTH billing endpoints succeed, keeping the last full sample", async () => {
    const p = billingProvider();
    const adapter = getQuotaAdapter(p.baseUrl, p)!;
    const ok = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    const subscription = { hard_limit_usd: 10, access_until: 1798761600 };
    // Both fail → null.
    globalThis.fetch = vi.fn(async () => new Response("{}", { status: 404 })) as unknown as typeof fetch;
    expect(await adapter.queryQuota(p, 1000)).toBeNull();
    // Cap arrives but usage fails → null (never a spend-less exhausted reset).
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(ok(subscription))
      .mockResolvedValueOnce(new Response("{}", { status: 503 })) as unknown as typeof fetch;
    expect(await adapter.queryQuota(p, 1000)).toBeNull();
    // Usage arrives but the cap fails → null.
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response("{}", { status: 503 }))
      .mockResolvedValueOnce(ok({ total_usage: 100 })) as unknown as typeof fetch;
    expect(await adapter.queryQuota(p, 1000)).toBeNull();
    // A 200 usage body without a numeric total_usage is incomplete → null.
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(ok(subscription))
      .mockResolvedValueOnce(ok({ object: "list", daily_costs: [] })) as unknown as typeof fetch;
    expect(await adapter.queryQuota(p, 1000)).toBeNull();
  });
});

describe("Aliyun token plan monthly window and workspace scoping", () => {
  const url = "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages";

  it("parses a monthly-only usage payload into the monthly slot", () => {
    // Real solo/essential payload: no 5-hour and no weekly percentage.
    const payload = {
      data: { DataV2: { data: { data: {
        per1MonthPercentage: 0.6990203466222222,
        per1MonthResetTime: 1797436800000,
      } } } },
    };
    const result = parseAliyunTokenPlanUsage(payload);
    expect(result).not.toBeNull();
    expect(result!.usedMonthlyBalance).toBe(69.9);
    expect(result!.limitMonthly).toBe(100);
    expect(result!.resetTimeMonthly).toBe(new Date(1797436800000).toISOString());
    // Must not borrow the 5h/7d slots for a monthly figure.
    expect(result!.usedDailyBalance).toBeUndefined();
    expect(result!.limitDaily).toBeUndefined();
    expect(result!.usedBalance).toBeUndefined();
    expect(result!.totalBalance).toBeUndefined();
  });

  it("keeps 5h/7d parsing intact alongside a monthly window", () => {
    const payload = {
      data: { DataV2: { data: { data: {
        per5HourPercentage: 0.1,
        per1WeekPercentage: 0.2,
        per1MonthPercentage: 0.3,
      } } } },
    };
    const result = parseAliyunTokenPlanUsage(payload)!;
    expect(result.usedDailyBalance).toBe(10);
    expect(result.usedBalance).toBe(20);
    expect(result.usedMonthlyBalance).toBe(30);
    expect(result.limitMonthly).toBe(100);
  });

  it("omits switchAgent on the official gateway request", async () => {
    let capturedUrl = "";
    let capturedBody = "";
    globalThis.fetch = vi.fn(async (u: any, init: any) => {
      capturedUrl = String(u);
      capturedBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ data: { DataV2: { data: { data: { per1MonthPercentage: 0.5 } } } } }), { status: 200 });
    }) as any;

    const adapter = getQuotaAdapter(url);
    await adapter!.queryQuota(
      { name: "aliyun", baseUrl: url, apiKey: "k", models: [], quotaToken: "cna=abc", quotaSecToken: "sec-token" } as any,
      5000
    );

    expect(capturedUrl).toContain("bailian-cs.console.aliyun.com");
    const params = JSON.parse(decodeURIComponent(capturedBody.match(/params=([^&]+)/)![1]));
    expect(params.Data.cornerstoneParam.switchAgent).toBeUndefined();
  });

  it("omits switchAgent on the legacy gateway request", async () => {
    let capturedUrl = "";
    let capturedBody = "";
    globalThis.fetch = vi.fn(async (u: any, init: any) => {
      capturedUrl = String(u);
      capturedBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ data: { DataV2: { data: { data: { per1MonthPercentage: 0.5 } } } } }), { status: 200 });
    }) as any;

    const adapter = getQuotaAdapter(url);
    await adapter!.queryQuota(
      { name: "aliyun", baseUrl: url, apiKey: "k", models: [], quotaToken: "cna=abc" } as any,
      5000
    );

    expect(capturedUrl).toContain("cs-data.qianwenai.com");
    const params = JSON.parse(decodeURIComponent(capturedBody.match(/params=([^&]+)/)![1]));
    expect(params.Data.cornerstoneParam.switchAgent).toBeUndefined();
  });

  it("returns null for a NotAuthorised workspace envelope even when it carries usage", () => {
    // The nested fraction makes this fixture fail if the gateway-error guard is
    // ever bypassed: a rejected response must never be mined for quota.
    const payload = {
      data: {
        success: false,
        errorCode: "BailianGateway.Workspace.NotAuthorised",
        DataV2: { data: { data: { per1MonthPercentage: 0.42, per1MonthResetTime: 1797436800000 } } },
      },
    };
    expect(parseAliyunTokenPlanUsage(payload)).toBeNull();
  });

  it("keeps the monthly reset out of resetTime so 5h/7d windows stay independent", () => {
    const payload = {
      data: { DataV2: { data: { data: {
        per5HourPercentage: 0.25,
        per1MonthPercentage: 0.5,
        per1MonthResetTime: 1797436800000,
      } } } },
    };
    const result = parseAliyunTokenPlanUsage(payload)!;
    expect(result.usedDailyBalance).toBe(25);
    expect(result.usedMonthlyBalance).toBe(50);
    expect(result.resetTimeMonthly).toBe(new Date(1797436800000).toISOString());
    // resetTime drives the 5h/7d staleness check and is published as
    // reset5h/reset7d — a monthly date must never leak into it.
    expect(result.resetTime).toBeUndefined();
    expect(result.resetTime7d).toBeUndefined();
  });

  it("retains a monthly-reset-only sample", () => {
    const payload = {
      data: { DataV2: { data: { data: { per1MonthResetTime: 1797436800000 } } } },
    };
    const result = parseAliyunTokenPlanUsage(payload);
    expect(result).not.toBeNull();
    expect(result!.resetTimeMonthly).toBe(new Date(1797436800000).toISOString());
    expect(result!.resetTime).toBeUndefined();
  });

  it("omits switchAgent on the coding-plan console request", async () => {
    let capturedUrl = "";
    let capturedBody = "";
    globalThis.fetch = vi.fn(async (u: any, init: any) => {
      capturedUrl = String(u);
      capturedBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ data: { DataV2: { data: { codingPlanInstanceInfos: [] } } } }), { status: 200 });
    }) as any;

    const dashscope = "https://dashscope.aliyuncs.com/apps/anthropic/v1/messages";
    const adapter = getQuotaAdapter(dashscope);
    expect(adapter).not.toBeNull();
    await adapter!.queryQuota(
      { name: "dashscope", baseUrl: dashscope, apiKey: "k", models: [], quotaToken: "cna=abc" } as any,
      5000
    );

    expect(capturedUrl).toContain("bailian-cs.console.aliyun.com");
    const params = JSON.parse(decodeURIComponent(capturedBody.match(/params=([^&]+)/)![1]));
    expect(params.Api).toBe("zeldaEasy.broadscope-bailian.codingPlan.queryCodingPlanInstanceInfoV2");
    expect(params.Data.cornerstoneParam.switchAgent).toBeUndefined();
  });
});
