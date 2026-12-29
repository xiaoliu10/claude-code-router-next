import { clearCodexRouterRefs } from "./router";
/** Self-contained Codex DOM card: no React, no host runtime imports, no
 * direct fetch, no Codex CLI code. Everything state/network/config related
 * flows through the host card capabilities (PluginCardMountProps, type-only).
 *
 * Visual contract: the card renders inside the host settings page and styles
 * itself exclusively with the host stylesheet's utilities — the same class
 * vocabulary as the Gemini/WorkBuddy plugin cards (glass card, host button/
 * badge hierarchies, inline lucide svg paths). No inline cssText, no raw
 * borders, no innerHTML — every dynamic string crosses via textContent and
 * every error is a stable, sanitized code.
 *
 * Lifecycle: one explicit user action at a time under the shared management
 * lease (login/sync/disconnect/model hide/restore), the service-tier flip and
 * quota refresh run lease-free, quota auto-reads once per
 * mount behind a valid-only TTL cache with a manual refresh, host disabled
 * flips re-render in place (never a remount), and unmount cancels the login
 * session and all loops while a deferred mutation keeps the lease until it
 * settles.
 */
import type { PluginCardMountProps } from "../../../ui/src/utils/plugin-card";
import type {
  CodexLoginPollView, CodexLoginStartView, CodexStatusView, CodexUsageView,
  CodexResetCreditsView, CodexResetCreditView, CodexServiceTierSetting,
} from "./card-types";
import {
  CODEX_PROVIDER_NAME, CODEX_SERVICE_TIERS, clearCodexUsageCache,
  codexConnected, codexStateKey, codexWindowUnit, formatCodexClock,
  freshCodexUsage, isCodexServiceTierSetting, isValidCodexCallbackUrl,
  maskCodexAccountId, mergeCodexProvider, parseCodexLoginPoll,
  parseCodexLoginStart, parseCodexMutation, parseCodexServiceTier,
  parseCodexStatus, parseCodexUsage, parseCodexResetCredits,
  parseCodexResetConsume, rememberCodexUsage, sanitizeCodexErrorCode,
} from "./card-types";
import { codexLocales } from "./locales";

/** Stable local sentinel for a poll request that hit its transport timeout.
 * Not a server verdict and never rendered: the login loop retries within the
 * authorization deadline instead of aborting the whole login. */
const CODEX_POLL_TIMEOUT = "codex_poll_timeout";

function isCodexPollTimeout(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as { reason?: unknown }).reason === CODEX_POLL_TIMEOUT;
}

// ---------------------------------------------------------------------------
// Sequential browser login (callback poll + paste fallback), bounded
// ---------------------------------------------------------------------------

interface CodexLoginApi {
  start(): Promise<CodexLoginStartView>;
  poll(loginId: string, signal: AbortSignal): Promise<CodexLoginPollView>;
  complete(loginId: string, callbackUrl: string): Promise<CodexLoginPollView>;
  cancel(loginId: string): Promise<unknown>;
}

export interface CodexLoginSession {
  /** Resolves with the connected poll (or null when cancelled/superseded);
   * throws a stable-reason error on expiry or terminal server failure. */
  done: Promise<CodexLoginPollView | null>;
  /** Abort + invalidate the server job (idempotent, sequential). */
  cancel(): Promise<void>;
  /**
   * Submit a pasted callback URL. Executed BY the sequential loop as its next
   * step — never a second concurrent exchange. Resolves with the complete
   * response, or null when the session is already gone (the loop keeps
   * polling, so a callback that actually landed still heals via poll).
   */
  submitCallback(callbackUrl: string): Promise<CodexLoginPollView | null>;
}

/** One explicit login only. The poll loop is strictly sequential, bounded by
 * the server's expiresAt and a local hard cap, whichever is earlier. */
export function createCodexLogin(
  api: CodexLoginApi,
  onReady: (login: CodexLoginStartView) => void,
  timing = { intervalMs: 1_200, deadlineMs: 600_000 },
): CodexLoginSession {
  const controller = new AbortController();
  let job: CodexLoginStartView | null = null;
  let cancellation: Promise<unknown> | null = null;
  let expired = false;
  let pasteUrl: string | null = null;
  let pasteWaiter: ((result: CodexLoginPollView | null) => void) | null = null;
  let startedAt = 0;
  const wakeListeners = new Set<() => void>();

  const invalidate = (): Promise<unknown> => {
    if (!job) return Promise.resolve();
    return cancellation ??= api.cancel(job.loginId).catch(() => undefined);
  };
  const cancel = async (): Promise<void> => {
    controller.abort();
    resolvePasteWaiter(null);
    await invalidate();
  };
  /** Closure-narrowing-safe: resolve a pending pasted callback exactly once. */
  const resolvePasteWaiter = (result: CodexLoginPollView | null): void => {
    const waiter = pasteWaiter;
    pasteWaiter = null;
    waiter?.(result);
  };
  /** Paste submission rides the same loop: flag + wake, never a new request lane. */
  const submitCallback = (callbackUrl: string): Promise<CodexLoginPollView | null> => {
    if (!job || controller.signal.aborted) return Promise.resolve(null);
    return new Promise(resolve => {
      pasteUrl = callbackUrl;
      pasteWaiter?.(null); // a previous, unanswered paste is superseded
      pasteWaiter = resolve;
      for (const wake of [...wakeListeners]) wake(); // don't sit out the poll interval
    });
  };
  const hardDeadline = (login: CodexLoginStartView): number =>
    Math.min(login.expiresAt, startedAt + timing.deadlineMs);

  const done = (async (): Promise<CodexLoginPollView | null> => {
    let connected = false;
    try {
      startedAt = Date.now();
      const start = await api.start();
      const parsed = parseCodexLoginStart(start);
      if (!parsed) throw Object.assign(new Error("invalid login response"), { reason: "login_invalid_response" });
      job = parsed;
      // A cancel that raced the in-flight start must still invalidate the
      // freshly created server-side job — otherwise it parks in the server's
      // pending set until its full TTL and every retry gets login_busy.
      if (controller.signal.aborted) { await invalidate(); return null; }
      onReady(job);
      while (!controller.signal.aborted) {
        if (Date.now() >= hardDeadline(job)) { expired = true; break; }
        // Pop the paste pair BEFORE awaiting so a second paste submitted
        // mid-flight waits for the next iteration instead of stealing this
        // response — the loop stays the only request lane in existence.
        // Explicit annotation: TS cannot see closure-side assignments to
        // pasteWaiter and would otherwise narrow `waiter` to `null`.
        const paste: { url: string; waiter: ((result: CodexLoginPollView | null) => void) | null } | null =
          pasteUrl !== null ? { url: pasteUrl, waiter: pasteWaiter } : null;
        if (paste) { pasteUrl = null; pasteWaiter = null; }
        let result: CodexLoginPollView;
        try {
          result = paste
            ? await api.complete(job.loginId, paste.url)
            : await api.poll(job.loginId, controller.signal);
        } catch (error) {
          if (controller.signal.aborted) { paste?.waiter?.(null); break; }
          if (isCodexPollTimeout(error) || paste) {
            // A timed-out poll — or a paste whose request died in flight —
            // must not kill the authorization: keep polling and the server
            // verdict (connected/expired) still arrives. The paste waiter is
            // released so the UI can accept another paste.
            paste?.waiter?.(null);
            if (Date.now() >= hardDeadline(job)) { expired = true; break; }
            await wait(timing.intervalMs, controller.signal, wakeListeners);
            continue;
          }
          throw error;
        }
        if (controller.signal.aborted) { paste?.waiter?.(null); break; }
        // Fail closed on malformed payloads: an unparseable response is a
        // transient anomaly — retry within the deadline, never act on it.
        const validated = parseCodexLoginPoll(result);
        if (!validated) {
          paste?.waiter?.(null);
          if (Date.now() >= hardDeadline(job)) { expired = true; break; }
          await wait(timing.intervalMs, controller.signal, wakeListeners);
          continue;
        }
        result = validated;
        paste?.waiter?.(result); // the waiter already received the terminal poll view
        if (result.status === "connected") { connected = true; return result; }
        if (result.status === "cancelled") return null;
        if (result.status === "expired") { expired = true; break; }
        if (result.status === "error" && !paste) {
          // A terminal poll error is a server verdict (stable code only).
          throw Object.assign(new Error("login failed"), {
            reason: sanitizeCodexErrorCode(result.error) ?? "login_failed",
          });
        }
        // pending — or a rejected paste (the waiter already surfaced it; the
        // user may paste again while the session stays alive).
        await wait(timing.intervalMs, controller.signal, wakeListeners);
      }
      return null;
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      return null;
    } finally {
      // Never leave a pasted callback hanging: expiry/cancel resolves it null.
      resolvePasteWaiter(null);
      if (!connected) await invalidate();
      if (expired) throw Object.assign(new Error("login expired"), { reason: "login_expired" });
    }
  })();
  return { done, cancel, submitCallback };
}

