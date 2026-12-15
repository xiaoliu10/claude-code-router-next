#!/usr/bin/env node
import { run, restartService } from "./utils";
import { showStatus } from "./utils/status";
import { executeCodeCommand, PresetConfig } from "./utils/codeCommand";
import {
  cleanupPidFile,
  isServiceRunning,
  getServiceInfo,
} from "./utils/processCheck";
import { runModelSelector } from "./utils/modelSelector";
import { activateCommand } from "./utils/activateCommand";
import { readConfigFile, readConfigFileSafe } from "./utils";
import { version } from "../package.json";
import { spawn, exec } from "child_process";
import {getPresetDir, loadConfigFromManifest, PID_FILE, readPresetFile, REFERENCE_COUNT_FILE} from "@wengine-ai/claude-code-router-shared";
import fs, { existsSync, readFileSync } from "fs";
import { join } from "path";
import { parseStatusLineData, StatusLineInput } from "./utils/statusline";
import { handlePresetCommand} from "./utils/preset";
import { handleInstallCommand } from "./utils/installCommand";
import { handlePluginCommand } from "./utils/pluginCommand";
import {
  disableConfiguredClientsForStop,
  enableConfiguredClientsForStart,
  handleClientsCommand,
} from "./utils/clients";


const command = process.argv[2];

// Define all known commands
const KNOWN_COMMANDS = [
  "start",
  "stop",
  "restart",
  "status",
  "statusline",
  "code",
  "model",
  "preset",
  "install",
  "plugin",
  "clients",
  "activate",
  "env",
  "ui",
  "-v",
  "version",
  "-h",
  "help",
];

const HELP_TEXT = `
Usage: ccr [command] [preset-name]

Commands:
  start         Start server
  stop          Stop server
  restart       Restart server
  status        Show server status
  statusline    Integrated statusline
  code          Execute claude command
  model         Interactive model selection and configuration
  model --project  Configure model routing for the current project only
  preset        Manage presets (export, install, list, delete)
  install       Install preset from GitHub marketplace
  plugin        Manage provider plugins (add, list, remove, enable, disable)
  clients       Manage client integrations (Claude Code, Codex)
  activate      Output environment variables for shell integration
  ui            Open the web UI in browser
  -v, version   Show version information
  -h, help      Show help information

Presets:
  Any preset directory in ~/.claude-code-router/presets/

Examples:
  ccr start
  ccr code "Write a Hello World"
  ccr my-preset "Write a Hello World"    # Use preset configuration
  ccr model
  ccr model --project                    # Configure model routing for this project only
  ccr preset export my-config            # Export current config as preset
  ccr preset install /path/to/preset     # Install a preset from directory
  ccr preset list                        # List all presets
  ccr install my-preset                  # Install preset from marketplace
  ccr plugin add /path/to/plugin-pkg     # Install a provider plugin
  ccr plugin list                        # List installed provider plugins
  ccr clients list
  ccr clients enable claudeCode codex
  eval "$(ccr activate)"  # Set environment variables globally
  ccr ui
`;

async function getServiceProbePort(): Promise<number> {
  // Match createCcrServer(): SERVICE_PORT overrides the effective config
  // port. A malformed override is not silently ignored by the runtime, so
  // reject it here instead of probing a different listener.
  if (process.env.SERVICE_PORT) {
    const envPort = Number(process.env.SERVICE_PORT);
    if (!Number.isInteger(envPort) || envPort < 1 || envPort > 65535) {
      throw new Error("SERVICE_PORT must be an integer between 1 and 65535");
    }
    return envPort;
  }
  const config = await readConfigFileSafe();
  const configuredPort = config.PORT == null ? 3456 : Number(config.PORT);
  const effectivePort = process.env.PORT ? Number(process.env.PORT) : configuredPort;
  if (!Number.isInteger(effectivePort) || effectivePort < 1 || effectivePort > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }
  return effectivePort;
}

async function isServiceHealthy(timeoutMs = 1500): Promise<boolean> {
  const port = await getServiceProbePort();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: controller.signal,
      });
      if (!response.ok) return false;
      const body: any = await response.json().catch(() => null);
      return body?.status === "ok";
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

