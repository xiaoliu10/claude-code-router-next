import type { ClientApplyResponse, ClientId, ClientStatus, Config, ManualProbeResponse, ProjectConfigEntry, ProjectTakeoverClientId, ProjectsResponse, ProviderHealthResponse, ProviderQuotaResponse } from '@/types';
import type { GeminiOauthDisconnectResponse, GeminiOauthLoginPollResponse, GeminiOauthLoginStartResponse, GeminiOauthStatusResponse, GeminiOauthSyncResponse, PluginInfo } from '@/types';
import { isSameOriginCardUrl, sanitizePluginErrorCode } from '../utils/plugin-card.ts';

export interface ConfigSnapshot {
  config: Config;
  revision: string | null;
}

/**
 * POST /api/restart answers 409 with code `desktop_managed_service` when the
 * gateway is owned by CCR Desktop. The save before it has already succeeded,
 * so callers use this to show a restart-from-desktop hint instead of the
 * misleading generic "save and restart failed" error.
 */
export function isDesktopManagedRestartError(error: unknown): boolean {
  return !!error
    && typeof error === 'object'
    && (error as { code?: unknown }).code === 'desktop_managed_service';
}

// API Client Class for handling requests with baseUrl and apikey authentication
class ApiClient {
  private baseUrl: string;
  private apiKey: string;
  private tempApiKey: string | null;
  private configWrites = 0;
  private managedProviderBusy = false;

  // Shared with top-level Save: a stale full-config write must not race a
  // managed import/disconnect, including the subsequent config reconciliation.
  acquireProviderManagement(): (() => void) | null {
    if (this.managedProviderBusy || this.configWrites > 0) return null;
    this.managedProviderBusy = true;
    return () => { this.managedProviderBusy = false; };
  }

  constructor(baseUrl: string = '/api', apiKey: string = '') {
    this.baseUrl = baseUrl;
    // Load API key from localStorage if available
    this.apiKey = apiKey || localStorage.getItem('apiKey') || '';
    // Load temp API key from URL if available
    this.tempApiKey = new URLSearchParams(window.location.search).get('tempApiKey');
  }

  // Update base URL
  setBaseUrl(url: string) {
    this.baseUrl = url;
  }

  // Update API key
  setApiKey(apiKey: string) {
    this.apiKey = apiKey;
    // Save API key to localStorage
    if (apiKey) {
      localStorage.setItem('apiKey', apiKey);
    } else {
      localStorage.removeItem('apiKey');
    }
  }

  // Update temp API key
  setTempApiKey(tempApiKey: string | null) {
    this.tempApiKey = tempApiKey;
  }

  // Create headers with API key authentication
  private createHeaders(contentType: string = 'application/json'): HeadersInit {
    const headers: Record<string, string> = {
      'Accept': 'application/json',
    };

    // Use temp API key if available, otherwise use regular API key
    if (this.tempApiKey) {
      headers['X-Temp-API-Key'] = this.tempApiKey;
    } else if (this.apiKey) {
      headers['X-API-Key'] = this.apiKey;
    }

    if (contentType) {
      headers['Content-Type'] = contentType;
    }

    return headers;
  }

