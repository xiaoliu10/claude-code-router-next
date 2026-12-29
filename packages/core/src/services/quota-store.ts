import type { ProviderQuotaResult } from "./quota-adapters";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { HOME_DIR } from "@wengine-ai/claude-code-router-shared";

export interface StoredQuotaResult extends ProviderQuotaResult {
  provider: string;
  capturedAt: number;
  /** Coarse quota-adapter identity recorded at probe time. Deliberately NOT
   *  the base URL — provider endpoints can embed credentials or tenant paths,
   *  and nothing downstream needs more than the adapter kind. */
  quotaKind?: "kimi";
}

const RUNTIME_DIR = join(HOME_DIR, "runtime");
const PERSIST_FILE = join(RUNTIME_DIR, "quota-store.json");

const quotaStore = new Map<string, StoredQuotaResult>();
let persistenceInitialized = false;
let saveTimer: ReturnType<typeof setInterval> | null = null;

export function storeQuotaResult(
  providerName: string,
  result: ProviderQuotaResult,
  quotaKind?: "kimi"
): void {
  if (!providerName) return;

  quotaStore.set(providerName, {
    ...result,
    provider: providerName,
    capturedAt: Date.now(),
    ...(quotaKind ? { quotaKind } : {}),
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

/** Maps a provider name to its quota-adapter kind (current-config lookup). */
export type QuotaKindResolver = (providerName: string) => "kimi" | undefined;

/**
 * Pure restore guard for persisted quota entries (unit-testable).
 * resolveKind identifies pre-upgrade entries that were persisted before
 * quotaKind tagging existed — without it they are kept best-effort (never
 * guessed from the provider name).
 */
export function shouldRestorePersistedQuota(
  item: unknown,
  now: number,
  resolveKind?: QuotaKindResolver
): boolean {
  if (!item || typeof item !== "object" || typeof (item as { provider?: unknown }).provider !== "string") {
    return false;
  }
  const entry = item as { provider: string; capturedAt?: number; quotaKind?: string; planWindows?: unknown };
  // Skip entries older than 24 hours — quota data goes stale
  if (entry.capturedAt && now - entry.capturedAt > 24 * 60 * 60 * 1000) return false;
  // Pre-upgrade Kimi cache entries lack planWindows and carry a 7d pair
  // fabricated from the legacy top-level usage object; drop them so the
  // first post-upgrade probe repopulates with window-aware figures instead
  // of briefly showing (or routing on) the fake 7d. Entries written before
  // kind tagging resolve their kind through the current config.
  const kind = entry.quotaKind || resolveKind?.(entry.provider);
  if (kind === "kimi" && !Array.isArray(entry.planWindows)) return false;
  return true;
}

function loadFromDisk(resolveKind?: QuotaKindResolver): void {
  try {
    if (!existsSync(PERSIST_FILE)) return;
    const data = JSON.parse(readFileSync(PERSIST_FILE, "utf-8"));
    if (!Array.isArray(data)) return;
    const now = Date.now();
    for (const item of data) {
      if (shouldRestorePersistedQuota(item, now, resolveKind)) {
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
export function initQuotaStorePersistence(resolveKind?: QuotaKindResolver): void {
  if (persistenceInitialized) return;
  persistenceInitialized = true;
  loadFromDisk(resolveKind);
  saveTimer = setInterval(saveToDisk, 60_000);
  saveTimer.unref?.();
  process.on("exit", saveToDisk);
}
