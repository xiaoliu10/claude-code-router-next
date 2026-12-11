import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync as rf } from "node:fs";

/**
 * Regression (2026-12-11): every `ccr start` / `ccr stop` / `ccr restart`
 * unconditionally rewrote config.json. `ccr restart` in particular wrote
 * managed:false (stop half) and then managed:true (start half), so the file's
 * CONTENT flipped for the whole restart window. Any desktop/web panel opened
 * before the restart held a snapshot revision that no longer matched, and the
 * next routing save failed with "Routing draft is stale; refresh the panel
 * and retry". A no-op write is also not free: it appends a config-history
 * snapshot and can interleave with the gateway's own saves.
 *
 * Contract after the fix:
 * - start/stop client sync writes config.json ONLY when the managed state
 *   actually moved (conditional write);
 * - `ccr restart` never disables first: a restart is a transient process swap
 *   and must not churn config.json or client window files (the enable after
 *   restart repairs genuine drift once, then stays a no-op).
 */

let home: string;
let origEnv: NodeJS.ProcessEnv;

// Shapes match what a previous sync normalized on a real machine; the second
// run must therefore be a content no-op.
const fixtureConfig = (managed: boolean) => ({
  PORT: 0,
  APIKEY: "",
  Providers: [],
  Router: {},
  Clients: {
    claudeCode: { enabled: true, managed, configPath: "~/.claude/settings.json", modelAlias: "ccr-opus", quota: {}, autoRefreshTokens: true, autoSwitchAccounts: true, activeAccountId: "" },
    pi: { enabled: true, managed, configPath: "~/.pi/agent", modelAlias: "ccr-opus", quota: {}, autoRefreshTokens: true, autoSwitchAccounts: true, activeAccountId: "" },
    codex: { enabled: false, managed: false, configPath: "~/.codex/config.toml", modelAlias: "ccr-opus", quota: {}, autoRefreshTokens: true, autoSwitchAccounts: true },
  },
});

function configPath(): string {
  return join(home, "config.json");
}

async function loadModule() {
  vi.resetModules();
  return import("../utils/clients");
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ccr-clients-idem-"));
  origEnv = { ...process.env };
  // HOME_DIR/CONFIG_FILE are resolved from env at module load time.
  process.env.HOME = home;
  process.env.CCR_CONFIG_DIR = home;
  // Client window parents exist on a real machine (~/.claude, ~/.pi); the
  // adapters write into them during enable.
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
});

afterEach(() => {
  process.env = origEnv;
  rmSync(home, { recursive: true, force: true });
  vi.resetModules();
});

describe("conditional client-sync writes (start/stop)", () => {
  it("start with managed state already current does NOT rewrite config.json", async () => {
    writeFileSync(configPath(), JSON.stringify(fixtureConfig(true)));
    const before = statSync(configPath());
    const { enableConfiguredClientsForStart } = await loadModule();
    await enableConfiguredClientsForStart();
    const after = statSync(configPath());
    expect(after.mtimeMs).toBe(before.mtimeMs);
    const written = JSON.parse(readFileSync(configPath(), "utf-8"));
    expect(written.Clients.claudeCode.managed).toBe(true);
    expect(written.Clients.pi.managed).toBe(true);
  });

  it("start repairs drifted managed:false exactly once", async () => {
    writeFileSync(configPath(), JSON.stringify(fixtureConfig(false)));
    const { enableConfiguredClientsForStart } = await loadModule();
    await enableConfiguredClientsForStart();
    const written = JSON.parse(readFileSync(configPath(), "utf-8"));
    expect(written.Clients.claudeCode.managed).toBe(true);
    expect(written.Clients.pi.managed).toBe(true);
    // Second run: no further write.
    const before = statSync(configPath());
    await enableConfiguredClientsForStart();
    expect(statSync(configPath()).mtimeMs).toBe(before.mtimeMs);
  });

  it("stop writes managed:false once, then stays a no-op", async () => {
    writeFileSync(configPath(), JSON.stringify(fixtureConfig(true)));
    const { disableConfiguredClientsForStop } = await loadModule();
    await disableConfiguredClientsForStop();
    const written = JSON.parse(readFileSync(configPath(), "utf-8"));
    expect(written.Clients.claudeCode.managed).toBe(false);
    expect(written.Clients.pi.managed).toBe(false);
    const before = statSync(configPath());
    await disableConfiguredClientsForStop();
    expect(statSync(configPath()).mtimeMs).toBe(before.mtimeMs);
  });

  it("restart never disables first: the restart case calls restartService + enable only", async () => {
    // Source-level contract: the switch case in cli.ts is not unit-testable
    // without spawning the full CLI (see restart-port-fallback.test.ts for the
    // e2e variant). Guard the ordering here so the disable call cannot sneak
    // back into restart.
    const cliSource = rf(join(__dirname, "../cli.ts"), "utf-8");
    const restartCase = cliSource.slice(
      cliSource.indexOf('case "restart"'),
      cliSource.indexOf('case "-h"'),
    );
    expect(restartCase).toContain("restartService()");
    expect(restartCase).toContain("enableConfiguredClientsForStart()");
    expect(restartCase).not.toContain("disableConfiguredClientsForStop");
  });

  it("a drifted config still repairs once and then stays silent (restart churn regression)", async () => {
    // The live 2.3.2456 binary rewrites config.json on every start/restart
    // because the unconditional write also re-serializes normalization
    // fields. With the gate, a drifted managed:false entry repairs once and
    // later restarts are byte-identical no-ops (incident-era isolation: two
    // real restarts produced zero config writes and zero config-history
    // snapshots against this shape).
    const drifted = fixtureConfig(false);
    delete (drifted.Clients as Record<string, Record<string, unknown>>).pi.modelAlias;
    writeFileSync(configPath(), JSON.stringify(drifted));
    const { enableConfiguredClientsForStart } = await loadModule();
    await enableConfiguredClientsForStart();
    const repaired = readFileSync(configPath(), "utf-8");
    const written = JSON.parse(repaired);
    expect(written.Clients.pi.managed).toBe(true);
    expect(written.Clients.pi.modelAlias).toBeDefined();
    const before = statSync(configPath());
    await enableConfiguredClientsForStart();
    expect(statSync(configPath()).mtimeMs).toBe(before.mtimeMs);
    expect(readFileSync(configPath(), "utf-8")).toBe(repaired);
  });

  it("missing config file: readConfigFile auto-creates a default and start sync resolves", async () => {
    const { enableConfiguredClientsForStart } = await loadModule();
    await expect(enableConfiguredClientsForStart()).resolves.toBeUndefined();
    expect(existsSync(configPath())).toBe(true);
  });
});
