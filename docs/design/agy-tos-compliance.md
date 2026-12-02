# Antigravity terms compliance — `gemini-agy-acp`

Audit of the `gemini-agy-acp` provider plugin against the four requirements the
Antigravity team states for using Antigravity from another tool:

1. do not modify the harness or the binary;
2. use only ACP or the headless CLI `-p` method;
3. do not use internal APIs;
4. do not pool accounts.

Audited revision: plugin `0.2.2`, repository `main` at `650c7aa`. Every claim
below names the file and line that carries it, and
`packages/plugins/gemini-agy-acp/test/compliance.test.mjs` turns the invariants
into a regression net that fails loudly if a later change drops one (source-scan
based: it sees the audit surface of today, not every future refactoring).

**Result: the plugin satisfies all four requirements.** It is a thin ACP client
around an unmodified local `agy` executable, with one account and no direct
Google backend calls.

## 1. The harness and the binary are never modified

| What happens | Evidence |
| --- | --- |
| The configured executable is spawned as-is; no wrapper, no shim, no injected library | `src/transport.mjs:177` (`spawn(this.binary, args, { shell: false })`) |
| The only CLI invocations are `--version`, `acp --process-per-session` and the vendor's own `install` handoff | `src/transport.mjs:229`, `src/transport.mjs:255`, `src/install.mjs:177` |
| Installation mirrors the vendor bootstrappers: pinned release manifest, HTTPS-only download from the vendor's own hosts, SHA-512 verification, then copy + `chmod` + atomic rename of the downloaded member | `src/install.mjs:17`, `:20`, `:71`, `:148`, `:160-170` |
| No patching, re-signing or byte editing of the executable anywhere | `src/install.mjs` writes only the verified download; `test/compliance.test.mjs` asserts no patch/write path targets the binary |
| No client fingerprint is fabricated: the ACP client names itself `ccr-gemini-agy-acp`, sets no `User-Agent` for the CLI's upstream calls and claims no antigravity hub version | `src/transport.mjs:39`; pinned by `test/compliance.test.mjs` |
| The child environment carries only what the CLI needs to run, reach the network and use the OS keyring — plus the standard proxy variables. It never injects credential variables into the oauth path | `src/transport.mjs:81` (`OAUTH_ENV_VARS` whitelist), `src/transport.mjs:126-152` (isolated API-key environment) |

