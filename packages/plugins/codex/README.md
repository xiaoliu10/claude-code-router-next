# Codex subscription provider plugin (experimental)

**Physical account UNTESTED.** Automated evidence uses synthetic OAuth tokens, fake upstream fetch and throwaway configuration directories. It does not establish real-account compatibility, model availability or subscription entitlement.

Package: `@wengine-ai/ccr-provider-codex`, plugin name `codex`, core API `1`.

## Install and sign in

Build this independent package (`npm run build`), then create a distribution with `npm pack --ignore-scripts`. Install that local tarball through CCR's provider-plugin installer and restart CCR. Nothing is published by this repository change.

In provider settings, open **Codex Subscription → Browser login**. Authorize in the browser. CCR creates its own PKCE login; it never reads `~/.codex`, imports the official CLI's credentials, shares its refresh token, or terminates another application's callback listener.

The callback binds `127.0.0.1:1455`, then registered fallback `1457`. If both are occupied, the card offers **Paste callback URL**: copy the full redirected browser address into the card. A failed browser load is expected in paste mode. The URL contains a one-use OAuth code and state: do not share it, log it, or paste it into chat. Cancel discards the pending login. Login expires after ten minutes.

After authorization, account-specific models are fetched dynamically. **Sync models** refreshes them. Login/model sync adds or updates only the `codex-subscription` managed provider; it never selects a Router default or changes unrelated providers (including a user-owned provider named `codex`). Choose routing explicitly in CCR. **Disconnect** removes this plugin's credential file and managed provider; Router references are intentionally not rewritten.

Models can be hidden from the card (the ✕ on a model chip): the blacklist persists in `codex-credentials.json`, survives sync and re-login, and removes the model from the managed provider's registered list. Matching Router default references move to the first remaining visible model (or become empty if none remain); matching scenario, model-alias and family-default references are cleared. Fallback stages and per-project routing are unchanged. Hidden models are restorable individually or all at once from the card's hidden-models list.

## Credentials and transport

Tokens live in `<CCR_CONFIG_DIR>/codex-credentials.json`, atomically written with POSIX mode `0600`. They are not stored in ordinary provider config or returned in admin/status payloads. Protect this directory and its backups. Windows permission semantics differ.

Ordinary config contains the identifier `ccr-managed-codex`, **not a credential**. Its `ccr-managed-` prefix makes core requests fail closed with `503 plugin_missing` if the plugin is missing/disabled and prevents generic probes from spending the marker. Never change this marker manually.

The runtime pins requests to `https://chatgpt.com/backend-api/codex/responses`, rejects redirects, uses the host direct dispatcher, strips client auth/session headers, and injects its live access token/account. The transformer chain is `['openai-responses', 'codex']`. A rejected access token receives one forced refresh and one re-dispatch; rotated refresh tokens are persisted before use.

A background maintenance loop (first cycle one minute after activation, then every 30 minutes, timers `unref`ed) proactively renews the access token while it is inside the 5-minute expiry lead, reusing the same single-flight refresh as the data plane. A healthy token costs no network, and a maintenance failure is logged without latching account health — only the data plane writes `lastError`/cooldown. The **Sync models** management call is read-only and stays available during a quota cooldown or an expired-token window (the call refreshes on demand), so refreshing the model list never requires a full re-login.

Quota observations come from headers, bounded SSE observation and the explicit usage endpoint. While parked, chat preflight and recovery probes can recheck usage through a single-flight read cached for one minute. An explicit upstream `allowed: true`, `limit_reached: false` response with complete, live, unsaturated windows releases an obsolete quota lock (including after a plan upgrade) and updates the displayed plan. Missing or failed reads preserve the lock; reauthorization and unrelated error states are never cleared by a quota read. Model sync preserves error provenance. Legacy generic cooldowns whose error reason was already erased are retained conservatively; the separate quota-observation lock can still recover. Token acquisition failures are also cached for one minute to prevent repeated preflight refresh attempts. A newer data-plane observation or account change invalidates an in-flight recovery result. No model table, WebSocket, zstd, account pool or CLI credential import is included.

## Supported path and known limitations

- `/v1/responses`: real `createCcrServer` integration proves text, tools, safe terminal errors and marker secrecy against fake upstreams. **Physical account UNTESTED**.
- **`/v1/messages` with Codex UA: text/tool semantics currently BLOCKED by existing core conversion defects.** On this branch a native Responses upstream is converted through Anthropic/Chat a second time, yielding empty output. Do not treat HTTP 200 as a successful turn. Independent draft branch `fix/codex-messages-idempotent` (tip `5d7d70d`, core guard `65f7ad1`, dependencies `1d5e6b2`, `350df68`, `1d871ea`) addresses native-shape preservation, tee replay and split usage. It is NOT included here and requires separate parent review/merge. Error and fail-closed behavior are tested on both endpoints.
- **Client disconnect does not stop upstream reading:** core has no socket→signal wiring, affecting all providers; this is pre-existing, not introduced here. The client returns promptly; plugin-level stream cancellation correctly cancels its reader when cancellation reaches that boundary. A host-wide abort fix is deferred.
- Admin actions are loopback-only with Host/Origin pinning, on top of core auth. Loopback callers are trusted by core; remote callers cannot use these management routes even with a valid API key.
- No real browser OAuth/account/model calls were performed. Upstream protocol changes may require maintenance.

## Client version pin

Every Codex call declares a CLI version (`client_version` on model discovery, `version` header + `User-Agent` on turns and management reads). Upstream gates on it for **both** planes: below the verified baseline the account list hides newer slugs, and a turn naming such a slug is refused outright — measured with a real account, `gpt-6.3-astra` returned 400 `model_not_found` at client_version 0.170.0/0.173.0 and streamed normally at 0.177.4.

- `CODEX_DEFAULT_CLIENT_VERSION` is the pin, shared by the management plane and the data plane (one source, so the card can never list a model every request then refuses). `CODEX_MIN_CLIENT_VERSION` is the verified floor it may not fall below.
- `CODEX_CLIENT_VERSION` (environment) overrides the pin for maintenance without a code release, on both planes. A value below the floor is clamped to the floor and reported once as a `CodexClientVersionClamped` warning — never thrown, so a stale override degrades instead of breaking every turn.
- When the real CLI shows a model that Sync does not, raise the pin (and the floor together) after verifying the new baseline against a real account, and ship a plugin release.

## Validation

`test/create-server.test.ts` runs the real composition root with a real npm tarball installed through the production archive installer. `test/integration.ccr.test.ts` provides focused Server-wrapper regressions for fake callback/paste login, 0600 persistence, quota cooling, refresh and config preservation. Component suites cover auth, finalizer, runtime, transformer and host-card seams.

`scripts/screenshots.mjs` captures connected/not-connected/cooldown/paste using the built card, real host card controller and real built host stylesheet, served by an isolated fixture API. Set `CODEX_SCREENSHOT_DIR`, `PLAYWRIGHT_MODULE`, `ESBUILD_MODULE` and optionally `CHROME_EXECUTABLE` to existing absolute paths. Screenshots are fixture evidence only, not a physical account test.