  // Generic fetch wrapper with base URL and authentication.
  // An optional `timeoutMs` on `options` aborts the request after that many
  // milliseconds so a hung server can't leave the caller pending forever.
  private async apiFetch<T>(endpoint: string, options: RequestInit & { timeoutMs?: number; plugin?: string } = {}, onResponse?: (response: Response) => void): Promise<T> {
    const url = `${this.baseUrl}${endpoint}`;
    const pluginName = (options as any).plugin as string | undefined;
    const isPluginApi = typeof pluginName === 'string' && pluginName.length > 0;
    const { timeoutMs, plugin: _plugin, ...rest } = options;

    const config: RequestInit = {
      ...rest,
      headers: {
        ...this.createHeaders(),
        ...rest.headers,
      },
    };

    if (timeoutMs) {
      const timeout = AbortSignal.timeout(timeoutMs);
      config.signal = config.signal ? AbortSignal.any([config.signal, timeout]) : timeout;
    }

    try {
      const response = await fetch(url, config);

      // Handle 401 Unauthorized responses
      if (response.status === 401) {
        // Remove API key when it's invalid
        localStorage.removeItem('apiKey');
        // Redirect to login page if not already there
        // For memory router, we need to use the router instance
        // We'll dispatch a custom event that the app can listen to
        window.dispatchEvent(new CustomEvent('unauthorized'));
        // Reject with the message the callers already match on (App checkAuth
        // navigates to /login; ConfigProvider suppresses the error banner).
        // This used to be a promise that never settled, which left the app
        // spinning on a loading placeholder forever when the very first
        // config read was 401 — the event listener had nothing to render.
        if (isPluginApi) throw Object.assign(new Error('Plugin request failed'), { reason: 'request_failed', plugin: pluginName });
        throw Object.assign(new Error('Unauthorized'), { status: 401 });
      }

      if (!response.ok && isPluginApi) {
        // Plugin cards own their error codes; the host passes through only a
        // well-formed code token (never the raw message) so an upstream string
        // can't reach the DOM through this boundary.
        let code = 'request_failed';
        try {
          const data = await response.json();
          const candidate = sanitizePluginErrorCode(data.reason ?? data.error);
          if (candidate) code = candidate;
        } catch { /* use the safe default */ }
        // status rides along so cards can tell a route-absent 404 (older
        // gateway/plugin) from a transport failure — the message never does.
        throw Object.assign(new Error(`Plugin ${pluginName} request failed`), { reason: code, plugin: pluginName, status: response.status });
      }

      if (!response.ok) {
        // Try to get detailed error message from response body
        let errorMessage = `API request failed: ${response.status} ${response.statusText}`;
        let errorCode: string | undefined;
        try {
          const errorData = await response.json();
          if (errorData.error || errorData.message) {
            errorMessage = errorData.message || errorData.error || errorMessage;
          }
          if (typeof errorData.code === 'string' && errorData.code) {
            errorCode = errorData.code;
          }
        } catch {
          // If parsing fails, use default error message
        }
        throw Object.assign(new Error(errorMessage), { status: response.status, code: errorCode });
      }

      onResponse?.(response);
      if (response.status === 204) {
        return {} as T;
      }

      const text = await response.text();
      return text ? JSON.parse(text) : ({} as T);

    } catch (error) {
      if (isPluginApi) {
        const reason = error instanceof DOMException && error.name === 'TimeoutError'
          ? 'request_failed'
          : error && typeof error === 'object' && 'reason' in error && typeof error.reason === 'string'
            ? error.reason : 'request_failed';
        throw Object.assign(new Error(`Plugin ${pluginName} request failed`), { reason, plugin: pluginName,
          timedOut: error instanceof DOMException && error.name === 'TimeoutError' });
      }
      console.error('API request error:', error);
      throw error;
    }
  }

  /**
   * Fetch the installed provider-plugin manifest from /api/plugins.
   */
  getPlugins(): Promise<{ plugins: PluginInfo[] }> {
    return this.get<{ plugins: PluginInfo[] }>('/plugins', ApiClient.MANAGEMENT_READ_TIMEOUT_MS);
  }

  /**
   * Marketplace catalog: installable provider plugins from the npm registry
   * (marker keyword), merged/deduped and annotated with installed state.
   * A registry outage resolves with an empty list + warning — never throws
   * raw upstream errors into the UI.
   */
  getPluginCatalog(): Promise<{ ok: true; plugins: import('@/types').PluginMarketCatalogEntry[]; warning?: string }> {
    return this.get('/plugins/catalog', ApiClient.MANAGEMENT_READ_TIMEOUT_MS);
  }

