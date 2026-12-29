/**
 * CCR admin/management API routes — models, config, clients, projects, presets,
 * logs, usage, health, quota, probe, debug-log, UI static serving.
 *
 * Migrated from the legacy server's server.ts createServer() function.
 * These routes are registered on the Fastify app BEFORE namespaces, so they
 * run at the root level (no prefix).
 */
import { calculateTokenCount } from "../utils/router";
import { TokenizerService } from "../services/tokenizer";
import { getAllRateLimitInfo, initRateLimitPersistence } from "../services/rate-limit";
import { getAllQuotaResults, initQuotaStorePersistence } from "../services/quota-store";
import { isKimiQuotaHost, type ProviderQuotaResult } from "../services/quota-adapters";
import { pollPluginQuota, PLUGIN_QUOTA_INLINE_BUDGET_MS } from "../services/plugin-quota";
import { StepPlanQuotaCache, type StepPlanQuota } from "../services/step-plan-quota";
import { isQuotaWindowExpired } from "../services/rate-limit";
import { getQuotaAdapter } from "../services/quota-adapters";
import { findInvalidProxyUrls } from "../services/proxy";
import { setRuntimeDebugLog, getRuntimeDebugLog } from "../utils/debug-log";
import { getHealthStore } from "../services/provider-health";
import { clearProviderHealth } from "./health-reconcile";
import { reloadProviderRuntime } from "../provider-plugins/host";
import { describeInstalledPlugins } from "../provider-plugins/loader";
import { registerPluginMarketRoutes } from "./plugin-install-routes";
import { createHash } from "node:crypto";
import { interpolateEnvVars, readConfigFile, readConfigFileRaw, readConfigFileSafe, writeConfigFile, backupConfigFile } from "./config";
import { ensureCcrSelfProvider } from "@wengine-ai/claude-code-router-shared";
import { join, isAbsolute, normalize, dirname } from "path";
import { fileURLToPath } from "url";
import fastifyStatic from "@fastify/static";
import { createReadStream, readdirSync, statSync, readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync, rmSync } from "fs";
import { homedir } from "os";
import {
  getPresetDir,
  readManifestFromDir,
  manifestToPresetFile,
  saveManifest,
  isPresetInstalled,
  extractPreset,
  HOME_DIR,
  loadConfigFromManifest,
  downloadPresetToTemp,
  findMarketPresetByName,
  getMarketPresets,
  applyClientSelection,
  disableClient,
  enableClient,
  isClientId,
  listClientStatuses,
  restoreClient,
  type PresetFile,
  type ManifestFile,
  type PresetMetadata,
  listProjectConfigs,
  readProjectConfigById,
  readProjectConfig,
  writeProjectConfig,
  deleteProjectConfig,
  getClaudeProjectId,
  getProjectConfigPath,
  refreshCcrProjectTakeover,
  refreshPiProjectTakeover,
  refreshProjectTakeovers,
  syncGlobalProjectTakeovers,
  getProjectTakeoverClients,
  setProjectTakeover,
  isProjectTakeoverClient,
  type ClientId,
  type ProjectTakeoverClientId,
} from "@wengine-ai/claude-code-router-shared";
import fastifyMultipart from "@fastify/multipart";
import AdmZip from "adm-zip";
import { query as queryUsage, queryPage as queryUsagePage, querySummary as queryUsageSummary, clear as clearUsage } from "./usage-store";
import { listAnthropicCompatibleModels } from "./models";

// A tuple calls `new` on the registry value. Probe its constructor capability
// without executing plugin code or requiring default constructor options.
function isTransformerConstructor(value: unknown): boolean {
  if (typeof value !== "function") return false;
  try {
    Reflect.construct(Object, [], value);
    return true;
  } catch {
    return false;
  }
}

/**
 * The model list a client should see: models whose circuit is open are hidden.
 *
 * Degradation is provider-agnostic on purpose. Any provider — plain API key,
 * OAuth subscription, or plugin — books its failures in the shared health pool,
 * so a single rule hides exhausted quota, revoked credentials and hard upstream
 * outages alike instead of only the subscription providers that happen to have
 * their own cooldown surface. The model still routes if a fallback chain or an
 * explicit request names it; it just stops being offered for new sessions until
 * the background probe closes its circuit again.
 */
function listAvailableModels(config: any) {
  const health = getHealthStore();
  return listAnthropicCompatibleModels(config, (provider, model) => health.isAvailable(provider, model));
}

/**
 * Live-config variant for request handlers. The register-time `config`
 * object is a snapshot: after POST /api/config or /api/config/reload the
 * runtime serves the new providers while /v1/models kept advertising the
 * stale startup list (observed as "all models gone" after a bad save +
 * restore via reload). configService is the same source the request path
 * uses, so the list can never lag the router.
 */
function listAvailableModelsLive(server: any) {
  return listAvailableModels(server.configService.getAll());
}

interface ProviderQuotaUsage {
  provider: string;
  stepPlan?: StepPlanQuota;
  used5h: number;
  used7d: number;
  limit5h?: number;
  limit7d?: number;
  reset5h?: string;
  reset7d?: string;
  /** Display type for the 5h slot: 'rateLimit' (限额) or 'balance' (余额) */
  type5h?: 'rateLimit' | 'balance';
  /** Display type for the 7d slot: 'rateLimit' (限额) or 'balance' (余额) */
  type7d?: 'rateLimit' | 'balance';
  /** Usage/limit for the monthly (30d) slot, when an adapter exposes one. */
  used30d?: number;
  limit30d?: number;
  reset30d?: string;
  type30d?: 'rateLimit' | 'balance';
  /** Currency for balance display (e.g. "CNY", "USD") */
  currency?: string;
  /** Key-scoped budget (e.g. a LiteLLM key's 30-day cap). Kept on its own
   *  field — never folded into the 5h/7d/30d slots — so the UI can present it
   *  as a key budget window instead of a generic balance or local token use. */
  keyBudget?: KeyBudgetUsage;
  /** Upstream-declared windows actually present on this plan; when set, undeclared
   *  5h/7d/30d slots must not be displayed. */
  planWindows?: Array<'5h' | '7d' | '30d'>;
}


/** Shape of ProviderQuotaResult.keyBudget emitted by quota adapters. The
 *  route validates and re-projects it; currency is passed through verbatim
 *  and never defaulted (an absent currency is rendered unitless, not CNY). */
interface KeyBudgetUsage {
  /** Hard cap of the key's budget window. */
  limit: number;
  /** Spend inside the current window, when the endpoint exposes it. */
  used?: number;
  /** Upstream-declared window duration (e.g. "30d"), verbatim. */
  duration?: string;
  /** ISO timestamp at which the window resets. */
  resetAt?: string;
  /** Currency code; absent means the figures carry no denomination. */
  currency?: string;
}

function logProjectTakeoverSyncFailures(
  app: any,
  result: Awaited<ReturnType<typeof syncGlobalProjectTakeovers>>,
  source: string,
): boolean {
  if (result.failed.length === 0) return true;
  app.log?.warn?.(
    { source, projectTakeoverSync: result },
    "Client configuration changed but some project takeovers failed to sync"
  );
  return false;
}

/**
 * Atomic per-slot projection source for upstream-declared plan windows
 * (stored.planWindows, e.g. Kimi legacy 5h+30d). A slot publishes ONLY when
 * the stored sample carries a coherent (limit > 0, used) pair that is not past
 * its reset — no cross-source mixing, no fabricated 0% rows, no stale rows.
 */
