//! Provider-plugin center: installed inventory, marketplace catalog, validated
//! one-click install/update and a small allowlisted action surface.
//!
//! Gateway seams (packages/core/src/ccr):
//! - GET  /api/plugins          installed records + ACTIVE manifest state. A
//!   record that failed to load (or is disabled) carries `version:null` and an
//!   `error`; only activated plugins expose management routes.
//! - GET  /api/plugins/catalog  npm search catalog. `installedVersion` is the
//!   on-disk manifest version (what a restart would activate), NOT the active
//!   manifest version from /api/plugins — after an install without restart the
//!   two legitimately differ. `updateAvailable` is computed by the route with
//!   semver `valid` + `gt`; a registry outage degrades to an empty list plus
//!   `warning:"registry_unavailable"` (never a 500).
//! - POST /api/plugins/install-pinned  verifies the confirmed npm release and
//!   previous install under the gateway install lock. Confirms with
//!   `{ok:true, name, version, restartRequired:true}`. Nothing hot-loads and
//!   this module NEVER restarts the gateway — the user decides via the
//!   existing service controls.
//!
//! Safety contract: every command is restricted to the local control-center
//! views via `popup::guard`; installs and actions hold the shared AdminClient
//! write lock; request paths come exclusively from the static action table
//! (never from user input); errors are fixed strings (no npm output, registry
//! URLs, response bodies or credential material). Installs fail closed unless
//! a fresh, complete catalog validates the exact package name and version.
//!
//! Actions are offered only for shipped plugins whose route contract works
//! WITHOUT a site/account selector:
//! - qoder registers one route set PER SITE (`/api/qoder`, `/api/qoder/cn`);
//!   every action would implicitly pick a site, so none is offered.
//! - workbuddy disconnect without `site` is a full reset of EVERY connected
//!   site, and kiro disconnect without `account` removes EVERY account — both
//!   need a validated selector the desktop contract does not carry, so they
//!   are skipped (sync/usage default to the active account server-side).
//! - gemini-oauth has no POST /usage; its usage refresh is GET /quota.

use crate::api::AdminClient;
use reqwest::Method;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::Duration;
use tauri::WebviewWindow;

const ERR_UNAVAILABLE: &str = "Gateway connection is unavailable";
const ERR_INVALID: &str = "Invalid plugin request";
const ERR_INVENTORY: &str = "Gateway returned invalid plugin inventory";
const ERR_REGISTRY: &str = "Plugin catalog is unavailable; try again later";
const ERR_NOT_LISTED: &str = "Plugin is not listed in the verified catalog";
const ERR_ALREADY_INSTALLED: &str = "Plugin is already installed; use update instead";
const ERR_NO_UPDATE: &str = "No validated update is available for this plugin";
const ERR_INSTALL: &str = "Plugin install was not confirmed by the gateway";
const ERR_UNSUPPORTED: &str = "This plugin action is not supported in the desktop app";
const ERR_NOT_LOADED: &str = "Plugin is not loaded; restart the gateway after installing";
const ERR_ACTION: &str = "Plugin action was not confirmed by the gateway";

/// Same bound as the shared install core's npm-spec allowlist.
const MAX_NAME_LENGTH: usize = 214;
/// npm descriptions are display text; anything huger is not a catalog row we
/// are willing to forward.
const MAX_DESCRIPTION_LENGTH: usize = 4096;
/// npm pack alone is bounded to 30s server-side; allow the full validated
/// install (pack + archive checks + atomic swap) to finish before giving up.
const INSTALL_TIMEOUT: Duration = Duration::from_secs(60);
/// Catalog searches run in parallel with a 30-second gateway budget.
const CATALOG_TIMEOUT: Duration = Duration::from_secs(35);
const ACTION_TIMEOUT: Duration = Duration::from_secs(20);

// ============================== IPC projections ==============================

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct PluginInventoryEntry {
    /// Installed manifest id (the plugins.json record / install directory).
    pub id: String,
    /// Display name. Shipped manifests expose no separate display name, so
    /// this is the manifest id; the UI may prettify it.
    pub name: String,
    /// ACTIVE manifest version; null when installed but not loaded.
    pub version: Option<String>,
    pub loaded: bool,
    #[serde(rename = "connectionState", skip_serializing_if = "Option::is_none")]
    pub connection_state: Option<ConnectionState>,
    pub actions: Vec<&'static str>,
    /// An omitted catalog is unavailable. An empty array is a known empty catalog.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<String>>,
    #[serde(rename = "modelsPartial", skip_serializing_if = "std::ops::Not::not")]
    pub models_partial: bool,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum ConnectionState {
    Connected,
    Disconnected,
    Expired,
    Cooling,
    Error,
    AwaitingFirstRequest,
    Disabled,
    Configured,
    Unconfigured,
    Unknown,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct PluginInventory {
    pub plugins: Vec<PluginInventoryEntry>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginCatalogEntry {
    /// npm package name (or the manifest/source name for local-only rows).
    pub name: String,
    pub description: String,
    /// Latest version the npm search index offers ("" when unknown).
    pub version: String,
    pub installed: bool,
    /// On-disk installed manifest version — may differ from the ACTIVE
    /// manifest version in the inventory until the gateway restarts.
    pub installed_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed_name: Option<String>,
    pub update_available: bool,
    pub local_only: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct PluginCatalog {
    pub plugins: Vec<PluginCatalogEntry>,
    /// True when the registry could not be reached (the route's stable
    /// `registry_unavailable` warning): the list is incomplete and installs
    /// fail closed until a complete catalog loads.
    pub partial: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InstallOutcome {
    pub restart_required: bool,
    pub id: String,
    pub version: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(untagged)]
pub enum ActionOutcome {
    Completed { success: bool },
    Usage { usage: UsageOutcome },
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum UsageOutcome {
    Fresh,
    Stale,
    Unavailable,
}

fn usage_outcome(id: &str, reply: &Value) -> UsageOutcome {
    use UsageOutcome::*;
    let available = match id {
        "kiro" | "cursor" | "grok" if reply["known"] == true => match reply["stale"].as_bool() {
            Some(true) => return Stale,
            Some(false) => true,
            None => false,
        },
        "workbuddy" => reply["usage"]["used"].is_number() && reply["usage"]["limit"].is_number(),
        "codex" => ["primary", "secondary"]
            .iter()
            .any(|window| reply[*window]["usedPercent"].is_number()),
        "gemini-oauth" => {
            reply["pools"]
                .as_array()
                .is_some_and(|rows| rows.iter().any(|row| row["remaining"].is_number()))
                || reply["models"]
                    .as_object()
                    .is_some_and(|rows| rows.values().any(|row| row["remaining"].is_number()))
        }
        _ => false,
    };
    if available {
        Fresh
    } else {
        Unavailable
    }
}

// ============================== Name allowlists ==============================

/// Installed manifest name: `PLUGIN_NAME_PATTERN` from the shared install
/// core — unscoped, alphanumeric start, then alphanumerics or `-`.
fn valid_plugin_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_NAME_LENGTH
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
}

/// npm package request name: `NPM_SPEC_PATTERN` from the shared install core
/// — lowercase, optional `@scope/`, no version tag, path or URL shape.
fn valid_npm_name(value: &str) -> bool {
    if value.is_empty() || value.len() > MAX_NAME_LENGTH || value.starts_with('-') {
        return false;
    }
    let package = if let Some(scope) = value.strip_prefix('@') {
        let Some((scope, package)) = scope.split_once('/') else {
            return false;
        };
        if scope.is_empty() || !valid_npm_part(scope) {
            return false;
        }
        package
    } else {
        value
    };
    valid_npm_part(package)
}

/// One `[a-z0-9-~][a-z0-9-._~]*` segment of an npm package name.
fn valid_npm_part(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && (bytes[0].is_ascii_lowercase()
            || bytes[0].is_ascii_digit()
            || matches!(bytes[0], b'-' | b'~'))
        && bytes.iter().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'.' | b'_' | b'~')
        })
}

// ============================== Action allowlist ==============================

/// How a successful gateway response confirms the action. Mirrors each
/// shipped plugin's actual route contract — HTTP 200 alone is NOT enough
/// where the route reports an explicit success/ok flag.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Confirmation {
    /// Body must carry `success:true` (codex/workbuddy/kiro/grok/cursor sync,
    /// codex/grok/cursor disconnect).
    SuccessTrue,
    /// Body must carry `ok:true` (gemini-oauth sync/disconnect, workbuddy usage).
    OkTrue,
    /// Body must be a JSON object (kiro/grok/cursor usage snapshots).
    JsonObject,
    /// Any valid JSON confirms; the quota surface is legitimately null when
    /// the account has no quota info (codex usage, gemini-oauth quota).
    AnyJson,
}

#[derive(Clone, Copy, Debug)]
struct ActionRoute {
    action: &'static str,
    /// Fixed allowlisted gateway path — never built from user input.
    path: &'static str,
    get: bool,
    confirm: Confirmation,
}

const fn post(action: &'static str, path: &'static str, confirm: Confirmation) -> ActionRoute {
    ActionRoute {
        action,
        path,
        get: false,
        confirm,
    }
}

const CODEX_ACTIONS: &[ActionRoute] = &[
    post("sync", "/api/codex/sync", Confirmation::SuccessTrue),
    post("usage", "/api/codex/usage", Confirmation::AnyJson),
    post(
        "disconnect",
        "/api/codex/disconnect",
        Confirmation::SuccessTrue,
    ),
];
const GEMINI_OAUTH_ACTIONS: &[ActionRoute] = &[
    post("sync", "/api/gemini-oauth/sync", Confirmation::OkTrue),
    // No POST /usage exists; the read-only quota GET is the refresh lane.
    ActionRoute {
        action: "usage",
        path: "/api/gemini-oauth/quota",
        get: true,
        confirm: Confirmation::AnyJson,
    },
    post(
        "disconnect",
        "/api/gemini-oauth/disconnect",
        Confirmation::OkTrue,
    ),
];
/// No disconnect: without a `site` selector the route resets EVERY site.
const WORKBUDDY_ACTIONS: &[ActionRoute] = &[
    post("sync", "/api/workbuddy/sync", Confirmation::SuccessTrue),
    post("usage", "/api/workbuddy/usage", Confirmation::OkTrue),
];
/// No disconnect: without an `account` selector the route removes EVERY account.
const KIRO_ACTIONS: &[ActionRoute] = &[
    post("sync", "/api/kiro/sync", Confirmation::SuccessTrue),
    post("usage", "/api/kiro/usage", Confirmation::JsonObject),
];
const GROK_ACTIONS: &[ActionRoute] = &[
    post("sync", "/api/grok/sync", Confirmation::SuccessTrue),
    post("usage", "/api/grok/usage", Confirmation::JsonObject),
    post(
        "disconnect",
        "/api/grok/disconnect",
        Confirmation::SuccessTrue,
    ),
];
const CURSOR_ACTIONS: &[ActionRoute] = &[
    post("sync", "/api/cursor/sync", Confirmation::SuccessTrue),
    post("usage", "/api/cursor/usage", Confirmation::JsonObject),
    post(
        "disconnect",
        "/api/cursor/disconnect",
        Confirmation::SuccessTrue,
    ),
];

/// Shipped-plugin action table. qoder (per-site route bases) and any unknown
/// third-party plugin get no actions: the desktop contract carries no
/// validated site/account selector and no arbitrary route access.
fn action_routes(id: &str) -> &'static [ActionRoute] {
    match id {
        "codex" => CODEX_ACTIONS,
        "gemini-oauth" => GEMINI_OAUTH_ACTIONS,
        "workbuddy" => WORKBUDDY_ACTIONS,
        "kiro" => KIRO_ACTIONS,
        "grok" => GROK_ACTIONS,
        "cursor" => CURSOR_ACTIONS,
        _ => &[],
    }
}