  /**
   * One-click install via the local-only POST /api/plugins/install. Same
   * validated install as the CLI; the response's restartRequired is always
   * true — activation requires the existing restart flow.
   */
  installPlugin(name: string, force = false): Promise<{ ok: true; name: string; version: string; restartRequired: boolean }> {
    return this.post('/plugins/install', { name, force }, 60_000);
  }

  /**
   * Authenticated, sanitized fetch for provider-plugin cards. Cards never call
   * fetch() directly: the host supplies this bridge so API-key handling, the
   * 401 trap and error sanitization stay in exactly one place.
   */
  callPluginApi<T = unknown>(plugin: string, path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
    if (!/^[a-z0-9][a-z0-9-]*$/i.test(plugin)) {
      return Promise.reject(Object.assign(new Error('Plugin request failed'), { reason: 'request_failed' }));
    }
    if (!path.startsWith('/')) path = `/${path}`;
    return this.apiFetch<T>(`/${plugin}${path}`, { ...init, plugin } as any);
  }

  /**
   * Host lane for authenticated card-module loading. A native
   * `import(cardUrl)` cannot attach the admin API key, so on a non-loopback
   * authenticated UI the /plugins/<name>/card.js request failed the global
   * auth middleware (401) and the card silently vanished. The host fetches
   * the declared card URL through this authenticated boundary instead and
   * imports a same-origin Blob URL (see PluginCardArea): the JS endpoint
   * stays fully authenticated, no API key ever appears in a URL and no
   * server-side auth exemption is introduced. The Blob URL is revoked by the
   * caller on cleanup.
   */
  async fetchPluginCardSource(cardUrl: string): Promise<string> {
    const origin = (typeof location !== 'undefined' && location && location.origin) || '';
    if (!isSameOriginCardUrl(cardUrl, origin)) {
      // Never send admin credentials to a non same-origin target.
      throw new Error('Refusing to load a plugin card from a non same-origin URL');
    }
    const response = await fetch(cardUrl, { headers: this.createHeaders(''), credentials: 'same-origin' });
    if (response.status === 401) {
      localStorage.removeItem('apiKey');
      window.dispatchEvent(new CustomEvent('unauthorized'));
      throw new Error('Plugin card request failed: unauthorized');
    }
    if (!response.ok) {
      throw new Error(`Plugin card request failed: ${response.status} ${response.statusText}`);
    }
    return response.text();
  }

  // GET request
  async get<T>(endpoint: string, timeoutMs?: number): Promise<T> {
    return this.apiFetch<T>(endpoint, {
      method: 'GET',
      timeoutMs,
    });
  }

  // POST request
  async post<T>(endpoint: string, data: unknown, timeoutMs?: number): Promise<T> {
    return this.apiFetch<T>(endpoint, {
      method: 'POST',
      body: JSON.stringify(data),
      timeoutMs,
    });
  }

