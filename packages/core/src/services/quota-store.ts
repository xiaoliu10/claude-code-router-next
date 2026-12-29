import type { ProviderQuotaResult } from "./quota-adapters";
import { isKimiQuotaHost } from "./quota-adapters";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { HOME_DIR } from "@wengine-ai/claude-code-router-shared";

export interface StoredQuotaResult extends ProviderQuotaResult {
  provider: string;
  capturedAt: number;
  /** Inference base URL of the probed provider, recorded so the admin quota
   *  projection can classify legacy cache entries by their quota adapter. */
  baseUrl?: string;
}

const RUNTIME_DIR = join(HOME_DIR, "runtime");
const PERSIST_FILE = join(RUNTIME_DIR, "quota-store.json");

const quotaStore = new Map<string, StoredQuotaResult>();
let persistenceInitialized = false;
let saveTimer: ReturnType<typeof setInterval> | null = null;

export function storeQuotaResult(
  providerName: string,
  result: ProviderQuotaResult,
  baseUrl?: string
): void {
  if (!providerName) return;

  quotaStore.set(providerName, {
    ...result,
    provider: providerName,
    capturedAt: Date.now(),
    ...(baseUrl ? { baseUrl } : {}),
  });
}

export function getQuotaResult(
  providerName: string
): StoredQuotaResult | undefined {
  const result = quotaStore.get(providerName);
  return result ? { ...result } : undefined;
}

export function getAllQuotaResults(): StoredQuotaResult[] {
  return Array.from(quotaStore.values()).map((result) => ({ ...result }));
}

/** Test-only: drop every in-memory quota sample so stores stay isolated. */
export function clearQuotaStore(): void {
  quotaStore.clear();
}

// --- Persistence ---

/** Maps a provider name to its current inference base URL (config lookup). */
export type QuotaBaseUrlResolver = (providerName: string) => string | undefined;

/**
 * Pure restore guard for persisted quota entries (unit-testable).
 * resolveBaseUrl identifies pre-upgrade entries that were persisted before
 * baseUrl was recorded — without it they are kept best-effort (never guessed
 * from the provider name).
 */
export function shouldRestorePersistedQuota(
  item: unknown,
  now: number,
  resolveBaseUrl?: QuotaBaseUrlResolver
): boolean {
  if (!item || typeof item !== "object" || typeof (item as { provider?: unknown }).provider !== "string") {
    return false;
  }
  const entry = item as { provider: string; capturedAt?: number; baseUrl?: string; planWindows?: unknown };
  // Skip entries older than 24 hours — quota data goes stale
  if (entry.capturedAt && now - entry.capturedAt > 24 * 60 * 60 * 1000) return false;
  // Pre-upgrade Kimi cache entries lack planWindows and carry a 7d pair
  // fabricated from the legacy top-level usage object; drop them so the
  // first post-upgrade probe repopulates with window-aware figures instead
  // of briefly showing (or routing on) the fake 7d. Entries written before
  // baseUrl recording resolve their host through the current config.
  const baseUrl = entry.baseUrl || resolveBaseUrl?.(entry.provider);
  if (isKimiQuotaHost(baseUrl) && !Array.isArray(entry.planWindows)) return false;
  return true;
}

function loadFromDisk(resolveBaseUrl?: QuotaBaseUrlResolver): void {
  try {
    if (!existsSync(PERSIST_FILE)) return;
    const data = JSON.parse(readFileSync(PERSIST_FILE, "utf-8"));
    if (!Array.isArray(data)) return;
    const now = Date.now();
    for (const item of data) {
      if (shouldRestorePersistedQuota(item, now, resolveBaseUrl)) {
        quotaStore.set(item.provider, item);
      }
    }
  } catch {
    // Corrupted file — start fresh
  }
}

function saveToDisk(): void {
  try {
    if (quotaStore.size === 0) return;
    if (!existsSync(RUNTIME_DIR)) {
      mkdirSync(RUNTIME_DIR, { recursive: true });
    }
    writeFileSync(PERSIST_FILE, JSON.stringify(Array.from(quotaStore.values()), null, 2), "utf-8");
  } catch {
    // Best-effort persistence
  }
}

/**
 * Initialize persistence: load from disk and set up periodic save.
 */
export function initQuotaStorePersistence(resolveBaseUrl?: QuotaBaseUrlResolver): void {
  if (persistenceInitialized) return;
  persistenceInitialized = true;
  loadFromDisk(resolveBaseUrl);
  saveTimer = setInterval(saveToDisk, 60_000);
  saveTimer.unref?.();
  process.on("exit", saveToDisk);
}