function wait(ms: number, signal: AbortSignal, wakeListeners?: Set<() => void>): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (wake) wakeListeners?.delete(wake);
    };
    const abort = () => { cleanup(); reject(new Error("cancelled")); };
    const wake = () => { cleanup(); resolve(); }; // a paste arrival ends the wait early
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
    wakeListeners?.add(wake);
    if (signal.aborted) { abort(); }
  });
}

// ---------------------------------------------------------------------------
// Card
// ---------------------------------------------------------------------------

const mounted = new WeakMap<HTMLElement, () => void>();

type UsagePhase = "idle" | "reading" | "ready" | "unavailable";
type ActionKind = "login" | "sync" | "disconnect" | "usage" | "hide" | "restore" | "reset" | "tier";
/** The one explicit action in flight; `model` scopes hide/restore per chip. */
interface ActiveAction { kind: ActionKind; model?: string }

export function mount(el: HTMLElement, props: PluginCardMountProps): void {
  unmount(el);
  const locale = props.locale.startsWith("zh") ? "zh" : "en";
  const bundle = (props.locales[locale]?.codex ?? codexLocales[locale].codex) as Record<string, any>;
  const t = (key: string, vars: Record<string, unknown> = {}): string => {
    const text = key.split(".").reduce<any>((obj, k) => obj?.[k], bundle);
    return (typeof text === "string" ? text : key).replace(/\{\{(\w+)\}\}/g, (_, name) => String(vars[name] ?? ""));
  };
  /** Stable error code → localized text; unknown/polluted codes stay generic. */
  const errorText = (code: string | null | undefined): string => {
    const safe = sanitizeCodexErrorCode(code);
    if (safe) {
      const text = t(`errors.${safe}`);
      if (!text.startsWith("errors.")) return text;
    }
    return t("errors.request_failed");
  };

  let alive = true;
  let loading = true, loadFailed = false;
  let status: CodexStatusView | null = null;
  let locked = false;            // one action at a time (incl. read-only usage)
  let generation = 0;
  let action: ActiveAction | null = null;
  let errorKey: string | null = null;
  let toast: string | null = null;
  let reconcileFailed = false;
  let confirmDisconnect = false;
  let confirmReset = false;
  // The disconnect confirmation renders as a centered modal appended to
  // document.body — never inside the card, whose .glass-card backdrop-filter
  // would become the fixed overlay's containing block and clip it to the
  // card. render() rebuilds the overlay idempotently (remove-then-append);
  // cancel/confirm re-render without it and unmount removes it outright.
  let confirmOverlay: HTMLElement | null = null;
  const cancelDisconnectConfirm = (): void => {
    // An action in flight keeps the dialog open: the same no-op semantics as
    // the disabled cancel button.
    if (action || !confirmDisconnect) return;
    confirmDisconnect = false;
    render();
  };
  const onConfirmKeydown = (event: { key?: string }): void => {
    if (event?.key === "Escape") cancelDisconnectConfirm();
  };
  const removeConfirmOverlay = (): void => {
    if (!confirmOverlay) return;
    confirmOverlay.remove();
    confirmOverlay = null;
    document.removeEventListener("keydown", onConfirmKeydown);
  };
  // The confirmation is an idempotent intent: a transport failure keeps the
  // same credit target so a user retry re-issues the same confirmation.
  // Reset credits: read-only background listing; null = surface absent. The
  // oldest available credit is the default target (upstream CLI behavior).
  let resetCredits: CodexResetCreditsView | null = null;
  let resetPhase: "idle" | "reading" | "ready" | "unavailable" = "idle";
  // Service tier (follow/standard/priority): read once per mount for any
  // state that renders the account surface. A failed read (an older gateway
  // or plugin without the route, or a transient error) hides the selector
  // quietly; the next mount retries. Saving never reconciles the config
  // draft — the plugin keeps the tier in its own store file.
  let tier: CodexServiceTierSetting | null = null;
  // "unsupported" = the gateway answered 404 (older gateway/plugin without the
  // route): the upgrade hint renders instead of hiding the feature silently.
  let tierPhase: "idle" | "ready" | "unsupported" | "unavailable" = "idle";
  let login: CodexLoginStartView | null = null;
  let cancelling = false;
  let pasteField: HTMLInputElement | null = null;
  let pasteDraft = "";
  let session: ReturnType<typeof createCodexLogin> | null = null;
  let usage: CodexUsageView | null = null;
  let usagePhase: UsagePhase = "idle";
  let usageUpdatedAt: number | null = null;
  let release: (() => void) | null = null;
  let unsubscribeHost: (() => void) | null = null;
  // One-shot deep-link focus: the host navigates here with the managed
  // provider's name; unknown keys are ignored and stay unconsumed.
  let focusPending = props.focusKey === CODEX_PROVIDER_NAME;
  if (focusPending) props.focusKey = null;

  const post = <T,>(path: string, body: unknown = {}, signal?: AbortSignal, timeoutMs = 30_000): Promise<T> =>
    props.callApi<T>(path, { method: "POST", body: JSON.stringify(body), signal, timeoutMs });

  // ---- visual layer (host stylesheet vocabulary; see file header) -----------
  const BUTTON_BASE = "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-xl text-sm font-semibold ring-offset-background transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 active:scale-95";
  const BUTTON_PRIMARY = "bg-primary text-primary-foreground shadow-lg shadow-primary/20 hover:bg-primary/90 hover:shadow-xl hover:shadow-primary/30";
  const BUTTON_OUTLINE = "border border-input bg-input/50 backdrop-blur-md shadow-sm hover:bg-input/80 hover:border-primary/50 hover:shadow-md hover:text-accent-foreground";
  const BUTTON_DESTRUCTIVE = "border border-destructive/50 text-destructive hover:bg-destructive hover:text-destructive-foreground";
  const BADGE_BASE = "inline-flex items-center rounded-lg border px-2.5 py-0.5 text-[10px] font-bold transition-colors";
  const BADGE_OUTLINE = "border-white/10 text-foreground bg-white/5";
  const BADGE_SECONDARY = "border-white/5 bg-white/5 text-muted-foreground";
  // Body-level confirm modal vocabulary (host stylesheet utilities).
  const CONFIRM_OVERLAY_CLASS = "fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4";
  const CONFIRM_TITLE_ID = "codex-disconnect-confirm-title";

  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] => {
    const result = document.createElement(tag);
    if (text !== undefined) result.textContent = text; // Never innerHTML/upstream text.
    return result;
  };
  const styled = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] => {
    const result = node(tag, text);
    if (className) result.className = className;
    return result;
  };
  /** Inline copy of the lucide svg markup (paths only; icons ship as code). */
  const icon = (paths: string[], className: string): SVGSVGElement => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    svg.setAttribute("width", "24");
    svg.setAttribute("height", "24");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", className);
    for (const d of paths) {
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", d);
      svg.appendChild(path);
    }
    return svg;
  };
  const shieldCheckIcon = (className: string) => icon([
    "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
    "m9 12 2 2 4-4",
  ], className);
  const refreshCwIcon = (className: string) => icon([
    "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8",
    "M21 3v5h-5",
    "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16",
    "M8 16H3v5",
  ], className);
  const plugIcon = (className: string) => icon(["M12 22v-5", "M9 8V2", "M15 8V2", "M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"], className);
  const coinsIcon = (className: string) => {
    const svg = icon(["M18.09 10.37A6 6 0 1 1 10.34 18", "M7 6h1v4", "m16.71 13.88.7.71-2.82 2.82"], className);
    const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    circle.setAttribute("cx", "8"); circle.setAttribute("cy", "8"); circle.setAttribute("r", "6");
    svg.insertBefore(circle, svg.firstChild);
    return svg;
  };
  const xIcon = (className: string) => icon(["M18 6 6 18", "m6 6 12 12"], className);

  const badge = (parent: HTMLElement, text: string, variant: "outline" | "secondary", extra = "", role?: string): HTMLElement => {
    const result = styled("span", `${BADGE_BASE} ${variant === "outline" ? BADGE_OUTLINE : BADGE_SECONDARY} ${extra}`, text);
    if (role) result.setAttribute("role", role);
    parent.append(result);
    return result;
  };
  const button = (parent: HTMLElement, text: string, action: () => void, disabled = false, variant: "primary" | "outline" | "destructive" = "outline", extra = "", iconNode?: SVGSVGElement): HTMLButtonElement => {
    const result = styled("button", `${BUTTON_BASE} ${variant === "primary" ? BUTTON_PRIMARY : variant === "destructive" ? BUTTON_DESTRUCTIVE : BUTTON_OUTLINE} ${extra}`, text) as HTMLButtonElement;
    result.type = "button";
    result.disabled = disabled;
    result.onclick = action;
    if (iconNode) result.prepend(iconNode);
    parent.append(result);
    return result;
  };
  const errorAlert = (text: string): HTMLElement => {
    const alert = styled("p", "max-w-md rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-2 text-[11px] font-medium text-red-500", text);
    alert.setAttribute("role", "alert");
    return alert;
  };

  const endBusy = () => {
    release?.(); release = null;
    if (locked) { locked = false; props.onBusy?.(false); }
  };

  const readStatus = async (): Promise<CodexStatusView> => {
    const raw = await props.callApi<unknown>("/status", { timeoutMs: 10_000 });
    const parsed = parseCodexStatus(raw);
    if (!parsed) throw Object.assign(new Error("invalid status"), { reason: "request_failed" });
    return parsed;
  };

  /** Success tail shared by mutating actions: reconcile the managed provider
   * into the host draft; hide also cleans matching Router references,
   * re-read status, then report. A failed draft reconciliation must not
   * suppress the status refresh or the toast — the mutation already persisted
   * server-side; the failure is surfaced separately instead. */
  const settle = async (id: number, hidden?: ReadonlySet<string>, visible: string[] = []): Promise<{ fresh: CodexStatusView | null; reconcileFailed: boolean }> => {
    let failed = false;
    try {
      await props.refreshConfig?.((current: any, server: any) => {
        const merged = mergeCodexProvider(current, server);
        if (hidden && "Router" in merged) merged.Router = clearCodexRouterRefs(merged.Router, hidden, visible[0] ?? null);
        return merged;
      });
    } catch { failed = true; }
    const fresh = await readStatus().catch(() => null);
    if (!alive || generation !== id) return { fresh, reconcileFailed: failed };
    if (fresh) { status = fresh; loadFailed = false; }
    confirmDisconnect = false;
    return { fresh, reconcileFailed: failed };
  };

  const showUsage = (value: CodexUsageView | null, at: number | null) => {
    usage = value;
    usageUpdatedAt = at;
    usagePhase = value ? "ready" : "unavailable";
  };

  const readUsage = async (id: number, background = false) => {
    if (!background) props.onBusy?.(true);
    usagePhase = "reading";
    try {
      const raw = await post<unknown>("/usage", {});
      const parsed = parseCodexUsage(raw);
      rememberCodexUsage(parsed);
      if (alive && generation === id) showUsage(parsed, parsed ? Date.now() : null);
      if (parsed && !background) {
        const fresh = await readStatus().catch(() => null);
        if (fresh && alive && generation === id) status = fresh;
      }
    } catch {
      // A failed read is non-critical: never cached, rendered as a quiet note.
      if (alive && generation === id) showUsage(null, null);
    } finally {
      // Every read balances its own busy signal; only the current generation
      // may reset card-local state (a stale auto-read must not end a manual
      // refresh the user started while it was in flight).
      if (!background) props.onBusy?.(false);
      if (alive && generation === id) {
        locked = false;
        if (action?.kind === "usage") action = null;
      }
      if (alive) render();
    }
  };

  // ---- quota auto-read ------------------------------------------------------
  // Quota is the first thing people look for, so a fresh connected mount reads
  // it ONCE without a click. Values live in a session-scoped TTL cache and
  // only VALID usage is cached — failures and "absent" never suppress a retry
  // on the next visit. The manual refresh button stays the explicit re-read.
  const autoReadUsage = async (): Promise<void> => {
    if (!alive || props.disabled || loading || usagePhase === "ready") return;
    const cached = freshCodexUsage();
    if (cached) { showUsage(cached.value, cached.at); render(); return; }
    // Read-only background read: no management lease, no page-busy signal.
    const id = generation;
    await readUsage(id, true);
  };

  // ---- reset credits (read-only listing; consumption is explicit-only) -----
  // Read once per visit like usage. The listing never mutates anything; the
  // consume endpoint is reached ONLY from the confirmation dialog's button.
  const readResetCredits = async (id: number) => {
    resetPhase = "reading";
    try {
      const raw = await props.callApi<unknown>("/reset-credits", { timeoutMs: 10_000 });
      const parsed = parseCodexResetCredits(raw);
      if (alive && generation === id) {
        resetCredits = parsed;
        resetPhase = parsed ? "ready" : "unavailable";
      }
    } catch {
      if (alive && generation === id) { resetCredits = null; resetPhase = "unavailable"; }
    }
    if (alive) render();
  };

  // ---- service tier ---------------------------------------------------------
  // Read-only mount read plus an explicit save. The tier lives in the plugin's
  // own store: no draft reconciliation, no management lease, no page-busy on
  // the read. A save rides the same single-action lock as every other control.
  const readTier = async (id: number) => {
    if (!alive || tierPhase === "ready") return;
    try {
      const reply = await props.callApi<unknown>("/service-tier", { timeoutMs: 10_000 });
      const parsed = parseCodexServiceTier(reply);
      if (alive && generation === id) {
        if (parsed) { tier = parsed; tierPhase = "ready"; }
        else tierPhase = "unavailable";
      }
    } catch (error) {
      if (alive && generation === id) {
        // The host bridge attaches the HTTP status: 404 means the gateway or
        // the plugin predates the route — show the upgrade hint rather than
        // dropping the feature without a trace.
        tierPhase = (error as { status?: unknown } | null)?.status === 404 ? "unsupported" : "unavailable";
      }
    }
    if (alive && generation === id) render();
  };

  const saveTier = async (id: number, requested: CodexServiceTierSetting) => {
    props.onBusy?.(true);
    try {
      // A 200 reply echoes the applied tier. The host bridge surfaces non-2xx
      // as sanitized codes; both route codes (invalid / write-failed) carry no
      // dedicated copy, so they land on the stable tier failure text.
      const reply = await props.callApi<unknown>("/service-tier", { method: "PUT", body: JSON.stringify({ tier: requested }), timeoutMs: 15_000 });
      const confirmed = parseCodexServiceTier(reply);
      if (!alive || generation !== id) return;
      if (!confirmed) throw new Error("invalid tier reply");
      tier = confirmed;
      // Today's route echoes the validated request verbatim; a future clamp
      // would break that identity — show the truth, but not as a success.
      if (confirmed !== requested) errorKey = "tier_failed";
      else toast = t("tier_saved");
    } catch {
      // The reply was lost (timeout/transport) or the store refused the write
      // — the card cannot tell which. One verification read decides: the
      // requested tier with its toast when the server DID apply it, the
      // truthful (previous) value with the stable failure note otherwise.
      // Desktop re-reads after an uncertain save for the same reason.
      if (alive && generation === id) void verifyTier(id, requested);
    } finally {
      props.onBusy?.(false);
      if (alive && generation === id) {
        locked = false;
        if (action?.kind === "tier") action = null;
        render();
      }
    }
  };

  const verifyTier = async (id: number, requested: CodexServiceTierSetting) => {
    try {
      const reply = await props.callApi<unknown>("/service-tier", { timeoutMs: 10_000 });
      const parsed = parseCodexServiceTier(reply);
      if (!alive || generation !== id) return;
      if (!parsed) {
        // A garbage verify reply (2xx, wrong shape) must still signal: the
        // pre-save value stays and the stable failure note renders.
        errorKey = "tier_failed";
      } else {
        tier = parsed;
        if (parsed === requested) toast = t("tier_saved");
        else errorKey = "tier_failed";
      }
    } catch {
      if (alive && generation === id) errorKey = "tier_failed";
    }
    if (alive && generation === id) render();
  };

  const oldestResetCredit = (): CodexResetCreditView | null => {
    const available = (resetCredits?.credits ?? []).filter(c => c.status === "available");
    if (!available.length) return null;
    // Expired-soonest first (upstream CLI ordering); missing expiry sorts last.
    return available.slice().sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))[0];
  };

  const run = async (kind: ActionKind, argument?: string) => {
    if (!alive || locked || loading || props.disabled) return;
    if (kind === "usage") {
      locked = true;
      action = { kind };
      usagePhase = "reading";
      errorKey = null;
      render();
      return void readUsage(++generation);
    }
    if (kind === "tier") {
      if (!isCodexServiceTierSetting(argument) || argument === tier) return;
      locked = true;
      action = { kind };
      errorKey = null;
      render();
      return void saveTier(++generation, argument);
    }
    if (props.acquireManagement) {
      release = props.acquireManagement();
      if (!release) { errorKey = "config_busy"; render(); return; }
    }
    locked = true;
    const id = ++generation;
    props.onBusy?.(true);
    action = { kind, model: argument };
    errorKey = null;
    toast = null;
    reconcileFailed = false;
    render();
    try {
      if (kind === "reset") {
        // Explicit confirmation only. The credit id was captured when the
        // dialog opened; the backend re-validates availability/identity and
        // the service reuses the pending idempotency key on retry.
        const creditId = argument || undefined;
        const result = parseCodexResetConsume(await post<unknown>("/reset-credits/consume", creditId ? { creditId } : {}, undefined, 60_000));
        if (!alive || generation !== id) return;
        confirmReset = false;
        if (!result) { errorKey = "reset_failed"; return; }
        // Terminal outcomes invalidate both surfaces; the authoritative
        // remaining count comes from a fresh listing, never a local guess.
        if (result.outcome === "reset" || result.outcome === "already_redeemed") {
          clearCodexUsageCache();
          usage = null; usageUpdatedAt = null; usagePhase = "idle";
          resetPhase = "idle";
          void readResetCredits(generation);
          void readUsage(generation, true);
          toast = t(result.outcome === "reset" ? "reset_done" : "reset_already", {
            count: String(result.availableCount ?? resetCredits?.availableCount ?? 0),
          });
        } else if (result.outcome === "no_credit") {
          resetCredits = { credits: [], availableCount: 0 };
          resetPhase = "ready";
          toast = t("reset_none_left");
        } else {
          toast = t("reset_nothing");
        }
        return;
      }
      if (kind === "login") {
        const current = createCodexLogin({
          start: () => post<CodexLoginStartView>("/login/start", {}),
          poll: async (loginId, signal) => {
            try { return await post<CodexLoginPollView>("/login/poll", { loginId }, signal, 35_000); }
            catch (error: any) {
              // Timeout classification is generic in the host; the plugin owns
              // its sequential-login retry sentinel. Cancellation never retries.
              if (!signal.aborted && error?.timedOut === true) {
                throw Object.assign(new Error("Login poll timed out"), { reason: CODEX_POLL_TIMEOUT });
              }
              throw error;
            }
          },
          complete: (loginId, callbackUrl) => post<CodexLoginPollView>("/login/complete", { loginId, callbackUrl }, undefined, 35_000),
          cancel: loginId => post("/login/cancel", { loginId }, undefined, 10_000),
        }, value => {
          if (!alive || generation !== id) { void current.cancel().catch(() => {}); return; }
          login = value;
          // The explicit user action continues: the authorization page opens,
          // and the same URL stays reachable through the rendered action link.
          window.open(value.url, "_blank", "noopener,noreferrer");
          render();
        });
        session = current;
        const connected = await current.done;
        session = null;
        if (!alive || generation !== id) return;
        login = null;
        pasteField = null;
        if (!connected) return; // cancelled (or superseded) — close quietly
        pasteDraft = "";
        // A fresh login may be a DIFFERENT account: the per-page quota cache
        // (and any rendered windows) belong to the previous one. Reset so the
        // card re-reads instead of showing the old plan until the TTL lapses.
        clearCodexUsageCache();
        usage = null; usageUpdatedAt = null; usagePhase = "idle";
        // A fresh login may be a DIFFERENT account: the reset row belongs to
        // the previous one and must not survive.
        resetCredits = null; resetPhase = "idle"; confirmReset = false;
        const { fresh, reconcileFailed: failed } = await settle(id);
        if (!alive || generation !== id) return;
        reconcileFailed = failed;
        toast = fresh?.email ? t("login_success", { email: fresh.email }) : t("login_success_unknown");
        // Read the NEW account's quota in the background (cache was reset above).
        void readUsage(id, true);
        // The tier selector belongs to the fresh session too: a first-ever
        // login never had a mount read (not_connected skips it) and a
        // previously failed read retries here. No-op when already ready.
        void readTier(id);
      } else if (kind === "sync") {
        const result = parseCodexMutation(await post<unknown>("/sync", {}, undefined, 60_000));
        if (!result.success) {
          if (alive && generation === id) errorKey = result.error ?? "sync_failed";
          return;
        }
        const { fresh, reconcileFailed: failed } = await settle(id);
        if (!alive || generation !== id) return;
        reconcileFailed = failed;
        toast = t("synced", { count: result.modelCount ?? result.models?.length ?? 0 });
        if (fresh) usagePhase = "idle"; // plan may have changed; next visit re-reads
        // A failed mount tier read retries after a successful management call.
        void readTier(id);
      } else if (kind === "hide") {
        const model = argument ?? "";
        if (!model) return;
        const result = parseCodexMutation(await post<unknown>("/models/hide", { model }));
        if (!result.success) {
          if (alive && generation === id) errorKey = result.error ?? "hide_failed";
          return;
        }
        // The server persists the blacklist + provider rewrite; settle()
        // reconciles the draft and re-reads the filtered status.
        const { reconcileFailed: failed } = await settle(id, new Set([...(status?.hiddenModels ?? []), model]), result.models ?? []);
        if (!alive || generation !== id) return;
        reconcileFailed = failed;
        toast = t("hidden_toast", { model });
      } else if (kind === "restore") {
        // Captured BEFORE the call: status is refreshed by settle() below.
        const hiddenCount = status?.hiddenModels?.length ?? 0;
        // No model = restore ALL hidden models (workbuddy parity).
        const result = parseCodexMutation(await post<unknown>("/models/restore", argument ? { model: argument } : {}));
        if (!result.success) {
          if (alive && generation === id) errorKey = result.error ?? "restore_failed";
          return;
        }
        const { reconcileFailed: failed } = await settle(id);
        if (!alive || generation !== id) return;
        reconcileFailed = failed;
        toast = argument ? t("restored_toast", { model: argument }) : t("restored_all_toast", { count: hiddenCount });
      } else {
        const result = parseCodexMutation(await post<unknown>("/disconnect", {}));
        if (!result.success) {
          if (alive && generation === id) errorKey = result.error ?? "disconnect_failed";
          return;
        }
        clearCodexUsageCache();
        const { reconcileFailed: failed } = await settle(id);
        if (!alive || generation !== id) return;
        reconcileFailed = failed;
        usage = null; usagePhase = "idle"; usageUpdatedAt = null;
        resetCredits = null; resetPhase = "idle"; confirmReset = false;
        toast = t("disconnected");
      }
    } catch (error) {
      if (alive && generation === id) {
        const reason = (error as { reason?: unknown } | null)?.reason;
        errorKey = sanitizeCodexErrorCode(typeof reason === "string" ? reason : null)
          ?? (kind === "login" ? "login_failed"
            : kind === "sync" ? "sync_failed"
            : kind === "hide" ? "hide_failed"
            : kind === "restore" ? "restore_failed"
            : kind === "reset" ? "reset_failed"
            : "disconnect_failed");
      }
    } finally {
      endBusy();
      session = null;
      if (alive && generation === id) {
        action = null; login = null; cancelling = false; pasteField = null;
        pasteDraft = "";
        render();
      }
    }
  };

  const submitPaste = () => {
    // The paste rides the login loop, so the login's own lease/action must not
    // block it — only a torn-down card or a finished session may.
    if (!alive || !session) return;
    const value = pasteField?.value ?? "";
    if (!isValidCodexCallbackUrl(value)) { errorKey = "callback_invalid"; render(); return; }
    errorKey = null;
    pasteDraft = "";
    void session.submitCallback(value).then(result => {
      if (!alive || !result || result.status === "connected") return; // the loop settles connected
      if (result.status === "error") { errorKey = sanitizeCodexErrorCode(result.error) ?? "callback_rejected"; render(); return; }
      if (result.status === "expired") { errorKey = "login_expired"; render(); return; }
    }).catch(() => {
      if (alive) { errorKey = "callback_rejected"; render(); }
    });
  };

  const usageWindowLine = (label: string, window_: { usedPercent: number; windowSeconds: number; resetAt: number }): HTMLElement => {
    const line = styled("p", "text-[11px] text-muted-foreground");
    const { unit, count } = codexWindowUnit(window_.windowSeconds);
    const reset = formatCodexClock(window_.resetAt, locale) ?? t("unknown");
    line.append(
      styled("span", "font-medium text-foreground", t(label, { window: t(`window.${unit}`, { count }) })),
      document.createTextNode(` ${t("usage_line", { percent: String(Math.round(window_.usedPercent)), time: reset })}`),
    );
    return line;
  };

  // ---- rendering ------------------------------------------------------------
  const render = () => {
    if (!alive) return;
    el.replaceChildren();
    el.dataset.testid = "codex-card";
    const state = loading ? "loading" : loadFailed && !status ? "error" : codexStateKey(status);
    const connected = !loading && codexConnected(status);
    const canDisconnect = !!status && (status.status !== "not_connected" || status.models.length > 0);
    // Sync models is a READ-ONLY management call (GET upstream model list):
    // the backend never gates it on the data-plane cooldown, and an expired
    // access token is refreshed on demand inside the same call. Keeping it
    // enabled while cooling / latched / expired means users can still refresh
    // the model list and even self-heal a stale card without a full re-login
    // — previously the disabled button made every quota window look like a
    // dropped login. Only a never-connected account has nothing to sync.
    const canSync = !loading && !!status && status.status !== "not_connected";
    const busy = loading || action !== null;
    const disabled = busy || props.disabled;
    // Per-model busy flag for the chip X buttons (workbuddy parity).
    const pendingHide = (model: string) => action?.kind === "hide" && action.model === model;

    const card = styled("div", "glass-card rounded-2xl overflow-hidden mb-4");
    card.setAttribute("role", "group");
    card.setAttribute("aria-busy", String(busy));
    if (focusPending) {
      focusPending = false;
      queueMicrotask(() => { card.scrollIntoView?.({ block: "start" }); card.focus?.(); });
    }
    card.tabIndex = -1;

    const layout = styled("div", "flex flex-col gap-4 p-5 sm:flex-row sm:items-start sm:justify-between");
    const body = styled("div", "min-w-0 flex-1 space-y-3");

    const header = styled("div", "flex flex-wrap items-center gap-2");
    header.append(
      shieldCheckIcon("h-5 w-5 shrink-0 text-primary"),
      styled("p", "text-lg font-bold tracking-tight text-foreground", t("title")),
    );
    badge(header, t("builtin"), "outline");
    badge(header, t("experimental"), "outline", "border-amber-500/40 text-amber-600");
    badge(header, t(`status.${state}`), "secondary", "", "status");
    body.append(header);
    body.append(styled("p", "max-w-md truncate text-xs font-medium text-muted-foreground/60",
      t("managed_provider", { name: status?.providerName || CODEX_PROVIDER_NAME })));
    body.append(styled("p", "max-w-md text-xs text-muted-foreground", t("description")));

    // Read-only account + usage surface: shown when connected AND while a
    // quota cooldown is parked — during a cooldown the user most needs the
    // burn percentages and the reset time, and the read-only usage endpoint
    // keeps working (the data-plane cooldown does not gate it).
    // Account rows are read-only and reassuring in the error state too: a
    // latched quota error must not look like "the account is gone".
    const showAccountSurface = !loading && !!status && (connected || state === "cooldown" || state === "error");
    if (showAccountSurface && status) {
      const rows = styled("dl", "grid max-w-md grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs");
      const account = maskCodexAccountId(status.accountId) ?? t("unknown");
      for (const [label, value, mono] of [
        ["email", status.email ?? t("unknown"), true],
        ["account", account, true],
        ["plan", status.plan || t("unknown"), false],
        ["models", t("models_count", { count: status.modelCount }), false],
      ] as const) {
        rows.append(
          styled("dt", "text-muted-foreground", t(`labels.${label}`)),
          styled("dd", `break-all ${mono ? "font-mono " : ""}text-foreground`, value),
        );
      }
      body.append(rows);
      const hiddenModels = status.hiddenModels ?? [];
      if (status.models.length > 0) {
        const chips = styled("div", "flex flex-wrap gap-2 pt-1");
        for (const model of status.models) {
          const chip = styled("span", "inline-flex max-w-full items-center gap-1 break-all whitespace-normal rounded-lg border border-white/5 bg-white/5 px-2 py-0.5 text-[10px] font-bold text-muted-foreground", model);
          // Inline hide (X) action per chip: per-model aria-label + aria-busy.
          const hide = styled("button", "rounded p-0.5 text-muted-foreground/60 transition-colors hover:bg-white/10 hover:text-foreground disabled:opacity-40") as HTMLButtonElement;
          hide.type = "button";
          hide.disabled = disabled;
          hide.setAttribute("aria-label", t("hide_model", { model }));
          hide.setAttribute("aria-busy", String(pendingHide(model)));
          hide.append(xIcon("h-3 w-3"));
          hide.onclick = () => void run("hide", model);
          chip.append(hide);
          chips.append(chip);
        }
        body.append(chips);
      }
      if (hiddenModels.length > 0) {
        // Collapsed hidden-model list with per-item restore + restore-all.
        const details = styled("details", "max-w-md text-xs text-muted-foreground");
        details.append(styled("summary", "cursor-pointer select-none font-medium", t("hidden_models", { count: hiddenModels.length })));
        const list = styled("ul", "mt-2 space-y-1");
        for (const model of hiddenModels) {
          const item = styled("li", "flex items-center justify-between gap-2");
          item.append(styled("span", "break-all font-mono", model));
          button(item, t("restore"), () => void run("restore", model), disabled, "outline", "h-6 shrink-0 px-2 text-[11px]");
          list.append(item);
        }
        details.append(list);
        button(details, t("restore_all"), () => void run("restore"), disabled, "outline", "mt-2 h-7 px-2 text-[11px]");
        body.append(details);
      }
      const usageBox = styled("div", "max-w-md space-y-1 rounded-lg border border-white/5 bg-white/5 px-3 py-2 text-xs");
      const usageHeader = styled("div", "flex flex-wrap items-center justify-between gap-2");
      usageHeader.append(styled("p", "font-medium text-foreground", t("usage_title")));
      button(usageHeader, t("refresh_usage"), () => void run("usage"), disabled, "outline", "h-7 px-2 text-[11px]",
        coinsIcon(`mr-1 h-3 w-3 ${usagePhase === "reading" ? "animate-pulse" : ""}`));
      usageBox.append(usageHeader);
      if (usagePhase === "ready" && usage) {
        if (usage.plan) usageBox.append(styled("p", "text-[11px] text-muted-foreground", t("usage_plan", { plan: usage.plan })));
        if (usage.primary) usageBox.append(usageWindowLine("usage_primary", usage.primary));
        if (usage.secondary) usageBox.append(usageWindowLine("usage_secondary", usage.secondary));
        const updated = usageUpdatedAt !== null ? formatCodexClock(usageUpdatedAt, locale) : null;
        if (updated) usageBox.append(styled("p", "text-[10px] text-muted-foreground/60", t("usage_updated", { time: updated })));
      } else if (usagePhase === "unavailable") {
        usageBox.append(styled("p", "text-[11px] text-muted-foreground", t("usage_unavailable")));
      }
      // Gifted usage resets: explicit-only consume, upstream-owned allowance.
      // The row renders whenever the listing succeeded; zero availability
      // disables the control instead of hiding it (the user sees the limit).
      if (resetPhase === "ready" && resetCredits) {
        const row = styled("div", "flex flex-wrap items-center justify-between gap-2 border-t border-white/5 pt-1.5");
        const target = oldestResetCredit();
        const remaining = resetCredits.availableCount;
        row.append(styled("span", "text-[11px] text-muted-foreground", t("reset_available", { count: String(remaining) })));
        if (target?.expiresAt) {
          const expiry = formatCodexClock(target.expiresAt, locale);
          if (expiry) row.append(styled("span", "text-[10px] text-muted-foreground/60", t("reset_expires", { time: expiry })));
        }
        button(row, t("reset_button"), () => { confirmReset = true; render(); },
          disabled || remaining <= 0 || !target, "outline", "h-7 px-2 text-[11px]");
        usageBox.append(row);
      }
      body.append(usageBox);
      if (tierPhase === "ready" && tier) {
        const row = styled("div", "flex max-w-md flex-wrap items-center gap-2 border-t border-white/5 pt-1.5");
        const label = styled("label", "text-[11px] text-muted-foreground", t("tier_title")) as HTMLLabelElement;
        label.htmlFor = "codex-tier-select";
        const select = styled("select", "h-7 rounded-lg border border-input bg-input/50 px-2 text-[11px] font-medium text-foreground disabled:opacity-40") as HTMLSelectElement;
        select.id = "codex-tier-select";
        select.disabled = disabled;
        select.setAttribute("aria-busy", String(action?.kind === "tier"));
        for (const value of CODEX_SERVICE_TIERS) {
          const option = document.createElement("option");
          option.value = value;
          option.textContent = t(`tier_${value}`);
          select.append(option);
        }
        select.value = tier;
        select.onchange = () => {
          const next = select.value;
          if (isCodexServiceTierSetting(next) && next !== tier) void run("tier", next);
        };
        row.append(label, select);
        if (tier === "priority") {
          // The burn warning is wired to the select like the desktop panel.
          const hint = styled("span", "text-[10px] text-amber-600", t("tier_hint"));
          hint.id = "codex-tier-hint";
          select.setAttribute("aria-describedby", hint.id);
          row.append(hint);
        }
        body.append(row);
      } else if (tierPhase === "unsupported") {
        // Route absent (404 from an older gateway/plugin): say so instead of
        // hiding the feature without a trace.
        body.append(styled("p", "text-[11px] text-muted-foreground", t("tier_upgrade")));
      }
    }

    const cooldown = status?.coolingUntil !== undefined && state === "cooldown"
      ? formatCodexClock(status.coolingUntil, locale) : null;
    if (cooldown) body.append(styled("p", "text-xs font-medium text-yellow-600", t("cooldown_until", { time: cooldown })));
    if (state === "needs_relogin") body.append(styled("p", "text-xs text-yellow-600", t("needs_relogin_help")));
    // The redacted lastError is a stable code — render it translated for every
    // non-connected state so the surface explains itself; polluted values
    // collapse to the generic failure inside errorText().
    if (!connected && status?.lastError) body.append(errorAlert(errorText(status.lastErrorCode ?? status.lastError)));
    if (errorKey) body.append(errorAlert(errorText(errorKey)));
    if (reconcileFailed) body.append(errorAlert(t("errors.reconciliation_failed")));

    if (login) {
      const box = styled("div", "max-w-md space-y-1.5 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs");
      box.setAttribute("role", "status");
      box.append(styled("p", "font-medium", cancelling ? t("working") : t("login_pending")));
      if (!cancelling) {
        const link = styled("a", "block break-all text-primary underline") as HTMLAnchorElement;
        link.href = login.url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = t("open_login");
        box.append(link);
        if (login.mode === "paste") {
          box.append(styled("p", "leading-relaxed text-muted-foreground", t("paste_title")));
          box.append(styled("p", "leading-relaxed text-muted-foreground", t("paste_help")));
        } else {
          box.append(styled("p", "leading-relaxed text-muted-foreground", t("paste_hint")));
        }
        const field = styled("input", "w-full rounded-lg border border-input bg-input/50 px-3 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/50") as HTMLInputElement;
        field.type = "text";
        field.spellcheck = false;
        field.setAttribute("placeholder", t("paste_placeholder"));
        field.setAttribute("aria-label", t("paste_title"));
        field.autocomplete = "off";
        field.value = pasteDraft; // survive in-place re-renders while polling
        field.oninput = () => { pasteDraft = field.value; };
        field.onkeydown = event => { if ((event as KeyboardEvent).key === "Enter") { event.preventDefault(); submitPaste(); } };
        pasteField = field;
        box.append(field);
        button(box, t("paste_submit"), submitPaste, false, "outline", "h-7 px-2 text-[11px]");
      }
      button(box, cancelling ? t("working") : t("cancel"), () => {
        cancelling = true;
        void session?.cancel().catch(() => { if (alive) { errorKey = "request_failed"; render(); } });
        if (alive) render();
      }, cancelling, "outline", "h-7 px-2 text-xs");
      body.append(box);
    }

    const about = styled("details", "max-w-md text-xs text-muted-foreground");
    about.append(styled("summary", "cursor-pointer select-none font-medium", t("about")));
    const aboutBody = styled("div", "mt-2 space-y-1 leading-relaxed");
    aboutBody.append(styled("p", "", t("about_body")));
    aboutBody.append(styled("p", "", t("hidden_note")));
    aboutBody.append(styled("p", "", t("disclaimer")));
    about.append(aboutBody);
    body.append(about);
    if (props.disabled) body.append(styled("p", "text-xs text-muted-foreground", t("other_edit")));

    const actions = styled("div", "flex shrink-0 flex-col gap-2 sm:w-[210px]");
    button(actions, action?.kind === "login" ? t("working") : connected || state === "needs_relogin" ? t("reconnect") : t("browser_login"),
      () => void run("login"), disabled, "primary", "h-8 w-full text-xs", plugIcon("mr-1 h-3.5 w-3.5"));
    button(actions, t("sync"), () => void run("sync"), disabled || !canSync, "outline", "h-8 w-full text-xs",
      refreshCwIcon(`mr-1 h-3.5 w-3.5 ${action?.kind === "sync" ? "animate-spin" : ""}`));
    button(actions, t("disconnect"), () => { confirmDisconnect = true; render(); }, disabled || !canDisconnect, "outline", "h-8 w-full text-xs");

    layout.append(body, actions);
    card.append(layout);
    el.append(card);

    if (toast) {
      const message = styled("p", "flex max-w-md items-center gap-2 rounded-lg border border-green-500/25 bg-green-500/10 px-3 py-2 text-xs font-medium text-green-600", toast);
      message.setAttribute("role", "status");
      el.append(message);
    }

    if (confirmDisconnect) {
      // Centered modal on document.body (see the state block above). The old
      // overlay is removed first so repeated in-place renders never stack.
      removeConfirmOverlay();
      const overlay = styled("div", CONFIRM_OVERLAY_CLASS);
      const panel = styled("div", "glass-card max-w-lg space-y-3 rounded-2xl p-5");
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-modal", "true");
      panel.setAttribute("aria-labelledby", CONFIRM_TITLE_ID);
      const title = styled("h3", "text-sm font-semibold tracking-tight text-foreground", t("disconnect_title"));
      title.setAttribute("id", CONFIRM_TITLE_ID);
      panel.append(
        title,
        styled("p", "text-xs text-muted-foreground", t("disconnect_warning")),
      );
      const footer = styled("div", "flex justify-end gap-2");
      button(footer, t("cancel"), () => { if (!action) { confirmDisconnect = false; render(); } }, !!action, "outline", "h-8 text-xs");
      button(footer, action ? t("working") : t("disconnect"), () => { if (confirmDisconnect) void run("disconnect"); },
        loading || action !== null || props.disabled, "destructive", "h-8 text-xs");
      panel.append(footer);
      overlay.append(panel);
      // Backdrop clicks (the overlay itself, not the panel) cancel; Escape on
      // document does the same. Both are no-ops while an action is in flight.
      overlay.onclick = (event?: { target?: unknown }) => {
        if (event?.target === overlay) cancelDisconnectConfirm();
      };
      document.body.append(overlay);
      confirmOverlay = overlay;
      document.addEventListener("keydown", onConfirmKeydown);
    } else {
      removeConfirmOverlay();
    }

    if (confirmReset) {
      const panel = styled("div", "max-w-md space-y-2 rounded-xl border border-primary/30 bg-primary/5 p-4");
      panel.setAttribute("role", "alertdialog");
      panel.setAttribute("aria-label", t("reset_title"));
      const target = oldestResetCredit();
      panel.append(
        styled("h3", "text-sm font-semibold tracking-tight text-foreground", t("reset_title")),
        styled("p", "text-xs text-muted-foreground", t("reset_warning", { count: String(resetCredits?.availableCount ?? 0) })),
      );
      const footer = styled("div", "flex justify-end gap-2");
      button(footer, t("cancel"), () => { if (!action) { confirmReset = false; render(); } }, !!action, "outline", "h-8 text-xs");
      button(footer, action ? t("working") : t("reset_confirm"), () => { if (confirmReset) void run("reset", target?.id); },
        loading || action !== null || props.disabled || !target || (resetCredits?.availableCount ?? 0) <= 0, "primary", "h-8 text-xs");
      panel.append(footer);
      el.append(panel);
    }
  };

  mounted.set(el, () => {
    alive = false;
    confirmDisconnect = false;
    removeConfirmOverlay();
    unsubscribeHost?.(); unsubscribeHost = null;
    void session?.cancel().catch(() => {});
    // Visual disposal only. The shared management lease deliberately stays
    // held while a deferred mutation (and its reconciliation) finishes:
    // run()'s finally releases it. Releasing here would let a full-config
    // save race the still-pending managed mutation after navigation/unmount.
    locked = false;
    el.replaceChildren();
  });
  // Host state changes (e.g. the page Save gate) re-render the card in place —
  // never via a remount, which would cancel in-flight actions.
  unsubscribeHost = props.onHostChange?.(() => { if (alive) render(); }) ?? null;
  render();
  // Only local status on mount. Never start a login, sync models or poll here.
  const mountRead = (retried: boolean): void => {
    readStatus().then(value => {
      if (alive) { status = value; loadFailed = false; }
    }).catch(() => {
      if (!alive) return;
      if (!retried) {
        // A host restart (deploy) can blank the API for a few seconds; one
        // bounded retry keeps a page open across that window from latching
        // the failure banner until the next manual remount.
        setTimeout(() => { if (alive) mountRead(true); }, 2500);
        return;
      }
      loadFailed = true; errorKey = "request_failed";
    }).finally(() => {
      if (!alive) return;
      loading = false; render();
      // A cooled-down account is exactly when the usage windows matter most
      // (how much of each window burned, when it resets). The usage endpoint
      // is a read that works during cooldown, so read it there too — not
      // only in the connected state.
      const mountState = codexStateKey(status);
      if (mountState === "connected" || mountState === "cooldown") {
        void autoReadUsage();
        void readResetCredits(generation);
      }
      // The tier selector belongs to the account surface (connected, cooling
      // or latched error) — exactly where you may want to drop out of Fast
      // while the account is cooling.
      if (mountState === "connected" || mountState === "cooldown" || mountState === "error") {
        void readTier(generation);
      }
    });
  };
  mountRead(false);
}

export function unmount(el: HTMLElement): void {
  mounted.get(el)?.(); mounted.delete(el);
}
export default { mount, unmount };