  // PUT request
  async put<T>(endpoint: string, data: unknown): Promise<T> {
    return this.apiFetch<T>(endpoint, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  // PATCH request
  async patch<T>(endpoint: string, data: unknown): Promise<T> {
    return this.apiFetch<T>(endpoint, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  // DELETE request
  async delete<T>(endpoint: string, body?: any): Promise<T> {
    return this.apiFetch<T>(endpoint, {
      method: 'DELETE',
      body: JSON.stringify(body || {}),
    });
  }

  // API methods for configuration
  // Get current configuration
  async getConfig(): Promise<Config> {
    return this.get<Config>('/config');
  }

  async getConfigSnapshot(): Promise<ConfigSnapshot> {
    let revision: string | null = null;
    const config = await this.apiFetch<Config>('/config', { method: 'GET', timeoutMs: ApiClient.CONFIG_READ_TIMEOUT_MS }, response => {
      revision = response.headers.get('X-CCR-Config-Revision');
    });
    return { config, revision };
  }

  // Update entire configuration
  async updateConfig(config: Config, revision: string | null, mode: "form" | "raw" = "form"): Promise<{ success: boolean; message?: string }> {
    if (this.managedProviderBusy) return { success: false };
    if (!revision || !/^[a-f0-9]{64}$/.test(revision)) {
      throw new Error('Missing configuration revision');
    }
    this.configWrites += 1;
    try {
      return await this.apiFetch<{ success: boolean; message?: string }>('/config', {
        method: 'PUT', body: JSON.stringify({ revision, config }),
        headers: mode === 'form' ? { 'X-CCR-Preserve-Quota-Credentials': '1' } : {},
      });
    } finally {
      this.configWrites -= 1;
    }
  }

  // Restart service
  async restartService(): Promise<unknown> {
    return this.post<void>('/restart', {});
  }

  // Check for updates
  async checkForUpdates(): Promise<{ hasUpdate: boolean; latestVersion?: string; changelog?: string }> {
    return this.get<{ hasUpdate: boolean; latestVersion?: string; changelog?: string }>('/update/check');
  }

  // Perform update. The npm global install can take minutes, so cap the
  // request at 5 min to match the backend exec timeout and avoid an
  // indefinite hang in the UI.
  async performUpdate(): Promise<{ success: boolean; restarting?: boolean; message: string }> {
    return this.post<{ success: boolean; restarting?: boolean; message: string }>('/update/perform', {}, 300_000);
  }

  // Get log files list
  async getLogFiles(): Promise<Array<{ name: string; path: string; size: number; lastModified: string }>> {
    return this.get<Array<{ name: string; path: string; size: number; lastModified: string }>>('/logs/files');
  }

  // Get logs from specific file
  async getLogs(filePath: string): Promise<string[]> {
    return this.get<string[]>(`/logs?file=${encodeURIComponent(filePath)}`);
  }

  // Clear logs from specific file
  async clearLogs(filePath: string): Promise<void> {
    return this.delete<void>(`/logs?file=${encodeURIComponent(filePath)}`);
  }

  // Get debug log status
  async getDebugLogStatus(): Promise<{ enabled: boolean }> {
    return this.get<{ enabled: boolean }>('/debug-log');
  }

  // Toggle debug log
  async setDebugLogStatus(enabled: boolean): Promise<{ enabled: boolean }> {
    return this.put<{ enabled: boolean }>('/debug-log', { enabled });
  }

  // ========== Client Integrations API methods ==========

  async getClients(): Promise<{ clients: ClientStatus[] }> {
    return this.get<{ clients: ClientStatus[] }>('/clients');
  }

  async applyClients(enabled: ClientId[]): Promise<ClientApplyResponse> {
    return this.post<ClientApplyResponse>('/clients/apply', { enabled });
  }

  async enableClient(id: ClientId): Promise<ClientApplyResponse> {
    return this.post<ClientApplyResponse>(`/clients/${encodeURIComponent(id)}/enable`, {});
  }

  async disableClient(id: ClientId): Promise<ClientApplyResponse> {
    return this.post<ClientApplyResponse>(`/clients/${encodeURIComponent(id)}/disable`, {});
  }

  async restoreClient(id: ClientId): Promise<ClientApplyResponse> {
    return this.post<ClientApplyResponse>(`/clients/${encodeURIComponent(id)}/restore`, {});
  }

  // ========== Project-Level Configuration API methods ==========

  async getProjects(): Promise<ProjectsResponse> {
    return this.get<ProjectsResponse>('/projects');
  }

  async addProject(path: string): Promise<ProjectConfigEntry> {
    return this.post<ProjectConfigEntry>('/projects', { path });
  }

  async updateProject(id: string, Router: Record<string, any>): Promise<ProjectConfigEntry> {
    return this.put<ProjectConfigEntry>(`/projects/${encodeURIComponent(id)}`, { Router });
  }

  async deleteProject(id: string): Promise<{ success: boolean }> {
    return this.delete<{ success: boolean }>(`/projects/${encodeURIComponent(id)}`);
  }

  async setProjectTakeover(id: string, clients: ProjectTakeoverClientId[]): Promise<{ id: string; path: string; ccrTakeover: boolean; ccrTakeoverClients: ProjectTakeoverClientId[] }> {
    return this.put<{ id: string; path: string; ccrTakeover: boolean; ccrTakeoverClients: ProjectTakeoverClientId[] }>(`/projects/${encodeURIComponent(id)}/takeover`, { clients });
  }

  // ========== Usage Statistics API methods ==========

  // Get usage records with summary
  async getUsage(params?: {
    startDate?: string; endDate?: string; model?: string; route?: string;
    provider?: string; scenario?: string; clientType?: string; sessionId?: string;
    status?: "success" | "error";
    page?: number; pageSize?: number;
  }): Promise<{ records: any[]; summary: any; total: number; page: number; pageSize: number }> {
    const query = new URLSearchParams();
    if (params) {
      Object.entries(params).forEach(([k, v]) => { if (v != null) query.set(k, String(v)); });
    }
    const qs = query.toString();
    return this.get(`/usage${qs ? '?' + qs : ''}`);
  }

  // Get usage summary only
  async getUsageSummary(params?: { startDate?: string; endDate?: string; status?: "success" | "error" }): Promise<any> {
    const query = new URLSearchParams();
    if (params) {
      Object.entries(params).forEach(([k, v]) => { if (v != null) query.set(k, String(v)); });
    }
    const qs = query.toString();
    return this.get(`/usage/summary${qs ? '?' + qs : ''}`);
  }

  // Clear usage data
  async clearUsage(beforeDate?: string): Promise<{ success: boolean; message: string }> {
    const qs = beforeDate ? `?beforeDate=${encodeURIComponent(beforeDate)}` : '';
    return this.delete(`/usage${qs}`);
  }

  // ========== Preset API methods ==========

  // Get presets list
  async getPresets(): Promise<{ presets: Array<any> }> {
    return this.get<{ presets: Array<any> }>('/presets');
  }

  // Get preset details
  async getPreset(name: string): Promise<any> {
    return this.get<any>(`/presets/${encodeURIComponent(name)}`);
  }

  // Install preset from URL
  async installPresetFromUrl(url: string, name?: string): Promise<any> {
    return this.post<any>('/presets/install', { url, name });
  }

  // Upload preset file
  async uploadPresetFile(file: File, name?: string): Promise<any> {
    const formData = new FormData();
    formData.append('file', file);
    if (name) {
      formData.append('name', name);
    }

    const url = `${this.baseUrl}/presets/upload`;

    const headers: Record<string, string> = {
      'Accept': 'application/json',
    };

    // Use temp API key if available, otherwise use regular API key
    if (this.tempApiKey) {
      headers['X-Temp-API-Key'] = this.tempApiKey;
    } else if (this.apiKey) {
      headers['X-API-Key'] = this.apiKey;
    }

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: formData,
    });

    if (response.status === 401) {
      localStorage.removeItem('apiKey');
      window.dispatchEvent(new CustomEvent('unauthorized'));
      return new Promise(() => {}) as any;
    }

    if (!response.ok) {
      throw new Error(`Failed to upload preset: ${response.status} ${response.statusText}`);
    }

    return response.json();
  }

  // Apply preset (configure sensitive fields)
  async applyPreset(name: string, secrets: Record<string, string>): Promise<any> {
    return this.post<any>(`/presets/${encodeURIComponent(name)}/apply`, { secrets });
  }

  // Delete preset
  async deletePreset(name: string): Promise<any> {
    return this.delete<any>(`/presets/${encodeURIComponent(name)}`, {});
  }

  // Get market presets
  async getMarketPresets(): Promise<{ presets: Array<any> }> {
    return this.get<{ presets: Array<any> }>('/presets/market');
  }

  // Install preset from GitHub repository
  async installPresetFromGitHub(repo: string, name?: string): Promise<any> {
    return this.post<any>('/presets/install/github', { repo, name });
  }

  // ========== Provider Health API methods ==========

  // Local UI timeout for management reads. These endpoints serve cached data,
  // so the cap only guards against a hung server; it is NOT the slow-network
  // signal (that comes from the server-side probe telemetry).
  private static readonly MANAGEMENT_READ_TIMEOUT_MS = 10_000;
  // The initial config read renders the whole app; a hung request used to
  // leave an eternal loading placeholder. Bounded so it degrades to a
  // visible error (and a refresh) instead. Generous because a busy gateway
  // has been observed serving this endpoint in >10 s under a 429 retry
  // storm; aborting at 10 s would turn a slow success into an error.
  private static readonly CONFIG_READ_TIMEOUT_MS = 15_000;

  // Get provider health status (circuit-breaker states + probe telemetry)
  async getProviderHealth(): Promise<ProviderHealthResponse> {
    return this.get<ProviderHealthResponse>(
      '/providers/health',
      ApiClient.MANAGEMENT_READ_TIMEOUT_MS,
    );
  }

  // Get provider quota usage (5h and 7d windows)
  async getProviderQuota(): Promise<ProviderQuotaResponse> {
    return this.get<ProviderQuotaResponse>(
      '/providers/quota',
      ApiClient.MANAGEMENT_READ_TIMEOUT_MS,
    );
  }

  // ========== Gemini subscription (Antigravity OAuth) provider API methods ==========

  // Local status only: no polling, no upstream call, no token field of any kind.
  getGeminiOauthStatus(): Promise<GeminiOauthStatusResponse> {
    return this.callPluginApi('gemini-oauth', '/status', { method: 'GET', timeoutMs: ApiClient.MANAGEMENT_READ_TIMEOUT_MS });
  }

  // Opens one loopback callback server with a 10 minute TTL. Called ONLY after
  // the user confirmed the risk dialog — never on mount, never automatically.
  startGeminiOauthLogin(): Promise<GeminiOauthLoginStartResponse> {
    return this.callPluginApi('gemini-oauth', '/login/start', { method: 'POST', body: '{}', timeoutMs: 30_000 });
  }

  pollGeminiOauthLogin(loginId: string, signal: AbortSignal): Promise<GeminiOauthLoginPollResponse> {
    return this.callPluginApi('gemini-oauth', '/login/poll', {
      method: 'POST', body: JSON.stringify({ loginId }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
  }

  cancelGeminiOauthLogin(loginId: string): Promise<{ ok?: boolean; success?: boolean }> {
    return this.callPluginApi('gemini-oauth', '/login/cancel', { method: 'POST', body: JSON.stringify({ loginId }), timeoutMs: 30_000 });
  }

  // Re-reads the available model list; a failure keeps the previous models.
  syncGeminiOauthModels(): Promise<GeminiOauthSyncResponse> {
    return this.callPluginApi('gemini-oauth', '/sync', { method: 'POST', body: '{}', timeoutMs: 60_000 });
  }

  // Deletes the managed provider and the private credential file. Router
  // references are preserved and may stop working; CCR says so in the UI.
  disconnectGeminiOauth(): Promise<GeminiOauthDisconnectResponse> {
    return this.callPluginApi('gemini-oauth', '/disconnect', { method: 'POST', body: '{}', timeoutMs: 30_000 });
  }

  async probeProvider(providerName: string): Promise<ManualProbeResponse> {
    return this.post<ManualProbeResponse>('/providers/probe', { providerName });
  }

  async probeAllProviders(): Promise<{
    results: Array<Omit<ManualProbeResponse, 'timestamp'>>;
    successCount: number;
    total: number;
    timestamp: string;
  }> {
    return this.post<{
      results: Array<Omit<ManualProbeResponse, 'timestamp'>>;
      successCount: number;
      total: number;
      timestamp: string;
    }>('/providers/probe-all', {});
  }
}

// Create a default instance of the API client
export const api = new ApiClient();

// Export the class for creating custom instances
export default ApiClient;
