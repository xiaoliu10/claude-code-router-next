import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";

/**
 * Regression: `ccr ui` treated a PID-file miss as "service down", spawned a
 * duplicate starter that lost EADDRINUSE, then overwrote the real config with a
 * minimal default after the wait timed out. An already-healthy Desktop-owned
 * gateway has no CLI PID file, so probing HTTP health is mandatory and an
 * existing config must never be replaced on timeout.
 */
const repoRoot = join(__dirname, "../../../..");
const cliJs = join(repoRoot, "packages/cli/dist/cli.js");

function prodLikeEnv(home: string, bin: string): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(VITEST|CI|npm_lifecycle_event|npm_package_|NODE_ENV$)/.test(k)) env[k] = v;
  }
  return { ...env, NODE_ENV: "production", HOME: home, CCR_CONFIG_DIR: home, PATH: `${bin}:${env.PATH || ""}` };
}

function fakeOpen(dir: string, logFile: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["open", "xdg-open"]) {
    const file = join(bin, name);
    writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logFile}"\n`);
    chmodSync(file, 0o755);
  }
  return bin;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return (server.address() as { port: number }).port;
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

function createFixture(port: number): { dir: string; home: string; configFile: string; original: string; bin: string; opened: string } {
  const dir = mkdtempSync(join(tmpdir(), "ccr-ui-config-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const opened = join(dir, "opened.log");
  const bin = fakeOpen(dir, opened);
  const configFile = join(home, "config.json");
  const original = JSON.stringify({
    PORT: port,
    Providers: [{ name: "sentinel", models: ["m"], api_base_url: "https://example.com/v1", enabled: true }],
    Router: { default: "sentinel,m" },
    CCR_SELF_PROVIDER_DELETED: true,
    CustomSentinel: "must-survive",
  }, null, 2) + "\n";
  writeFileSync(configFile, original);
  closers.push(async () => { rmSync(dir, { recursive: true, force: true }); });
  return { dir, home, configFile, original, bin, opened };
}

// Async spawn: the mock gateway lives in this process, so spawnSync would
// block its event loop and make every health probe fail spuriously.
function runUi(fixture: ReturnType<typeof createFixture>, overrides: NodeJS.ProcessEnv = {}): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliJs, "ui"], {
      env: { ...prodLikeEnv(fixture.home, fixture.bin), SERVICE_PORT: "", ...overrides },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`ccr ui timed out: ${stderr}`)); }, 20_000);
    child.on("error", err => { clearTimeout(timer); reject(err); });
    child.on("close", status => { clearTimeout(timer); resolve({ status: status ?? -1, stdout, stderr }); });
  });
}

describe.skipIf(process.platform === "win32")("ccr ui preserves existing configuration", () => {
  it("uses a healthy gateway without a PID file and never rewrites config", async () => {
    expect(existsSync(cliJs)).toBe(true);
    const server = createServer((req, res) => {
      if (req.url === "/health") { res.writeHead(200, { "content-type": "application/json" }); res.end('{"status":"ok"}'); return; }
      res.writeHead(404); res.end();
    });
    const port = await listen(server);
    closers.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const f = createFixture(port);
    const res = await runUi(f);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`Opening UI at http://127.0.0.1:${port}/ui/`);
    expect(res.stderr).not.toContain("Failed");
    expect(readFileSync(f.configFile, "utf8")).toBe(f.original);
    expect(existsSync(join(f.home, ".claude-code-router.pid"))).toBe(false);
    expect(readFileSync(f.opened, "utf8")).toContain(`http://127.0.0.1:${port}/ui/`);
  }, 25_000);

  it("uses SERVICE_PORT when it overrides the config port", async () => {
    expect(existsSync(cliJs)).toBe(true);
    const server = createServer((req, res) => {
      if (req.url === "/health") { res.writeHead(200, { "content-type": "application/json" }); res.end('{"status":"ok"}'); return; }
      res.writeHead(404); res.end();
    });
    const port = await listen(server);
    closers.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const f = createFixture(port + 1);
    const res = await runUi(f, { SERVICE_PORT: String(port) });
    expect(res.status, res.stderr).toBe(0);
    // Both the health probe and UI URL use the same effective listener.
    expect(res.stdout).toContain(`Opening UI at http://127.0.0.1:${port}/ui/`);
    expect(readFileSync(f.configFile, "utf8")).toBe(f.original);
  }, 25_000);

  it("fails closed on malformed config without starting or rewriting it", async () => {
    expect(existsSync(cliJs)).toBe(true);
    const f = createFixture(3456);
    const malformed = "{ this is not valid JSON5";
    writeFileSync(f.configFile, malformed);
    const res = await runUi(f);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("Cannot safely probe CCR service");
    expect(readFileSync(f.configFile, "utf8")).toBe(malformed);
    expect(existsSync(join(f.home, "config-history"))).toBe(false);
  }, 25_000);

  it("uses PORT env override after SERVICE_PORT precedence", async () => {
    expect(existsSync(cliJs)).toBe(true);
    const server = createServer((req, res) => {
      if (req.url === "/health") { res.writeHead(200, { "content-type": "application/json" }); res.end('{"status":"ok"}'); return; }
      res.writeHead(404); res.end();
    });
    const port = await listen(server);
    closers.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const f = createFixture(port + 1);
    const res = await runUi(f, { PORT: String(port) });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`Opening UI at http://127.0.0.1:${port}/ui/`);
  }, 25_000);

  it("reports an unhealthy port and leaves the existing config byte-identical", async () => {
    expect(existsSync(cliJs)).toBe(true);
    const server = createServer((_req, res) => { res.writeHead(503); res.end("down"); });
    const port = await listen(server);
    closers.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const f = createFixture(port);
    const res = await runUi(f);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("existing configuration was left unchanged");
    expect(readFileSync(f.configFile, "utf8")).toBe(f.original);
    expect(existsSync(join(f.home, "config-history"))).toBe(false);
  }, 25_000);
});
