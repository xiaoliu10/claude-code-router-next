import { createHash, createHmac } from "node:crypto";
import type { LLMProvider } from "../types/llm";
import { getProxyDispatcher } from "./proxy";

export interface ProviderQuotaResult {
  totalBalance?: number;
  usedBalance?: number;
  remainingBalance?: number;
  usedDailyBalance?: number;
  /** Explicit limit for the short-window (5h) rate limit, if available */
  limitDaily?: number;
  currency?: string;
  resetTime?: string;
  resetTime7d?: string;
  /** Explicit limit for the monthly (30d) window, when the endpoint exposes one. */
  limitMonthly?: number;
  /** Spend/usage inside the monthly (30d) window. */
  usedMonthlyBalance?: number;
  /** ISO timestamp at which the monthly window resets. */
  resetTimeMonthly?: string;
  /** Upstream plan windows actually reported by this probe (e.g. Kimi legacy
   *  5h + 30d plans report no 7d window). When present, admin/UI/tray surfaces
   *  show only these slots instead of rendering undeclared windows. */
  planWindows?: Array<"5h" | "7d" | "30d">;
  /** Precise key-level budget when the quota backend exposes one (LiteLLM
   *  GET /key/info). `limit` is the enforced cap; `used`/`duration`/`resetAt`/
   *  `currency` refine the window when the backend reports them. This is the
   *  authoritative budget source — the same window is also mirrored into the
   *  compatible balance/monthly fields for existing projections. */
  keyBudget?: {
    limit: number;
    used?: number;
    duration?: string;
    resetAt?: string;
    currency?: string;
  };
}