function planWindowSlotPair(
  stored: ProviderQuotaResult,
  slot: '5h' | '7d' | '30d'
): { limit: number; used: number; reset?: string } | null {
  const expired = (iso: string | undefined): boolean =>
    typeof iso === 'string' && Number.isFinite(Date.parse(iso)) &&
    Date.parse(iso) <= Date.now();

  const limit = slot === '5h'
    ? stored.limitDaily
    : slot === '7d'
      ? stored.totalBalance
      : stored.limitMonthly;
  const used = slot === '5h'
    ? stored.usedDailyBalance
    : slot === '7d'
      ? stored.usedBalance
      : stored.usedMonthlyBalance;
  if (typeof limit !== 'number' || !(limit > 0) || typeof used !== 'number') {
    return null;
  }
  const reset = slot === '5h'
    ? stored.resetTime
    : slot === '7d'
      ? stored.resetTime7d
      : stored.resetTimeMonthly;
  if (expired(reset)) return null;
  return { limit, used, reset };
}

/**
 * Compute provider quota usage for 5-hour and 7-day windows
 */
function computeProviderQuota(providers: any[]): ProviderQuotaUsage[] {
  const now = new Date().toISOString();

  // 5 hours window
  const start5h = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();

  // 7 days window
  const start7d = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  // Query summaries per provider
  const summary5h = queryUsageSummary(start5h, now);
  const summary7d = queryUsageSummary(start7d, now);

  // Build result array
  const result: ProviderQuotaUsage[] = [];

  // Collect unique provider names from config and usage
  const providerNames = new Set<string>();
  for (const p of providers || []) {
    if (p && p.name) providerNames.add(p.name);
  }
  for (const name of Object.keys(summary5h.byProvider || {})) providerNames.add(name);
  for (const name of Object.keys(summary7d.byProvider || {})) providerNames.add(name);

  for (const name of providerNames) {
    const provider5h = summary5h.byProvider[name] || { inputTokens: 0, outputTokens: 0 };
    const provider7d = summary7d.byProvider[name] || { inputTokens: 0, outputTokens: 0 };

    const used5h = (provider5h.inputTokens || 0) + (provider5h.outputTokens || 0);
    const used7d = (provider7d.inputTokens || 0) + (provider7d.outputTokens || 0);

    // Get limits from provider config if present
    let limit5h: number | undefined;
    let limit7d: number | undefined;
    const providerConfig = (providers || []).find((p: any) => p && p.name === name);
    if (providerConfig && providerConfig.quota) {
      limit5h = providerConfig.quota.limit5h;
      limit7d = providerConfig.quota.limit7d;
    }

    result.push({
      provider: name,
      used5h,
      used7d,
      limit5h,
      limit7d,
    });
  }

  return result;
}

/**
 * Register all CCR admin/management routes on the given Fastify app.
 * This is the core of createServer() from the legacy server, minus the
 * request-pipeline hooks (which are now in createCcrServer).
 */