async function waitForService(
  timeout = 10000,
  initialDelay = 1000
): Promise<boolean> {
  // Wait for an initial period to let the service initialize
  await new Promise((resolve) => setTimeout(resolve, initialDelay));

  const startTime = Date.now();
  while (Date.now() - startTime < timeout) {
    // HTTP health is authoritative. A stale/missing PID file while Desktop
    // owns the port used to make this return false and trigger destructive
    // "default configuration" recovery.
    if (await isServiceHealthy()) {
      // Wait for an additional short period to ensure service is fully ready
      await new Promise((resolve) => setTimeout(resolve, 500));
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

async function main() {
  const isRunning = isServiceRunning()

  // If command is not a known command, check if it's a preset
  if (command && !KNOWN_COMMANDS.includes(command)) {
    const manifest = await readPresetFile(command);

    if (manifest) {
      // This is a preset, load its configuration
      const presetDir = getPresetDir(command);
      const config = loadConfigFromManifest(manifest, presetDir);

      // Execute code command
      const codeArgs = process.argv.slice(3); // Get remaining arguments

      // Check noServer configuration
      const shouldStartServer = config.noServer !== true;

      // Build environment variable overrides
      let envOverrides: Record<string, string> = {};

      // Handle provider configuration (supports both old and new formats)
      let provider: any = null;

      // Old format: config.provider is the provider name
      if (config.provider && typeof config.provider === 'string') {
        const globalConfig = await readConfigFile();
        provider = globalConfig.Providers?.find((p: any) => p.name === config.provider);
      }
      // New format: config.Providers is an array of providers
      else if (config.Providers && config.Providers.length > 0) {
        provider = config.Providers[0];
      }

      // If noServer is not true, use local server baseurl
      if (shouldStartServer) {
        const globalConfig = await readConfigFile();
        const port = globalConfig.PORT || 3456;
        envOverrides = {
          ...envOverrides,
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/preset/${command}`,
        };
      } else if (provider) {
        // Handle api_base_url, remove /v1/messages suffix
        if (provider.api_base_url) {
          let baseUrl = provider.api_base_url;
          if (baseUrl.endsWith('/v1/messages')) {
            baseUrl = baseUrl.slice(0, -'/v1/messages'.length);
          } else if (baseUrl.endsWith('/')) {
            baseUrl = baseUrl.slice(0, -1);
          }
          envOverrides = {
            ...envOverrides,
            ANTHROPIC_BASE_URL: baseUrl,
          };
        }

        // Handle api_key
        if (provider.api_key) {
          envOverrides = {
            ...envOverrides,
            ANTHROPIC_AUTH_TOKEN: provider.api_key,
          };
        }
      }

      // Build PresetConfig
      const presetConfig: PresetConfig = {
        noServer: config.noServer,
        claudeCodeSettings: config.claudeCodeSettings,
        StatusLine: config.StatusLine
      };

      if (shouldStartServer && !isRunning) {
        console.log("Service not running, starting service...");
        const cliPath = join(__dirname, "cli.js");
        const startProcess = spawn("node", [cliPath, "start"], {
          detached: true,
          stdio: "ignore",
        });

        startProcess.on("error", (error) => {
          console.error("Failed to start service:", error.message);
          process.exit(1);
        });

        startProcess.unref();

        if (await waitForService()) {
          executeCodeCommand(codeArgs, presetConfig, envOverrides, command);
        } else {
          console.error(
            "Service startup timeout, please manually run `ccr start` to start the service"
          );
          process.exit(1);
        }
      } else {
        // Service is already running or no need to start server
        if (shouldStartServer && !isRunning) {
          console.error("Service is not running. Please start it first with `ccr start`");
          process.exit(1);
        }
        executeCodeCommand(codeArgs, presetConfig, envOverrides, command);
      }
      return;
    } else {
      // Not a preset nor a known command
      console.log(HELP_TEXT);
      process.exit(1);
    }
  }

  switch (command) {
    case "start":
      await run();
      // Client-integration env hooks are best-effort; a broken integration
      // must not stop the router from starting.
      try { await enableConfiguredClientsForStart(); } catch { /* best-effort */ }
      break;
    case "stop":
      try { await disableConfiguredClientsForStop(); } catch { /* best-effort */ }
      try {
        const pid = parseInt(readFileSync(PID_FILE, "utf-8"));
        process.kill(pid);
        cleanupPidFile();
        if (existsSync(REFERENCE_COUNT_FILE)) {
          try {
            fs.unlinkSync(REFERENCE_COUNT_FILE);
          } catch (e) {
            // Ignore cleanup errors
          }
        }
        console.log(
          "claude code router service has been successfully stopped."
        );
      } catch (e) {
        console.log(
          "Failed to stop the service. It may have already been stopped."
        );
        cleanupPidFile();
      }
      break;
    case "status":
      await showStatus();
      break;
    case "statusline":
      // Read JSON input from stdin
      let inputData = "";
      process.stdin.setEncoding("utf-8");
      process.stdin.on("readable", () => {
        let chunk;
        while ((chunk = process.stdin.read()) !== null) {
          inputData += chunk;
        }
      });

      process.stdin.on("end", async () => {
        try {
          const input: StatusLineInput = JSON.parse(inputData);
          // Check if preset name is provided as argument
          const presetName = process.argv[3];
          const statusLine = await parseStatusLineData(input, presetName);
          console.log(statusLine);
        } catch (error) {
          console.error("Error parsing status line data:", error);
          process.exit(1);
        }
      });
      break;
    // ADD THIS CASE
    case "model":
      await runModelSelector({ project: process.argv.slice(3).includes("--project") });
      break;
    case "preset":
      await handlePresetCommand(process.argv.slice(3));
      break;
    case "install":
      const presetName = process.argv[3];
      await handleInstallCommand(presetName);
      break;
    case "plugin": {
      // handlePluginCommand reports failures on stderr and returns the exit
      // code (0 ok, 1 usage/validation failure).
      const pluginExitCode = await handlePluginCommand(process.argv.slice(3));
      if (pluginExitCode !== 0) process.exit(pluginExitCode);
      break;
    }
    case "clients":
      await handleClientsCommand(process.argv.slice(3));
      break;
    case "activate":
    case "env":
      await activateCommand();
      break;
    case "code":
      if (!(await isServiceHealthy())) {
        if (await isServiceHealthy()) break;
        console.log("Service not running, starting service...");
        const cliPath = join(__dirname, "cli.js");
        const startProcess = spawn("node", [cliPath, "start"], {
          detached: true,
          stdio: "ignore",
        });

        startProcess.on("error", (error) => {
          console.error("Failed to start service:", error.message);
          process.exit(1);
        });

        startProcess.unref();

        if (!(await waitForService())) {
          console.error(
            "Service startup timeout, please manually run `ccr start` to start the service"
          );
          process.exit(1);
        }
      }
      {
        const codeArgs = process.argv.slice(3);
        executeCodeCommand(codeArgs);
      }
      break;
    case "ui":
      // A Desktop-owned or watchdog-started gateway may be healthy without a
      // matching PID file. Probe HTTP first: never spawn a duplicate starter
      // and NEVER rewrite an existing configuration because startup timed out.
      try {
        await getServiceProbePort();
      } catch (error: any) {
        console.error(`Cannot safely probe CCR service: ${error.message}`);
        process.exit(1);
      }
      if (!(await isServiceHealthy())) {
        if (await isServiceHealthy()) break;
        console.log("Service not running, starting service...");
        const cliPath = join(__dirname, "cli.js");
        const startProcess = spawn("node", [cliPath, "start"], {
          detached: true,
          stdio: "ignore",
        });

        startProcess.on("error", (error) => {
          console.error("Failed to start service:", error.message);
          process.exit(1);
        });

        startProcess.unref();

        if (!(await waitForService())) {
          console.error(
            "Service startup timeout; existing configuration was left unchanged. Run `ccr start` to inspect startup errors."
          );
          process.exit(1);
        }
      }

      // Get service info and open UI using the same effective port as the
      // health probe, including SERVICE_PORT overrides.
      const serviceInfo = await getServiceInfo();
      const probePort = await getServiceProbePort();
      serviceInfo.endpoint = `http://127.0.0.1:${probePort}`;

      // Add temporary API key as URL parameter if successfully generated
      const uiUrl = `${serviceInfo.endpoint}/ui/`;

      console.log(`Opening UI at ${uiUrl}`);

      // Open URL in browser based on platform
      const platform = process.platform;
      let openCommand = "";

      if (platform === "win32") {
        // Windows
        openCommand = `start ${uiUrl}`;
      } else if (platform === "darwin") {
        // macOS
        openCommand = `open ${uiUrl}`;
      } else if (platform === "linux") {
        // Linux
        openCommand = `xdg-open ${uiUrl}`;
      } else {
        console.error("Unsupported platform for opening browser");
        process.exit(1);
      }

      exec(openCommand, (error) => {
        if (error) {
          console.error("Failed to open browser:", error.message);
          process.exit(1);
        }
      });
      break;
    case "-v":
    case "version":
      console.log(`claude-code-router version: ${version}`);
      break;
    case "restart":
      // Deliberately NO disable here. A restart is a transient process swap:
      // disabling first flipped config.json (managed:false) plus every client
      // window file for the whole restart window, and flipped it back on the
      // enable after. Any desktop/web panel opened before the restart then
      // held a stale config revision — routing saves failed with
      // "Routing draft is stale" until the panel was refreshed. "ccr stop"
      // keeps the disable (clients must fall back to official config while
      // CCR is down); the enable below is a conditional no-op when the
      // managed state is already current.
      await restartService();
      try { await enableConfiguredClientsForStart(); } catch { /* best-effort */ }
      break;
    case "-h":
    case "help":
      console.log(HELP_TEXT);
      break;
    default:
      console.log(HELP_TEXT);
      process.exit(1);
  }
}

main().catch(console.error);