// ============================== Projections ==============================

fn inventory_from(response: &Value) -> Result<PluginInventory, &'static str> {
    let entries = response["plugins"].as_array().ok_or(ERR_INVENTORY)?;
    let mut plugins = Vec::new();
    for entry in entries {
        let Some(id) = entry["name"]
            .as_str()
            .filter(|name| valid_plugin_name(name))
        else {
            continue;
        };
        if plugins.iter().any(|p: &PluginInventoryEntry| p.id == id) {
            continue;
        }
        let version = entry["version"]
            .as_str()
            .filter(|version| !version.trim().is_empty())
            .map(str::to_owned);
        // describeInstalledPlugins: activated records carry the manifest
        // version and enabled:true; failed/disabled records carry version:null
        // plus an error string. Only activated plugins have live routes.
        let loaded =
            entry["enabled"] == json!(true) && version.is_some() && entry.get("error").is_none();
        plugins.push(PluginInventoryEntry {
            id: id.to_owned(),
            name: id.to_owned(),
            version,
            loaded,
            connection_state: None,
            actions: if loaded {
                action_routes(id).iter().map(|route| route.action).collect()
            } else {
                Vec::new()
            },
            models: None,
            models_partial: false,
        });
    }
    Ok(PluginInventory { plugins })
}

fn catalog_from(response: &Value) -> Result<PluginCatalog, &'static str> {
    if response["ok"] != json!(true) {
        return Err(ERR_REGISTRY);
    }
    let partial = match response.get("warning") {
        None => false,
        Some(Value::String(_)) => true,
        Some(_) => return Err(ERR_REGISTRY),
    };
    let entries = response["plugins"].as_array().ok_or(ERR_REGISTRY)?;
    let mut plugins = Vec::new();
    for entry in entries {
        let Some(name) = entry["name"].as_str().filter(|name| valid_npm_name(name)) else {
            continue;
        };
        if plugins.iter().any(|p: &PluginCatalogEntry| p.name == name) {
            continue;
        }
        let (Some(description), Some(version), Some(installed)) = (
            entry["description"].as_str(),
            entry["version"].as_str(),
            entry["installed"].as_bool(),
        ) else {
            continue;
        };
        if description.len() > MAX_DESCRIPTION_LENGTH || version.len() > MAX_NAME_LENGTH {
            continue;
        }
        let installed_version = match entry.get("installedVersion") {
            None | Some(Value::Null) => None,
            Some(Value::String(version)) if !version.trim().is_empty() => Some(version.clone()),
            _ => continue,
        };
        plugins.push(PluginCatalogEntry {
            name: name.to_owned(),
            description: description.to_owned(),
            version: version.to_owned(),
            installed,
            installed_version,
            installed_name: entry["installedName"]
                .as_str()
                .filter(|id| valid_plugin_name(id))
                .map(str::to_owned),
            update_available: entry["updateAvailable"] == json!(true),
            local_only: entry["localOnly"] == json!(true),
        });
    }
    Ok(PluginCatalog { plugins, partial })
}

// WorkBuddy's status handler can migrate config. Only read its managed entries.
const STATUS_ROUTES: &[(&str, &[&str])] = &[
    ("codex", &["/api/codex/status"]),
    ("gemini-oauth", &["/api/gemini-oauth/status"]),
    ("gemini-agy-acp", &["/api/gemini-agy-acp/status"]),
    ("kiro", &["/api/kiro/status"]),
    ("cursor", &["/api/cursor/status"]),
    ("grok", &["/api/grok/status"]),
    ("qoder", &["/api/qoder/status", "/api/qoder/cn/status"]),
    ("workbuddy", &["/api/config"]),
];

fn status_state(id: &str, body: &Value) -> ConnectionState {
    use ConnectionState::*;
    let cooling = |key: &str| {
        body[key].as_u64().is_some_and(|until| {
            i128::from(until) * 1_000_000 > time::OffsetDateTime::now_utc().unix_timestamp_nanos()
        })
    };
    match id {
        "gemini-agy-acp" => match (body["enabled"].as_bool(), body["loaded"].as_bool()) {
            (Some(false), _) => Disabled,
            (Some(true), _) if body["installing"] == true => AwaitingFirstRequest,
            (Some(true), _) if body["installError"].is_object() => Error,
            (Some(true), Some(false)) if body["binaryFound"] == true || !body["binary"].is_null() => AwaitingFirstRequest,
            (Some(true), Some(false)) => Unknown,
            (Some(true), Some(true)) if body["lastError"].is_object() => Error,
            (Some(true), Some(true)) => Connected,
            _ => Unknown,
        },
        "codex" => match body["status"].as_str() {
            Some("not_connected") => Disconnected,
            Some("expired") => Expired,
            Some("error") if cooling("coolingUntil") => Cooling,
            Some("error") => Error,
            Some("connected") if cooling("coolingUntil") => Cooling,
            Some("connected") if body["lastErrorCode"].as_str().is_some() => Error,
            Some("connected") => Connected,
            _ => Unknown,
        },
        "gemini-oauth" | "kiro" => match body["connected"].as_bool() {
            None => Unknown,
            Some(true) if id == "gemini-oauth" && cooling("cooldownUntil") => Cooling,
            Some(_)
                if id == "gemini-oauth"
                    && body["lastError"]["code"] == "gemini_oauth_reauth_required" =>
            {
                Expired
            }
            Some(_) if id == "gemini-oauth" && body["lastError"].is_object() => Error,
            Some(true) => Connected,
            Some(false) => Disconnected,
        },
        _ => match body["status"].as_str() {
            Some("not_connected") => Disconnected,
            Some("expired") => Expired,
            Some("connected") if body["expired"] == true => Expired,
            Some("connected" | "error") if cooling("coolingUntil") => Cooling,
            Some("connected") if body["lastError"].is_string() => Error,
            Some("connected") => Connected,
            Some("error") => Error,
            _ => Unknown,
        },
    }
}

// Only the routing ID is part of the desktop contract. Object metadata, display
// names, account records, and raw error messages never enter the IPC result.
fn model_id(row: &Value) -> Option<&str> {
    let id = row.as_str().or_else(|| row["id"].as_str())?;
    (id.len() <= 256
        && !id.is_empty()
        && id.trim() == id
        && !id.starts_with("sk-")
        && !id.contains("://")
        && id
            .chars()
            .all(|c| c.is_alphanumeric() || " ._-/:+()[]".contains(c)))
    .then_some(id)
}

#[derive(Default)]
struct ModelCatalog {
    models: Option<Vec<String>>,
    partial: bool,
}