The Windows `\\?\` prefix handling in `src/agy-tool-bridge.mjs:260` strips the
verbatim prefix from **this plugin's own Node executable path** so the agent's
`exec.LookPath` can resolve the MCP forwarder. It does not touch `agy`.

## 2. Only the ACP method is used

The plugin speaks ACP over the child's stdio and nothing else. Complete surface:

**Client → agent requests**

| Method | Where |
| --- | --- |
| `initialize` | `src/transport.mjs:266` |
| `authenticate` (`gemini-api-key` or `oauth-personal`, both advertised by the agent) | `src/transport.mjs:274` |
| `session/new` | `src/transport.mjs:347`, `:662`, `:695` |
| `session/set_config_option` (model / thought level, from the agent's own advertised selectors) | `src/acp-config.mjs:64` |
| `session/prompt` | `src/transport.mjs:391` |

**Agent → client requests handled**

| Method | Where |
| --- | --- |
| `session/update` (assistant text) | `src/acp-stdio.mjs:114` |
| `session/request_permission` | `src/acp-stdio.mjs:98`, answered by `bridgePermissionOutcome` |

**Vendor extensions used** — the two Antigravity ACP `_meta` extensions:

- `_meta.antigravity.eagerMcpServers` in `session/new`, sent **only** when
  `initialize` advertised the `antigravity` capability object
  (`src/transport.mjs:270-272`, `:345`).
- `antigravity/alwaysLoad` as a `_meta` hint on the plugin's **own** MCP tool
  entries in the bridge's `tools/list` reply (`src/agy-tool-bridge.mjs:347`);
  a non-Antigravity agent ignores it.

No headless `-p` invocation, no `--sandbox`, no other subcommand, and no
undocumented method is sent. `test/transport.test.mjs:514` pins the exact spawn
arguments; `test/compliance.test.mjs` pins that no other surface appears.

### Caller tool calling stays inside the agent's extension point

When a request declares tools, the plugin publishes them as an MCP server on
`127.0.0.1` with a random bearer token (`src/agy-tool-bridge.mjs:233`) and hands
the agent a stdio descriptor in `session/new`. The agent spawns the bundled
forwarder (`src/agy-mcp-stdio-bridge.mjs`), which relays newline JSON-RPC to that
loopback endpoint. **The caller executes every tool; the agent executes
nothing.** A permission request is approved only when it names this bridge —
every native agent tool permission is cancelled
(`src/transport.mjs:48-58`), so the agent can never gain host command execution
through this client's answer.

## 3. No internal APIs

The plugin makes **no** request to any Google model, Code Assist or Antigravity
backend. The agent process itself talks to Google; the plugin only talks to the
agent over stdio and to its own loopback MCP bridge.

Complete inventory of remote hosts in the plugin source:

| Host | Purpose |
| --- | --- |
| `antigravity-cli-auto-updater-974169037036.us-central1.run.app` | the vendor's own release manifest, used by the installer only (`src/install.mjs:17`) |
| `storage.googleapis.com` | the vendor's public payload bucket, allowlisted for the installer download (`src/install.mjs:20`) |
| `127.0.0.1` | the plugin's own caller-tool MCP bridge (`src/agy-tool-bridge.mjs:233`) |

`test/compliance.test.mjs` fails if any source file references
`cloudcode-pa.googleapis.com`, `generativelanguage.googleapis.com`,
`aiplatform.googleapis.com`, `clients6.google.com`, `play.googleapis.com`,
`codeAssist`, `loadCodeAssist` or `onboardUser`, or any literal host outside
the table above (plus the benign `localhost`/`example.com` placeholders and the
`www.w3.org` XML namespace used by the card's inline svg icons).

The account email shown on the card comes only from the just-verified ACP
handshake of the selected binary. Stale CLI logs, keychain and token stores are
never read (`src/account.mjs:1-6`).

> **Contrast — `gemini-oauth` is a different plugin and is NOT covered by this
> audit.** It calls `daily-cloudcode-pa.googleapis.com` /
> `cloudcode-pa.googleapis.com` directly and sends a fabricated Antigravity hub
> `User-Agent` (`packages/plugins/gemini-oauth/src/protocol.ts:52`, `:54`,
> `:127-130`, `:738`). That is internal-API use under requirement 3, and
> impersonating the harness's client identity is contrary to the spirit of the
> stated requirements. Operators who need to stay inside the supported methods
> should use `gemini-agy-acp` (or a Gemini API key) and leave `gemini-oauth`
> disabled.

## 4. One account, no pooling

- The sidecar accepts exactly one `binary`, one `authMethod` and, for the
  API-key method only, one bounded `apiKey`
  (`src/settings.mjs:64-71`). Unknown keys — including any `accounts`,
  `apiKeys`, `rotation` or `pool` container — are dropped, and
  `oauth-personal` refuses to carry a key at all.
- `oauth-personal` uses the CLI's own OS-keyring Google login in the real user
  context: one signed-in person, interactively authorized
  (`src/transport.mjs:77-84`, `:220-224`).
- There is no credential list, no rotation scheduler and no per-request account
  selection anywhere in the plugin.
- `maxWorkers` (default 4, hard ceiling 8 — `src/settings.mjs:64-68`,
  `src/transport.mjs:531-537`) is **concurrency for that single account**, not
  account pooling: every worker authenticates the same one credential, and a
  parked caller tool call holds its worker warm until the caller answers. It
  exists to avoid a spurious `503 acp_busy` when two tool conversations
  interleave, not to multiply entitlement.

## What the plugin deliberately does not do

- No consumer-subscription scraping, no token extraction from the CLI's stores.
- No account rotation, no multi-credential failover.
- No modification of the agent's tool configuration; native agent tools are
  left as the agent advertises them, and their permission prompts are denied.
- No spoofed client name, version or `User-Agent`.
- No direct backend call, no undocumented protocol method.

## Reproducing this audit

```sh
cd packages/plugins/gemini-agy-acp
node --test test/*.test.mjs      # 179 tests, fully offline (mocked child processes)
node --test test/compliance.test.mjs
```

For a vendor review, the two files worth reading end to end are
`src/transport.mjs` (the whole ACP client) and `src/install.mjs` (the whole
installer). Everything else is card UI, settings validation, the caller-side
tool bridge and error mapping.