export async function registerAdminRoutes(server: any, config: any): Promise<any> {
  const _app = server.app;

  // Restore persisted rate-limit and quota data from disk. The kind resolver
  // (derived from the current config, never persisted itself) lets the Kimi
  // plan-window restore guard identify pre-upgrade entries written before
  // kind tagging existed.
  initRateLimitPersistence();
  initQuotaStorePersistence((providerName) => {
    const list = Array.isArray(config?.Providers)
      ? config.Providers
      : Array.isArray(config?.providers)
        ? config.providers
        : [];
    const hit = list.find((p: any) => p && p.name === providerName);
    if (!hit) return undefined;
    const url = typeof hit.api_base_url === "string"
      ? hit.api_base_url
      : typeof hit.baseUrl === "string"
        ? hit.baseUrl
        : undefined;
    return isKimiQuotaHost(url) ? ("kimi" as const) : undefined;
  });

  _app.register(fastifyMultipart, {
    limits: {
      fileSize: 50 * 1024 * 1024, // 50MB
    },
  });

  _app.get("/v1/models", async () => {
    const data = listAvailableModelsLive(server);
    return {
      object: "list",
      data,
      first_id: data[0]?.id || null,
      last_id: data[data.length - 1]?.id || null,
      has_more: false,
    };
  });

  _app.get("/v1/models/:modelId", async (req: any, reply: any) => {
    const modelId = decodeURIComponent(req.params.modelId);
    const model = listAvailableModelsLive(server).find((item) => item.id === modelId);
    if (!model) {
      reply.status(404);
      return {
        type: "error",
        error: {
          type: "not_found_error",
          message: `Model not found: ${modelId}`,
        },
      };
    }
    return model;
  });

  _app.post("/v1/messages/count_tokens", async (req: any, reply: any) => {
    const {messages, tools, system, model} = req.body;
    const tokenizerService = (_app as any)._server!.tokenizerService as TokenizerService;

    // If model is specified in "providerName,modelName" format, use the configured tokenizer
    if (model && model.includes(",") && tokenizerService) {
      try {
        const [provider, modelName] = model.split(",");
        req.log?.info(`Looking up tokenizer for provider: ${provider}, model: ${modelName}`);

        const tokenizerConfig = tokenizerService.getTokenizerConfigForModel(provider, modelName);

        if (!tokenizerConfig) {
          req.log?.warn(`No tokenizer config found for ${provider},${modelName}, using default tiktoken`);
        } else {
          req.log?.info(`Using tokenizer config: ${JSON.stringify(tokenizerConfig)}`);
        }

        const result = await tokenizerService.countTokens(
          { messages, system, tools },
          tokenizerConfig,
          provider
        );

        return {
          "input_tokens": result.tokenCount,
          "tokenizer": result.tokenizerUsed,
        };
      } catch (error: any) {
        req.log?.error(`Error using configured tokenizer: ${error.message}`);
        req.log?.error(error.stack);
        // Fall back to default calculation
      }
    } else {
      if (!model) {
        req.log?.info(`No model specified, using default tiktoken`);
      } else if (!model.includes(",")) {
        req.log?.info(`Model "${model}" does not contain comma, using default tiktoken`);
      } else if (!tokenizerService) {
        req.log?.warn(`TokenizerService not available, using default tiktoken`);
      }
    }

    // Default to tiktoken calculation
    const tokenCount = calculateTokenCount(messages, system, tools);
    return { "input_tokens": tokenCount }
  });

  // Serialize reads and both save methods through disk persistence and reload.
  let configQueue = Promise.resolve();
  function withConfigLock<T>(operation: () => Promise<T>): Promise<T> {
    const result = configQueue.then(operation);
    configQueue = result.then(() => {}, () => {});
    return result;
  }
  function configRevision(raw: unknown): string {
    return createHash("sha256").update(JSON.stringify(raw)).digest("hex");
  }

  // Return raw (un-interpolated) config so that $VAR placeholders survive UI round-trips.
  // The runtime path (readConfigFile) still interpolates env vars for actual request processing.
  _app.get("/api/config", async (req: any, reply: any) => {
    const raw = await withConfigLock(readConfigFileRaw);
    reply.header("X-CCR-Config-Revision", configRevision(raw));
    return raw;
  });

  _app.get("/api/transformers", async (req: any, reply: any) => {
    const transformers =
      (_app as any)._server!.transformerService.getAllTransformers();
    const transformerList = Array.from(transformers.entries()).map(
      ([name, transformer]: any) => ({
        name,
        endpoint: transformer.endPoint || null,
        supportsParameters: isTransformerConstructor(transformer),
      })
    );
    return { transformers: transformerList };
  });

  _app.post("/api/config", (req: any, reply: any) =>
    withConfigLock(() => saveConfig(req.body, req.headers, reply)));

  // A distinct HTTP method prevents older gateways from treating a conditional
  // write as an unconditional full-config POST.
  _app.put("/api/config", async (req: any, reply: any) => {
    const { revision, config } = req.body ?? {};
    if (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision) ||
        !config || typeof config !== "object" || Array.isArray(config)) {
      return reply.code(400).send({ success: false, error: "Expected a config object and revision" });
    }
    return withConfigLock(() => saveConfig(config, req.headers, reply, revision));
  });

  async function saveConfig(newConfig: any, headers: Record<string, unknown>, reply: any, revision?: string) {
    // Validate proxy URL values before touching disk so an invalid value
    // never overwrites a good config.json or creates a misleading backup.
    const proxyErrors = findInvalidProxyUrls((newConfig || {}) as Record<string, unknown>);
    if (proxyErrors.length > 0) {
      reply.status(400);
      return {
        success: false,
        error: "Invalid proxy URL",
        message: proxyErrors.map((e) => `${e.key}: ${e.error}`).join("; "),
        proxyErrors,
      };
    }

    let previousConfig = null;
    try {
      previousConfig = await readConfigFileRaw();
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
    }
    if (revision !== undefined && (previousConfig === null || revision !== configRevision(previousConfig))) {
      return reply.code(409).send({ success: false, error: "Config revision changed" });
    }

    // Backup existing config file if it exists
    const backupPath = await backupConfigFile();
    if (backupPath) {
      console.log(`Backed up existing configuration file to ${backupPath}`);
    }

    // Preset the self-referential "ccr" provider (unless deleted/tombstoned),
    // and record the tombstone when a save drops the managed provider, so a
    // UI deletion is never resurrected by a later save or restart.
    ensureCcrSelfProvider(newConfig, previousConfig);

    // Installed provider plugins protect their own managed entries (see
    // provider-plugins/types.ts) — the gemini-oauth plugin's protector re-locks
    // its fixed upstream URL, marker api_key and transformer list and restores
    // an omitted entry. A protector throws to veto.
    server.pluginRegistry.applyConfigProtectors(newConfig, previousConfig);

    // Web forms do not edit quota keys. Their cached draft may predate a desktop
    // credential save, rotation or clear. Use the raw fields, including env refs.
    if (headers["x-ccr-preserve-quota-credentials"] === "1") {
      const saved = previousConfig?.Providers ?? previousConfig?.providers;
      const incoming = newConfig.Providers ?? newConfig.providers;
      if (Array.isArray(saved) && Array.isArray(incoming)) {
        for (const entry of incoming) {
          if (typeof entry?.api_base_url !== "string" || !getQuotaAdapter(entry.api_base_url)?.usesVolcengineCredentials) continue;
          const matches = saved.filter(p => p?.name === entry.name && p.api_base_url === entry.api_base_url);
          if (matches.length !== 1) continue;
          for (const field of ["quotaAccessKey", "quotaSecretKey"]) {
            if (Object.hasOwn(matches[0], field)) entry[field] = matches[0][field];
            else delete entry[field];
          }
        }
      }
    }
    await writeConfigFile(newConfig);
    let projectTakeoverSync: Awaited<ReturnType<typeof syncGlobalProjectTakeovers>> | undefined;
    try {
      projectTakeoverSync = await syncGlobalProjectTakeovers(newConfig);
      if (projectTakeoverSync.failed.length > 0) {
        _app.log?.warn?.(
          { projectTakeoverSync },
          "Config saved but some global project takeovers failed to sync"
        );
      }
    } catch (syncError: any) {
      _app.log?.warn?.(`Config saved but global project takeover sync failed: ${syncError?.message || syncError}`);
    }
    reloadProviderRuntime(server, interpolateEnvVars(newConfig), _app.log);
    return { success: true, message: "Config saved successfully", projectTakeoverSync };
  }

  // Hot-reload the runtime from the config file as edited on disk. Read-only:
  // unlike POST /api/config this never writes, backs up, or reshapes the file.
  // Responses carry fixed error strings only — config values, keys and parse
  // details must never leak into replies or logs.
  _app.post("/api/config/reload", (_req: any, reply: any) => withConfigLock(() => reloadConfig(reply)));

  async function reloadConfig(reply: any) {
    const before = server.configService.getAll();

    let newConfig: any;
    try {
      newConfig = await readConfigFileSafe();
    } catch {
      reply.status(500);
      return { success: false, error: "config file unreadable" };
    }
    if (newConfig === null || typeof newConfig !== "object" || Array.isArray(newConfig)) {
      reply.status(500);
      return { success: false, error: "config file invalid" };
    }

    let reloaded = false;
    try {
      reloaded = reloadProviderRuntime(server, newConfig, _app.log, "Config reload requested");
      if (reloaded) {
        // configService.reload() inside reloadProviderRuntime replays its own
        // sources (JSON file / initialConfig). Overlay the interpolated config
        // just read so runtime values (e.g. Router) match the request-path read
        // even when the JSON source is disabled or holds un-interpolated values.
        for (const [key, value] of Object.entries(newConfig)) {
          server.configService.set(key, value);
        }
      }
    } catch (error: any) {
      _app.log?.warn?.(`Config reload failed: ${error?.message || error}`);
      reloaded = false;
    }
    if (!reloaded) {
      reply.status(500);
      return { success: false, error: "runtime reload failed" };
    }

    // Listener settings cannot be hot-applied; report them so the caller can
    // prompt for a restart. Missing vs present counts as a change. Compare as
    // strings so an interpolated "$PORT" ("3456") matches the numeric listener
    // port. Listener values forced at startup (HOST without APIKEY, the
    // SERVICE_PORT override) can differ from the file even when it is
    // unchanged; such setups will report a restart on every reload.
    const restartRequired = (["PORT", "HOST"] as const).filter(
      (key) => String(before[key]) !== String(newConfig[key])
    );
    return { success: true, restartRequired };
  }

  // ========== Client Integrations API ==========

  _app.get("/api/clients", async (_req: any, reply: any) => {
    try {
      const config = await readConfigFile();
      return { clients: listClientStatuses(config) };
    } catch (error: any) {
      console.error("Failed to get client integrations:", error);
      reply.status(500).send({ error: error.message || "Failed to get client integrations" });
    }
  });

  _app.post("/api/clients/apply", async (req: any, reply: any) => {
    try {
      const body = req.body as { enabled?: string[] };
      const enabled = Array.isArray(body?.enabled) ? body.enabled : [];
      const config = await readConfigFile();
      const result = applyClientSelection(config, enabled);
      await writeConfigFile(result.config);
      const projectTakeoverSync = await syncGlobalProjectTakeovers(result.config);
      const projectSyncSucceeded = logProjectTakeoverSyncFailures(
        _app,
        projectTakeoverSync,
        "clients/apply"
      );
      return {
        ...result,
        success: result.success && projectSyncSucceeded,
        projectTakeoverSync,
      };
    } catch (error: any) {
      console.error("Failed to apply client integrations:", error);
      reply.status(500).send({ error: error.message || "Failed to apply client integrations" });
    }
  });

  async function runClientAction(req: any, reply: any, action: "enable" | "disable" | "restore") {
    try {
      const { id } = req.params as { id: string };
      if (!isClientId(id)) {
        reply.status(404).send({ error: `Unknown client: ${id}` });
        return;
      }

      const config = await readConfigFile();
      const result =
        action === "enable"
          ? enableClient(config, id)
          : action === "restore"
            ? restoreClient(config, id)
            : disableClient(config, id);
      await writeConfigFile(config);
      const projectTakeoverSync = await syncGlobalProjectTakeovers(config);
      const projectSyncSucceeded = logProjectTakeoverSyncFailures(
        _app,
        projectTakeoverSync,
        `clients/${id}/${action}`
      );

      return {
        success: result.success && projectSyncSucceeded,
        result,
        results: [result],
        clients: listClientStatuses(config),
        config,
        projectTakeoverSync,
      };
    } catch (error: any) {
      console.error(`Failed to ${action} client integration:`, error);
      reply.status(500).send({ error: error.message || `Failed to ${action} client integration` });
    }
  }

  _app.post("/api/clients/:id/enable", async (req: any, reply: any) => {
    return runClientAction(req, reply, "enable");
  });

  _app.post("/api/clients/:id/disable", async (req: any, reply: any) => {
    return runClientAction(req, reply, "disable");
  });

  _app.post("/api/clients/:id/restore", async (req: any, reply: any) => {
    return runClientAction(req, reply, "restore");
  });

  // ========== Project-Level Configuration API ==========

  _app.get("/api/projects", async (_req: any, reply: any) => {
    try {
      const projects = await listProjectConfigs();
      const projectsWithTakeover = await Promise.all(
        projects.map(async (project) => {
          const ccrTakeoverClients = await getProjectTakeoverClients(project.path);
          return {
            ...project,
            ccrTakeoverClients,
            ccrTakeover: ccrTakeoverClients.length > 0,
          };
        })
      );
      return { projects: projectsWithTakeover };
    } catch (error: any) {
      console.error("Failed to list project configs:", error);
      reply.status(500).send({ error: error.message || "Failed to list project configs" });
    }
  });

  _app.post("/api/projects", async (req: any, reply: any) => {
    try {
      const { path: rawPath } = req.body || {};
      if (!rawPath || typeof rawPath !== "string" || !isAbsolute(rawPath)) {
        reply.status(400).send({ error: "A valid absolute project path is required" });
        return;
      }

      const projectPath = normalize(rawPath).replace(/[\\/]+$/, "") || rawPath;

      const existing = await readProjectConfig(projectPath);
      if (existing) {
        reply.status(409).send({ error: "Project is already configured" });
        return;
      }

      await writeProjectConfig(projectPath, { Router: {} });

      // New projects default to "ccr takeover (Claude Code) + follow global
      // router": leave the project Router empty (so routing falls back to the
      // global config) and immediately take over the project's
      // `.claude/settings.local.json`, so its Claude Code CLI works through ccr
      // without `ccr code`. Other clients (e.g. pi) can be added afterwards from
      // the UI. Takeover failures (e.g. an unwritable project path) must not
      // fail the add itself, so the returned set reflects the actual state.
      try {
        const config = await readConfigFile();
        await setProjectTakeover(projectPath, ["claudeCode"], config);
      } catch (takeoverError) {
        console.error("Failed to auto-enable ccr takeover for new project:", takeoverError);
      }

      const ccrTakeoverClients = await getProjectTakeoverClients(projectPath);
      return {
        id: getClaudeProjectId(projectPath),
        path: projectPath,
        configPath: getProjectConfigPath(projectPath),
        Router: {},
        ccrTakeoverClients,
        ccrTakeover: ccrTakeoverClients.length > 0,
      };
    } catch (error: any) {
      console.error("Failed to add project config:", error);
      reply.status(500).send({ error: error.message || "Failed to add project config" });
    }
  });

  _app.put("/api/projects/:id", async (req: any, reply: any) => {
    try {
      const { id } = req.params as { id: string };
      const { Router } = req.body || {};
      if (!Router || typeof Router !== "object") {
        reply.status(400).send({ error: "Router must be an object" });
        return;
      }

      const existing = await readProjectConfigById(id);
      if (!existing) {
        reply.status(404).send({ error: "Project config not found" });
        return;
      }

      await writeProjectConfig(existing.path, { Router });
      const config = await readConfigFile();
      if (Object.keys(Router).length === 0) {
        await refreshProjectTakeovers(existing.path, config);
      } else {
        await refreshCcrProjectTakeover(existing.path, config, Router);
        await refreshPiProjectTakeover(existing.path, config, Router);
      }
      const ccrTakeoverClients = await getProjectTakeoverClients(existing.path);
      return {
        id,
        path: existing.path,
        configPath: existing.configPath,
        Router,
        ccrTakeoverClients,
        ccrTakeover: ccrTakeoverClients.length > 0,
      };
    } catch (error: any) {
      console.error("Failed to update project config:", error);
      reply.status(500).send({ error: error.message || "Failed to update project config" });
    }
  });

  _app.put("/api/projects/:id/takeover", async (req: any, reply: any) => {
    try {
      const { id } = req.params as { id: string };
      const body = req.body || {};

      // Preferred: an explicit list of clients to take over. Legacy callers may
      // still send `enabled: boolean` (true = Claude Code only, false = none).
      // Only Claude Code is taken over by default: the other clients write
      // config files into the project root (e.g. opencode.json), which users
      // must opt into explicitly via the clients array.
      let clients: ProjectTakeoverClientId[];
      if (Array.isArray(body.clients)) {
        clients = body.clients.filter(isProjectTakeoverClient);
      } else if (typeof body.enabled === "boolean") {
        clients = body.enabled ? ["claudeCode"] : [];
      } else {
        reply.status(400).send({ error: "clients (array) or enabled (boolean) is required" });
        return;
      }

      const existing = await readProjectConfigById(id);
      if (!existing) {
        reply.status(404).send({ error: "Project config not found" });
        return;
      }

      const config = await readConfigFile();
      const ccrTakeoverClients = await setProjectTakeover(existing.path, clients, config);

      return {
        id,
        path: existing.path,
        ccrTakeoverClients,
        ccrTakeover: ccrTakeoverClients.length > 0,
      };
    } catch (error: any) {
      console.error("Failed to update ccr takeover status:", error);
      reply.status(500).send({ error: error.message || "Failed to update ccr takeover status" });
    }
  });

  _app.delete("/api/projects/:id", async (req: any, reply: any) => {
    try {
      const { id } = req.params as { id: string };
      const existing = await readProjectConfigById(id);
      if (!existing) {
        reply.status(404).send({ error: "Project config not found" });
        return;
      }

      // Adding a project auto-enables ccr takeover, which writes ccr-managed
      // fields into the project's client config files (e.g.
      // `.claude/settings.local.json`, `.pi/settings.json`). Removing the
      // project config dir alone would leave those behind, so disable takeover
      // for every supported client first. Failures must not block the delete.
      try {
        const config = await readConfigFile();
        await setProjectTakeover(existing.path, [], config);
      } catch (takeoverError) {
        console.error("Failed to remove ccr takeover while deleting project:", takeoverError);
      }

      await deleteProjectConfig(existing.path);
      return { success: true };
    } catch (error: any) {
      console.error("Failed to delete project config:", error);
      reply.status(500).send({ error: error.message || "Failed to delete project config" });
    }
  });

  // Register static file serving with caching. In a bundled CLI, moduleDir is
  // the CLI dist directory containing index.html. In a standalone core build,
  // the generated bundle lives under dist/{cjs,esm}, so the asset is in dist.
  const moduleDir = typeof __dirname === "string"
    ? __dirname
    : dirname(fileURLToPath(import.meta.url));
  const bundledUiRoot = existsSync(join(moduleDir, "index.html"))
    ? moduleDir
    : existsSync(join(moduleDir, "..", "index.html"))
      ? join(moduleDir, "..")
      : existsSync(join(moduleDir, "..", "dist", "index.html"))
        ? join(moduleDir, "..", "dist")
        : existsSync(join(moduleDir, "..", "..", "dist", "index.html"))
          ? join(moduleDir, "..", "..", "dist")
          : join(moduleDir, "..", "dist");
  _app.register(fastifyStatic, {
    root: bundledUiRoot,
    prefix: "/ui/",
    // The UI ships as a SINGLE self-contained index.html: all JS/CSS are
    // inlined (~4MB), so the HTML itself is the whole app. A max-age here let
    // browsers keep running a stale UI for up to an hour after an upgrade —
    // new features (e.g. model-list drag reorder) appeared missing while the
    // old bundle was still mounted. Always revalidate instead: unchanged
    // files still answer 304 via ETag, so the cost is one conditional
    // request per page load.
    //
    // cacheControl:false is REQUIRED: without it @fastify/send emits its own
    // `Cache-Control: public, max-age=<maxAge>` AFTER setHeaders ran, and
    // fastify's stream sender then overwrites our header with it (verified:
    // the response degraded to `public, max-age=0`). With it, our no-cache
    // stands and the ETag-based 304 revalidation below still works.
    cacheControl: false,
    setHeaders: (_res, _pathName) => {
      _res.setHeader("Cache-Control", "no-cache");
    },
  });

  // Redirect /ui to /ui/ for proper static file serving
  _app.get("/ui", async (_: any, reply: any) => {
    return reply.redirect("/ui/");
  });

  // Get log file list endpoint
  _app.get("/api/logs/files", async (req: any, reply: any) => {
    try {
      const logDir = join(homedir(), ".claude-code-router", "logs");
      const logFiles: Array<{ name: string; path: string; size: number; lastModified: string }> = [];

      if (existsSync(logDir)) {
        const files = readdirSync(logDir);

        for (const file of files) {
          if (file.endsWith('.log')) {
            const filePath = join(logDir, file);
            const stats = statSync(filePath);

            logFiles.push({
              name: file,
              path: filePath,
              size: stats.size,
              lastModified: stats.mtime.toISOString()
            });
          }
        }

        // Sort by modification time in descending order
        logFiles.sort((a, b) => new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime());
      }

      return logFiles;
    } catch (error) {
      console.error("Failed to get log files:", error);
      reply.status(500).send({ error: "Failed to get log files" });
    }
  });

  // Get log content endpoint
  _app.get("/api/logs", async (req: any, reply: any) => {
    try {
      const filePath = (req.query as any).file as string;
      let logFilePath: string;

      if (filePath) {
        // If file path is specified, use the specified path
        logFilePath = filePath;
      } else {
        // If file path is not specified, use default log file path
        logFilePath = join(homedir(), ".claude-code-router", "logs", "app.log");
      }

      if (!existsSync(logFilePath)) {
        return [];
      }

      const logContent = readFileSync(logFilePath, 'utf8');
      const logLines = logContent.split('\n').filter(line => line.trim())

      return logLines;
    } catch (error) {
      console.error("Failed to get logs:", error);
      reply.status(500).send({ error: "Failed to get logs" });
    }
  });

  // Clear log content endpoint
  _app.delete("/api/logs", async (req: any, reply: any) => {
    try {
      const filePath = (req.query as any).file as string;
      let logFilePath: string;

      if (filePath) {
        // If file path is specified, use the specified path
        logFilePath = filePath;
      } else {
        // If file path is not specified, use default log file path
        logFilePath = join(homedir(), ".claude-code-router", "logs", "app.log");
      }

      if (existsSync(logFilePath)) {
        writeFileSync(logFilePath, '', 'utf8');
      }

      return { success: true, message: "Logs cleared successfully" };
    } catch (error) {
      console.error("Failed to clear logs:", error);
      reply.status(500).send({ error: "Failed to clear logs" });
    }
  });

  // ========== Debug Log Toggle ==========

  // Get debug log status
  _app.get("/api/debug-log", async () => {
    return { enabled: getRuntimeDebugLog() };
  });

  // Toggle debug log on/off
  _app.put("/api/debug-log", async (req: any) => {
    const { enabled } = req.body as { enabled: boolean };
    setRuntimeDebugLog(enabled);
    return { enabled: getRuntimeDebugLog() };
  });

  // ========== Usage Statistics API ==========

  // Get usage records with summary
  _app.get("/api/usage", async (req: any, reply: any) => {
    try {
      const q = req.query as any;
      const filters = {
        startTime: q.startDate,
        endTime: q.endDate,
        route: q.route,
        model: q.model,
        provider: q.provider,
        scenario: q.scenario,
        clientType: q.clientType,
        sessionId: q.sessionId,
        status: q.status,
        page: q.page ? parseInt(q.page, 10) : undefined,
        pageSize: q.pageSize ? parseInt(q.pageSize, 10) : undefined,
      };
      // `summary=0` is a Desktop-only opt-out: record paging does not need the
      // full-window aggregate, which is the expensive half of this endpoint.
      const result = q.summary === "0" || q.summary === "false"
        ? queryUsagePage(filters)
        : queryUsage(filters);
      return result;
    } catch (error) {
      console.error("Failed to query usage:", error);
      reply.status(500).send({ error: "Failed to query usage" });
    }
  });

  // Get usage summary only
  _app.get("/api/usage/summary", async (req: any, reply: any) => {
    try {
      const q = req.query as any;
      return queryUsageSummary(q.startDate, q.endDate, q.status);
    } catch (error) {
      console.error("Failed to query usage summary:", error);
      reply.status(500).send({ error: "Failed to query usage summary" });
    }
  });

  // Clear usage data
  _app.delete("/api/usage", async (req: any, reply: any) => {
    try {
      const q = req.query as any;
      clearUsage(q.beforeDate);
      return { success: true, message: q.beforeDate ? "Usage data cleared before " + q.beforeDate : "All usage data cleared" };
    } catch (error) {
      console.error("Failed to clear usage:", error);
      reply.status(500).send({ error: "Failed to clear usage data" });
    }
  });

  // ========== Provider Quota & Health API ==========

  // Get provider health status
  _app.get("/api/providers/health", async (req: any, reply: any) => {
    try {
      const healthStore = getHealthStore();
      const states = healthStore.getAllStates();
      const coreServer = (_app as any)._server;
      const probes = coreServer?.activeProbeService?.getProbeTelemetry?.() || [];
      return {
        states: states.map((s: any) => ({
          provider: s.provider,
          model: s.model,
          status: s.status,
          failureCount: s.failureCount,
          successCount: s.successCount,
          lastFailureTime: s.lastFailureTime,
          // Recovery visibility: the UI compares lastFailureTime against
          // lastSuccessTime to tell a stale failure from an active one.
          lastSuccessTime: s.lastSuccessTime ?? null,
          lastError: s.lastError,
          rateLimitUntil: s.rateLimitUntil ?? null,
        })),
        probes,
        timestamp: new Date().toISOString()
      };
    } catch (error) {
      console.error("Failed to get provider health:", error);
      reply.status(500).send({ error: "Failed to get provider health" });
    }
  });

  _app.post("/api/providers/probe", async (req: any, reply: any) => {
    try {
      const { providerName } = req.body as { providerName?: string };
      if (!providerName) {
        reply.status(400);
        return { error: "providerName is required" };
      }

      const coreServer = (_app as any)._server;
      const probeService = coreServer?.activeProbeService;
      if (!probeService?.probeProviderManually) {
        reply.status(503);
        return { error: "Active probe service is not available" };
      }

      const probeResult = await probeService.probeProviderManually(providerName);
      if (probeResult.success) {
        // Endpoint reachable: clear every breaker for this provider, including
        // orphaned entries for renamed/removed model names that a per-model
        // recover would miss (the root cause of stuck "failed" UI states).
        clearProviderHealth(providerName, (req as any).log);
      }

      return {
        provider: providerName,
        success: probeResult.success,
        latencyMs: probeResult.latencyMs,
        status: probeResult.status,
        isSlow: probeResult.isSlow,
        errorKind: probeResult.errorKind ?? null,
        error: probeResult.error,
        timestamp: new Date().toISOString(),
      };
    } catch (error: any) {
      console.error("Failed to probe provider:", error);
      reply.status(500).send({ error: error.message || "Failed to probe provider" });
    }
  });

  _app.post("/api/providers/probe-all", async (_req: any, reply: any) => {
    try {
      const coreServer = (_app as any)._server;
      const probeService = coreServer?.activeProbeService;
      if (!probeService?.probeProviderManually) {
        reply.status(503);
        return { error: "Active probe service is not available" };
      }

      const providers = (coreServer?.providerService?.getProviders?.() || [])
        .filter((provider: any) => provider?.name && provider.enabled !== false);
      const results = await Promise.all(providers.map(async (provider: any) => {
        const probeResult = await probeService.probeProviderManually(provider.name);
        if (probeResult.success) {
          // See single-provider probe above: clear all breakers for a reachable
          // provider, not just its currently-configured models.
          clearProviderHealth(provider.name, (_req as any)?.log);
        }
        return {
          provider: provider.name,
          success: probeResult.success,
          latencyMs: probeResult.latencyMs,
          status: probeResult.status,
          isSlow: probeResult.isSlow,
          errorKind: probeResult.errorKind ?? null,
          error: probeResult.error,
        };
      }));

      return {
        results,
        successCount: results.filter((result: any) => result.success).length,
        total: results.length,
        timestamp: new Date().toISOString(),
      };
    } catch (error: any) {
      console.error("Failed to probe all providers:", error);
      reply.status(500).send({ error: error.message || "Failed to probe all providers" });
    }
  });

  const stepPlanCache = new StepPlanQuotaCache();
  // Get provider quota usage (5h and 7d windows)
  _app.get("/api/providers/quota", async (req: any, reply: any) => {
    try {
      const config = await readConfigFile();
      const providers = config.Providers || [];
      // Start this alongside managed plugin polling so their deadlines do not add up.
      const stepPlansPending = stepPlanCache.poll(providers, { get: key => config[key] });

      // Managed plugin runtimes that expose the fetchQuota seam: poll on
      // demand here as well as from the periodic active-probe loop. The
      // per-provider 60s TTL inside pollPluginQuota means a UI refresh storm
      // cannot turn into an upstream request storm. Results are written to the
      // shared quota store, so the stored-result merge below is the single
      // read path for plugin and adapter figures alike. Failures resolve to
      // "no data" and never fail the route. Provider entries come from the
      // provider service (LLMProvider shape, apiKey/baseUrl) — the same shape
      // the plugin's isManaged predicate and fetchQuota contract expect.
      const pluginRegistry = (_app as any)._server?.pluginRegistry;
      const providerService = (_app as any)._server?.providerService;
      if (pluginRegistry && providerService?.getProviders) {
        const managedPolls = (providerService.getProviders() as any[])
          .filter((p: any) => p?.name && p.enabled !== false)
          .map((provider: any) => {
            const runtime = pluginRegistry.getManagedRuntimeFor(provider);
            if (!runtime || typeof runtime.fetchQuota !== "function") return undefined;
            return pollPluginQuota(provider.name, provider, runtime);
          });
        const managedPollList = managedPolls.filter((poll): poll is Promise<void> => !!poll);
        if (managedPollList.length) {
          const budget = new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, PLUGIN_QUOTA_INLINE_BUDGET_MS);
            (timer as any).unref?.();
          });
          await Promise.race([Promise.all(managedPollList), budget]);
        }
      }

      const quotas = computeProviderQuota(providers);
      const quotaMap = new Map<string, ProviderQuotaUsage>(
        quotas.map(quota => [quota.provider, quota])
      );

      // Merge rate limit info from upstream response headers (e.g. Kimi/Moonshot, Groq).
      // A window whose reset has already passed is stale — skip it so the UI
      // falls back to the local token count instead of a frozen percentage.
      const rateLimits = getAllRateLimitInfo();
      for (const quota of quotas) {
        const rl = rateLimits.find(r => r.provider === quota.provider);
        if (rl && rl.limit != null && !isQuotaWindowExpired(rl.reset)) {
          quota.limit5h = rl.limit;
          quota.used5h = rl.limit - (rl.remaining ?? 0);
          if (rl.reset) {
            quota.reset5h = new Date(rl.reset * 1000).toISOString();
          }
        }
      }

      // Merge active quota adapter results while preserving the UI response shape.
      const activeQuotaResults = getAllQuotaResults();
      for (const stored of activeQuotaResults) {
        let quota = quotaMap.get(stored.provider);
        if (!quota) {
          quota = {
            provider: stored.provider,
            used5h: 0,
            used7d: 0,
          };
          quotas.push(quota);
          quotaMap.set(stored.provider, quota);
        }

        // When a key-scoped budget exists it is the single display source:
        // the adapter also mirrors the same cap into totalBalance/
        // limitMonthly for the probe's budget-exhaustion check, and
        // projecting those here too would render the same budget once per
        // slot (7d balance, 30d, key budget). The keyBudget row below is the
        // authoritative display; the mirrors stop at the store.
        const storedHasKeyBudget =
          typeof (stored as { keyBudget?: unknown }).keyBudget === 'object' &&
          (stored as { keyBudget?: unknown }).keyBudget !== null;

        if (typeof stored.totalBalance === 'number' && !storedHasKeyBudget) {
          quota.limit7d = stored.totalBalance;
          // Only treat as currency balance when a currency is explicitly set;
          // otherwise display as percentage (e.g. token-quota weekly limits).
          quota.type7d = stored.currency ? 'balance' : 'rateLimit';
          if (stored.currency) {
            quota.currency = stored.currency;
          }
          // For balance type, used7d represents spending from the balance
          // If no usedBalance/remainingBalance breakdown, set to 0 (all balance available)
          if (typeof stored.usedBalance === 'number') {
            quota.used7d = stored.usedBalance;
          } else if (typeof stored.remainingBalance === 'number') {
            quota.used7d = Math.max(0, stored.totalBalance - stored.remainingBalance);
          } else {
            // Only total balance known — treat it as remaining balance
            quota.used7d = 0;
            quota.limit7d = stored.totalBalance;
          }
        } else if (typeof stored.usedBalance === 'number' && !storedHasKeyBudget) {
          quota.used7d = stored.usedBalance;
        }

        const storeReset30dExpired = isQuotaWindowExpired(
          typeof stored.resetTimeMonthly === 'string'
            ? Date.parse(stored.resetTimeMonthly) / 1000
            : undefined
        );
        // Monthly window (e.g. Volcengine Coding Plan's 30-day cap): same
        // percentage-vs-balance semantics as the 7d slot. An expired monthly
        // sample is dropped entirely — keeping its usage would show an
        // exhausted window for a period that has already reset. Suppressed
        // when a keyBudget sample owns the display (its monthly mirror would
        // duplicate the key budget row).
        if (!storeReset30dExpired && !storedHasKeyBudget) {
          if (typeof stored.limitMonthly === 'number') {
            quota.limit30d = stored.limitMonthly;
            quota.type30d = stored.currency ? 'balance' : 'rateLimit';
            quota.used30d = typeof stored.usedMonthlyBalance === 'number'
              ? stored.usedMonthlyBalance
              : 0;
          } else if (typeof stored.usedMonthlyBalance === 'number') {
            quota.used30d = stored.usedMonthlyBalance;
          }
          // A monthly-only balance carries its currency here: the 7d branch
          // above never runs without totalBalance/usedBalance.
          if (stored.currency) {
            quota.currency = stored.currency;
          }
          if (typeof stored.resetTimeMonthly === 'string') {
            quota.reset30d = stored.resetTimeMonthly;
          }
        }

        // Key-scoped budget (ProviderQuotaResult.keyBudget): projected onto
        // its own field, never the 5h/7d/30d slots, so a LiteLLM key's 30-day
        // cap cannot be misread as a generic balance or local token usage.
        // Same staleness rule as the monthly window: an expired reset drops
        // the whole sample; currency is passed through and never defaulted.
        const storedKeyBudget = (stored as { keyBudget?: unknown }).keyBudget;
        if (storedKeyBudget && typeof storedKeyBudget === 'object') {
          const kb = storedKeyBudget as Record<string, unknown>;
          const kbLimit = typeof kb.limit === 'number' && Number.isFinite(kb.limit) && kb.limit > 0
            ? kb.limit
            : undefined;
          const kbReset = typeof kb.resetAt === 'string' && Number.isFinite(Date.parse(kb.resetAt))
            ? kb.resetAt
            : undefined;
          const kbResetExpired = isQuotaWindowExpired(
            kbReset !== undefined ? Date.parse(kbReset) / 1000 : undefined
          );
          if (kbLimit !== undefined && !kbResetExpired) {
            quota.keyBudget = {
              limit: kbLimit,
              used: typeof kb.used === 'number' && Number.isFinite(kb.used) && kb.used >= 0
                ? kb.used
                : undefined,
              duration: typeof kb.duration === 'string' && kb.duration ? kb.duration : undefined,
              resetAt: kbReset,
              currency: typeof kb.currency === 'string' && kb.currency ? kb.currency : undefined,
            };
          }
        }

        // Same staleness rule as the header merge above: a window whose reset
        // has passed is not current usage. Samples without a reset timestamp
        // are kept (they cannot be aged out).
        const storeResetExpired = isQuotaWindowExpired(
          typeof stored.resetTime === 'string' ? Date.parse(stored.resetTime) / 1000 : undefined
        );
        const storeReset7dExpired = isQuotaWindowExpired(
          typeof stored.resetTime7d === 'string' ? Date.parse(stored.resetTime7d) / 1000 : undefined
        );

        if (typeof stored.usedDailyBalance === 'number' && !storeResetExpired) {
          quota.used5h = stored.usedDailyBalance;
          quota.type5h = 'rateLimit';
        }

        // limitDaily maps to the 5h slot limit (used by TIME_LIMIT/TOKENS_LIMIT adapters)
        if (typeof stored.limitDaily === 'number' && !storeResetExpired) {
          quota.limit5h = stored.limitDaily;
          quota.type5h = 'rateLimit';
        }

        if (typeof stored.resetTime === 'string' && !storeResetExpired) {
          if (stored.limitDaily !== undefined) {
            quota.reset5h = stored.resetTime;
          } else {
            quota.reset7d = stored.resetTime;
          }
        }

        if (typeof stored.resetTime7d === 'string' && !storeReset7dExpired) {
          quota.reset7d = stored.resetTime7d;
        }

        // Upstream-declared plan windows (e.g. Kimi legacy 5h+30d without 7d):
        // each declared slot is projected ATOMICALLY from this stored sample —
        // a slot publishes figures exclusively when the sample carries a
        // coherent (limit > 0, used) pair that is not past its reset. This
        // removes cross-source mixing (a header x-ratelimit on one scale with
        // an upstream limit on another), fabricated 0% rows when the upstream
        // omits usage, and stale rows after a window reset. Undeclared slots
        // are cleared so local token counts or local config limits can never
        // masquerade as plan allowances.
        if (Array.isArray(stored.planWindows)) {
          const declared = Array.from(new Set(
            stored.planWindows.filter((w): w is '5h' | '7d' | '30d' =>
              w === '5h' || w === '7d' || w === '30d'
            )
          ));
          quota.planWindows = declared;

          const clear = (slot: '5h' | '7d' | '30d') => {
            if (slot === '5h') {
              quota.used5h = 0;
              quota.limit5h = undefined;
              quota.reset5h = undefined;
              quota.type5h = undefined;
            } else if (slot === '7d') {
              quota.used7d = 0;
              quota.limit7d = undefined;
              quota.reset7d = undefined;
              quota.type7d = undefined;
            } else {
              quota.used30d = undefined;
              quota.limit30d = undefined;
              quota.reset30d = undefined;
              quota.type30d = undefined;
            }
          };
          const project = (slot: '5h' | '7d' | '30d') => {
            const pair = planWindowSlotPair(stored, slot);
            if (!pair) {
              // Declared but no usable sample for this slot right now
              // (missing figures or expired reset) — publish nothing rather
              // than a fabricated 0% or a cross-source mix.
              clear(slot);
              return;
            }
            if (slot === '5h') {
              quota.used5h = pair.used;
              quota.limit5h = pair.limit;
              quota.reset5h = pair.reset;
              quota.type5h = 'rateLimit';
            } else if (slot === '7d') {
              quota.used7d = pair.used;
              quota.limit7d = pair.limit;
              quota.reset7d = pair.reset;
              quota.type7d = 'rateLimit';
            } else {
              quota.used30d = pair.used;
              quota.limit30d = pair.limit;
              quota.reset30d = pair.reset;
              quota.type30d = 'rateLimit';
            }
          };
          for (const slot of ['5h', '7d', '30d'] as const) {
            if (declared.includes(slot)) project(slot);
            else clear(slot);
          }
        }
      }

      const stepPlans = await stepPlansPending;
      for (const row of quotas) {
        const snapshot = stepPlans.get(row.provider);
        if (snapshot) row.stepPlan = snapshot;
      }

      return {
        quotas,
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      console.error("Failed to compute provider quota:", error);
      reply.status(500).send({ error: "Failed to compute provider quota" });
    }
  });

  // Get presets list
  _app.get("/api/presets", async (req: any, reply: any) => {
    try {
      const presetsDir = join(HOME_DIR, "presets");

      if (!existsSync(presetsDir)) {
        return { presets: [] };
      }

      const entries = readdirSync(presetsDir, { withFileTypes: true });
      const presetDirs = entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name);

      const presets: Array<PresetMetadata & { installed: boolean; id: string }> = [];

      for (const dirName of presetDirs) {
        const presetDir = join(presetsDir, dirName);
        try {
          const manifestPath = join(presetDir, "manifest.json");
          const content = readFileSync(manifestPath, 'utf-8');
          const manifest = JSON.parse(content);

          // Extract metadata fields
          // Strip the runtime fields; everything else travels as preset metadata.
          const {
            Providers: _providers,
            Router: _router,
            PORT: _port,
            HOST: _host,
            API_TIMEOUT_MS: _apiTimeoutMs,
            PROXY_URL: _proxyUrl,
            PROXY_GLOBAL_ENABLED: _proxyGlobalEnabled,
            LOG: _log,
            LOG_LEVEL: _logLevel,
            StatusLine: _statusLine,
            NON_INTERACTIVE_MODE: _nonInteractiveMode,
            ...metadata
          } = manifest;

          presets.push({
            id: dirName,  // Use directory name as unique identifier
            name: metadata.name || dirName,
            version: metadata.version || '1.0.0',
            description: metadata.description,
            author: metadata.author,
            homepage: metadata.homepage,
            repository: metadata.repository,
            license: metadata.license,
            keywords: metadata.keywords,
            ccrVersion: metadata.ccrVersion,
            source: metadata.source,
            sourceType: metadata.sourceType,
            checksum: metadata.checksum,
            installed: true,
          });
        } catch (error) {
          console.error(`Failed to read preset ${dirName}:`, error);
        }
      }

      return { presets };
    } catch (error) {
      console.error("Failed to get presets:", error);
      reply.status(500).send({ error: "Failed to get presets" });
    }
  });

  // Get preset details
  _app.get("/api/presets/:name", async (req: any, reply: any) => {
    try {
      const { name } = req.params;
      const presetDir = getPresetDir(name);

      if (!existsSync(presetDir)) {
        reply.status(404).send({ error: "Preset not found" });
        return;
      }

      const manifest = await readManifestFromDir(presetDir);
      const presetFile = manifestToPresetFile(manifest);

      // Return preset info, config uses the applied userValues configuration
      return {
        ...presetFile,
        config: loadConfigFromManifest(manifest, presetDir),
        userValues: manifest.userValues || {},
      };
    } catch (error: any) {
      console.error("Failed to get preset:", error);
      reply.status(500).send({ error: error.message || "Failed to get preset" });
    }
  });

  // Apply preset (configure sensitive information)
  _app.post("/api/presets/:name/apply", async (req: any, reply: any) => {
    try {
      const { name } = req.params;
      const { secrets } = req.body;

      const presetDir = getPresetDir(name);

      if (!existsSync(presetDir)) {
        reply.status(404).send({ error: "Preset not found" });
        return;
      }

      // Read existing manifest
      const manifest = await readManifestFromDir(presetDir);

      // Save user input to userValues (keep original config unchanged)
      const updatedManifest: ManifestFile = { ...manifest };

      // Save or update userValues
      if (secrets && Object.keys(secrets).length > 0) {
        updatedManifest.userValues = {
          ...updatedManifest.userValues,
          ...secrets,
        };
      }

      // Save updated manifest
      await saveManifest(name, updatedManifest);

      return { success: true, message: "Preset applied successfully" };
    } catch (error: any) {
      console.error("Failed to apply preset:", error);
      reply.status(500).send({ error: error.message || "Failed to apply preset" });
    }
  });

  // Delete preset
  _app.delete("/api/presets/:name", async (req: any, reply: any) => {
    try {
      const { name } = req.params;
      const presetDir = getPresetDir(name);

      if (!existsSync(presetDir)) {
        reply.status(404).send({ error: "Preset not found" });
        return;
      }

      // Recursively delete entire directory
      rmSync(presetDir, { recursive: true, force: true });

      return { success: true, message: "Preset deleted successfully" };
    } catch (error: any) {
      console.error("Failed to delete preset:", error);
      reply.status(500).send({ error: error.message || "Failed to delete preset" });
    }
  });

  // Get preset market list
  _app.get("/api/presets/market", async (req: any, reply: any) => {
    try {
      // Use market presets function
      const marketPresets = await getMarketPresets();
      return { presets: marketPresets };
    } catch (error: any) {
      console.error("Failed to get market presets:", error);
      reply.status(500).send({ error: error.message || "Failed to get market presets" });
    }
  });

  // Install preset from GitHub repository by preset name
  _app.post("/api/presets/install/github", async (req: any, reply: any) => {
    try {
      const { presetName } = req.body;

      if (!presetName) {
        reply.status(400).send({ error: "Preset name is required" });
        return;
      }

      // Check if preset is in the marketplace
      const marketPreset = await findMarketPresetByName(presetName);
      if (!marketPreset) {
        reply.status(400).send({
          error: "Preset not found in marketplace",
          message: `Preset '${presetName}' is not available in the official marketplace. Please check the available presets.`
        });
        return;
      }

      // Get repository from market preset
      if (!marketPreset.repo) {
        reply.status(400).send({
          error: "Invalid preset data",
          message: `Preset '${presetName}' does not have repository information`
        });
        return;
      }

      // Parse GitHub repository URL
      const githubRepoMatch = marketPreset.repo.match(/(?:github\.com[:/]|^)([^/]+)\/([^/\s#]+?)(?:\.git)?$/);
      if (!githubRepoMatch) {
        reply.status(400).send({ error: "Invalid GitHub repository URL" });
        return;
      }

      const [, owner, repoName] = githubRepoMatch;

      // Use preset name from market
      const installedPresetName = marketPreset.name || presetName;

      // Check if already installed BEFORE downloading
      if (await isPresetInstalled(installedPresetName)) {
        reply.status(409).send({
          error: "Preset already installed",
          message: `Preset '${installedPresetName}' is already installed. To update or reconfigure, please delete it first using the delete button.`,
          presetName: installedPresetName
        });
        return;
      }

      // Download GitHub repository ZIP file
      const downloadUrl = `https://github.com/${owner}/${repoName}/archive/refs/heads/main.zip`;
      const tempFile = await downloadPresetToTemp(downloadUrl);

      // Load preset to validate structure
      const preset = await loadPresetFromZip(tempFile);

      // Double-check if already installed (in case of race condition)
      if (await isPresetInstalled(installedPresetName)) {
        unlinkSync(tempFile);
        reply.status(409).send({
          error: "Preset already installed",
          message: `Preset '${installedPresetName}' was installed while downloading. Please try again.`,
          presetName: installedPresetName
        });
        return;
      }

      // Extract to target directory
      const targetDir = getPresetDir(installedPresetName);
      await extractPreset(tempFile, targetDir);

      // Read manifest and add repo information
      const manifest = await readManifestFromDir(targetDir);

      // Add repo information to manifest from market data
      manifest.repository = marketPreset.repo;
      if (marketPreset.url) {
        manifest.source = marketPreset.url;
      }

      // Save updated manifest
      await saveManifest(installedPresetName, manifest);

      // Clean up temp file
      unlinkSync(tempFile);

      return {
        success: true,
        presetName: installedPresetName,
        preset: {
          ...preset.metadata,
          installed: true,
        }
      };
    } catch (error: any) {
      console.error("Failed to install preset from GitHub:", error);
      reply.status(500).send({ error: error.message || "Failed to install preset from GitHub" });
    }
  });

  // Helper function: Load preset from ZIP
  async function loadPresetFromZip(zipFile: string): Promise<PresetFile> {
    const zip = new AdmZip(zipFile);

    // First try to find manifest.json in root directory
    let entry = zip.getEntry('manifest.json');

    // If not in root, try to find in subdirectories (handle GitHub repo archive structure)
    if (!entry) {
      const entries = zip.getEntries();
      // Find any manifest.json file
      entry = entries.find(e => e.entryName.includes('manifest.json')) || null;
    }

    if (!entry) {
      throw new Error('Invalid preset file: manifest.json not found');
    }

    const manifest = JSON.parse(entry.getData().toString('utf-8')) as ManifestFile;
    return manifestToPresetFile(manifest);
  }

  // ---------------------------------------------------------------------
  // Provider plugins (docs/design/provider-plugins.md)
  // ---------------------------------------------------------------------

  // Install manifest for the UI: loaded plugins, their cards and locale bundles.
  _app.get("/api/plugins", async () => {
    return { plugins: describeInstalledPlugins(HOME_DIR, server.pluginRegistry) };
  });

  // One-click install (marketplace) lives in plugin-install-routes.ts: the
  // same validated install as the CLI's `ccr plugin add` (strict npm-name
  // allowlist → npm pack --ignore-scripts, 30s bound, throwaway credential
  // env → archive caps → payload validation → staged atomic swap → upsert
  // plugins.json), behind a local-only guard. Nothing hot-loads: the caller
  // restarts via the existing POST /api/restart flow.
  registerPluginMarketRoutes(_app, {
    configDir: HOME_DIR,
    configuredPort: Number(config.PORT) || 3456,
    // Optional install-registry override (private/air-gapped registries and
    // hermetic evidence runs). Never carries credentials: the npm child runs
    // with a throwaway userconfig, so this URL must be a plain http(s) URL.
    registry: typeof config.CCR_PLUGIN_NPM_REGISTRY === "string" && /^https?:\/\//.test(config.CCR_PLUGIN_NPM_REGISTRY)
      ? config.CCR_PLUGIN_NPM_REGISTRY
      : undefined,
  });

  // Auth remains the normal CCR request pipeline. Only the explicitly declared,
  // successfully activated single-file JS card is public content; no disk path
  // from the request is opened, and private files/symlink swaps cannot leak.
  _app.get("/plugins/:name/:file", async (req: any, reply: any) => {
    const { name, file } = req.params as { name: string; file: string };
    const card = server.pluginRegistry.getPublicCard(name, file);
    if (!card) return reply.status(404).send({ error: "plugin_not_found" });
    reply.header("Content-Type", "application/javascript; charset=utf-8");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cache-Control", "no-store");
    return reply.send(card);
  });

  // Plugins that registered admin routes during activation hook in here —
  // after all built-in routes, so /api/<name>/* cannot shadow them. The
  // registrations run against the Fastify app (the Server wrapper has no
  // route methods).
  await server.pluginRegistry.registerAllRoutes(server.app ?? server);

  return server;
}
