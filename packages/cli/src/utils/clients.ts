import {
  applyClientSelection,
  CLIENT_IDS,
  disableClient,
  disableConfiguredClients,
  enableClient,
  enableConfiguredClients,
  isClientId,
  listClientStatuses,
  restoreClient,
  syncGlobalProjectTakeovers,
  type ClientApplyResult,
  type ClientId,
  type ClientOperationResult,
} from "@wengine-ai/claude-code-router-shared";
import { readConfigFile, writeConfigFile } from ".";

function printOperationResults(result: ClientApplyResult): void {
  for (const item of result.results) {
    if (!item.success) {
      console.error(`✗ ${item.id}: ${item.error || "operation failed"}`);
      continue;
    }

    const action = item.action === "enable" ? "enabled" : item.action === "restore" ? "restored" : "disabled";
    console.log(`✓ ${item.status?.name || item.id} ${action}`);
  }
}

async function syncProjectTakeoversAndReport(config: Record<string, any>): Promise<boolean> {
  try {
    const syncResult = await syncGlobalProjectTakeovers(config);
    for (const failure of syncResult.failed) {
      console.error(`✗ project takeover sync ${failure.path} (${failure.id}): ${failure.error}`);
    }
    return syncResult.failed.length === 0;
  } catch (error) {
    console.error(
      `✗ project takeover sync failed: ${error instanceof Error ? error.message : String(error)}`
    );
    return false;
  }
}

// A start/stop write whose content is unchanged is not free: it bumps the
// config mtime, appends a config-history snapshot, and during a restart it
// can interleave with the gateway's own saves. Only write when the managed
// state actually moved. The enable/disable helpers mutate the config object
// in place and return it, so the comparison baseline MUST be captured
// before the call — comparing the result against the same reference would
// always read as "unchanged" and silently skip a real repair.
// What a start/stop sync is allowed to change: each client's takeover state.
// enableClient/disableClient additionally normalize the config entry (they
// spread resolved defaults, adding modelAlias/quota/etc.); normalizing a
// drifted entry is exactly what a start should repair once, but normalizing
// an entry whose takeover state is already current must NOT rewrite the live
// file. Comparing the semantic tuple keeps both properties: the baseline MUST
// be captured before the in-place mutation, and comparing the raw objects
// would always read as "changed" for enabled clients.
function clientSyncState(config: Record<string, any>): string {
  const clients = config?.Clients && typeof config.Clients === "object" ? config.Clients : {};
  return JSON.stringify(
    CLIENT_IDS.map((id) => [id, clients[id]?.enabled ?? null, clients[id]?.managed ?? null]),
  );
}

export async function enableConfiguredClientsForStart(): Promise<void> {
  const config = await readConfigFile();
  const before = clientSyncState(config);
  const result = enableConfiguredClients(config);
  if (clientSyncState(result.config) !== before) {
    await writeConfigFile(result.config);
  }
  await syncProjectTakeoversAndReport(result.config);

  if (!result.success) {
    printOperationResults(result);
  }
}

export async function disableConfiguredClientsForStop(): Promise<void> {
  const config = await readConfigFile();
  const before = clientSyncState(config);
  const result = disableConfiguredClients(config);
  if (clientSyncState(result.config) !== before) {
    await writeConfigFile(result.config);
  }

  if (!result.success) {
    printOperationResults(result);
  }
}

function printClientList(config: Record<string, any>): void {
  const statuses = listClientStatuses(config);
  console.log("\nClient Integrations");
  console.log("-------------------");
  for (const status of statuses) {
    const enabled = status.enabled ? "Enabled" : "Disabled";
    const managed = status.managed ? "managed by CCR" : "official config";
    const model = status.activeModel || status.modelAlias || "-";
    console.log(`${status.id.padEnd(10)} ${enabled.padEnd(8)} ${managed}`);
    console.log(`  name:  ${status.name}`);
    console.log(`  path:  ${status.configPath}`);
    console.log(`  model: ${model}`);
    if (status.details) {
      console.log(`  note:  ${status.details}`);
    }
  }
}

function validateClientArgs(args: string[], allowEmpty = false): ClientId[] {
  if (args.length === 0) {
    if (allowEmpty) return [];
    throw new Error(`No clients specified. Available clients: ${CLIENT_IDS.join(", ")}`);
  }

  const invalid = args.filter((id) => !isClientId(id));
  if (invalid.length > 0) {
    throw new Error(`Unknown client(s): ${invalid.join(", ")}`);
  }

  return args as ClientId[];
}

async function runClientOperations(
  ids: string[],
  action: "enable" | "disable" | "restore"
): Promise<ClientApplyResult> {
  const config = await readConfigFile();
  const results: ClientOperationResult[] = [];

  for (const id of validateClientArgs(ids)) {
    try {
      if (action === "enable") {
        results.push(enableClient(config, id));
      } else if (action === "restore") {
        results.push(restoreClient(config, id));
      } else {
        results.push(disableClient(config, id));
      }
    } catch (error) {
      results.push({
        id,
        action,
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  await writeConfigFile(config);
  const projectSyncSucceeded = await syncProjectTakeoversAndReport(config);
  return {
    success: results.every((item) => item.success) && projectSyncSucceeded,
    results,
    clients: listClientStatuses(config),
    config,
  };
}

export async function handleClientsCommand(args: string[]): Promise<void> {
  const subcommand = args[0] || "list";

  switch (subcommand) {
    case "list": {
      const config = await readConfigFile();
      printClientList(config);
      return;
    }
    case "apply": {
      const config = await readConfigFile();
      const result = applyClientSelection(config, validateClientArgs(args.slice(1), true));
      await writeConfigFile(result.config);
      const projectSyncSucceeded = await syncProjectTakeoversAndReport(result.config);
      printOperationResults(result);
      if (!result.success || !projectSyncSucceeded) process.exit(1);
      return;
    }
    case "enable":
    case "disable":
    case "restore": {
      const result = await runClientOperations(args.slice(1), subcommand);
      printOperationResults(result);
      if (!result.success) process.exit(1);
      return;
    }
    default:
      console.log(`Usage:
  ccr clients list
  ccr clients apply [client...]
  ccr clients enable claudeCode codex
  ccr clients disable codex
  ccr clients restore claudeCode`);
      process.exit(1);
  }
}