impl ModelCatalog {
    fn add_site(&mut self, body: &Value) {
        let Some(rows) = body["models"].as_array() else {
            self.partial = true;
            return;
        };
        // Hidden preferences are per site. A different site may expose the same ID.
        let hidden: HashSet<_> = body["hiddenModels"]
            .as_array()
            .into_iter()
            .flatten()
            .chain(rows.iter().filter(|row| row["hidden"] == true))
            .filter_map(model_id)
            .collect();
        let models = self.models.get_or_insert_with(Vec::new);
        let mut seen: HashSet<_> = models.iter().map(String::as_str).collect();
        let mut added = Vec::new();
        for id in rows.iter().filter_map(model_id) {
            if hidden.contains(id) || !seen.insert(id) {
                continue;
            }
            // Keep a malformed response from creating an unbounded DOM list.
            if models.len() + added.len() >= 1024 {
                self.partial = true;
                break;
            }
            added.push(id.to_owned());
        }
        models.extend(added);
    }
}

fn workbuddy_summary(config: &Value) -> (ConnectionState, ModelCatalog) {
    use ConnectionState::*;
    let mut catalog = ModelCatalog::default();
    let Some(entries) = config[crate::api::provider_list_key(config)].as_array() else {
        return (Unknown, catalog);
    };
    let mut state = Unconfigured;
    for entry in entries {
        // Same site-specific managed markers as the desktop quota adapters.
        let marker = match entry["name"].as_str() {
            Some("workbuddy") => "ccr-managed-workbuddy",
            Some("workbuddy-ai") => "ccr-managed-workbuddy-ai",
            _ => continue,
        };
        let key = entry["api_key"]
            .as_str()
            .or_else(|| entry["apiKey"].as_str());
        if entry["ccr_managed"] == true || key == Some(marker) {
            state = Configured;
            catalog.add_site(entry);
        }
    }
    (state, catalog)
}

async fn subscription_probe(
    client: &AdminClient,
    id: &str,
    paths: &[&'static str],
) -> (ConnectionState, ModelCatalog) {
    use ConnectionState::*;
    let mut catalog = ModelCatalog::default();
    let mut state = Disconnected;
    for path in paths {
        let body = client
            .quota_json(Method::GET, path, None)
            .await
            .unwrap_or(Value::Null);
        if id == "workbuddy" {
            return workbuddy_summary(&body);
        }
        let site = status_state(id, &body);
        match site {
            Connected | Cooling | AwaitingFirstRequest => catalog.add_site(&body),
            Unknown | Error => catalog.partial = true,
            _ => (),
        }
        // Qoder reports independently for each site. Prefer a usable catalog
        // regardless of which site is queried first.
        state = match (state, site) {
            (Connected, _) | (_, Connected) => Connected,
            (Cooling, _) | (_, Cooling) => Cooling,
            (Disconnected, next) => next,
            (previous, Disconnected | Unknown) => previous,
            (_, next) => next,
        };
    }
    (state, catalog)
}

// ============================== Service ==============================

pub struct PluginsService {
    client: Option<AdminClient>,
}

impl PluginsService {
    pub fn new(client: Option<AdminClient>) -> Self {
        Self { client }
    }

    async fn manifests(&self) -> Result<PluginInventory, &'static str> {
        let client = self.client.as_ref().ok_or(ERR_UNAVAILABLE)?;
        let response = client
            .get_json("/api/plugins")
            .await
            .map_err(|_| ERR_UNAVAILABLE)?;
        inventory_from(&response)
    }

    async fn inventory(&self) -> Result<PluginInventory, &'static str> {
        let mut inventory = self.manifests().await?;
        let client = self.client.as_ref().ok_or(ERR_UNAVAILABLE)?;
        let mut probes = tokio::task::JoinSet::new();
        for &(id, paths) in STATUS_ROUTES {
            if let Some(index) = inventory
                .plugins
                .iter()
                .position(|row| row.loaded && row.id == id)
            {
                inventory.plugins[index].connection_state = Some(ConnectionState::Unknown);
                let client = client.clone();
                probes.spawn(async move { (index, subscription_probe(&client, id, paths).await) });
            }
        }
        while let Some(result) = probes.join_next().await {
            if let Ok((index, (state, catalog))) = result {
                let plugin = &mut inventory.plugins[index];
                plugin.connection_state = Some(state);
                plugin.models_partial = catalog.partial;
                plugin.models = catalog.models;
            }
        }
        Ok(inventory)
    }

    async fn catalog(&self) -> Result<PluginCatalog, &'static str> {
        let client = self.client.as_ref().ok_or(ERR_UNAVAILABLE)?;
        let response = client
            .request_with_timeout(Method::GET, "/api/plugins/catalog", None, CATALOG_TIMEOUT)
            .await
            .map_err(|_| ERR_REGISTRY)?
            .json()
            .await
            .map_err(|_| ERR_REGISTRY)?;
        catalog_from(&response)
    }

    async fn install(
        &self,
        name: Option<Value>,
        version: Option<Value>,
        installed: Option<Value>,
    ) -> Result<InstallOutcome, &'static str> {
        let Some(Value::String(name)) = name else {
            return Err(ERR_INVALID);
        };
        if !valid_npm_name(&name) {
            return Err(ERR_INVALID);
        }
        let Some(Value::String(version)) = version else {
            return Err(ERR_INVALID);
        };
        let latest = semver::Version::parse(&version).map_err(|_| ERR_INVALID)?;
        let installed = installed.unwrap_or(Value::Null);
        let previous = if installed.is_null() {
            None
        } else {
            let id = installed["name"]
                .as_str()
                .filter(|id| valid_plugin_name(id))
                .ok_or(ERR_INVALID)?;
            let version = installed["version"].as_str().ok_or(ERR_INVALID)?;
            let current = semver::Version::parse(version).map_err(|_| ERR_INVALID)?;
            Some((id, version, current))
        };
        let client = self.client.as_ref().ok_or(ERR_UNAVAILABLE)?;
        let _write = client.write_guard().await;
        // Validate against a FRESH, complete catalog under the write lock —
        // never a cached or partial list. The npm name allowlist above already
        // excludes paths, URLs and version tags.
        let catalog = self.catalog().await?;
        if catalog.partial {
            return Err(ERR_REGISTRY);
        }
        let entry = catalog
            .plugins
            .iter()
            .find(|entry| entry.name == name)
            .ok_or(ERR_NOT_LISTED)?;
        if entry.version != version || entry.local_only {
            return Err(ERR_REGISTRY);
        }
        if let Some((id, previous_version, current)) = &previous {
            if !entry.installed
                || !entry.update_available
                || !latest.cmp_precedence(current).is_gt()
                || entry.installed_name.as_deref() != Some(*id)
                || entry.installed_version.as_deref() != Some(*previous_version)
            {
                return Err(ERR_NO_UPDATE);
            }
        } else if entry.installed {
            return Err(ERR_ALREADY_INSTALLED);
        }
        let expected = previous
            .as_ref()
            .map(|(name, version, _)| json!({"name":name,"version":version}));
        let body = json!({"name": name, "version": version, "installed": expected});
        let response = client
            .request_with_timeout(
                Method::POST,
                "/api/plugins/install-pinned",
                Some(&body),
                INSTALL_TIMEOUT,
            )
            .await
            .map_err(|_| ERR_INSTALL)?;
        let confirmed: Value = response.json().await.map_err(|_| ERR_INSTALL)?;
        if confirmed["ok"] != json!(true)
            || confirmed["restartRequired"] != json!(true)
            || !confirmed["name"].as_str().is_some_and(valid_plugin_name)
            || confirmed["version"] != version
            || previous.is_some_and(|(id, _, _)| confirmed["name"] != id)
        {
            return Err(ERR_INSTALL);
        }
        // Never restart here: the user restarts explicitly via service controls.
        Ok(InstallOutcome {
            restart_required: true,
            id: confirmed["name"].as_str().ok_or(ERR_INSTALL)?.to_owned(),
            version,
        })
    }

    async fn action(
        &self,
        id: Option<Value>,
        action: Option<Value>,
    ) -> Result<ActionOutcome, &'static str> {
        let (Some(Value::String(id)), Some(Value::String(action))) = (id, action) else {
            return Err(ERR_INVALID);
        };
        if !valid_plugin_name(&id) {
            return Err(ERR_INVALID);
        }
        let route = action_routes(&id)
            .iter()
            .find(|route| route.action == action)
            .ok_or(ERR_UNSUPPORTED)?;
        let client = self.client.as_ref().ok_or(ERR_UNAVAILABLE)?;
        let _write = client.write_guard().await;
        // Actions drive live plugin routes: confirm the plugin is actually
        // activated on a fresh read instead of trusting a stale UI list.
        let inventory = self.manifests().await?;
        if !inventory
            .plugins
            .iter()
            .any(|entry| entry.id == id && entry.loaded)
        {
            return Err(ERR_NOT_LOADED);
        }
        let (method, body) = if route.get {
            (Method::GET, None)
        } else {
            (Method::POST, Some(json!({})))
        };
        let response = client
            .request_with_timeout(method, route.path, body.as_ref(), ACTION_TIMEOUT)
            .await
            .map_err(|_| ERR_ACTION)?;
        let confirmed: Value = response.json().await.map_err(|_| ERR_ACTION)?;
        let ok = match route.confirm {
            Confirmation::SuccessTrue => confirmed["success"] == json!(true),
            Confirmation::OkTrue => confirmed["ok"] == json!(true),
            Confirmation::JsonObject => confirmed.is_object(),
            Confirmation::AnyJson => true,
        };
        if !ok {
            return Err(ERR_ACTION);
        }
        if action == "usage" {
            return Ok(ActionOutcome::Usage {
                usage: usage_outcome(&id, &confirmed),
            });
        }
        Ok(ActionOutcome::Completed { success: true })
    }
}