export interface QuotaAdapter {
  readonly usesVolcengineCredentials?: boolean;
  queryQuota(
    provider: LLMProvider,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<ProviderQuotaResult | null>;
}

abstract class BaseQuotaAdapter implements QuotaAdapter {
  abstract queryQuota(
    provider: LLMProvider,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<ProviderQuotaResult | null>;

  protected async fetchJson(
    endpoint: string,
    provider: LLMProvider,
    timeoutMs: number,
    proxyUrl?: string,
    authToken?: string
  ): Promise<any | null> {
    const token = authToken || provider.apiKey;
    if (!token) return null;

    const fetchOptions: RequestInit & { dispatcher?: unknown } = {
      method: "GET",
      headers: {
        Accept: "application/json",
        // undici does not transparently gunzip a response that arrives over an
        // explicit ProxyAgent (the compressed body reaches response.json() and
        // fails the parse), so ask the upstream for an uncompressed payload.
        "Accept-Encoding": "identity",
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    };

    try {
      if (proxyUrl) {
        fetchOptions.dispatcher = getProxyDispatcher(proxyUrl);
      }
      const response = await fetch(endpoint, fetchOptions);
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  }

  protected hasQuotaData(result: ProviderQuotaResult): boolean {
    return (
      result.totalBalance !== undefined ||
      result.usedBalance !== undefined ||
      result.remainingBalance !== undefined ||
      result.usedDailyBalance !== undefined ||
      result.limitDaily !== undefined ||
      result.resetTime !== undefined ||
      result.limitMonthly !== undefined ||
      result.usedMonthlyBalance !== undefined ||
      result.resetTimeMonthly !== undefined ||
      result.keyBudget !== undefined
    );
  }
}

class DeepSeekQuotaAdapter extends BaseQuotaAdapter {
  async queryQuota(
    provider: LLMProvider,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<ProviderQuotaResult | null> {
    const payload = await this.fetchJson(
      "https://api.deepseek.com/user/balance",
      provider,
      timeoutMs,
      proxyUrl
    );

    const balanceInfos = Array.isArray(payload?.balance_infos)
      ? payload.balance_infos
      : [];
    const balanceInfo = balanceInfos.find(
      (info: any) => parseOptionalNumber(info?.total_balance) !== undefined
    );

    if (!balanceInfo) return null;

    const totalBalance = parseOptionalNumber(balanceInfo.total_balance);
    if (totalBalance === undefined) return null;

    return {
      totalBalance,
      currency:
        typeof balanceInfo.currency === "string" ? balanceInfo.currency : undefined,
    };
  }
}

class OpenRouterQuotaAdapter extends BaseQuotaAdapter {
  async queryQuota(
    provider: LLMProvider,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<ProviderQuotaResult | null> {
    const payload = await this.fetchJson(
      "https://openrouter.ai/api/v1/key",
      provider,
      timeoutMs,
      proxyUrl
    );

    const data = payload?.data;
    if (!data || typeof data !== "object") return null;

    const result: ProviderQuotaResult = {};
    const limit = parseOptionalNumber(data.limit);
    const limitRemaining = parseOptionalNumber(data.limit_remaining);
    const usage = parseOptionalNumber(data.usage);
    const usageDaily = parseOptionalNumber(data.usage_daily);

    if (limit !== undefined) result.totalBalance = limit;
    if (limitRemaining !== undefined) result.remainingBalance = limitRemaining;
    if (usage !== undefined) result.usedBalance = usage;
    if (usageDaily !== undefined) result.usedDailyBalance = usageDaily;

    return this.hasQuotaData(result) ? result : null;
  }
}

class SiliconFlowQuotaAdapter extends BaseQuotaAdapter {
  async queryQuota(
    provider: LLMProvider,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<ProviderQuotaResult | null> {
    const endpoint = getSiliconFlowEndpoint(provider.baseUrl);
    const payload = await this.fetchJson(endpoint, provider, timeoutMs, proxyUrl);

    const data = payload?.data;
    if (!data || typeof data !== "object") return null;

    const result: ProviderQuotaResult = {};
    const totalBalance = parseOptionalNumber(data.totalBalance);
    const remainingBalance = parseOptionalNumber(data.balance);

    if (totalBalance !== undefined) result.totalBalance = totalBalance;
    if (remainingBalance !== undefined) result.remainingBalance = remainingBalance;

    if (totalBalance !== undefined && remainingBalance !== undefined) {
      result.usedBalance = Math.max(0, totalBalance - remainingBalance);
    }

    return this.hasQuotaData(result) ? result : null;
  }
}

class ZhipuQuotaAdapter extends BaseQuotaAdapter {
  async queryQuota(
    provider: LLMProvider,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<ProviderQuotaResult | null> {
    if (!provider.apiKey) return null;

    // Zhipu API Key authentication: send raw without 'Bearer ' prefix
    const authHeader = provider.apiKey.trim();

    const fetchOptions: RequestInit & { dispatcher?: unknown } = {
      method: "GET",
      headers: {
        Accept: "application/json",
        // See BaseQuotaAdapter: identity avoids undici ProxyAgent gzip that
        // would otherwise surface as a parse failure and a null quota result.
        "Accept-Encoding": "identity",
        Authorization: authHeader,
      },
      signal: AbortSignal.timeout(timeoutMs),
    };

    try {
      if (proxyUrl) {
        fetchOptions.dispatcher = getProxyDispatcher(proxyUrl);
      }
      const response = await fetch(
        "https://api.z.ai/api/monitor/usage/quota/limit",
        fetchOptions
      );
      if (!response.ok) return null;

      const payload = await response.json();
      const limits = Array.isArray(payload?.data?.limits)
        ? payload.data.limits
        : [];

      let limit5h: any = null;
      let limitWeekly: any = null;
      let limitMcp: any = null;

      for (const limit of limits) {
        if (limit.type === "TOKENS_LIMIT") {
          if (limit.unit === 3) {
            limit5h = limit;
          } else if (limit.unit === 6) {
            limitWeekly = limit;
          } else {
            // Fallback: if only one TOKENS_LIMIT is present and unit is not specified/matched, use it as 5h limit
            if (!limit5h) {
              limit5h = limit;
            }
          }
        } else if (limit.type === "TIME_LIMIT") {
          limitMcp = limit;
        }
      }

      const result: ProviderQuotaResult = {};

      if (limit5h) {
        const current = parseOptionalNumber(limit5h.currentValue);
        const usage = parseOptionalNumber(limit5h.usage);
        const remaining = parseOptionalNumber(limit5h.remaining);
        const percentage = parseOptionalNumber(limit5h.percentage);

        if (current !== undefined) {
          result.usedDailyBalance = current;
        } else if (percentage !== undefined) {
          result.usedDailyBalance = percentage;
          result.limitDaily = 100;
        }
        if (usage !== undefined) {
          result.limitDaily = usage;
        } else if (current !== undefined && remaining !== undefined) {
          result.limitDaily = current + remaining;
        }
        if (limit5h.nextResetTime) {
          result.resetTime = new Date(limit5h.nextResetTime).toISOString();
        }
      }

      if (limitWeekly) {
        const current = parseOptionalNumber(limitWeekly.currentValue);
        const usage = parseOptionalNumber(limitWeekly.usage);
        const remaining = parseOptionalNumber(limitWeekly.remaining);
        const percentage = parseOptionalNumber(limitWeekly.percentage);

        if (current !== undefined) {
          result.usedBalance = current;
        } else if (percentage !== undefined) {
          result.usedBalance = percentage;
          result.totalBalance = 100;
        }
        if (usage !== undefined) {
          result.totalBalance = usage;
        } else if (current !== undefined && remaining !== undefined) {
          result.totalBalance = current + remaining;
        }
        // If 5h resetTime is not set, set it from weekly nextResetTime
        if (limitWeekly.nextResetTime && !result.resetTime) {
          result.resetTime = new Date(limitWeekly.nextResetTime).toISOString();
        }
      }

      if (limitMcp) {
        // Fallback to TIME_LIMIT for daily limits if 5h token quota was not provided
        if (result.usedDailyBalance === undefined) {
          const current = parseOptionalNumber(limitMcp.currentValue);
          if (current !== undefined) {
            result.usedDailyBalance = current;
          }
        }
        if (result.limitDaily === undefined) {
          const usage = parseOptionalNumber(limitMcp.usage);
          const current = parseOptionalNumber(limitMcp.currentValue);
          const remaining = parseOptionalNumber(limitMcp.remaining);
          if (usage !== undefined) {
            result.limitDaily = usage;
          } else if (current !== undefined && remaining !== undefined) {
            result.limitDaily = current + remaining;
          }
        }
        if (limitMcp.nextResetTime && !result.resetTime) {
          result.resetTime = new Date(limitMcp.nextResetTime).toISOString();
        }
      }

      return this.hasQuotaData(result) ? result : null;
    } catch {
      return null;
    }
  }
}

class AliyunCodingPlanQuotaAdapter extends BaseQuotaAdapter {
  async queryQuota(
    provider: LLMProvider,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<ProviderQuotaResult | null> {
    // quotaToken should contain the Alibaba Cloud console cookie string
    if (!provider.quotaToken) return null;

    const fetchOptions: RequestInit & { dispatcher?: unknown } = {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept-Encoding": "identity",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        "Origin": "https://bailian.console.aliyun.com",
        "Referer": "https://bailian.console.aliyun.com/cn-beijing",
        Cookie: provider.quotaToken,
      },
      signal: AbortSignal.timeout(timeoutMs),
    };

    const params = JSON.stringify({
      Api: "zeldaEasy.broadscope-bailian.codingPlan.queryCodingPlanInstanceInfoV2",
      V: "1.0",
      Data: {
        queryCodingPlanInstanceInfoRequest: {
          commodityCode: "sfm_codingplan_public_cn",
          onlyLatestOne: true,
        },
        cornerstoneParam: {
          feTraceId: `ccr-${Date.now()}`,
          feURL: "https://bailian.console.aliyun.com/cn-beijing",
          protocol: "V2",
          console: "ONE_CONSOLE",
          productCode: "p_efm",
          // Never pin switchAgent: the console derives it from the URL's
          // workspace id, and a hardcoded value belongs to one account only.
          // Sending it makes every other account fail with
          // BailianGateway.Workspace.NotAuthorised; omitting it lets the
          // gateway resolve the caller's own default workspace.
          switchUserType: 3,
          domain: "bailian.console.aliyun.com",
          consoleSite: "BAILIAN_ALIYUN",
          userNickName: "",
          userPrincipalName: "",
          xsp_lang: "zh-CN",
        },
      },
    });

    const body = new URLSearchParams({
      params,
      region: "cn-beijing",
    }).toString();

    try {
      if (proxyUrl) {
        fetchOptions.dispatcher = getProxyDispatcher(proxyUrl);
      }
      const response = await fetch(
        "https://bailian-cs.console.aliyun.com/data/api.json?action=BroadScopeAspnGateway&product=sfm_bailian&api=zeldaEasy.broadscope-bailian.codingPlan.queryCodingPlanInstanceInfoV2",
        {
          ...fetchOptions,
          body,
        }
      );
      if (!response.ok) return null;

      const payload = await response.json();
      const codingPlanInfos =
        payload?.data?.DataV2?.data?.data?.codingPlanInstanceInfos;
      if (!Array.isArray(codingPlanInfos) || codingPlanInfos.length === 0)
        return null;

      const quotaInfo = codingPlanInfos[0]?.codingPlanQuotaInfo;
      if (!quotaInfo) return null;

      const result: ProviderQuotaResult = {};

      // 5-hour window quota
      const used5h = parseOptionalNumber(quotaInfo.per5HourUsedQuota);
      const total5h = parseOptionalNumber(quotaInfo.per5HourTotalQuota);
      if (used5h !== undefined) result.usedDailyBalance = used5h;
      if (total5h !== undefined) result.limitDaily = total5h;

      // 7-day/week quota - stored in usedBalance/totalBalance for balance display
      const usedWeek = parseOptionalNumber(quotaInfo.perWeekUsedQuota);
      const totalWeek = parseOptionalNumber(quotaInfo.perWeekTotalQuota);
      if (usedWeek !== undefined) result.usedBalance = usedWeek;
      if (totalWeek !== undefined) result.totalBalance = totalWeek;

      return this.hasQuotaData(result) ? result : null;
    } catch {
      return null;
    }
  }
}

/**
 * Parse the response payload from the cs-data.qianwenai.com tokenplan usage
 * endpoint into a ProviderQuotaResult.
 *
 * Confirmed response shape (authenticated sample):
 *   payload.data.DataV2.data.data = {
 *     per5HourPercentage: 0.0663,        // fraction in [0,1] used this 5h window
 *     per1WeekPercentage: 0.3743,       // fraction in [0,1] used this 7d window
 *     per5HourResetTime:  1784546640000, // ms epoch, 5h window reset
 *     per1WeekResetTime:  1785058140000  // ms epoch, 7d window reset
 *   }
 *
 * The endpoint returns USAGE FRACTIONS, not absolute token counts. We map each
 * fraction to a percentage display: used = fraction*100, limit = 100, which the
 * UI renders as "6.6%" (matching the Zhipu TOKENS_LIMIT percentage path). The
 * gateway error envelope (success:false / errorCode) is rejected up front so
 * an unauthenticated NotLogined response is never mined for quota.
 */
export function parseAliyunTokenPlanUsage(payload: any): ProviderQuotaResult | null {
  if (!payload || typeof payload !== "object") return null;

  // Reject gateway-level errors early (e.g. BailianGateway.Login.NotLogined).
  const gatewayError = readGatewayError(payload);
  if (gatewayError) {
    // Fixed, credential-free hint: a NotLogined answer means the saved console
    // cookie no longer authenticates (stale capture or console session
    // rotation) and must be re-copied from a live bailian-cs request.
    if (gatewayError.includes("NotLogined")) {
      console.debug("aliyun-token-plan: gateway rejected the saved cookie as not-logined; re-copy a fresh Cookie and sec_token from a live bailian-cs.console.aliyun.com usage request");
    }
    return null;
  }

  // The usage object lives at payload.data.DataV2.data.data. Walk every nested
  // object candidate so shallower wraps are still tolerated.
  for (const candidate of collectObjectCandidates(payload)) {
    const result = extractTokenPlanQuota(candidate);
    if (result) return result;
  }
  return null;
}

// Confirmed token-plan field names. The percentage fields are fractions in
// [0,1]; the reset fields are ms-epoch timestamps.
const FIELD_5H_PERCENTAGE = ["per5HourPercentage", "per5HourUsedPercentage", "fiveHourPercentage"];
const FIELD_7D_PERCENTAGE = ["per1WeekPercentage", "perWeekPercentage", "per1WeekUsedPercentage"];
// Solo token plans (e.g. the "essential" tier) meter a single monthly window
// and report neither a 5-hour nor a weekly percentage.
const FIELD_MONTHLY_PERCENTAGE = ["per1MonthPercentage", "perMonthPercentage", "per1MonthUsedPercentage"];
const FIELD_5H_RESET = ["per5HourResetTime", "per5HourNextResetTime", "fiveHourResetTime"];
const FIELD_7D_RESET = ["per1WeekResetTime", "per1WeekNextResetTime", "perWeekResetTime"];
const FIELD_MONTHLY_RESET = ["per1MonthResetTime", "per1MonthNextResetTime", "perMonthResetTime"];

function extractTokenPlanQuota(data: any): ProviderQuotaResult | null {
  if (!data || typeof data !== "object") return null;

  const result: ProviderQuotaResult = {};

  // 5-hour window: fraction -> percentage display (used = pct, limit = 100).
  const pct5h = pickNumber(data, FIELD_5H_PERCENTAGE);
  if (pct5h !== undefined) {
    const pct = fractionToPercent(pct5h);
    result.usedDailyBalance = pct;
    result.limitDaily = 100;
  }

  // 7-day window: fraction -> percentage display (stored in the 7d/balance
  // slots: usedBalance/totalBalance, no currency so UI treats it as rateLimit).
  const pct7d = pickNumber(data, FIELD_7D_PERCENTAGE);
  if (pct7d !== undefined) {
    const pct = fractionToPercent(pct7d);
    result.usedBalance = pct;
    result.totalBalance = 100;
  }

  // Monthly window: fraction -> percentage display in the dedicated monthly
  // slot, which projects to limit30d/used30d ("30 天") instead of borrowing the
  // 7-day slot and mislabelling a monthly figure as weekly.
  const pctMonthly = pickNumber(data, FIELD_MONTHLY_PERCENTAGE);
  if (pctMonthly !== undefined) {
    result.usedMonthlyBalance = fractionToPercent(pctMonthly);
    result.limitMonthly = 100;
  }

  const resetMonthly = pickNumber(data, FIELD_MONTHLY_RESET);
  if (resetMonthly !== undefined) {
    const iso = tryParseDate(resetMonthly);
    // Keep the monthly reset exclusively in resetTimeMonthly. resetTime feeds
    // the 5h/7d staleness check and is published as reset5h/reset7d, so copying
    // a monthly date there would expire unrelated windows and mislabel resets.
    if (iso) result.resetTimeMonthly = iso;
  }

  const reset5h = pickNumber(data, FIELD_5H_RESET);
  if (reset5h !== undefined) {
    const iso = tryParseDate(reset5h);
    if (iso) result.resetTime = iso;
  }

  const reset7d = pickNumber(data, FIELD_7D_RESET);
  if (reset7d !== undefined) {
    const iso = tryParseDate(reset7d);
    if (iso) {
      result.resetTime7d = iso;
      if (!result.resetTime) result.resetTime = iso;
    }
  }

  if (
    result.usedDailyBalance === undefined &&
    result.limitDaily === undefined &&
    result.usedBalance === undefined &&
    result.totalBalance === undefined &&
    result.usedMonthlyBalance === undefined &&
    result.limitMonthly === undefined &&
    result.resetTimeMonthly === undefined &&
    result.resetTime === undefined
  ) {
    return null;
  }

  return result;
}

/**
 * Convert a usage fraction in [0,1] to a percentage value in [0,100].
 * Accepts values >1 (e.g. 1.5 meaning 150% over) and clamps negatives to 0.
 */
function fractionToPercent(fraction: number): number {
  if (!Number.isFinite(fraction)) return 0;
  if (fraction <= 0) return 0;
  return Math.round(fraction * 10000) / 100; // 2dp, e.g. 0.0663618 -> 6.64
}

function pickNumber(data: any, names: string[]): number | undefined {
  for (const name of names) {
    const value = parseOptionalNumber(data?.[name]);
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * Collect the payload itself plus every nested plain object reachable through
 * the BroadScope gateway envelope keys (`data`, `Data`, `DataV2`). Each
 * candidate is tried by the parser, so the confirmed
 * `data.DataV2.data.data.<result>` depth and shallower wraps are both covered.
 */
function collectObjectCandidates(payload: any): any[] {
  const candidates: any[] = [];
  const seen = new WeakSet();
  const ENVELOPE_KEYS = ["data", "Data", "DataV2"];

  const visit = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    candidates.push(node);
    for (const key of ENVELOPE_KEYS) {
      if (node[key] && typeof node[key] === "object") {
        visit(node[key]);
      }
    }
  };

  visit(payload);
  return candidates;
}

function readGatewayError(payload: any): string | null {
  const data = payload?.data;
  if (data && typeof data === "object") {
    if (data.success === false || data.errorCode || data.errorMsg) {
      return String(data.errorCode || data.errorMsg || "gateway-error");
    }
  }
  return null;
}

function tryParseDate(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  // Numeric timestamps may be seconds (Aliyun gateways sometimes use s) —
  // anything below 1e12 is treated as seconds and scaled to ms.
  let coerced: string | number = value;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    if (value < 1e12) coerced = value * 1000;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum)) {
      // Empty/whitespace/zero/negative strings are absent data, never epoch
      // 1970 — a fabricated 1970 date blocks the reset fallback below and
      // reads as expired everywhere downstream.
      if (asNum <= 0) return undefined;
      coerced = asNum < 1e12 ? asNum * 1000 : asNum;
    } else {
      coerced = trimmed;
    }
  }
  const date = new Date(coerced);
  return isNaN(date.getTime()) ? undefined : date.toISOString();
}

class AliyunTokenPlanQuotaAdapter extends BaseQuotaAdapter {
  async queryQuota(
    provider: LLMProvider,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<ProviderQuotaResult | null> {
    // quotaToken carries the console cookie string. Trim defensively so an
    // accidental whitespace/newline in the config cannot corrupt the header.
    const cookie = provider.quotaToken?.trim();
    if (!cookie) return null;

    const secToken = provider.quotaSecToken?.trim();

    // When a sec_token is configured, prefer the official BroadScope
    // gateway (bailian-cs.console.aliyun.com). If that fails or yields a null
    // parse result, fall back to the legacy cs-data.qianwenai.com endpoint so
    // quota reporting degrades gracefully rather than disappearing.
    if (secToken) {
      // queryOfficialEndpoint catches its own fetch/parse errors, but setup
      // code (e.g. extractCookieValue → decodeURIComponent) can still throw on
      // a malformed cookie. Wrap the call so any such exception degrades to the
      // legacy endpoint instead of escaping and killing the whole probe.
      try {
        const official = await this.queryOfficialEndpoint(
          cookie,
          secToken,
          timeoutMs,
          proxyUrl
        );
        if (official) return official;
      } catch {
        // Never log credentials — silently fall through to the legacy endpoint.
      }

      // Fallback to the legacy endpoint — never log credentials on failure.
      return this.queryLegacyEndpoint(cookie, timeoutMs, proxyUrl);
    }

    // No sec_token — use the legacy cs-data.qianwenai.com request directly.
    return this.queryLegacyEndpoint(cookie, timeoutMs, proxyUrl);
  }

  /**
   * Query the official Bailian console gateway (BroadScope Aspn format).
   * Targets bailian-cs.console.aliyun.com with a form body that includes
   * sec_token, and a cornerstoneParam matching the official frontend
   * (feURL pointing at the token-plan personal subscription page).
   * Returns null on any error or unparseable response — the caller decides
   * whether to fall back to the legacy endpoint.
   */
  private async queryOfficialEndpoint(
    cookie: string,
    secToken: string,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<ProviderQuotaResult | null> {
    const apiName = "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage";

    // Extract X-Anonymous-Id from the cna cookie value — the official
    // frontend reads the Alibaba CDN tracking cookie for this field.
    const anonymousId = extractCookieValue(cookie, "cna") || "";

    const params = JSON.stringify({
      Api: apiName,
      V: "1.0",
      Data: {
        cornerstoneParam: {
          feTraceId: `ccr-${Date.now()}`,
          feURL: "https://bailian.console.aliyun.com/cn-beijing/?tab=plan#/efm/subscription/token-plan/personal",
          protocol: "V2",
          console: "ONE_CONSOLE",
          // Keep the stable console routing fields aligned with the coding-plan
          // request, which targets the same BroadScope gateway.
          productCode: "p_efm",
          // See queryOfficialEndpoint: switchAgent must stay unset so the
          // gateway scopes the call to the caller's own workspace.
          switchUserType: 3,
          domain: "bailian.console.aliyun.com",
          consoleSite: "BAILIAN_ALIYUN",
          userNickName: "",
          userPrincipalName: "",
          xsp_lang: "zh-CN",
          "X-Anonymous-Id": anonymousId,
        },
      },
    });

    // Official gateway expects sec_token in the form body alongside params
    // and region — this is the authenticated parameter that replaces the
    // cookie-only auth of the legacy endpoint.
    const body = new URLSearchParams({
      params,
      region: "cn-beijing",
      sec_token: secToken,
    }).toString();

    const fetchOptions: RequestInit & { dispatcher?: unknown } = {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept-Encoding": "identity",
        Cookie: cookie,
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        Origin: "https://bailian.console.aliyun.com",
        Referer: "https://bailian.console.aliyun.com/cn-beijing/?tab=plan",
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    };

    try {
      if (proxyUrl) {
        fetchOptions.dispatcher = getProxyDispatcher(proxyUrl);
      }
      // `_v` is literally "undefined" in the confirmed console request.
      const response = await fetch(
        `https://bailian-cs.console.aliyun.com/data/api.json?action=BroadScopeAspnGateway&product=sfm_bailian&api=${encodeURIComponent(apiName)}&_v=undefined`,
        fetchOptions
      );
      if (!response.ok) return null;

      const payload = await response.json();
      return parseAliyunTokenPlanUsage(payload);
    } catch {
      // Never output credentials — silently return null and let the caller
      // decide whether to fall back to the legacy endpoint.
      return null;
    }
  }

  /**
   * Query the legacy cs-data.qianwenai.com tokenplan usage endpoint with
   * cookie-based auth (no sec_token). This is the original request path
   * used when no sec_token is configured, and the fallback when the
   * official gateway fails.
   */
  private async queryLegacyEndpoint(
    cookie: string,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<ProviderQuotaResult | null> {
    // The token-plan usage endpoint is a BroadScope Aspn Gateway call, the
    // same gateway pattern as the coding-plan adapter. The gateway expects a
    // POST with a form-encoded body carrying `params` (JSON envelope with
    // Api/V/Data) and `region`. GET requests are rejected by the gateway, so
    // we must build the body explicitly instead of reusing fetchJson (which
    // would force a Bearer Authorization header).
    const apiName = "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage";
    const params = JSON.stringify({
      Api: apiName,
      V: "1.0",
      Data: {
        cornerstoneParam: {
          feTraceId: `ccr-${Date.now()}`,
          feURL: "https://bailian.console.aliyun.com/",
          protocol: "V2",
          console: "ONE_CONSOLE",
          productCode: "p_efm",
          domain: "bailian.console.aliyun.com",
          consoleSite: "BAILIAN_ALIYUN",
          xsp_lang: "zh-CN",
        },
      },
    });
    const body = new URLSearchParams({ params, region: "cn-beijing" }).toString();

    const fetchOptions: RequestInit & { dispatcher?: unknown } = {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept-Encoding": "identity",
        // Cookie-based auth — do NOT send Authorization Bearer.
        Cookie: cookie,
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        Origin: "https://bailian.console.aliyun.com",
        Referer: "https://bailian.console.aliyun.com/",
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    };

    try {
      if (proxyUrl) {
        fetchOptions.dispatcher = getProxyDispatcher(proxyUrl);
      }
      const response = await fetch(
        `https://cs-data.qianwenai.com/data/api.json?product=sfm_bailian&action=BroadScopeAspnGateway&api=${encodeURIComponent(apiName)}`,
        fetchOptions
      );
      if (!response.ok) return null;

      const payload = await response.json();
      return parseAliyunTokenPlanUsage(payload);
    } catch {
      return null;
    }
  }
}

class XfyunCodingPlanQuotaAdapter extends BaseQuotaAdapter {
  async queryQuota(
    provider: LLMProvider,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<ProviderQuotaResult | null> {
    // quotaToken should contain the iFlytek MaaS console cookie string.
    if (!provider.quotaToken) return null;

    const authorization = extractCookieValue(provider.quotaToken, "atp-auth-token") ||
      extractCookieValue(provider.quotaToken, "tenantToken") ||
      provider.quotaToken;

    const fetchOptions: RequestInit & { dispatcher?: unknown } = {
      method: "GET",
      headers: {
        Accept: "application/json",
        "Accept-Encoding": "identity",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        Origin: "https://maas.xfyun.cn",
        Referer: "https://maas.xfyun.cn/packageSubscription",
        Authorization: authorization.trim(),
        Cookie: provider.quotaToken,
      },
      signal: AbortSignal.timeout(timeoutMs),
    };

    try {
      if (proxyUrl) {
        fetchOptions.dispatcher = getProxyDispatcher(proxyUrl);
      }
      const response = await fetch(
        "https://maas.xfyun.cn/api/v1/gpt-finetune/coding-plan/list?page=1&size=10",
        fetchOptions
      );
      if (!response.ok) return null;

      const payload = await response.json();
      if (payload?.succeed === false || payload?.failed === true) return null;

      const plan = findXfyunCodingPlan(payload, provider.apiKey);
      const usage = plan?.codingPlanUsageDTO || plan?.usage || plan;
      if (!usage || typeof usage !== "object") return null;

      const result: ProviderQuotaResult = {};

      const used5h = parseOptionalNumber(usage.rp5hUsage);
      const total5h = parseOptionalNumber(usage.rp5hLimit);
      if (used5h !== undefined) result.usedDailyBalance = used5h;
      if (total5h !== undefined) result.limitDaily = total5h;

      const usedWeek = parseOptionalNumber(usage.rpwUsage);
      const totalWeek = parseOptionalNumber(usage.rpwLimit);
      if (usedWeek !== undefined) result.usedBalance = usedWeek;
      if (totalWeek !== undefined) result.totalBalance = totalWeek;

      if (result.remainingBalance === undefined && totalWeek !== undefined && usedWeek !== undefined) {
        result.remainingBalance = Math.max(0, totalWeek - usedWeek);
      }

      return this.hasQuotaData(result) ? result : null;
    } catch {
      return null;
    }
  }
}

const KIMI_HOUR_MS = 3_600_000;
const KIMI_DAY_MS = 86_400_000;
const KIMI_FIVE_HOUR_MS = 5 * KIMI_HOUR_MS;
const KIMI_WEEK_MS = 7 * KIMI_DAY_MS;
const KIMI_MONTH_MS = 30 * KIMI_DAY_MS;
const KIMI_WEEKLY_USAGE_KEYS = ["limit_7d", "limit_week", "limit_weekly", "limit_1w"] as const;
const KIMI_MONTHLY_USAGE_KEYS = [
  "limit_month_total",
  "limit_month",
  "limit_monthly",
  "limit_30d",
  "limit_month_code",
] as const;

function kimiWindowDurationMs(window: unknown): number | undefined {
  if (!window || typeof window !== "object") return undefined;
  const w = window as Record<string, unknown>;
  const duration = parseOptionalNumber(w.duration);
  if (duration === undefined || duration <= 0 || typeof w.timeUnit !== "string") {
    return undefined;
  }
  const unit = w.timeUnit.toUpperCase();
  if (unit.includes("MINUTE")) return duration * 60_000;
  if (unit.includes("HOUR")) return duration * KIMI_HOUR_MS;
  if (unit.includes("DAY")) return duration * KIMI_DAY_MS;
  if (unit.includes("WEEK")) return duration * KIMI_WEEK_MS;
  if (unit.includes("SECOND")) return duration * 1_000;
  return undefined;
}

function kimiDetailForDuration(limits: unknown[], targetMs: number, allowFirstFallback = false): any {
  const entries = Array.isArray(limits) ? limits : [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const ms = kimiWindowDurationMs(e.window);
    if (ms !== undefined && Math.abs(ms - targetMs) <= 60_000 && e.detail && typeof e.detail === "object") {
      return e.detail;
    }
  }
  if (allowFirstFallback && entries[0] && typeof entries[0] === "object") {
    const first = entries[0] as Record<string, unknown>;
    const firstMs = kimiWindowDurationMs(first.window);
    // Preserve legacy limits[0] handling, but never label an entry that
    // explicitly declares a non-5h duration as the 5-hour window.
    if (first.detail && typeof first.detail === "object" &&
        (firstMs === undefined || Math.abs(firstMs - KIMI_FIVE_HOUR_MS) <= 60_000)) {
      return first.detail;
    }
  }
  return undefined;
}

/**
 * Pick the usages entry for one window from the MOST COMPLETE candidate, not
 * the first numeric-bearing key: an exact (limit, used|remaining) pair beats a
 * bare used_ratio, which beats a limit-only placeholder. A limit-only or
 * ratio-less placeholder must never shadow a complete figure carried by a
 * later fallback key (e.g. an empty limit_month_total hiding a usable
 * limit_month_code), and an entry with no finite figures is invisible.
 */
function kimiUsageEntry(usages: unknown, keys: readonly string[]): any {
  if (!usages || typeof usages !== "object" || Array.isArray(usages)) return undefined;
  const map = usages as Record<string, unknown>;
  let best: { score: number; entry: any } | undefined;
  for (const key of keys) {
    const value = map[key];
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const e = value as Record<string, unknown>;
    const limit = parseOptionalNumber(e.limit);
    const used = parseOptionalNumber(e.used);
    const remaining = parseOptionalNumber(e.remaining);
    const ratio = parseOptionalNumber(e.used_ratio);
    let score = 0;
    if (limit !== undefined && limit > 0 && (used !== undefined || remaining !== undefined)) score = 3;
    else if (ratio !== undefined) score = 2;
    else if (limit !== undefined || used !== undefined || remaining !== undefined) score = 1;
    if (score === 0) continue;
    if (!best || score > best.score) {
      best = { score, entry: value };
      if (score === 3) break; // exact pair is the best candidate possible
    }
  }
  return best?.entry;
}

/** Whether a limits[].detail object carries at least one finite quota figure. */
function kimiDetailHasFigures(detail: unknown): boolean {
  if (!detail || typeof detail !== "object") return false;
  const d = detail as Record<string, unknown>;
  return ["limit", "used", "remaining"].some((key) => parseOptionalNumber(d[key]) !== undefined);
}

/**
 * Resolve one Kimi rate-limit window on a single coherent (limit, used) scale.
 * Prefer exact limits[].detail counts when both sides are known; otherwise use
 * the usages entry (exact pair or used_ratio on a 0–100 scale). Never mix a raw
 * detail limit with a percentage usage figure.
 */
function resolveKimiWindow(
  detail: any,
  usageEntry: any
): { limit?: number; used?: number; reset?: string } {
  const d = detail && typeof detail === "object" ? detail : {};
  const dLimit = parseOptionalNumber(d.limit);
  const dUsed = parseOptionalNumber(d.used);
  const dRemaining = parseOptionalNumber(d.remaining);
  const dUsedResolved =
    dUsed !== undefined
      ? dUsed
      : dLimit !== undefined && dRemaining !== undefined
        ? Math.max(0, dLimit - dRemaining)
        : undefined;

  const u = usageEntry && typeof usageEntry === "object" ? usageEntry : {};
  const uLimit = parseOptionalNumber(u.limit);
  const uUsed = parseOptionalNumber(u.used);
  const uRemaining = parseOptionalNumber(u.remaining);
  let uPair: { limit: number; used: number } | undefined;
  if (uLimit !== undefined && uLimit > 0) {
    if (uUsed !== undefined) uPair = { limit: uLimit, used: uUsed };
    else if (uRemaining !== undefined) uPair = { limit: uLimit, used: Math.max(0, uLimit - uRemaining) };
  }
  if (!uPair) {
    const ratio = parseOptionalNumber(u.used_ratio);
    // Keep ratio precision (8 decimal places on the 0–100 scale), NOT the
    // 2dp percent rounding of fractionToPercent: rounding to 2dp turns ratios
    // in [0.99995, 1) into 100 and fabricates exhaustion (router + breaker
    // react to used >= limit). The 8dp form also keeps 0.999999999 strictly
    // below 100 and strips IEEE-754 multiplication dust (0.0794 → 7.94).
    // Negative ratios are upstream noise — never a fabricated 0% usage.
    if (ratio !== undefined && Number.isFinite(ratio) && ratio >= 0) {
      uPair = { limit: 100, used: Math.round(ratio * 1e10) / 1e8 };
    }
  }

  const pair =
    dLimit !== undefined && dUsedResolved !== undefined && dLimit >= 0 && dUsedResolved >= 0
      ? { limit: dLimit, used: dUsedResolved }
      : uPair;

  const rawLimit = pair ? pair.limit : dLimit !== undefined ? dLimit : uLimit;
  const rawUsed = pair ? pair.used : undefined;
  // Publish only sane, finite figures; negatives are treated as absent data.
  const limit = typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit >= 0 ? rawLimit : undefined;
  const used = typeof rawUsed === "number" && Number.isFinite(rawUsed) && rawUsed >= 0 ? rawUsed : undefined;
  const reset = tryParseDate(d.resetTime) ?? tryParseDate(u.reset_time);
  return { limit, used, reset };
}

class KimiCodingPlanQuotaAdapter extends BaseQuotaAdapter {
  async queryQuota(
    provider: LLMProvider,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<ProviderQuotaResult | null> {
    const authToken = provider.quotaToken || provider.apiKey;
    if (!authToken || !authToken.trim()) return null;

    try {
      // fetchJson keeps the pre-existing Accept-Encoding: identity and shared
      // proxy dispatcher behaviour while removing the hand-rolled fetch.
      const payload = await this.fetchJson(
        "https://api.kimi.com/coding/v1/usages",
        provider,
        timeoutMs,
        proxyUrl,
        authToken.trim()
      );
      if (!payload || typeof payload !== "object") return null;

      const result: ProviderQuotaResult = {};
      const limits = Array.isArray(payload.limits) ? payload.limits : [];
      const usages = payload.usages;
      const monthlyUsage = kimiUsageEntry(usages, KIMI_MONTHLY_USAGE_KEYS);
      const weeklyUsage = kimiUsageEntry(usages, KIMI_WEEKLY_USAGE_KEYS);
      // A plan reports a monthly window through EITHER channel — a 30-day
      // entry in limits[] or a monthly key under usages. Legacy 5h+30d plans
      // use both, and some payloads only expose the monthly window in one.
      const monthlyDetail = kimiDetailForDuration(limits, KIMI_MONTH_MS);
      const monthlyReported = kimiDetailHasFigures(monthlyDetail) || monthlyUsage !== undefined;

      // 5-hour window: exact limits detail preferred, usages.limit_5h fills gaps.
      const w5h = resolveKimiWindow(
        kimiDetailForDuration(limits, KIMI_FIVE_HOUR_MS, true),
        kimiUsageEntry(usages, ["limit_5h"])
      );
      const has5h = w5h.limit !== undefined || w5h.used !== undefined;
      if (w5h.limit !== undefined) result.limitDaily = w5h.limit;
      if (w5h.used !== undefined) result.usedDailyBalance = w5h.used;
      // resetTime is the 5h/7d staleness anchor in admin-routes — it may only
      // carry a 5h reset when the 5h window actually reported figures, never a
      // 7d/monthly reset and never a bare 5h reset with no figures.
      if (w5h.reset && has5h) result.resetTime = w5h.reset;

      // Weekly (7d) window. Only fall back to legacy top-level usage when the
      // payload does not report a monthly plan window: legacy 5h+30d plans also
      // carry a top-level usage object that is NOT a 7-day allowance (treating
      // it as 7d fabricates a weekly cap the plan does not have).
      const detail7d = kimiDetailForDuration(limits, KIMI_WEEK_MS);
      if (detail7d !== undefined || weeklyUsage !== undefined) {
        const w7d = resolveKimiWindow(detail7d, weeklyUsage);
        if (w7d.limit !== undefined) result.totalBalance = w7d.limit;
        if (w7d.used !== undefined) result.usedBalance = w7d.used;
        if (w7d.reset) result.resetTime7d = w7d.reset;
      } else if (!monthlyReported) {
        const usage = payload.usage;
        if (usage && typeof usage === "object") {
          const limit = parseOptionalNumber(usage.limit);
          const remaining = parseOptionalNumber(usage.remaining);
          const used = parseOptionalNumber(usage.used);
          const reset = tryParseDate(usage.resetTime);

          if (limit !== undefined) {
            result.totalBalance = limit;
            if (used !== undefined) {
              result.usedBalance = used;
            } else if (remaining !== undefined) {
              result.usedBalance = Math.max(0, limit - remaining);
              result.remainingBalance = remaining;
            }
          }
          if (reset) result.resetTime7d = reset;
        }
      }

      // Monthly (30d) window: prefer overall monthly total over the code-only
      // sub-window. Keep its reset in resetTimeMonthly (never resetTime, which
      // feeds the 5h/7d staleness checks).
      const w30d = resolveKimiWindow(monthlyDetail, monthlyUsage);
      if (w30d.limit !== undefined) result.limitMonthly = w30d.limit;
      if (w30d.used !== undefined) result.usedMonthlyBalance = w30d.used;
      if (w30d.reset && (result.limitMonthly !== undefined || result.usedMonthlyBalance !== undefined)) {
        result.resetTimeMonthly = w30d.reset;
      }

      const planWindows: Array<"5h" | "7d" | "30d"> = [];
      if (result.limitDaily !== undefined || result.usedDailyBalance !== undefined) planWindows.push("5h");
      if (result.totalBalance !== undefined || result.usedBalance !== undefined) planWindows.push("7d");
      if (result.limitMonthly !== undefined || result.usedMonthlyBalance !== undefined) planWindows.push("30d");
      if (planWindows.length > 0) result.planWindows = planWindows;

      return this.hasQuotaData(result) ? result : null;
    } catch {
      return null;
    }
  }
}

class MiniMaxCodingPlanQuotaAdapter extends BaseQuotaAdapter {
  async queryQuota(
    provider: LLMProvider,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<ProviderQuotaResult | null> {
    const authToken = provider.quotaToken || provider.apiKey;
    if (!authToken) return null;

    const hostname = getHostname(provider.baseUrl) || "api.minimaxi.com";
    const apiDomain = hostname.endsWith(".minimax.io") || hostname === "minimax.io"
      ? "api.minimax.io"
      : "api.minimaxi.com";

    try {
      const endpoints = [
        `https://${apiDomain}/v1/token_plan/remains`,
        `https://${apiDomain}/v1/api/openplatform/coding_plan/remains`,
      ];

      let payload: any | null = null;
      for (const endpoint of endpoints) {
        payload = await this.fetchJson(endpoint, provider, timeoutMs, proxyUrl, authToken.trim());
        if (payload) break;
      }
      if (!payload) return null;
      
      // Check business level error
      if (payload?.base_resp) {
        const statusCode = payload.base_resp.status_code;
        if (statusCode !== undefined && statusCode !== 0) {
          return null;
        }
      }

      const modelRemains = Array.isArray(payload?.model_remains) ? payload.model_remains : [];
      if (modelRemains.length === 0) return null;

      const item = modelRemains[0];
      const result: ProviderQuotaResult = {};

      // 5-hour window limit
      const intervalTotal = parseOptionalNumber(item.current_interval_total_count);
      const intervalRemaining = parseOptionalNumber(item.current_interval_usage_count);
      const intervalRemainingPercent = parseOptionalNumber(item.current_interval_remaining_percent);
      const endTime = parseOptionalNumber(item.end_time); // Unix milliseconds

      if (intervalTotal !== undefined && intervalRemaining !== undefined && intervalTotal > 0) {
        result.usedDailyBalance = Math.max(0, intervalTotal - intervalRemaining);
        result.limitDaily = intervalTotal;
      } else if (intervalRemainingPercent !== undefined) {
        result.limitDaily = 100;
        result.usedDailyBalance = Math.max(0, 100 - intervalRemainingPercent);
      }
      if (endTime) {
        result.resetTime = new Date(endTime).toISOString();
      }

      // Weekly limit
      const weeklyTotal = parseOptionalNumber(item.current_weekly_total_count);
      const weeklyRemaining = parseOptionalNumber(item.current_weekly_usage_count);
      const weeklyRemainingPercent = parseOptionalNumber(item.current_weekly_remaining_percent);
      const weeklyEndTime = parseOptionalNumber(item.weekly_end_time); // Unix milliseconds

      if (weeklyTotal !== undefined && weeklyRemaining !== undefined && weeklyTotal > 0) {
        result.usedBalance = Math.max(0, weeklyTotal - weeklyRemaining);
        result.remainingBalance = weeklyRemaining;
        result.totalBalance = weeklyTotal;
      } else if (weeklyRemainingPercent !== undefined) {
        result.totalBalance = 100;
        result.usedBalance = Math.max(0, 100 - weeklyRemainingPercent);
        result.remainingBalance = weeklyRemainingPercent;
      }
      if (weeklyEndTime && !result.resetTime) {
        result.resetTime = new Date(weeklyEndTime).toISOString();
      }

      return this.hasQuotaData(result) ? result : null;
    } catch {
      return null;
    }
  }
}

/**
 * Volcengine OpenAPI V4-variant request signing. This is NOT standard AWS
 * SigV4: the algorithm tag is "HMAC-SHA256" (no AWS4 prefix), the credential
 * scope terminates with "request" (not "aws4_request"), kDate is
 * HMAC(secretKey, YYYYMMDD) with no prefix on the secret, and SignedHeaders
 * uses the fixed order host;x-date;x-content-sha256;content-type (the order
 * only needs to be self-consistent between CanonicalHeaders and SignedHeaders).
 * Returns the headers the caller must attach to the request.
 */
export function volcengineSigV4Sign(options: {
  accessKey: string;
  secretKey: string;
  method: string;
  url: URL;
  body: string;
  region: string;
  service: string;
  /** UTC timestamp in YYYYMMDDTHHMMSSZ format (the X-Date header value) */
  xDate: string;
}): Record<string, string> {
  const { accessKey, secretKey, method, url, body, region, service, xDate } = options;
  const shortDate = xDate.slice(0, 8);
  const contentType = "application/json";
  const payloadHash = sha256Hex(body);
  const signedHeaders = "host;x-date;x-content-sha256;content-type";

  // Canonical headers follow the fixed SignedHeaders order, each line
  // terminated by \n (so a blank line separates the block from SignedHeaders).
  const canonicalHeaders =
    `host:${url.host}\n` +
    `x-date:${xDate}\n` +
    `x-content-sha256:${payloadHash}\n` +
    `content-type:${contentType}\n`;

  // Canonical query: parameter names in lexicographic order, RFC3986 encoding.
  const canonicalQuery = [...url.searchParams.entries()]
    .sort(([keyA, valueA], [keyB, valueB]) =>
      keyA < keyB ? -1 : keyA > keyB ? 1 : valueA < valueB ? -1 : valueA > valueB ? 1 : 0
    )
    .map(([key, value]) => `${rfc3986Encode(key)}=${rfc3986Encode(value)}`)
    .join("&");

  const canonicalRequest = [
    method.toUpperCase(),
    url.pathname,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${shortDate}/${region}/${service}/request`;
  const stringToSign = [
    "HMAC-SHA256",
    xDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  // Key derivation chain: date -> region -> service -> "request".
  const kDate = hmacSha256(secretKey, shortDate);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "request");
  const signature = hmacSha256(kSigning, stringToSign).toString("hex");

  return {
    "Content-Type": contentType,
    "X-Date": xDate,
    "X-Content-Sha256": payloadHash,
    Authorization: `HMAC-SHA256 Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hmacSha256(key: string | Buffer, value: string): Buffer {
  return createHmac("sha256", key).update(value, "utf8").digest();
}

/** RFC3986 percent-encoding: encodeURIComponent plus the !'()* escapes it skips. */
function rfc3986Encode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * Parse the GetCodingPlanUsage response into a ProviderQuotaResult.
 *
 * Confirmed response shape (ark-cli / cc-switch / CodexBar agree):
 *   Result: { Status?: string, HasReward?: boolean, QuotaUsage?: [
 *     { Level: "session"|"weekly"|"monthly", Percent: number (used %),
 *       Cap?: number (effective ceiling %), RewardTotalPercent?: number,
 *       ResetTimestamp: epoch seconds (-1/0 = no active window) } ] }
 *
 * Only percentages are available (no absolute counts), so each window maps to
 * limit=Cap / used=Percent with no currency, which admin-routes classifies as
 * a rateLimit quota. session fills the 5h slot, weekly the 7d slot, and
 * monthly the 30d slot. A reclaimed/unsubscribed
 * plan returns Status without QuotaUsage — that is "no data", not an error.
 *
 * Cap is the ceiling the plan actually enforces. A reward campaign raises it
 * above the nominal 100 (observed live: Cap 130 with RewardTotalPercent 30 on
 * session/weekly, Cap 115 on monthly), and Percent keeps counting past 100
 * while requests still succeed. Hard-coding limit=100 therefore declared the
 * window exhausted at 100% and force-opened the breaker for the rest of the
 * window, so the campaign allowance was unusable. Honouring Cap keeps the
 * exhaustion probe, the displayed ceiling and the remaining amount consistent
 * with what upstream enforces, and a campaign ending simply lowers Cap again.
 * A missing/invalid Cap falls back to the nominal 100, and an implausibly
 * large Cap is bounded so exhaustion stays detectable.
 *
 * Evidence for Cap being the enforced ceiling: GetCodingPlanUsage observed
 * 2026-12-09 (campaign active) reported Percent 104.268281 alongside Cap 130
 * and RewardTotalPercent 30 while requests still succeeded, and Cap equalled
 * 100 + RewardTotalPercent on all three windows. If a future deployment shows
 * Volcengine 429s despite Cap > Percent, re-check this assumption.
 */
/** Upper bound accepted for a campaign-raised ceiling percentage. */
export const VOLCENGINE_MAX_CAP_PERCENT = 1000;

function parseVolcengineCodingPlanUsage(payload: any): ProviderQuotaResult | null {
  if (!payload || typeof payload !== "object") return null;

  // Business/auth errors are often HTTP 200 with an error envelope — reject
  // them before mining the payload for quota.
  if (payload.ResponseMetadata?.Error) return null;

  const quotaUsage = payload.Result?.QuotaUsage;
  if (!Array.isArray(quotaUsage)) return null;

  const result: ProviderQuotaResult = {};
  for (const window of quotaUsage) {
    const level = window?.Level;
    if (level !== "session" && level !== "weekly" && level !== "monthly") continue;

    const percent = parseOptionalNumber(window?.Percent);
    if (percent === undefined) continue;

    const resetSeconds = parseOptionalNumber(window?.ResetTimestamp);
    // -1/0 means the window has no active limit — skip it entirely rather
    // than displaying a zero usage.
    if (resetSeconds !== undefined && resetSeconds <= 0) continue;

    // The enforced ceiling, which a reward campaign can raise above 100.
    // Only a finite cap above the nominal 100 is honoured: a smaller or
    // nonsensical value must never shrink the allowance below the nominal
    // plan, and a missing cap keeps the historical limit=100 behaviour.
    // The upper bound guards the opposite direction: a garbage huge cap would
    // make used >= limit unreachable and suppress genuine exhaustion for the
    // rest of the window. Campaigns observed so far are small percentages
    // (130, 115), so 1000 leaves ample headroom without disabling the probe.
    const reportedCap = parseOptionalNumber(window?.Cap);
    const cap = reportedCap !== undefined && reportedCap > 100
      ? Math.min(reportedCap, VOLCENGINE_MAX_CAP_PERCENT)
      : 100;

    let resetIso: string | undefined;
    if (resetSeconds !== undefined) {
      const resetDate = new Date(resetSeconds * 1000);
      resetIso = isNaN(resetDate.getTime()) ? undefined : resetDate.toISOString();
    }

    if (level === "session") {
      result.limitDaily = cap;
      result.usedDailyBalance = percent;
      if (resetIso) result.resetTime = resetIso;
    } else if (level === "monthly") {
      result.limitMonthly = cap;
      result.usedMonthlyBalance = percent;
      if (resetIso) result.resetTimeMonthly = resetIso;
    } else {
      result.totalBalance = cap;
      result.usedBalance = percent;
      if (resetIso) result.resetTime7d = resetIso;
    }
  }

  // limit/reset fields are only ever set alongside a used value, so the used
  // slots fully decide whether any window was mapped.
  return result.usedDailyBalance !== undefined ||
    result.usedBalance !== undefined ||
    result.usedMonthlyBalance !== undefined
    ? result
    : null;
}

class VolcengineCodingPlanQuotaAdapter extends BaseQuotaAdapter {
  readonly usesVolcengineCredentials = true;

  async queryQuota(
    provider: LLMProvider,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<ProviderQuotaResult | null> {
    // Control-plane OpenAPI auth: account AK/SK only. The inference apiKey
    // (data plane) is rejected by the gateway and must not be sent here.
    const accessKey = provider.quotaAccessKey?.trim();
    const secretKey = provider.quotaSecretKey?.trim();
    if (!accessKey || !secretKey) return null;

    const body = "{}";
    const url = new URL(
      "https://open.volcengineapi.com/?Action=GetCodingPlanUsage&Version=2024-01-01"
    );
    // X-Date: UTC YYYYMMDDTHHMMSSZ (strip dashes, colons and milliseconds).
    const xDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
    const signedHeaders = volcengineSigV4Sign({
      accessKey,
      secretKey,
      method: "POST",
      url,
      body,
      region: "cn-beijing",
      service: "ark",
      xDate,
    });

    const fetchOptions: RequestInit & { dispatcher?: unknown } = {
      method: "POST",
      headers: {
        Accept: "application/json",
        // See BaseQuotaAdapter: identity avoids undici ProxyAgent gzip that
        // would otherwise surface as a parse failure and a null quota result.
        "Accept-Encoding": "identity",
        ...signedHeaders,
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    };

    try {
      if (proxyUrl) {
        fetchOptions.dispatcher = getProxyDispatcher(proxyUrl);
      }
      const response = await fetch(url.toString(), fetchOptions);
      if (!response.ok) return null;
      const payload = await response.json();
      return parseVolcengineCodingPlanUsage(payload);
    } catch {
      // Never log credentials — degrade to "no quota data" silently.
      return null;
    }
  }
}


// ============================== LiteLLM relays ==============================

// LiteLLM proxy relays expose the signed-in user's budget through
// GET /user/info (UserInfoResponse): the "user_info" row carries spend,
// max_budget, budget_duration and budget_reset_at. spend is the CURRENT
// budget window when budget_duration is set (LiteLLM resets the counter per
// window) and lifetime spend otherwise — either way max_budget/spend is the
// pair the relay enforces, so both are projected onto the shared balance
// window (limit/used) with the USD denomination LiteLLM computes spend in.
export function parseLitellmUserBudgetUsage(payload: any): ProviderQuotaResult | null {
  const row =
    payload && typeof payload.user_info === "object" && payload.user_info !== null
      ? payload.user_info
      : payload;
  if (!row || typeof row !== "object") return null;
  const number = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const maxBudget = number(row.max_budget) ?? number(row.maxBudget);
  if (maxBudget === undefined || maxBudget <= 0) return null;
  const result: ProviderQuotaResult = {
    totalBalance: maxBudget,
    currency: "USD",
  };
  const spend = number(row.spend);
  if (spend !== undefined && spend >= 0) result.usedBalance = spend;
  const resetAt = [row.budget_reset_at, row.budgetResetAt].find(
    (value): value is string =>
      typeof value === "string" && Number.isFinite(Date.parse(value))
  );
  if (resetAt) result.resetTime7d = resetAt;
  return result;
}

class LitellmUserBudgetQuotaAdapter extends BaseQuotaAdapter {
  async queryQuota(
    provider: LLMProvider,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<ProviderQuotaResult | null> {
    const record = provider as unknown as Record<string, unknown>;
    const token = [record.quotaLitellmToken, record.quota_litellm_token].find(
      (value): value is string => typeof value === "string" && value.trim().length > 0
    );
    if (!token) return null;
    // Trim defensively: a padded PAT (routine paste artifact) would otherwise
    // reach the Authorization header verbatim and fail relay auth silently.
    const credential = token.trim();
    // The budget API lives on the relay origin itself, not on the inference
    // path: strip any /v1/... suffix from the configured baseUrl.
    let origin: string;
    try {
      origin = new URL(provider.baseUrl).origin;
    } catch {
      return null;
    }
    const payload = await this.fetchJson(
      origin + "/user/info",
      provider,
      timeoutMs,
      proxyUrl,
      credential
    );
    if (!payload) return null;
    const result = parseLitellmUserBudgetUsage(payload);
    return result && this.hasQuotaData(result) ? result : null;
  }
}

// LiteLLM /key/info reports the budget of the key that authenticated the
// request (response `{ "key": ..., "info": { spend, max_budget,
// budget_duration, budget_reset_at, ... } }`). max_budget is the enforced
// per-key cap; spend counts inside the current budget_duration window when
// one is set. The result is exposed as the precise `keyBudget` source and
// mirrored into the shared windows: monthly-family durations (30d/1mo/
// monthly) land in the limitMonthly/usedMonthlyBalance/resetTimeMonthly
// fields, and every duration also fills the general balance window so
// existing projections (and the probe's budget-exhausted check) keep working.
// No currency is presumed: only an explicitly configured quotaCurrency (e.g.
// CNY) is reported, and the UI decides how to label anything else.
const LITELLM_MONTHLY_DURATIONS = new Set(["30d", "1mo", "month", "monthly"]);

function isMonthlyBudgetDuration(duration: string | undefined): boolean {
  if (!duration) return false;
  return LITELLM_MONTHLY_DURATIONS.has(duration.trim().toLowerCase());
}

export function parseLitellmKeyBudgetUsage(
  payload: any,
  currency?: string
): ProviderQuotaResult | null {
  const info =
    payload && typeof payload === "object"
      ? payload.info && typeof payload.info === "object"
        ? payload.info
        : payload
      : null;
  if (!info) return null;
  // A missing/null/zero max_budget means no cap (unlimited or unconfigured)
  // — projecting it would fabricate a budget window, so there is no data.
  const maxBudget = parseOptionalNumber(info.max_budget);
  if (maxBudget === undefined || maxBudget <= 0) return null;

  const spend = parseOptionalNumber(info.spend);
  const used = spend !== undefined && spend >= 0 ? spend : undefined;
  const duration =
    typeof info.budget_duration === "string" && info.budget_duration.trim()
      ? info.budget_duration.trim()
      : undefined;
  // LiteLLM serializes unset fields as JSON null, but some responses use the
  // string "None" — treat those as absent rather than a real duration.
  const normalizedDuration =
    duration && ["none", "null"].includes(duration.toLowerCase())
      ? undefined
      : duration;
  const resetAt = [info.budget_reset_at, info.budgetResetAt].find(
    (value): value is string =>
      typeof value === "string" && Number.isFinite(Date.parse(value))
  );
  const explicitCurrency =
    typeof currency === "string" && currency.trim() ? currency.trim() : undefined;

  const result: ProviderQuotaResult = {
    keyBudget: {
      limit: maxBudget,
      ...(used !== undefined ? { used } : {}),
      ...(normalizedDuration !== undefined ? { duration: normalizedDuration } : {}),
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(explicitCurrency !== undefined ? { currency: explicitCurrency } : {}),
    },
  };

  // Compatible general-balance projection (the enforced cap and the spend
  // inside it), matching the user-budget projection above.
  result.totalBalance = maxBudget;
  if (used !== undefined) result.usedBalance = used;
  if (explicitCurrency !== undefined) result.currency = explicitCurrency;

  if (isMonthlyBudgetDuration(normalizedDuration)) {
    // Monthly-family budget: 30d-compatible slots carry the window, and its
    // reset time stays there — a monthly reset must not be relabeled as the
    // 7d/general reset.
    result.limitMonthly = maxBudget;
    if (used !== undefined) result.usedMonthlyBalance = used;
    if (resetAt !== undefined) result.resetTimeMonthly = resetAt;
  } else if (resetAt !== undefined) {
    result.resetTime7d = resetAt;
  }

  return result;
}

class LitellmKeyBudgetQuotaAdapter extends BaseQuotaAdapter {
  async queryQuota(
    provider: LLMProvider,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<ProviderQuotaResult | null> {
    // The key-info path authenticates with the provider's actual inference
    // key, so the budget reported is always the key that routes traffic. A
    // dedicated quota token must never be substituted here: it would report
    // a different key's budget.
    const apiKey = provider.apiKey?.trim();
    if (!apiKey) return null;
    let origin: string;
    try {
      origin = new URL(provider.baseUrl).origin;
    } catch {
      return null;
    }
    const record = provider as unknown as Record<string, unknown>;
    const currency = [record.quotaCurrency, record.quota_currency].find(
      (value): value is string =>
        typeof value === "string" && value.trim().length > 0
    );
    const payload = await this.fetchKeyInfo(
      origin,
      apiKey,
      timeoutMs,
      proxyUrl
    );
    if (!payload) return null;
    const result = parseLitellmKeyBudgetUsage(payload, currency);
    return result && this.hasQuotaData(result) ? result : null;
  }

  /** GET {origin}/key/info with the inference key as the bearer. No `key`
   *  query parameter is attached (it would look up another key's record),
   *  and a redirect that leaves the relay origin is rejected so the bearer
   *  key cannot leak to a cross-origin host. */
  private async fetchKeyInfo(
    origin: string,
    apiKey: string,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<any | null> {
    const fetchOptions: RequestInit & { dispatcher?: unknown } = {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "application/json",
        // See BaseQuotaAdapter: identity avoids undici ProxyAgent gzip that
        // would otherwise surface as a parse failure and a null quota result.
        "Accept-Encoding": "identity",
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    };

    try {
      if (proxyUrl) {
        fetchOptions.dispatcher = getProxyDispatcher(proxyUrl);
      }
      let url = new URL("/key/info", origin);
      for (let hop = 0; hop <= 5; hop++) {
        const response = await fetch(url.href, fetchOptions);
        if (response.ok) return await response.json();
        await response.body?.cancel();
        if (![301, 302, 303, 307, 308].includes(response.status)) return null;
        const location = response.headers.get("location");
        if (!location) return null;
        url = new URL(location, url);
        if (url.origin !== origin || url.username || url.password) return null;
      }
      return null;
    } catch {
      // Never log credentials — degrade to "no quota data" silently.
      return null;
    }
  }
}

// ============================== one-api / new-api relays ==============================

// one-api / new-api style relays implement the legacy OpenAI billing
// endpoints with the relay's own sk- token:
//   GET /v1/dashboard/billing/subscription -> hard_limit_usd (total quota)
//                                           + access_until (epoch seconds)
//   GET /v1/dashboard/billing/usage?start_date&end_date -> total_usage in
//                                           0.01 USD (cumulative)
// Both paths are served with and without the /v1 prefix, so origin-rooted
// paths work regardless of the configured inference path. The *_usd fields
// are re-denominated by some operators, but USD is the documented format,
// so the window is projected as USD.
export function parseOneApiBillingUsage(subscription: any, usage: any): ProviderQuotaResult | null {
  const number = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const hardLimit = number(subscription?.hard_limit_usd);
  const totalUsage = number(usage?.total_usage);
  // A REAL cap is required. Relays serve user-quota fallbacks as
  // astronomically large caps when the token is unlimited (nothing meaningful
  // to cap-display), and a spend-only sample would project USD into the
  // token-counted used7d slot downstream — so both cases yield no window.
  if (hardLimit === undefined || hardLimit <= 0 || hardLimit >= 10000000) return null;
  const result: ProviderQuotaResult = {
    totalBalance: hardLimit,
    currency: "USD",
  };
  if (totalUsage !== undefined && totalUsage >= 0) result.usedBalance = totalUsage / 100;
  const accessUntil = number(subscription?.access_until);
  if (accessUntil !== undefined && accessUntil > 0) {
    const reset = new Date(accessUntil * 1000).toISOString();
    if (Number.isFinite(Date.parse(reset))) result.resetTime7d = reset;
  }
  return result;
}

class OpenAiBillingQuotaAdapter extends BaseQuotaAdapter {
  async queryQuota(
    provider: LLMProvider,
    timeoutMs: number,
    proxyUrl?: string
  ): Promise<ProviderQuotaResult | null> {
    let origin: string;
    try {
      origin = new URL(provider.baseUrl).origin;
    } catch {
      return null;
    }
    // The usage endpoint accepts a range but relays return the cumulative
    // total regardless, so a wide fixed range keeps the request well-formed.
    const subscription = await this.fetchJson(
      origin + "/v1/dashboard/billing/subscription",
      provider,
      timeoutMs,
      proxyUrl
    );
    const usage = await this.fetchJson(
      origin + "/v1/dashboard/billing/usage?start_date=2000-01-01&end_date=2037-12-31",
      provider,
      timeoutMs,
      proxyUrl
    );
    // Require BOTH halves: a cap-only sample (usage request failed) would
    // drop the spend, clear the probe's quota-exhausted flag and reopen
    // routing to an exhausted relay. Returning null keeps the last complete
    // sample in the quota store instead.
    if (!subscription || !usage) return null;
    const result = parseOneApiBillingUsage(subscription, usage);
    // A 200 with a non-billing body (no numeric total_usage) must not yield a
    // cap-only sample: it would display a full balance and clear the probe's
    // exhausted flag from incomplete data.
    return result && result.usedBalance !== undefined ? result : null;
  }
}
const deepSeekQuotaAdapter = new DeepSeekQuotaAdapter();
const openRouterQuotaAdapter = new OpenRouterQuotaAdapter();
const siliconFlowQuotaAdapter = new SiliconFlowQuotaAdapter();
const zhipuQuotaAdapter = new ZhipuQuotaAdapter();
const aliyunCodingPlanQuotaAdapter = new AliyunCodingPlanQuotaAdapter();
const aliyunTokenPlanQuotaAdapter = new AliyunTokenPlanQuotaAdapter();
const xfyunCodingPlanQuotaAdapter = new XfyunCodingPlanQuotaAdapter();
const kimiCodingPlanQuotaAdapter = new KimiCodingPlanQuotaAdapter();
const miniMaxCodingPlanQuotaAdapter = new MiniMaxCodingPlanQuotaAdapter();
const volcengineCodingPlanQuotaAdapter = new VolcengineCodingPlanQuotaAdapter();
const litellmUserBudgetQuotaAdapter = new LitellmUserBudgetQuotaAdapter();
const litellmKeyBudgetQuotaAdapter = new LitellmKeyBudgetQuotaAdapter();
const openAiBillingQuotaAdapter = new OpenAiBillingQuotaAdapter();

export function getQuotaAdapter(baseUrl: string, provider?: LLMProvider): QuotaAdapter | null {
  // Field-based detection first: private relays (LiteLLM, one-api/new-api)
  // have no fixed public hostname, so operators select the quota backend per
  // provider via quota_framework (values: litellm | newapi | oneapi; unknown
  // values fall through to hostname matching unchanged) or, for LiteLLM, via
  // its quota_litellm_token / quotaLitellmToken config field. An explicit
  // quota_framework=litellm opts into the key-info budget path (inference
  // apiKey on /key/info) and takes precedence over quota_litellm_token's
  // legacy /user/info user-budget path.
  const record = provider as unknown as Record<string, unknown> | undefined;
  const framework =
    typeof record?.quotaFramework === "string" ? record.quotaFramework.trim().toLowerCase() : "";
  if (framework === "litellm") return litellmKeyBudgetQuotaAdapter;
  if (
    framework === "newapi" ||
    framework === "new-api" ||
    framework === "oneapi" ||
    framework === "one-api"
  )
    return openAiBillingQuotaAdapter;
  const litellmToken = record
    ? [record.quotaLitellmToken, record.quota_litellm_token].find(
        (value): value is string => typeof value === "string" && value.trim().length > 0
      )
    : undefined;
  if (litellmToken) return litellmUserBudgetQuotaAdapter;

  const hostname = getHostname(baseUrl);
  if (!hostname) return null;

  if (
    hostname === "kimi.com" ||
    hostname.endsWith(".kimi.com") ||
    hostname === "moonshot.cn" ||
    hostname.endsWith(".moonshot.cn")
  ) {
    return kimiCodingPlanQuotaAdapter;
  }

  if (
    hostname === "minimaxi.com" ||
    hostname.endsWith(".minimaxi.com") ||
    hostname === "minimax.io" ||
    hostname.endsWith(".minimax.io")
  ) {
    return miniMaxCodingPlanQuotaAdapter;
  }

  if (hostname === "deepseek.com" || hostname.endsWith(".deepseek.com")) {
    return deepSeekQuotaAdapter;
  }

  if (hostname === "openrouter.ai" || hostname.endsWith(".openrouter.ai")) {
    return openRouterQuotaAdapter;
  }

  if (
    hostname === "siliconflow.com" ||
    hostname.endsWith(".siliconflow.com") ||
    hostname === "siliconflow.cn" ||
    hostname.endsWith(".siliconflow.cn")
  ) {
    return siliconFlowQuotaAdapter;
  }

  if (
    hostname === "bigmodel.cn" ||
    hostname.endsWith(".bigmodel.cn")
  ) {
    return zhipuQuotaAdapter;
  }

  // Aliyun Coding Plan quota adapter — queries the Bailian console
  // (queryCodingPlanInstanceInfoV2) with a console cookie. Matches the
  // DashScope inference host (dashscope.aliyuncs.com).
  if (
    hostname === "dashscope.aliyuncs.com" ||
    hostname.endsWith(".dashscope.aliyuncs.com")
  ) {
    return aliyunCodingPlanQuotaAdapter;
  }

  // Aliyun Token Plan quota adapter — dedicated adapter for the
  // maas.aliyuncs.com token-plan gateway (e.g.
  // token-plan.cn-beijing.maas.aliyuncs.com). Queries the
  // cs-data.qianwenai.com tokenplan usage endpoint with a console cookie,
  // separate from the DashScope coding-plan adapter.
  if (
    hostname === "maas.aliyuncs.com" ||
    hostname.endsWith(".maas.aliyuncs.com")
  ) {
    return aliyunTokenPlanQuotaAdapter;
  }

  // iFlytek Coding Plan quota adapter - model API hosts use xf-yun.com,
  // while the quota endpoint lives under maas.xfyun.cn.
  if (
    hostname === "xf-yun.com" ||
    hostname.endsWith(".xf-yun.com") ||
    hostname === "xfyun.cn" ||
    hostname.endsWith(".xfyun.cn") ||
    hostname === "xfyun.com" ||
    hostname.endsWith(".xfyun.com")
  ) {
    return xfyunCodingPlanQuotaAdapter;
  }

  // Volcengine Ark Coding Plan (personal subscription) quota adapter — the
  // /api/coding/ data-plane path ONLY. Pay-as-you-go /api/v3 and Agent Plan
  // /api/plan use different quota APIs and must not match here.
  if (
    hostname === "ark.cn-beijing.volces.com" &&
    getUrlPath(baseUrl)?.includes("/api/coding/")
  ) {
    return volcengineCodingPlanQuotaAdapter;
  }

  return null;
}

function getSiliconFlowEndpoint(baseUrl: string): string {
  const hostname = getHostname(baseUrl);
  const isCnEndpoint = hostname?.endsWith(".siliconflow.cn") || hostname === "siliconflow.cn";
  return isCnEndpoint
    ? "https://api.siliconflow.cn/v1/user/info"
    : "https://api.siliconflow.com/v1/user/info";
}

function findXfyunCodingPlan(payload: any, providerApiKey?: string): any | null {
  const plans = collectXfyunCodingPlans(payload);
  if (plans.length === 0) return null;

  const providerKeyParts = String(providerApiKey || "")
    .split(":")
    .map((part) => part.trim())
    .filter(Boolean);

  const matched = plans.find((plan) => {
    const credential = plan?.codingPlanAppCredentialDTO || plan?.appCredential || plan;
    const planApiKey = String(credential?.apiKey || credential?.api_key || "").trim();
    return planApiKey && providerKeyParts.some((part) => part.includes(planApiKey) || planApiKey.includes(part));
  });

  return matched || plans[0];
}

function collectXfyunCodingPlans(value: any): any[] {
  if (!value || typeof value !== "object") return [];

  if (!Array.isArray(value) && value.codingPlanUsageDTO) {
    return [value];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) => collectXfyunCodingPlans(item));
  }

  return Object.values(value).flatMap((item) => collectXfyunCodingPlans(item));
}

function extractCookieValue(cookie: string, name: string): string | undefined {
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return match ? decodeURIComponent(match[1]) : undefined;
}

function getHostname(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Host predicate for Kimi Coding Plan quota sources. Exported so the probe
 *  call sites can tag stored samples with a coarse quotaKind and the
 *  quota-store restore guard can identify pre-upgrade entries whose stored 7d
 *  figures were fabricated from the legacy top-level usage object. */
export function isKimiQuotaHost(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  const hostname = getHostname(baseUrl);
  return (
    hostname === "kimi.com" ||
    (hostname !== null && hostname.endsWith(".kimi.com")) ||
    hostname === "moonshot.cn" ||
    (hostname !== null && hostname.endsWith(".moonshot.cn"))
  );
}

export interface QuotaWindowExhaustion {
  /** Human-readable reason, e.g. "5h limit reached (100/100)". */
  reason: string;
  window: "5h" | "7d" | "30d";
}

/**
 * Single source of truth for "is this quota sample exhausted?" used by the
 * router guard and the active probe. A window only counts as exhausted when
 * BOTH limit and used are present and its reset has not already passed —
 * a stale sample whose reset lies in the past must never block routing or
 * open the breaker (the next successful probe repopulates it).
 */
export function getQuotaWindowExhaustion(
  result: ProviderQuotaResult | undefined | null,
  nowMs: number = Date.now()
): QuotaWindowExhaustion | null {
  if (!result || typeof result !== "object") return null;
  const expired = (iso: string | undefined): boolean =>
    typeof iso === "string" && Number.isFinite(Date.parse(iso)) &&
    Date.parse(iso) <= nowMs;

  if (
    typeof result.limitDaily === "number" && result.limitDaily > 0 &&
    typeof result.usedDailyBalance === "number" &&
    result.usedDailyBalance >= result.limitDaily &&
    !expired(result.resetTime)
  ) {
    return {
      window: "5h",
      reason: "5h limit reached (" + result.usedDailyBalance + "/" + result.limitDaily + ")",
    };
  }

  if (
    typeof result.totalBalance === "number" && result.totalBalance > 0 &&
    typeof result.usedBalance === "number" &&
    result.usedBalance >= result.totalBalance &&
    !expired(result.resetTime7d)
  ) {
    return {
      window: "7d",
      reason: "7d balance depleted (" + result.usedBalance + "/" + result.totalBalance + ")",
    };
  }

  // The monthly slot is a NEW exhaustion surface, so it is honoured ONLY when
  // the probe explicitly declared a 30d plan window (planWindows includes
  // "30d", e.g. Kimi legacy plans). Adapters that merely mirror a budget into
  // the monthly fields (Aliyun token-plan percentages, LiteLLM key budgets)
  // keep their pre-existing routing semantics — this change must not silently
  // add a breaker gate they never opted into.
  if (
    Array.isArray(result.planWindows) && result.planWindows.includes("30d") &&
    typeof result.limitMonthly === "number" && result.limitMonthly > 0 &&
    typeof result.usedMonthlyBalance === "number" &&
    result.usedMonthlyBalance >= result.limitMonthly &&
    !expired(result.resetTimeMonthly)
  ) {
    return {
      window: "30d",
      reason: "monthly cap reached (" + result.usedMonthlyBalance + "/" + result.limitMonthly + ")",
    };
  }

  return null;
}

function getUrlPath(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).pathname;
  } catch {
    return null;
  }
}

function parseOptionalNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }

  if (typeof value !== "string") return undefined;

  const normalized = value.trim().replace(/,/g, "");
  if (!normalized) return undefined;

  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : undefined;
}