// ============================== Commands ==============================

#[tauri::command]
pub async fn plugin_inventory(
    window: WebviewWindow,
    service: tauri::State<'_, PluginsService>,
) -> Result<PluginInventory, String> {
    crate::popup::guard(&window)?;
    service.inventory().await.map_err(str::to_owned)
}

#[tauri::command]
pub async fn plugin_catalog(
    window: WebviewWindow,
    service: tauri::State<'_, PluginsService>,
) -> Result<PluginCatalog, String> {
    crate::popup::guard(&window)?;
    service.catalog().await.map_err(str::to_owned)
}

#[tauri::command]
pub async fn plugin_install(
    window: WebviewWindow,
    service: tauri::State<'_, PluginsService>,
    name: Option<Value>,
    version: Option<Value>,
    installed: Option<Value>,
) -> Result<InstallOutcome, String> {
    crate::popup::guard(&window)?;
    service
        .install(name, version, installed)
        .await
        .map_err(str::to_owned)
}

#[tauri::command]
pub async fn plugin_action(
    window: WebviewWindow,
    service: tauri::State<'_, PluginsService>,
    id: Option<Value>,
    action: Option<Value>,
) -> Result<ActionOutcome, String> {
    crate::popup::guard(&window)?;
    service.action(id, action).await.map_err(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::mock::{response, Mock};

    fn catalog_entry(name: &str, version: &str, installed: bool) -> Value {
        json!({
            "name": name, "description": "a provider plugin", "version": version,
            "installed": installed,
            "installedVersion": if installed { json!("1.0.0") } else { Value::Null },
        })
    }

    fn catalog(entries: Vec<Value>) -> Value {
        json!({"ok": true, "plugins": entries})
    }

    fn installed_record(name: &str, version: &str) -> Value {
        json!({"name": name, "version": version, "enabled": true,
            "cardUrl": format!("/plugins/{name}/card.js"), "locales": {"en": {}}})
    }

    fn failed_record(name: &str) -> Value {
        json!({"name": name, "version": null, "enabled": true,
            "error": "plugin missing or failed to load"})
    }

    // ------------------------------ inventory ------------------------------

    #[tokio::test]
    async fn inventory_separates_loaded_from_installed_and_advertises_only_safe_actions() {
        let mock = Mock::new(vec![response(json!({"plugins": [
            installed_record("codex", "1.0.14"),
            installed_record("gemini-oauth", "1.0.14"),
            installed_record("workbuddy", "1.0.3"),
            installed_record("kiro", "0.1.3"),
            installed_record("grok", "0.1.2"),
            installed_record("cursor", "0.1.1"),
            installed_record("qoder", "0.3.5"),
            installed_record("third-party", "9.9.9"),
            failed_record("codex-failed"),
            {"name": "disabled", "version": null, "enabled": false, "error": "disabled"},
        ]}))]);
        let inventory = PluginsService::new(Some(mock.client()))
            .manifests()
            .await
            .unwrap();
        let actions = |id: &str| {
            inventory
                .plugins
                .iter()
                .find(|p| p.id == id)
                .unwrap()
                .actions
                .clone()
        };
        assert_eq!(actions("codex"), ["sync", "usage", "disconnect"]);
        assert_eq!(actions("gemini-oauth"), ["sync", "usage", "disconnect"]);
        assert_eq!(actions("grok"), ["sync", "usage", "disconnect"]);
        assert_eq!(actions("cursor"), ["sync", "usage", "disconnect"]);
        // Selector-dependent disconnects and per-site qoder routes stay out.
        assert_eq!(actions("workbuddy"), ["sync", "usage"]);
        assert_eq!(actions("kiro"), ["sync", "usage"]);
        assert!(actions("qoder").is_empty());
        assert!(actions("third-party").is_empty());
        let failed = inventory
            .plugins
            .iter()
            .find(|p| p.id == "codex-failed")
            .unwrap();
        assert!(!failed.loaded);
        assert_eq!(failed.version, None);
        assert!(failed.actions.is_empty());
        let disabled = inventory
            .plugins
            .iter()
            .find(|p| p.id == "disabled")
            .unwrap();
        assert!(!disabled.loaded);
        assert!(disabled.actions.is_empty());
        let codex = inventory.plugins.iter().find(|p| p.id == "codex").unwrap();
        assert!(codex.loaded);
        assert_eq!(codex.version.as_deref(), Some("1.0.14"));
        assert_eq!(codex.name, "codex");
        let requests = mock.finish().await;
        assert_eq!(requests.len(), 1);
        assert!(requests[0].starts_with("GET /api/plugins "));
    }

    #[tokio::test]
    async fn inventory_skips_malformed_records_and_rejects_malformed_payloads() {
        let mock = Mock::new(vec![response(json!({"plugins": [
            null, {}, {"name": "../escape", "version": "1.0.0", "enabled": true},
            {"name": "bad/name", "version": "1.0.0", "enabled": true},
            {"name": 7, "version": "1.0.0", "enabled": true},
            installed_record("codex", "1.0.0"),
            installed_record("codex", "2.0.0"),
            {"name": "no-version", "enabled": true},
        ]}))]);
        let inventory = PluginsService::new(Some(mock.client()))
            .manifests()
            .await
            .unwrap();
        assert_eq!(inventory.plugins.len(), 2);
        assert_eq!(inventory.plugins[0].version.as_deref(), Some("1.0.0"));
        assert!(!inventory.plugins[1].loaded);
        assert!(inventory.plugins[1].actions.is_empty());
        mock.finish().await;
        for bad in [json!({}), json!({"plugins": {}}), json!([])] {
            let mock = Mock::new(vec![response(bad)]);
            assert_eq!(
                PluginsService::new(Some(mock.client()))
                    .manifests()
                    .await
                    .unwrap_err(),
                ERR_INVENTORY
            );
            mock.finish().await;
        }
        assert_eq!(
            PluginsService::new(None).manifests().await.unwrap_err(),
            ERR_UNAVAILABLE
        );
        let mock = Mock::new(vec![(500, "LEAK_SECRET".into())]);
        let error = PluginsService::new(Some(mock.client()))
            .manifests()
            .await
            .unwrap_err();
        assert!(!error.contains("LEAK_SECRET"));
        mock.finish().await;
    }

    #[tokio::test]
    async fn inventory_projects_only_safe_status_fields_for_loaded_plugins() {
        for (id, path, reply, state) in [
            (
                "codex",
                "/api/codex/status",
                response(json!({"status":"connected", "email":"private", "accountId":"private"})),
                "connected",
            ),
            (
                "kiro",
                "/api/kiro/status",
                response(json!({"connected":false,"accounts":["private"]})),
                "disconnected",
            ),
            (
                "gemini-oauth",
                "/api/gemini-oauth/status",
                response(json!({"connected":true,"email":"private"})),
                "connected",
            ),
            (
                "cursor",
                "/api/cursor/status",
                response(json!({"status":"not_connected","account":"private"})),
                "disconnected",
            ),
            (
                "grok",
                "/api/grok/status",
                response(json!({"status":"expired"})),
                "expired",
            ),
            (
                "codex",
                "/api/codex/status",
                (503, "private".into()),
                "unknown",
            ),
            (
                "codex",
                "/api/codex/status",
                response(json!({"status": "private"})),
                "unknown",
            ),
        ] {
            let mock = Mock::new(vec![
                response(
                    json!({"plugins":[installed_record(id, "1.0.0"), failed_record("qoder"), installed_record("unknown-plugin", "1.0.0"), failed_record("workbuddy")]}),
                ),
                reply,
            ]);
            let inventory = PluginsService::new(Some(mock.client()))
                .inventory()
                .await
                .unwrap();
            let safe = serde_json::to_value(inventory).unwrap();
            assert_eq!(safe["plugins"][0]["connectionState"], state);
            assert!(safe["plugins"][0].get("models").is_none());
            for index in 1..4 {
                assert!(safe["plugins"][index].get("connectionState").is_none());
                assert!(safe["plugins"][index].get("models").is_none());
            }
            assert!(!safe.to_string().contains("private"));
            let requests = mock.finish().await;
            assert_eq!(requests.len(), 2);
            assert!(requests[1].starts_with(&format!("GET {path} ")));
        }
    }

    async fn inventory_row(id: &str, path: &str, reply: (u16, String)) -> Value {
        let mock = Mock::new(vec![
            response(json!({"plugins": [installed_record(id, "1.0.0")]})),
            reply,
        ]);
        let inventory = PluginsService::new(Some(mock.client()))
            .inventory()
            .await
            .unwrap();
        let requests = mock.finish().await;
        assert_eq!(requests.len(), 2);
        assert!(requests[0].starts_with("GET /api/plugins "));
        assert!(requests[1].starts_with(&format!("GET {path} ")));
        let safe = serde_json::to_value(inventory).unwrap();
        assert!(!safe.to_string().contains("private"));
        safe["plugins"][0].clone()
    }

    #[tokio::test]
    async fn inventory_filters_hidden_and_invalid_models_and_drops_identity_fields() {
        for (id, path, state) in [
            ("codex", "/api/codex/status", json!({"status":"connected"})),
            ("kiro", "/api/kiro/status", json!({"connected":true})),
            (
                "gemini-oauth",
                "/api/gemini-oauth/status",
                json!({"connected":true}),
            ),
            (
                "cursor",
                "/api/cursor/status",
                json!({"status":"connected"}),
            ),
            ("grok", "/api/grok/status", json!({"status":"connected"})),
        ] {
            let mut body = json!({
                "models":["gpt-5", {"id":"vendor/model:1", "name":"private", "uid":"private"},
                    "gpt-5", {"id":"private-hidden","hidden":true}, "private-muted", null, {},
                    {"key":"private-key"}, {"name":"private"}, "", "  ", "private\n", "sk-private",
                    "private@example.com", "https://private", "private,other", "x".repeat(257)],
                "modelCount":99,"hiddenModels":["private-muted"], "email":"private", "accountId":"private",
                "accounts":[{"uid":"private"}], "connectionId":"private", "usage":{"private":1}
            });
            body.as_object_mut()
                .unwrap()
                .extend(state.as_object().unwrap().clone());
            let row = inventory_row(id, path, response(body)).await;
            assert_eq!(row["models"], json!(["gpt-5", "vendor/model:1"]));
            assert_eq!(row["connectionState"], "connected");
            assert!(row.get("modelsPartial").is_none());
        }
        let empty = inventory_row(
            "grok",
            "/api/grok/status",
            response(json!({
                "status":"connected", "models":[{"id":"private-hidden", "hidden":true}]
            })),
        )
        .await;
        assert_eq!(empty["models"], json!([]));
    }

    #[test]
    fn oversized_catalog_marks_visible_count_as_partial() {
        let mut catalog = ModelCatalog::default();
        let models: Vec<_> = (0..1025).map(|n| format!("model-{n}")).collect();
        catalog.add_site(&json!({"models": models}));
        assert!(catalog.partial);
        assert_eq!(catalog.models.unwrap(), models[..1024]);
    }

    #[tokio::test]
    async fn inventory_does_not_offer_stale_models_after_disconnect_or_failed_status() {
        for (payload, expected) in [
            (json!({"status":"expired","models":["stale"]}), ConnectionState::Expired),
            (json!({"status":"error","coolingUntil":u64::MAX,"models":["stale"]}), ConnectionState::Cooling),
            (json!({"status":"error","lastErrorCode":"codex_usage_limit","models":["stale"]}), ConnectionState::Error),
        ] {
            assert_eq!(status_state("codex", &payload), expected);
        }
        for (status, state) in [
            ("not_connected", "disconnected"),
            ("error", "error"),
            ("expired", "expired"),
            ("private", "unknown"),
        ] {
            let row = inventory_row(
                "codex",
                "/api/codex/status",
                response(json!({
                    "status":status, "lastError":"private", "models":["private-stale"]
                })),
            )
            .await;
            assert_eq!(row["connectionState"], state);
            assert!(row.get("models").is_none());
        }
        assert_eq!(
            status_state("cursor", &json!({"status":"connected","expired":true})),
            ConnectionState::Expired
        );
        assert_eq!(
            status_state(
                "gemini-oauth",
                &json!({"connected":true,"lastError":{"code":"gemini_oauth_reauth_required"}})
            ),
            ConnectionState::Expired
        );
        assert_eq!(
            status_state(
                "gemini-oauth",
                &json!({"connected":true,"cooldownUntil":u64::MAX})
            ),
            ConnectionState::Cooling
        );
    }

    #[tokio::test]
    async fn agy_status_requires_both_settings_and_transport_and_skips_unloaded_manifests() {
        assert_eq!(status_state("gemini-agy-acp", &json!({"enabled":true,"loaded":false})), ConnectionState::Unknown);
        assert_eq!(status_state("gemini-agy-acp", &json!({"enabled":true,"loaded":false,"installError":{"code":"install_failed"}})), ConnectionState::Error);
        assert_eq!(status_state("gemini-agy-acp", &json!({"enabled":true,"loaded":false,"binaryFound":true})), ConnectionState::AwaitingFirstRequest);
        let id = "gemini-agy-acp";
        for (enabled, loaded, state, catalog) in [
            (Some(false), Some(true), "disabled", false),
            (Some(true), Some(false), "awaitingFirstRequest", true),
            (Some(true), Some(true), "connected", true),
            (Some(true), None, "unknown", false),
            (None, Some(true), "unknown", false),
        ] {
            let row = inventory_row(id, "/api/gemini-agy-acp/status", response(json!({
                "enabled":enabled, "loaded":loaded, "binaryFound": loaded == Some(true),
                "accountEmail":"private", "binary":"/private/bin/agy",
                "apiKeyFingerprint":"private", "lastError":null,
                "models":[{"id":"gemini-pro", "name":"private"},{"id":"private-hidden"}], "hiddenModels":["private-hidden"]
            }))).await;
            assert_eq!(row["connectionState"], state);
            assert_eq!(row["actions"], json!([]));
            assert_eq!(
                row["models"],
                if catalog {
                    json!(["gemini-pro"])
                } else {
                    Value::Null
                }
            );
        }
        let mock = Mock::new(vec![response(json!({"plugins":[failed_record(id)]}))]);
        let inventory = PluginsService::new(Some(mock.client()))
            .inventory()
            .await
            .unwrap();
        assert!(!inventory.plugins[0].loaded);
        assert_eq!(inventory.plugins[0].connection_state, None);
        assert_eq!(mock.finish().await.len(), 1);
    }

    #[tokio::test]
    async fn workbuddy_reads_only_config_and_never_infers_login_from_managed_entries() {
        for key in ["Providers", "providers"] {
            let config = json!({key:[
                {"name":"other","ccr_managed":true, "models":["private-other"]},
                {"name":"workbuddy", "ccr_managed":true, "models":["cn", "shared"],"api_key":"private", "uid":"private"},
                {"name":"workbuddy-ai", "apiKey":"ccr-managed-workbuddy-ai", "models":["shared","intl"],"accounts":["private"]}
            ], "APIKEY":"private", "Clients":{"pi":{"key":"private"}}});
            let row = inventory_row("workbuddy", "/api/config", response(config)).await;
            assert_eq!(row["connectionState"], "configured");
            assert_eq!(row["models"], json!(["cn", "shared", "intl"]));
            assert_eq!(row["actions"], json!(["sync", "usage"]));
        }
        let unmanaged = json!({"Providers":[
            {"name":"workbuddy", "api_key":"private", "models":["private"]},
            {"name":"workbuddy-ai", "api_key":"ccr-managed-workbuddy", "models":["private"]},
            {"name":"other", "api_key":"ccr-managed-workbuddy-ai", "models":["private"]}
        ]});
        for (reply, state) in [
            (response(unmanaged), "unconfigured"),
            (response(json!({"Providers":{}})), "unknown"),
            ((503, "private".into()), "unknown"),
        ] {
            let row = inventory_row("workbuddy", "/api/config", reply).await;
            assert_eq!(row["connectionState"], state);
            assert!(row.get("models").is_none());
        }
    }

    #[tokio::test]
    async fn qoder_unions_visible_site_models_and_keeps_partial_success() {
        let intl = response(
            json!({"status":"connected", "connectionId":"private", "models":[
                {"id":"shared", "name":"private"}, {"id":"intl"}, {"id":"cn", "hidden":true}
            ]}),
        );
        let cn = response(
            json!({"status":"connected", "account":"private", "models":[{"id":"shared"}, {"id":"cn"}]}),
        );
        let failed = (503, "private".to_owned());
        for (first, second, expected, partial) in [
            (
                intl.clone(),
                cn.clone(),
                json!(["shared", "intl", "cn"]),
                false,
            ),
            (intl, failed.clone(), json!(["shared", "intl"]), true),
            (failed, cn, json!(["shared", "cn"]), true),
        ] {
            let mock = Mock::new(vec![
                response(json!({"plugins":[installed_record("qoder", "1.0.0")]})),
                first,
                second,
            ]);
            let inventory = PluginsService::new(Some(mock.client()))
                .inventory()
                .await
                .unwrap();
            assert_eq!(mock.finish().await.len(), 3);
            assert!(!serde_json::to_string(&inventory)
                .unwrap()
                .contains("private"));
            let row = &inventory.plugins[0];
            assert_eq!(row.connection_state, Some(ConnectionState::Connected));
            assert_eq!(json!(row.models), expected);
            assert_eq!(row.models_partial, partial);
        }
    }

    #[tokio::test]
    async fn qoder_connection_state_covers_both_sites() {
        for (international, cn, expected) in [
            ("not_connected", "connected", ConnectionState::Connected),
            (
                "not_connected",
                "not_connected",
                ConnectionState::Disconnected,
            ),
            ("invalid", "not_connected", ConnectionState::Unknown),
        ] {
            let mock = Mock::new(vec![
                response(json!({"plugins": [installed_record("qoder", "0.3.5")]})),
                response(json!({"status":international})),
                response(json!({"status":cn})),
            ]);
            let inventory = PluginsService::new(Some(mock.client()))
                .inventory()
                .await
                .unwrap();
            assert_eq!(inventory.plugins[0].connection_state, Some(expected));
            let requests = mock.finish().await;
            assert!(requests[1].starts_with("GET /api/qoder/status "));
            assert!(requests[2].starts_with("GET /api/qoder/cn/status "));
        }
    }

    // ------------------------------ catalog ------------------------------

    #[tokio::test]
    async fn slow_catalog_can_deliver_the_registry_warning() {
        assert!(
            CATALOG_TIMEOUT > Duration::from_secs(30) && CATALOG_TIMEOUT <= Duration::from_secs(60)
        );
        let mock = Mock::delayed(
            vec![response(
                json!({"ok":true,"warning":"registry_unavailable","plugins":[]}),
            )],
            Duration::from_millis(5200),
        );
        assert!(
            PluginsService::new(Some(mock.client()))
                .catalog()
                .await
                .unwrap()
                .partial
        );
        mock.finish().await;
    }

    #[tokio::test]
    async fn catalog_projects_installed_manifest_version_and_upgrade_flags() {
        let mut outdated = catalog_entry("@wengine-ai/ccr-provider-codex", "1.1.0", true);
        outdated["installedVersion"] = json!("1.0.0");
        outdated["updateAvailable"] = json!(true);
        let local = json!({"name": "local-plugin", "description": "", "version": "0.2.0",
            "installed": true, "installedVersion": "0.2.0", "localOnly": true});
        let mock = Mock::new(vec![response(catalog(vec![
            outdated,
            catalog_entry("@wengine-ai/ccr-provider-grok", "0.1.2", false),
            local,
        ]))]);
        let catalog = PluginsService::new(Some(mock.client()))
            .catalog()
            .await
            .unwrap();
        assert!(!catalog.partial);
        assert_eq!(
            serde_json::to_value(&catalog).unwrap(),
            json!({"plugins": [
                {"name": "@wengine-ai/ccr-provider-codex", "description": "a provider plugin",
                 "version": "1.1.0", "installed": true, "installedVersion": "1.0.0",
                 "updateAvailable": true, "localOnly": false},
                {"name": "@wengine-ai/ccr-provider-grok", "description": "a provider plugin",
                 "version": "0.1.2", "installed": false, "installedVersion": null,
                 "updateAvailable": false, "localOnly": false},
                {"name": "local-plugin", "description": "", "version": "0.2.0",
                 "installed": true, "installedVersion": "0.2.0",
                 "updateAvailable": false, "localOnly": true},
            ], "partial": false})
        );
        let requests = mock.finish().await;
        assert!(requests[0].starts_with("GET /api/plugins/catalog "));
    }

    #[tokio::test]
    async fn registry_outage_is_partial_and_malformed_catalogs_fail_closed() {
        let mock = Mock::new(vec![response(
            json!({"ok": true, "plugins": [], "warning": "registry_unavailable"}),
        )]);
        let outage = PluginsService::new(Some(mock.client()))
            .catalog()
            .await
            .unwrap();
        assert!(outage.partial);
        assert!(outage.plugins.is_empty());
        mock.finish().await;
        for bad in [
            json!({"ok": false, "plugins": []}),
            json!({"ok": true}),
            json!({"ok": true, "plugins": [], "warning": 7}),
            json!([]),
        ] {
            let mock = Mock::new(vec![response(bad)]);
            assert_eq!(
                PluginsService::new(Some(mock.client()))
                    .catalog()
                    .await
                    .unwrap_err(),
                ERR_REGISTRY
            );
            mock.finish().await;
        }
        // Malformed rows are skipped, never half-projected.
        let mock = Mock::new(vec![response(catalog(vec![
            json!({"name": "ok-plugin", "description": "", "version": "1.0.0", "installed": false}),
            json!({"name": "https://evil.example/x", "description": "", "version": "1.0.0", "installed": false}),
            json!({"name": "no-installed", "description": "", "version": "1.0.0"}),
            json!({"name": "bad-version", "description": "", "version": 7, "installed": false}),
            json!({"name": "bad-installed-version", "description": "", "version": "1.0.0", "installed": true, "installedVersion": 7}),
        ]))]);
        let projected = PluginsService::new(Some(mock.client()))
            .catalog()
            .await
            .unwrap();
        assert_eq!(projected.plugins.len(), 1);
        assert_eq!(projected.plugins[0].name, "ok-plugin");
        mock.finish().await;
        assert_eq!(
            PluginsService::new(None).catalog().await.unwrap_err(),
            ERR_UNAVAILABLE
        );
    }

    // ------------------------------ install ------------------------------

    #[tokio::test]
    async fn install_validates_name_version_and_previous_target_before_any_request() {
        let mock = Mock::new(vec![]);
        let service = PluginsService::new(Some(mock.client()));
        for name in [
            None,
            Some(json!(7)),
            Some(json!("")),
            Some(json!("../path")),
            Some(json!("/abs/path")),
            Some(json!("https://evil.example/x.tgz")),
            Some(json!("@scope/pkg@1.0.0")),
            Some(json!("pkg@1.0.0")),
            Some(json!("-flag")),
            Some(json!("UPPERCASE")),
            Some(json!("@scope/")),
            Some(json!("@/pkg")),
            Some(json!("a".repeat(215))),
        ] {
            assert_eq!(
                service
                    .install(name, Some(json!("1.2.3")), None)
                    .await
                    .unwrap_err(),
                ERR_INVALID
            );
        }
        for version in [
            None,
            Some(json!("latest")),
            Some(json!("^1.2.3")),
            Some(json!(17)),
        ] {
            assert_eq!(
                service
                    .install(Some(json!("pkg")), version, None)
                    .await
                    .unwrap_err(),
                ERR_INVALID
            );
        }
        for previous in [json!("true"), json!(1), json!({})] {
            assert_eq!(
                service
                    .install(Some(json!("pkg")), Some(json!("1.2.3")), Some(previous))
                    .await
                    .unwrap_err(),
                ERR_INVALID
            );
        }
        assert!(mock.finish().await.is_empty());
        assert_eq!(
            PluginsService::new(None)
                .install(Some(json!("pkg")), Some(json!("1.2.3")), None)
                .await
                .unwrap_err(),
            ERR_UNAVAILABLE
        );
    }

    #[tokio::test]
    async fn install_fails_closed_on_partial_missing_or_unvalidatable_catalog() {
        for (reply, error) in [
            (
                json!({"ok": true, "plugins": [], "warning": "registry_unavailable"}),
                ERR_REGISTRY,
            ),
            (catalog(vec![]), ERR_NOT_LISTED),
            (
                catalog(vec![catalog_entry("other-plugin", "1.0.0", false)]),
                ERR_NOT_LISTED,
            ),
            // Offered version is not valid semver → never installable.
            (
                catalog(vec![catalog_entry("pkg", "not-a-version", false)]),
                ERR_REGISTRY,
            ),
            (catalog(vec![catalog_entry("pkg", "", false)]), ERR_REGISTRY),
        ] {
            let mock = Mock::new(vec![response(reply)]);
            assert_eq!(
                PluginsService::new(Some(mock.client()))
                    .install(Some(json!("pkg")), Some(json!("1.2.3")), None)
                    .await
                    .unwrap_err(),
                error
            );
            let requests = mock.finish().await;
            assert_eq!(requests.len(), 1);
            assert!(requests[0].starts_with("GET /api/plugins/catalog "));
        }
    }

    #[tokio::test]
    async fn plain_install_posts_a_pin_and_requires_full_confirmation() {
        let mock = Mock::new(vec![
            response(catalog(vec![catalog_entry("@scope/pkg", "1.2.3", false)])),
            response(
                json!({"ok": true, "name": "pkg", "version": "1.2.3", "restartRequired": true}),
            ),
        ]);
        let outcome = PluginsService::new(Some(mock.client()))
            .install(Some(json!("@scope/pkg")), Some(json!("1.2.3")), None)
            .await
            .unwrap();
        assert_eq!(
            serde_json::to_value(outcome).unwrap(),
            json!({"restartRequired": true, "id":"pkg", "version":"1.2.3"})
        );
        let requests = mock.finish().await;
        assert_eq!(requests.len(), 2);
        assert!(requests[1].starts_with("POST /api/plugins/install-pinned "));
        assert_eq!(
            serde_json::from_str::<Value>(requests[1].split_once("\r\n\r\n").unwrap().1).unwrap(),
            json!({"name": "@scope/pkg", "version": "1.2.3", "installed": null})
        );
        // Missing/false confirmation fields are failures, never a silent success.
        for confirmed in [
            json!({"ok": false, "error": "install_failed"}),
            json!({"ok": true, "name": "pkg", "version": "1.2.3"}),
            json!({"ok": true, "name": "pkg", "version": "1.2.3", "restartRequired": false}),
            json!({"ok": true, "name": "../escape", "version": "1.2.3", "restartRequired": true}),
            json!({"ok": true, "name": "pkg", "version": "1.2.0", "restartRequired": true}),
        ] {
            let mock = Mock::new(vec![
                response(catalog(vec![catalog_entry("pkg", "1.2.3", false)])),
                response(confirmed),
            ]);
            assert_eq!(
                PluginsService::new(Some(mock.client()))
                    .install(Some(json!("pkg")), Some(json!("1.2.3")), None)
                    .await
                    .unwrap_err(),
                ERR_INSTALL
            );
            assert_eq!(mock.finish().await.len(), 2);
        }
        for reply in [
            (404, "old gateway".into()),
            (500, "LEAK_SECRET".into()),
            (200, "bad LEAK_SECRET".into()),
        ] {
            let mock = Mock::new(vec![
                response(catalog(vec![catalog_entry("pkg", "1.2.3", false)])),
                reply,
            ]);
            let error = PluginsService::new(Some(mock.client()))
                .install(Some(json!("pkg")), Some(json!("1.2.3")), None)
                .await
                .unwrap_err();
            assert_eq!(error, ERR_INSTALL);
            assert!(!error.contains("LEAK_SECRET"));
            assert_eq!(mock.finish().await.len(), 2);
        }
    }

    #[tokio::test]
    async fn already_installed_never_posts_without_the_update_lane() {
        let mock = Mock::new(vec![response(catalog(vec![catalog_entry(
            "pkg", "1.2.3", true,
        )]))]);
        assert_eq!(
            PluginsService::new(Some(mock.client()))
                .install(Some(json!("pkg")), Some(json!("1.2.3")), None)
                .await
                .unwrap_err(),
            ERR_ALREADY_INSTALLED
        );
        assert_eq!(mock.finish().await.len(), 1);
    }

    #[tokio::test]
    async fn update_posts_confirmed_version_and_previous_target() {
        let mut upgradable = catalog_entry("pkg", "1.3.0", true);
        upgradable["installedName"] = json!("pkg");
        upgradable["installedVersion"] = json!("1.2.0");
        upgradable["updateAvailable"] = json!(true);
        let mock = Mock::new(vec![
            response(catalog(vec![upgradable.clone()])),
            response(
                json!({"ok": true, "name": "pkg", "version": "1.3.0", "restartRequired": true}),
            ),
        ]);
        let outcome = PluginsService::new(Some(mock.client()))
            .install(
                Some(json!("pkg")),
                Some(json!("1.3.0")),
                Some(json!({"name":"pkg","version":"1.2.0"})),
            )
            .await
            .unwrap();
        assert_eq!(
            serde_json::to_value(outcome).unwrap(),
            json!({"restartRequired": true, "id":"pkg", "version":"1.3.0"})
        );
        let requests = mock.finish().await;
        assert_eq!(
            serde_json::from_str::<Value>(requests[1].split_once("\r\n\r\n").unwrap().1).unwrap(),
            json!({"name": "pkg", "version": "1.3.0", "installed": {"name":"pkg", "version":"1.2.0"}})
        );
        // Every unvalidatable upgrade shape fails closed before any POST.
        let mut downgrade = upgradable.clone();
        downgrade["version"] = json!("1.1.0"); // lying updateAvailable flag
        let mut not_installed = upgradable.clone();
        not_installed["installed"] = json!(false);
        let mut no_flag = upgradable.clone();
        no_flag["updateAvailable"] = json!(false);
        let mut no_installed_version = upgradable.clone();
        no_installed_version["installedVersion"] = Value::Null;
        let mut bad_installed_version = upgradable.clone();
        bad_installed_version["installedVersion"] = json!("junk");
        let mut equal = upgradable.clone();
        equal["version"] = json!("1.2.0");
        let mut build_only = upgradable.clone();
        build_only["version"] = json!("1.2.0+new");
        for entry in [
            build_only,
            downgrade,
            not_installed,
            no_flag,
            no_installed_version,
            bad_installed_version,
            equal,
        ] {
            let approved = entry["version"].clone();
            let mock = Mock::new(vec![response(catalog(vec![entry]))]);
            assert_eq!(
                PluginsService::new(Some(mock.client()))
                    .install(
                        Some(json!("pkg")),
                        Some(approved),
                        Some(json!({"name":"pkg","version":"1.2.0"}))
                    )
                    .await
                    .unwrap_err(),
                ERR_NO_UPDATE
            );
            assert_eq!(mock.finish().await.len(), 1);
        }
    }

    #[tokio::test]
    async fn catalog_change_or_legacy_gateway_cannot_replace_a_plugin() {
        let previous = json!({"name":"plugin", "version":"1.0.0"});
        let mut row = catalog_entry("@scope/pkg", "2.0.0", true);
        row["installedName"] = json!("plugin");
        row["updateAvailable"] = json!(true);
        for (field, changed) in [
            ("version", json!("2.1.0")),
            ("installedName", Value::Null),
            ("installedName", json!("another")),
            ("installedVersion", json!("1.1.0")),
        ] {
            let mut entry = row.clone();
            entry[field] = changed;
            let mock = Mock::new(vec![response(catalog(vec![entry]))]);
            assert!(PluginsService::new(Some(mock.client()))
                .install(
                    Some(json!("@scope/pkg")),
                    Some(json!("2.0.0")),
                    Some(previous.clone())
                )
                .await
                .is_err());
            assert_eq!(mock.finish().await.len(), 1);
        }
        let mock = Mock::new(vec![
            response(catalog(vec![row])),
            response(json!({"ok":true,"name":"another","version":"2.0.0","restartRequired":true})),
        ]);
        assert!(PluginsService::new(Some(mock.client()))
            .install(
                Some(json!("@scope/pkg")),
                Some(json!("2.0.0")),
                Some(previous)
            )
            .await
            .is_err());
        assert_eq!(mock.finish().await.len(), 2);
    }

    #[tokio::test]
    async fn install_uses_the_shared_write_guard() {
        let mock = Mock::new(vec![
            response(catalog(vec![catalog_entry("pkg", "1.2.3", false)])),
            response(
                json!({"ok": true, "name": "pkg", "version": "1.2.3", "restartRequired": true}),
            ),
        ]);
        let client = mock.client();
        let service = PluginsService::new(Some(client.clone()));
        let guard = client.write_guard().await;
        let install = service.install(Some(json!("pkg")), Some(json!("1.2.3")), None);
        tokio::pin!(install);
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut install)
                .await
                .is_err()
        );
        drop(guard);
        install.await.unwrap();
        assert_eq!(mock.finish().await.len(), 2);
    }

    // ------------------------------ action ------------------------------

    #[tokio::test]
    async fn unsupported_or_invalid_actions_never_touch_the_gateway() {
        let mock = Mock::new(vec![]);
        let service = PluginsService::new(Some(mock.client()));
        for (id, action) in [
            (None, Some(json!("sync"))),
            (Some(json!("codex")), None),
            (Some(json!(7)), Some(json!("sync"))),
            (Some(json!("codex")), Some(json!(7))),
            (Some(json!("../escape")), Some(json!("sync"))),
            (Some(json!("codex")), Some(json!("login/start"))),
            (Some(json!("codex")), Some(json!("models/hide"))),
            (Some(json!("codex")), Some(json!("reset-credits/consume"))),
            // Selector-dependent actions are not in the desktop contract.
            (Some(json!("workbuddy")), Some(json!("disconnect"))),
            (Some(json!("kiro")), Some(json!("disconnect"))),
            (Some(json!("qoder")), Some(json!("sync"))),
            (Some(json!("qoder")), Some(json!("usage"))),
            (Some(json!("qoder")), Some(json!("disconnect"))),
            (Some(json!("unknown-plugin")), Some(json!("sync"))),
        ] {
            let error = service.action(id, action).await.unwrap_err();
            assert!(error == ERR_INVALID || error == ERR_UNSUPPORTED);
        }
        assert!(mock.finish().await.is_empty());
        assert_eq!(
            PluginsService::new(None)
                .action(Some(json!("codex")), Some(json!("sync")))
                .await
                .unwrap_err(),
            ERR_UNAVAILABLE
        );
    }

    #[tokio::test]
    async fn actions_require_a_loaded_plugin_on_a_fresh_read() {
        for record in [
            failed_record("codex"),
            json!({"name": "codex", "version": null, "enabled": false, "error": "disabled"}),
        ] {
            let mock = Mock::new(vec![response(json!({"plugins": [record]}))]);
            assert_eq!(
                PluginsService::new(Some(mock.client()))
                    .action(Some(json!("codex")), Some(json!("sync")))
                    .await
                    .unwrap_err(),
                ERR_NOT_LOADED
            );
            let requests = mock.finish().await;
            assert_eq!(requests.len(), 1);
            assert!(requests[0].starts_with("GET /api/plugins "));
        }
        let mock = Mock::new(vec![response(json!({"plugins": []}))]);
        assert_eq!(
            PluginsService::new(Some(mock.client()))
                .action(Some(json!("codex")), Some(json!("sync")))
                .await
                .unwrap_err(),
            ERR_NOT_LOADED
        );
        mock.finish().await;
    }

    #[tokio::test]
    async fn each_action_hits_its_fixed_route_and_confirms_per_contract() {
        // (id, action, expected request prefix, expected body, confirming reply)
        let cases: &[(&str, &str, &str, Option<&str>, Value)] = &[
            (
                "codex",
                "sync",
                "POST /api/codex/sync ",
                Some("{}"),
                json!({"success": true, "models": [], "modelCount": 0}),
            ),
            (
                "codex",
                "usage",
                "POST /api/codex/usage ",
                Some("{}"),
                Value::Null,
            ),
            (
                "codex",
                "disconnect",
                "POST /api/codex/disconnect ",
                Some("{}"),
                json!({"success": true}),
            ),
            (
                "gemini-oauth",
                "sync",
                "POST /api/gemini-oauth/sync ",
                Some("{}"),
                json!({"ok": true}),
            ),
            (
                "gemini-oauth",
                "usage",
                "GET /api/gemini-oauth/quota ",
                None,
                Value::Null,
            ),
            (
                "gemini-oauth",
                "disconnect",
                "POST /api/gemini-oauth/disconnect ",
                Some("{}"),
                json!({"ok": true, "removedModelRefs": [], "defaultFallback": null}),
            ),
            (
                "workbuddy",
                "sync",
                "POST /api/workbuddy/sync ",
                Some("{}"),
                json!({"success": true, "models": [], "modelCount": 0}),
            ),
            (
                "workbuddy",
                "usage",
                "POST /api/workbuddy/usage ",
                Some("{}"),
                json!({"ok": true, "usage": null}),
            ),
            (
                "kiro",
                "sync",
                "POST /api/kiro/sync ",
                Some("{}"),
                json!({"success": true, "models": []}),
            ),
            (
                "kiro",
                "usage",
                "POST /api/kiro/usage ",
                Some("{}"),
                json!({"known": true, "stale": false, "windows": []}),
            ),
            (
                "grok",
                "sync",
                "POST /api/grok/sync ",
                Some("{}"),
                json!({"success": true}),
            ),
            (
                "grok",
                "usage",
                "POST /api/grok/usage ",
                Some("{}"),
                json!({"known": true,"stale":true}),
            ),
            (
                "grok",
                "disconnect",
                "POST /api/grok/disconnect ",
                Some("{}"),
                json!({"success": true}),
            ),
            (
                "cursor",
                "sync",
                "POST /api/cursor/sync ",
                Some("{}"),
                json!({"success": true}),
            ),
            (
                "cursor",
                "usage",
                "POST /api/cursor/usage ",
                Some("{}"),
                json!({"known": false, "windows": []}),
            ),
            (
                "cursor",
                "disconnect",
                "POST /api/cursor/disconnect ",
                Some("{}"),
                json!({"success": true}),
            ),
        ];
        for (id, action, prefix, body, reply) in cases {
            let mock = Mock::new(vec![
                response(json!({"plugins": [installed_record(id, "1.0.0")]})),
                response(reply.clone()),
            ]);
            let outcome = PluginsService::new(Some(mock.client()))
                .action(Some(json!(id)), Some(json!(action)))
                .await
                .unwrap_or_else(|error| panic!("{id}/{action}: {error}"));
            let expected = match (*id, *action) {
                ("grok", "usage") => json!({"usage":"stale"}),
                ("kiro", "usage") => json!({"usage":"fresh"}),
                (_, "usage") => json!({"usage":"unavailable"}),
                _ => json!({"success":true}),
            };
            assert_eq!(serde_json::to_value(outcome).unwrap(), expected);
            let requests = mock.finish().await;
            assert_eq!(requests.len(), 2);
            assert!(requests[0].starts_with("GET /api/plugins "));
            assert!(
                requests[1].starts_with(prefix),
                "{id}/{action}: {}",
                requests[1]
            );
            let sent = requests[1].split_once("\r\n\r\n").unwrap().1;
            match body {
                Some(body) => assert_eq!(sent, *body),
                None => assert_eq!(sent, ""),
            }
            assert!(requests.iter().all(|request| request
                .to_lowercase()
                .contains("x-api-key: test-admin-key\r\n")));
        }
    }

    #[test]
    fn usage_responses_distinguish_readings_from_stale_or_missing_data() {
        use UsageOutcome::*;
        for (id, body, outcome) in [
            ("grok", json!({"known":false,"stale":false}), Unavailable),
            ("grok", json!({"known":true,"stale":true}), Stale),
            ("grok", json!({"known":true,"stale":false}), Fresh),
            ("workbuddy", json!({"ok":true,"usage":null}), Unavailable),
            (
                "workbuddy",
                json!({"ok":true,"usage":{"used":0,"limit":100}}),
                Fresh,
            ),
            ("codex", json!({"plan":"pro"}), Unavailable),
            ("codex", json!({"secondary":{"usedPercent":0}}), Fresh),
            ("gemini-oauth", json!({"models":{},"pools":[]}), Unavailable),
            (
                "gemini-oauth",
                json!({"models":{"some-model":{"remaining":1}},"pools":[]}),
                Fresh,
            ),
        ] {
            assert_eq!(usage_outcome(id, &body), outcome);
        }
    }

    #[tokio::test]
    async fn unconfirmed_or_failed_actions_are_fixed_errors() {
        // (id, action, reply that must NOT confirm)
        let cases: &[(&str, &str, Value)] = &[
            (
                "codex",
                "sync",
                json!({"success": false, "error": "codex_models_fetch_failed"}),
            ),
            ("codex", "sync", json!({"ok": true})),
            ("gemini-oauth", "sync", json!({"ok": false})),
            ("gemini-oauth", "disconnect", json!({"success": true})),
            (
                "workbuddy",
                "usage",
                json!({"ok": false, "error": "source_invalid"}),
            ),
            ("kiro", "usage", Value::Null),
            ("grok", "usage", json!("not-an-object")),
            ("cursor", "disconnect", json!({"success": "true"})),
        ];
        for (id, action, reply) in cases {
            let mock = Mock::new(vec![
                response(json!({"plugins": [installed_record(id, "1.0.0")]})),
                response(reply.clone()),
            ]);
            assert_eq!(
                PluginsService::new(Some(mock.client()))
                    .action(Some(json!(id)), Some(json!(action)))
                    .await
                    .unwrap_err(),
                ERR_ACTION,
                "{id}/{action}"
            );
            assert_eq!(mock.finish().await.len(), 2);
        }
        for reply in [
            (403, "LEAK_SECRET".into()),
            (500, "LEAK_SECRET".into()),
            (200, "bad LEAK_SECRET".into()),
        ] {
            let mock = Mock::new(vec![
                response(json!({"plugins": [installed_record("codex", "1.0.0")]})),
                reply,
            ]);
            let error = PluginsService::new(Some(mock.client()))
                .action(Some(json!("codex")), Some(json!("disconnect")))
                .await
                .unwrap_err();
            assert_eq!(error, ERR_ACTION);
            assert!(!error.contains("LEAK_SECRET"));
            assert_eq!(mock.finish().await.len(), 2);
        }
    }

    #[tokio::test]
    async fn actions_use_the_shared_write_guard() {
        let mock = Mock::new(vec![
            response(json!({"plugins": [installed_record("codex", "1.0.0")]})),
            response(json!({"success": true})),
        ]);
        let client = mock.client();
        let service = PluginsService::new(Some(client.clone()));
        let guard = client.write_guard().await;
        let action = service.action(Some(json!("codex")), Some(json!("sync")));
        tokio::pin!(action);
        assert!(tokio::time::timeout(Duration::from_millis(20), &mut action)
            .await
            .is_err());
        drop(guard);
        action.await.unwrap();
        assert_eq!(mock.finish().await.len(), 2);
    }

    // ------------------------------ name allowlists ------------------------------

    #[test]
    fn name_allowlists_mirror_the_shared_install_core() {
        for name in ["codex", "gemini-oauth", "WorkBuddy", "a", "plugin-2"] {
            assert!(valid_plugin_name(name), "{name}");
        }
        for name in [
            "",
            "../x",
            "a/b",
            "@scope/x",
            "a.b",
            "a_b",
            "-x",
            "x y",
            "x\n",
            &"a".repeat(215),
        ] {
            assert!(!valid_plugin_name(name), "{name}");
        }
        for name in [
            "pkg",
            "my-plugin",
            "my_plugin",
            "my.plugin",
            "~pkg",
            "@scope/pkg",
            "@my-scope/my.pkg-2",
            "@scope/-pkg",
        ] {
            assert!(valid_npm_name(name), "{name}");
        }
        for name in [
            "",
            "-pkg",
            ".pkg",
            "_pkg",
            "@scope/.pkg",
            "Pkg",
            "UPPER",
            "pkg@1.0.0",
            "@scope/pkg@1.0.0",
            "/path",
            "./path",
            "../path",
            "https://x/y",
            "@scope/",
            "@/pkg",
            "@scope",
            "a/b/c",
            "pkg name",
            "pkg\n",
            &"a".repeat(215),
        ] {
            assert!(!valid_npm_name(name), "{name}");
        }
    }
}
