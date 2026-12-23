//! Desktop control center contracts: routing, usage, and client integrations.
//!
//! Every command is restricted to the local quota panel via `popup::guard`.
//! Projections are narrow and typed: raw configuration, credentials, and
//! upstream error bodies never cross IPC. Writes fetch a fresh config, apply
//! validated mutations, post, and verify by readback — a stale UI draft can
//! rejects stale snapshots; desktop writers share one lock. External full-config
//! writers still require server-side concurrency support for atomic protection.

mod historical_usage;
use crate::api::{AdminClient, ConditionalSaveError, RoutingProvider, TargetCatalog};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use tauri::WebviewWindow;
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

/// Families accepted in `Router.families` (shared MODEL_FAMILIES).
pub(crate) const FAMILIES: [&str; 3] = ["opus", "sonnet", "haiku"];
/// Scenario fields on the `Router` root and per family (core RouterScenarioType).
pub(crate) const SCENARIOS: [&str; 7] = [
    "default",
    "background",
    "think",
    "longContext",
    "extendedContext",
    "webSearch",
    "image",
];
/// Client ids exposed by the gateway's client-integrations API (shared CLIENT_IDS).
const CLIENT_IDS: [&str; 5] = ["claudeCode", "codex", "pi", "qwenCode", "opencode"];
/// Allowed clients_update actions; each maps to one existing gateway route.
const CLIENT_ACTIONS: [&str; 3] = ["enable", "disable", "restore"];
/// Usage periods offered by the panel; anything else is rejected before any request.

const MAX_PROVIDER_BUCKETS: usize = 50;
const MAX_MODEL_BUCKETS: usize = 100;
const MAX_DAY_BUCKETS: usize = 62;
const MAX_ALIAS_LENGTH: usize = 64;
/// Defaults and bounds for the usage records pager; the panel shows 20 rows.
const DEFAULT_USAGE_PAGE: u32 = 1;
const DEFAULT_USAGE_PAGE_SIZE: u32 = 20;
/// Full-window usage aggregates scan the whole table (multi-second at
/// ~400k records); the generic admin timeout is too tight for period "all".
const USAGE_HTTP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
const MAX_USAGE_PAGE_SIZE: u32 = 50;
/// Error messages are display hints; 500 characters is enough without
/// shipping an upstream response body across IPC.
const MAX_USAGE_ERROR_MESSAGE_CHARS: usize = 500;

// Safe fixed error messages. Transport failures from AdminClient are already
// sanitized to method, path, and status; validation failures use these.
const ERR_OFFLINE: &str = "Gateway connection is unavailable";
const ERR_STALE: &str = "Routing draft is stale; refresh the panel and retry";
const ERR_SCOPE: &str = "Unknown routing scope";
const ERR_FIELD: &str = "Unknown routing field";
const ERR_ALIAS_INVALID: &str = "Invalid model alias name";
const ERR_ALIAS_FALLBACK: &str = "Model aliases do not support fallback lists";
const ERR_SAVE_NOT_CONFIRMED: &str = "Routing update was not confirmed by the gateway";
const ERR_REVISION_MISSING: &str =
    "Gateway did not report a config revision; conditional write unavailable";
const ERR_PERIOD: &str = "Unknown usage period";
const ERR_USAGE: &str = "Usage summary is unavailable";
const ERR_CLIENT_INPUT: &str = "Unknown client or action";
const ERR_CLIENTS_LIST: &str = "Client statuses are unavailable";
const ERR_CLIENT_FAILED: &str = "Client update failed";
const ERR_CLIENT_SYNC: &str = "Client updated, but project takeover sync failed";
const ERR_CLIENT_REFRESH: &str = "Client updated, but live statuses could not be refreshed";
const ERR_CONFIG_RELOAD: &str = "Config reload failed";

// ============================== IPC projections ==============================

#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct RoutingRoute {
    /// "global", a family from FAMILIES, or "models" for aliases.
    pub scope: String,
    /// Scenario name for global/family scopes; alias name for "models".
    pub field: String,
    pub target: Option<String>,
    pub fallback: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RoutingSnapshot {
    pub providers: Vec<RoutingProvider>,
    pub routes: Vec<RoutingRoute>,
    pub family_routing: bool,
    pub fallback_enabled: bool,
    /// Non-reversible change-detection digest of the raw config. Not decodable
    /// back into configuration; used only for stale-draft rejection.
    pub revision: String,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BucketCovered {
    pub requests: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucket {
    pub name: String,
    pub requests: u64,
    pub success_count: u64,
    pub input_tokens: u64,
    pub effective_input_tokens: Option<u64>,
    /// Per-bucket partial coverage: present only when the bucket's inclusive
    /// caliber is unknown AND a strict subset of its successful requests has a
    /// confirmable caliber. Consumers may then render the covered subset with
    /// an explicit annotation instead of a bare unknown.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub covered: Option<BucketCovered>,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CoveredUsage {
    pub requests: u64,
    pub estimated: bool,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    /// Gateways predating the field omit it; the UI then renders the write
    /// column as unknown instead of mixing scopes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_write_tokens: Option<u64>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UsageFilterOptions {
    pub clients: Vec<String>,
    pub providers: Vec<String>,
    pub models: Vec<String>,
    pub original_models: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UsageSnapshot {
    pub filter_options: UsageFilterOptions,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub covered: Option<CoveredUsage>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub historical_input_estimate: bool,
    pub period: String,
    pub total_requests: u64,
    pub success_count: u64,
    pub error_count: u64,
    pub input_tokens: u64,
    pub effective_input_tokens: Option<u64>,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub estimated_count: u64,
    pub by_model: Vec<UsageBucket>,
    pub by_provider: Vec<UsageBucket>,
    pub by_day: Vec<UsageBucket>,
    /// Average time to first token in milliseconds; None when absent or not a
    /// usable number.
    pub avg_ttft_ms: Option<u64>,
    /// Average generation speed in tokens per second; None when absent or not
    /// a finite number.
    pub avg_tokens_per_second: Option<f64>,
    pub updated_at: String,
}

/// One paginated page of usage records, projected from GET /api/usage.
#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UsageRecordsPage {
    pub period: String,
    pub page: u32,
    pub page_size: u32,
    pub total: u64,
    pub records: Vec<UsageRecordView>,
}

/// Whitelisted record fields only: responseBody, sessionId, stream, id, and
/// any key/config field are never projected across IPC.
#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UsageRecordView {
    pub timestamp: String,
    pub provider: String,
    pub model: String,
    pub original_model: Option<String>,
    pub upstream_model: Option<String>,
    pub model_family: Option<String>,
    pub client_type: Option<String>,
    pub scenario_type: String,
    pub input_tokens: u64,
    pub effective_input_tokens: Option<u64>,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub ttft_ms: Option<u64>,
    pub tokens_per_second: Option<f64>,
    pub duration_ms: u64,
    pub status: String,
    pub usage_estimated: bool,
    /// Truncated to MAX_USAGE_ERROR_MESSAGE_CHARS characters.
    pub error_message: Option<String>,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ClientView {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub managed: bool,
    pub exists: bool,
    pub active_model: Option<String>,
    pub model_alias: Option<String>,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct ClientSnapshot {
    pub clients: Vec<ClientView>,
    pub success: bool,
    pub message: Option<String>,
}

// ============================== IPC inputs ==============================

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageFilters {
    client_type: Option<String>,
    provider: Option<String>,
    model: Option<String>,
    /// Requested-route prefix (original_model), e.g. "ccr-sonnet".
    route: Option<String>,
}

impl UsageFilters {
    fn pairs(&self) -> impl Iterator<Item = (&'static str, &str)> {
        [
            ("clientType", self.client_type.as_deref()),
            ("provider", self.provider.as_deref()),
            ("model", self.model.as_deref()),
            ("route", self.route.as_deref()),
        ]
        .into_iter()
        .filter_map(|(key, value)| Some((key, value.filter(|s| !s.is_empty())?)))
    }

    fn active(&self) -> bool {
        self.pairs().next().is_some()
    }
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RoutingChange {
    pub revision: String,
    pub scope: String,
    pub field: String,
    pub target: Option<String>,
    pub fallback: Option<Vec<String>>,
    /// What the user actually saw when the edit started (the panel freezes
    /// this at first edit; it can predate the revision sent with the save).
    /// The revision digest covers the whole document, so it can never prove a
    /// draft's slot is untouched; the base is checked for EVERY change that
    /// carries one, regardless of whether the revision matches the live
    /// digest. A draft is rebased when every route slot the change writes
    /// still holds its base value; a same-slot move is a genuine conflict.
    /// Absent (older client) keeps the conservative whole-document rule.
    #[serde(default)]
    pub base: Option<RouteBase>,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RouteBase {
    #[serde(default)]
    pub target: Option<String>,
    #[serde(default)]
    pub fallback: Option<Vec<String>>,
}

/// Base flag values for `routing_flags`, same snapshot as its revision.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FlagsBase {
    pub family_routing: bool,
    pub fallback_enabled: bool,
}

// ============================== Service ==============================

pub struct ControlService {
    client: Option<AdminClient>,
}

impl ControlService {
    pub fn new(client: Option<AdminClient>) -> Self {
        Self { client }
    }

    fn client(&self) -> Result<&AdminClient, String> {
        self.client.as_ref().ok_or_else(|| ERR_OFFLINE.to_string())
    }

    pub(crate) async fn routing_snapshot(&self) -> Result<RoutingSnapshot, String> {
        let config = self.client()?.config().await?;
        Ok(routing_snapshot_from(&config))
    }

    pub(crate) async fn routing_save(
        &self,
        change: RoutingChange,
    ) -> Result<RoutingSnapshot, String> {
        self.save_routing_changes(&[change]).await
    }

    async fn routing_save_groups(
        &self,
        changes: Vec<RoutingChange>,
    ) -> Result<RoutingSnapshot, String> {
        let mut seen = HashSet::new();
        if changes.is_empty()
            || changes.len() > FAMILIES.len() * (SCENARIOS.len() - 1)
            || changes.iter().any(|change| {
                let field = change.field.trim();
                !FAMILIES.contains(&change.scope.as_str())
                    || field == "background"
                    || !SCENARIOS.contains(&field)
                    || !seen.insert((change.scope.as_str(), field))
            })
        {
            return Err("Invalid model group changes".into());
        }
        self.save_routing_changes(&changes).await
    }

    async fn save_routing_changes(
        &self,
        changes: &[RoutingChange],
    ) -> Result<RoutingSnapshot, String> {
        let client = self.client()?;
        let _write = client.write_guard().await;
        let attempt = |config: &mut Value| -> Result<Vec<ExpectedMutation>, String> {
            let live_revision = revision_of(config);
            let mut conflicts: Vec<String> = Vec::new();
            for change in changes {
                // The fast path (revision matches the live digest) must NOT
                // skip the base check for drafts that carry one: a dirty draft
                // shows its DRAFT value, not the snapshot's, so "revision ==
                // live" does not mean the user saw the live slot value. After
                // a refresh onto an externally-moved document, the frozen
                // base is the only record of what the user actually saw —
                // exactly the case the base exists for. Only base-less
                // changes (older clients) keep the whole-document rule.
                if change.base.is_none() && change.revision == live_revision {
                    continue;
                }
                if let Some(key) = stale_conflict(config, change) {
                    conflicts.push(key);
                }
            }
            if !conflicts.is_empty() {
                return Err(format!("{ERR_STALE} · {}", conflicts.join(", ")));
            }
            // Validate and apply every edit to the local copy before posting once.
            let mut expected = Vec::new();
            for change in changes {
                expected.extend(apply_change(config, change)?);
            }
            Ok(expected)
        };
        // First pass: rebase check against a fresh fetch.
        let (mut config, header_revision) = client.config_with_revision().await?;
        let mut expected = attempt(&mut config)?;
        // The gateway's conditional PUT rejects the write when the document
        // changed between OUR fetch and the POST — closing the fetch→write
        // race that a plain full-config POST cannot see (its readback only
        // proves OUR slots landed, not that concurrent external edits
        // survived). On a 409, re-run the conflict check against the
        // gateway's current document: rebasable drafts still save, real
        // conflicts report their keys, and verified slots are re-checked on
        // the retry's readback.
        let verified = match client
            .put_config_and_readback(&config, header_revision.as_deref().ok_or(ERR_REVISION_MISSING)?)
            .await
        {
            Ok(verified) => verified,
            Err(ConditionalSaveError::Stale) => {
                let (mut fresh, retry_revision) =
                    client.config_with_revision().await?;
                expected = attempt(&mut fresh)?;
                config = fresh;
                client
                    .put_config_and_readback(
                        &config,
                        retry_revision.as_deref().ok_or(ERR_REVISION_MISSING)?,
                    )
                    .await
                    .map_err(|error| match error {
                        ConditionalSaveError::Stale => format!("{ERR_STALE} · document moved again during save"),
                        ConditionalSaveError::Unconfirmed => ERR_SAVE_NOT_CONFIRMED.into(),
                    })?
            }
            Err(ConditionalSaveError::Unconfirmed) => return Err(ERR_SAVE_NOT_CONFIRMED.into()),
        };
        if !expected.iter().all(|check| check.matches(&verified)) {
            return Err(ERR_SAVE_NOT_CONFIRMED.into());
        }
        Ok(routing_snapshot_from(&verified))
    }

    pub(crate) async fn routing_flags(
        &self,
        revision: String,
        family_routing: bool,
        fallback_enabled: bool,
        base: Option<FlagsBase>,
    ) -> Result<RoutingSnapshot, String> {
        let client = self.client()?;
        let _write = client.write_guard().await;
        let attempt = |config: &Value| -> Result<(), String> {
            let live_revision = revision_of(config);
            if revision == live_revision {
                return Ok(());
            }
            // Flags are two document slots; the draft may rebase only when
            // both still hold the values the panel showed (unrelated change
            // elsewhere). A moved flag is a genuine conflict.
            let moved = match &base {
                None => true,
                Some(base) => {
                    let router = config.get("Router");
                    let read = |key: &str| {
                        router
                            .and_then(|router| router.get(key))
                            .and_then(Value::as_bool)
                            .unwrap_or(false)
                    };
                    read("enableFamilyRouting") != base.family_routing
                        || read("enableFallback") != base.fallback_enabled
                }
            };
            if moved {
                return Err(format!("{ERR_STALE} · flags"));
            }
            Ok(())
        };
        let (mut config, header_revision) = client.config_with_revision().await?;
        attempt(&config)?;
        let router = router_mut(&mut config)?;
        router.insert("enableFamilyRouting".into(), Value::Bool(family_routing));
        // The engine gates both family and global fallbacks with this flag.
        // Toggling it must preserve the configured fallback lists and order.
        router.insert("enableFallback".into(), Value::Bool(fallback_enabled));
        let expected = [
            ExpectedMutation {
                pointer: "/Router/enableFamilyRouting".into(),
                value: Some(Value::Bool(family_routing)),
            },
            ExpectedMutation {
                pointer: "/Router/enableFallback".into(),
                value: Some(Value::Bool(fallback_enabled)),
            },
        ];
        let verified = match client
            .put_config_and_readback(&config, header_revision.as_deref().ok_or(ERR_REVISION_MISSING)?)
            .await
        {
            Ok(verified) => verified,
            Err(ConditionalSaveError::Stale) => {
                // 409: re-check the two flag slots against the gateway's
                // current document; unchanged flags rebase, moved flags
                // report the conflict.
                let (mut fresh, retry_revision) = client.config_with_revision().await?;
                attempt(&fresh)?;
                let router = router_mut(&mut fresh)?;
                router.insert("enableFamilyRouting".into(), Value::Bool(family_routing));
                router.insert("enableFallback".into(), Value::Bool(fallback_enabled));
                client
                    .put_config_and_readback(
                        &fresh,
                        retry_revision.as_deref().ok_or(ERR_REVISION_MISSING)?,
                    )
                    .await
                    .map_err(|error| match error {
                        ConditionalSaveError::Stale => format!("{ERR_STALE} · flags"),
                        ConditionalSaveError::Unconfirmed => ERR_SAVE_NOT_CONFIRMED.into(),
                    })?
            }
            Err(ConditionalSaveError::Unconfirmed) => return Err(ERR_SAVE_NOT_CONFIRMED.into()),
        };
        if !expected.iter().all(|check| check.matches(&verified)) {
            return Err(ERR_SAVE_NOT_CONFIRMED.into());
        }
        Ok(routing_snapshot_from(&verified))
    }

    async fn usage_summary(
        &self,
        window: Option<&(String, String)>,
        filters: &UsageFilters,
    ) -> Result<Value, String> {
        let client = self.client()?;
        let query = usage_query(window, filters);
        if filters.active() {
            // Older gateways apply dimension filters only on the paginated route.
            let mut response = client
                .get_json_with_timeout(&usage_page_path(query, 1, 1), USAGE_HTTP_TIMEOUT)
                .await
                .map_err(|_| ERR_USAGE.to_string())?;
            return response
                .get_mut("summary")
                .map(Value::take)
                .ok_or_else(|| ERR_USAGE.into());
        }
        let path = if query.is_empty() {
            "/api/usage/summary".into()
        } else {
            format!("/api/usage/summary?{}", query.join("&"))
        };
        client.get_json_with_timeout(&path, USAGE_HTTP_TIMEOUT).await
    }

    pub(crate) async fn usage_snapshot(
        &self,
        period: &str,
        filters: &UsageFilters,
    ) -> Result<UsageSnapshot, String> {
        let window = usage_period_window(period)?;
        let summary = self.usage_summary(window.as_ref(), filters).await?;
        let mut snapshot = usage_snapshot_from(&summary, period)?;
        if filters.active() {
            apply_filtered_historical_input(&mut snapshot, &summary);
            return Ok(snapshot);
        }
        if snapshot.effective_input_tokens.is_none()
            && summary.get("totalEffectiveInputTokens") == Some(&Value::Null)
        {
            if let Some(expected) = historical_usage::Counters::from_summary(&summary) {
                let input = tokio::task::spawn_blocking(move || {
                    historical_usage::local_input(window, expected)
                })
                .await
                .ok()
                .flatten();
                snapshot.historical_input_estimate = input.is_some();
                snapshot.effective_input_tokens = input;
            }
        }
        Ok(snapshot)
    }

    async fn usage_trend_snapshot(
        &self,
        period: &str,
        filters: &UsageFilters,
    ) -> Result<UsageSnapshot, String> {
        let window = usage_trend_window(period, OffsetDateTime::now_utc())?;
        let summary = self.usage_summary(Some(&window), filters).await?;
        let mut snapshot = usage_snapshot_from(&summary, period)?;
        let (start, end) = window;
        // Anchor chart labels to the instant queried, even across local midnight.
        snapshot.updated_at = end.clone();
        if filters.active() {
            apply_filtered_historical_input(&mut snapshot, &summary);
            return Ok(snapshot);
        }
        let days = historical_usage::unknown_days(&summary);
        if !days.is_empty() {
            if let Some(inputs) = tokio::task::spawn_blocking(move || {
                historical_usage::local_daily_inputs(start, end, days)
            })
            .await
            .ok()
            .flatten()
            {
                for day in &mut snapshot.by_day {
                    if day.effective_input_tokens.is_none() {
                        day.effective_input_tokens = inputs.get(&day.name).copied();
                    }
                }
            }
        }
        Ok(snapshot)
    }

    pub(crate) async fn usage_records(
        &self,
        period: &str,
        page: Option<u32>,
        page_size: Option<u32>,
        filters: &UsageFilters,
    ) -> Result<UsageRecordsPage, String> {
        let mut query = usage_query(usage_period_window(period)?.as_ref(), filters);
        // Record paging never consumes the summary; skipping it keeps every
        // page in the sub-second range regardless of table size.
        query.push("summary=0".into());
        let page = page.unwrap_or(DEFAULT_USAGE_PAGE).max(1);
        let page_size = page_size
            .unwrap_or(DEFAULT_USAGE_PAGE_SIZE)
            .clamp(1, MAX_USAGE_PAGE_SIZE);
        let response = self
            .client()?
            .get_json_with_timeout(&usage_page_path(query, page, page_size), USAGE_HTTP_TIMEOUT)
            .await
            .map_err(|error| {
                if filters.active() {
                    ERR_USAGE.into()
                } else {
                    error
                }
            })?;
        usage_records_from(&response, period, page, page_size)
    }

    pub(crate) async fn clients_snapshot(&self) -> ClientSnapshot {
        let Some(client) = self.client.as_ref() else {
            return ClientSnapshot {
                clients: Vec::new(),
                success: false,
                message: Some(ERR_CLIENTS_LIST.into()),
            };
        };
        match client.get_json("/api/clients").await {
            Ok(response) => project_clients(&response),
            Err(_) => ClientSnapshot {
                clients: Vec::new(),
                success: false,
                message: Some(ERR_CLIENTS_LIST.into()),
            },
        }
    }

    pub(crate) async fn clients_update(
        &self,
        id: &str,
        action: &str,
    ) -> Result<ClientSnapshot, String> {
        if !CLIENT_IDS.contains(&id) || !CLIENT_ACTIONS.contains(&action) {
            return Err(ERR_CLIENT_INPUT.into());
        }
        let client = self.client()?;
        let _write = client.write_guard().await;
        // The mutation response embeds the raw config; it is parsed but never
        // surfaced — only projected statuses and the boolean outcomes survive.
        let path = format!("/api/clients/{id}/{action}");
        let mutation = client
            .post_json_and_parse(&path)
            .await
            .map_err(|_| ERR_CLIENT_FAILED.to_string())?;
        let op_success = mutation
            .pointer("/result/success")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        // Top-level success includes project takeover sync: the client itself
        // may have updated fine while the sync failed. Keep that distinction.
        let top_success = mutation
            .get("success")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let (clients, refresh_ok) = match client.get_json("/api/clients").await {
            Ok(response) => (project_clients(&response).clients, true),
            // Fall back to the statuses embedded in the mutation response.
            Err(_) => (
                mutation
                    .get("clients")
                    .map(|list| project_clients(&json!({ "clients": list })).clients)
                    .unwrap_or_default(),
                false,
            ),
        };
        let (success, message) = match (top_success, op_success, refresh_ok) {
            (true, true, true) => (true, None),
            (false, true, _) => (false, Some(ERR_CLIENT_SYNC.to_string())),
            (true, true, false) => (false, Some(ERR_CLIENT_REFRESH.to_string())),
            _ => (false, Some(ERR_CLIENT_FAILED.to_string())),
        };
        Ok(ClientSnapshot {
            clients,
            success,
            message,
        })
    }

    /// Hot-reload config.json in the running gateway. The response is the
    /// fixed {success, restartRequired} contract; transport and non-200
    /// failures collapse to one safe message, never an upstream body.
    pub(crate) async fn config_reload(&self) -> Result<Value, String> {
        let body = self
            .client()?
            .post_json_and_parse("/api/config/reload")
            .await
            .map_err(|_| ERR_CONFIG_RELOAD.to_string())?;
        // Project the declared contract only: in external mode the gateway can
        // be any local process, so extra 200-body fields must never cross IPC.
        if body.get("success").and_then(Value::as_bool) != Some(true) {
            return Err(ERR_CONFIG_RELOAD.to_string());
        }
        let restart_required: Vec<String> = body
            .get("restartRequired")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        Ok(json!({ "success": true, "restartRequired": restart_required }))
    }
}

// ============================== Tauri commands ==============================

#[tauri::command]
pub async fn routing_snapshot(
    window: WebviewWindow,
    service: tauri::State<'_, ControlService>,
) -> Result<RoutingSnapshot, String> {
    crate::popup::guard(&window)?;
    service.routing_snapshot().await
}

#[tauri::command]
pub async fn routing_save(
    window: WebviewWindow,
    service: tauri::State<'_, ControlService>,
    change: RoutingChange,
) -> Result<RoutingSnapshot, String> {
    crate::popup::guard(&window)?;
    service.routing_save(change).await
}

#[tauri::command]
pub async fn routing_save_groups(
    window: WebviewWindow,
    service: tauri::State<'_, ControlService>,
    changes: Vec<RoutingChange>,
) -> Result<RoutingSnapshot, String> {
    crate::popup::guard(&window)?;
    service.routing_save_groups(changes).await
}

#[tauri::command]
pub async fn config_reload(
    window: WebviewWindow,
    service: tauri::State<'_, ControlService>,
) -> Result<Value, String> {
    crate::popup::guard(&window)?;
    service.config_reload().await
}

#[tauri::command]
pub async fn routing_flags(
    window: WebviewWindow,
    service: tauri::State<'_, ControlService>,
    revision: String,
    family_routing: bool,
    fallback_enabled: bool,
    base: Option<FlagsBase>,
) -> Result<RoutingSnapshot, String> {
    crate::popup::guard(&window)?;
    service
        .routing_flags(revision, family_routing, fallback_enabled, base)
        .await
}

#[tauri::command]
pub async fn usage_snapshot(
    window: WebviewWindow,
    service: tauri::State<'_, ControlService>,
    period: String,
    trend: Option<bool>,
    filters: Option<UsageFilters>,
) -> Result<UsageSnapshot, String> {
    crate::popup::guard(&window)?;
    let filters = filters.unwrap_or_default();
    if trend.unwrap_or(false) {
        service.usage_trend_snapshot(&period, &filters).await
    } else {
        service.usage_snapshot(&period, &filters).await
    }
}

#[tauri::command]
pub async fn usage_records(
    window: WebviewWindow,
    service: tauri::State<'_, ControlService>,
    period: String,
    page: Option<u32>,
    page_size: Option<u32>,
    filters: Option<UsageFilters>,
) -> Result<UsageRecordsPage, String> {
    crate::popup::guard(&window)?;
    service
        .usage_records(&period, page, page_size, &filters.unwrap_or_default())
        .await
}

#[tauri::command]
pub async fn clients_snapshot(
    window: WebviewWindow,
    service: tauri::State<'_, ControlService>,
) -> Result<ClientSnapshot, String> {
    crate::popup::guard(&window)?;
    Ok(service.clients_snapshot().await)
}

#[tauri::command]
pub async fn clients_update(
    window: WebviewWindow,
    service: tauri::State<'_, ControlService>,
    id: String,
    action: String,
) -> Result<ClientSnapshot, String> {
    crate::popup::guard(&window)?;
    service.clients_update(&id, &action).await
}

// ============================== Routing projection ==============================

fn router_mut(config: &mut Value) -> Result<&mut Map<String, Value>, String> {
    config
        .as_object_mut()
        .ok_or_else(|| ERR_SAVE_NOT_CONFIRMED.to_string())?
        .entry("Router")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| ERR_SAVE_NOT_CONFIRMED.to_string())
}

fn string_target(config: &Value, pointer: &str) -> Option<String> {
    config
        .pointer(pointer)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_owned)
}

fn string_list(config: &Value, pointer: &str) -> Vec<String> {
    config
        .pointer(pointer)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|entry| !entry.trim().is_empty())
        .map(str::to_owned)
        .collect()
}

fn routing_snapshot_from(config: &Value) -> RoutingSnapshot {
    let router = config.get("Router");
    let mut routes = Vec::new();
    for field in SCENARIOS {
        routes.push(RoutingRoute {
            scope: "global".into(),
            field: (*field).into(),
            target: string_target(config, &format!("/Router/{field}")),
            fallback: string_list(config, &format!("/fallback/{field}")),
        });
    }
    for family in FAMILIES {
        for field in SCENARIOS {
            routes.push(RoutingRoute {
                scope: (*family).into(),
                field: (*field).into(),
                target: string_target(config, &format!("/Router/families/{family}/{field}")),
                fallback: string_list(
                    config,
                    &format!("/Router/families/{family}/fallback/{field}"),
                ),
            });
        }
    }
    if let Some(aliases) = router
        .and_then(|router| router.get("models"))
        .and_then(Value::as_object)
    {
        for (alias, target) in aliases {
            routes.push(RoutingRoute {
                scope: "models".into(),
                field: alias.clone(),
                target: target
                    .as_str()
                    .filter(|t| !t.trim().is_empty())
                    .map(str::to_owned),
                fallback: Vec::new(),
            });
        }
    }
    let fallback_enabled = router
        .and_then(|router| router.get("enableFallback"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    RoutingSnapshot {
        providers: crate::api::routing_providers(config),
        routes,
        family_routing: router
            .and_then(|router| router.get("enableFamilyRouting"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        fallback_enabled,
        revision: revision_of(config),
    }
}

// ============================== Revision digest ==============================

/// FNV-1a 64-bit over the canonical JSON encoding: a non-reversible
/// change-detection digest only. Never persisted, never a secret carrier, and
/// the config cannot be reconstructed from it.
pub(crate) fn revision_of(config: &Value) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    if let Ok(encoded) = serde_json::to_string(config) {
        for byte in encoded.as_bytes() {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
    }
    format!("rev-{hash:016x}")
}

// ============================== Routing mutation ==============================

/// One JSON-pointer change to verify on readback. Family, scenario, and alias
/// names are allowlist-validated before they ever become pointer fragments.
struct ExpectedMutation {
    pointer: String,
    value: Option<Value>,
}

impl ExpectedMutation {
    fn matches(&self, config: &Value) -> bool {
        match (&self.value, config.pointer(&self.pointer)) {
            (Some(expected), Some(actual)) => actual == expected,
            (None, None | Some(Value::Null)) => true,
            _ => false,
        }
    }
}

fn normalize_target(target: &Option<String>) -> Option<String> {
    target
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

/// Pointer pair (target, fallback) mirroring `routing_snapshot_from` and
/// `apply_change` for one route slot; `None` for an unknown scope (the change
/// cannot be proven safe to rebase). The models scope has no fallback slot.
fn route_pointers(scope: &str, field: &str) -> Option<(String, Option<String>)> {
    if scope == "global" {
        Some((format!("/Router/{field}"), Some(format!("/fallback/{field}"))))
    } else if scope == "models" {
        Some((format!("/Router/models/{}", pointer_part(field)), None))
    } else if FAMILIES.contains(&scope) {
        Some((
            format!("/Router/families/{scope}/{field}"),
            Some(format!("/Router/families/{scope}/fallback/{field}")),
        ))
    } else {
        None
    }
}

/// Why a mismatched-revision change cannot be rebased: returns the route key
/// when any slot the change writes moved on the server since the client's
/// snapshot. Changes without a base always conflict (older clients keep the
/// whole-document rule).
fn stale_conflict(config: &Value, change: &RoutingChange) -> Option<String> {
    let key = format!("{}/{}", change.scope, change.field.trim());
    // No base (older client): cannot prove the route is intact — conflict.
    let Some(base) = change.base.as_ref() else {
        return Some(key);
    };
    let (target_pointer, fallback_pointer) = route_pointers(&change.scope, change.field.trim())?;
    let live_target = normalize_target(
        &config
            .pointer(&target_pointer)
            .and_then(Value::as_str)
            .map(str::to_owned),
    );
    if live_target != normalize_target(&base.target) {
        return Some(key);
    }
    match (&change.fallback, &base.fallback) {
        (Some(_), Some(base_entries)) => {
            let live_entries = match &fallback_pointer {
                Some(pointer) => string_list(config, pointer),
                // Models aliases never carry a fallback; the snapshot's empty
                // list is the only sane base. A non-empty base cannot match.
                None => Vec::new(),
            };
            if live_entries != *base_entries {
                Some(key)
            } else {
                None
            }
        }
        // The change writes a fallback but the client sent no base list for it
        // — unverifiable, conservative conflict.
        (Some(_), None) => Some(key),
        (None, _) => None,
    }
}

fn normalized_fallback(change: &RoutingChange) -> Option<Vec<String>> {
    change.fallback.as_ref().map(|entries| {
        entries
            .iter()
            .map(|entry| entry.trim().to_owned())
            .filter(|entry| !entry.is_empty())
            .collect::<Vec<_>>()
    })
}

pub(crate) fn valid_alias(alias: &str) -> bool {
    let alias = alias.trim();
    !alias.is_empty()
        && alias.len() <= MAX_ALIAS_LENGTH
        && !alias.contains(',')
        && alias
            .bytes()
            .all(|byte| byte.is_ascii_graphic() || byte == b' ')
}

fn clear_fallback_field(parent: &mut Map<String, Value>, field: &str) -> Result<(), String> {
    if let Some(value) = parent.get_mut("fallback") {
        let map = value
            .as_object_mut()
            .ok_or_else(|| ERR_SAVE_NOT_CONFIRMED.to_string())?;
        map.remove(field);
        if map.is_empty() {
            parent.remove("fallback");
        }
    }
    Ok(())
}

fn pointer_part(value: &str) -> String {
    value.replace('~', "~0").replace('/', "~1")
}

fn apply_change(
    config: &mut Value,
    change: &RoutingChange,
) -> Result<Vec<ExpectedMutation>, String> {
    let field = change.field.trim();
    let target = normalize_target(&change.target);
    let fallback = normalized_fallback(change);
    let catalog = TargetCatalog::from_config(config);
    let check = |value: &str| -> Result<(), String> {
        if catalog.contains(value) {
            Ok(())
        } else {
            Err(catalog.unavailable_error(value))
        }
    };
    if let Some(entries) = &fallback {
        for entry in entries {
            check(entry)?;
        }
    }

    match change.scope.as_str() {
        "global" => {
            if !SCENARIOS.contains(&field) {
                return Err(ERR_FIELD.into());
            }
            if let Some(value) = &target {
                check(value)?;
            }
            let router = router_mut(config)?;
            match &target {
                Some(value) => {
                    router.insert((*field).into(), Value::String(value.clone()));
                }
                None => {
                    router.remove(field);
                }
            }
            if let Some(entries) = &fallback {
                let root = config.as_object_mut().expect("validated config object");
                if entries.is_empty() {
                    clear_fallback_field(root, field)?;
                } else {
                    root.entry("fallback")
                        .or_insert_with(|| json!({}))
                        .as_object_mut()
                        .ok_or_else(|| ERR_SAVE_NOT_CONFIRMED.to_string())?
                        .insert((*field).into(), json!(entries));
                }
            }
            let mut expected = vec![ExpectedMutation {
                pointer: format!("/Router/{field}"),
                value: target.clone().map(Value::String),
            }];
            if fallback.is_some() {
                expected.push(ExpectedMutation {
                    pointer: format!("/fallback/{field}"),
                    // Empty list clears the scenario entry entirely.
                    value: fallback
                        .filter(|entries| !entries.is_empty())
                        .map(|entries| json!(entries)),
                });
            }
            Ok(expected)
        }
        "models" => {
            if !valid_alias(field) {
                return Err(ERR_ALIAS_INVALID.into());
            }
            if fallback.as_ref().is_some_and(|entries| !entries.is_empty()) {
                return Err(ERR_ALIAS_FALLBACK.into());
            }
            if let Some(value) = &target {
                check(value)?;
            }
            let router = router_mut(config)?;
            let models = router
                .entry("models")
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .ok_or_else(|| ERR_SAVE_NOT_CONFIRMED.to_string())?;
            match &target {
                Some(value) => {
                    models.insert((*field).into(), Value::String(value.clone()));
                }
                None => {
                    models.remove(field);
                }
            }
            Ok(vec![ExpectedMutation {
                pointer: format!("/Router/models/{}", pointer_part(field)),
                value: target.map(Value::String),
            }])
        }
        family if FAMILIES.contains(&family) => {
            if !SCENARIOS.contains(&field) {
                return Err(ERR_FIELD.into());
            }
            if let Some(value) = &target {
                check(value)?;
            }
            let router = router_mut(config)?;
            let family_config = router
                .entry("families")
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .ok_or_else(|| ERR_SAVE_NOT_CONFIRMED.to_string())?
                .entry(String::from(family))
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .ok_or_else(|| ERR_SAVE_NOT_CONFIRMED.to_string())?;
            match &target {
                Some(value) => {
                    family_config.insert((*field).into(), Value::String(value.clone()));
                }
                None => {
                    family_config.remove(field);
                }
            }
            if let Some(entries) = &fallback {
                if entries.is_empty() {
                    clear_fallback_field(family_config, field)?;
                } else {
                    family_config
                        .entry("fallback")
                        .or_insert_with(|| json!({}))
                        .as_object_mut()
                        .ok_or_else(|| ERR_SAVE_NOT_CONFIRMED.to_string())?
                        .insert((*field).into(), json!(entries));
                }
            }
            let mut expected = vec![ExpectedMutation {
                pointer: format!("/Router/families/{family}/{field}"),
                value: target.clone().map(Value::String),
            }];
            if fallback.is_some() {
                expected.push(ExpectedMutation {
                    pointer: format!("/Router/families/{family}/fallback/{field}"),
                    value: fallback
                        .filter(|entries| !entries.is_empty())
                        .map(|entries| json!(entries)),
                });
            }
            Ok(expected)
        }
        _ => Err(ERR_SCOPE.into()),
    }
}

// ============================== Usage projection ==============================

/// Loopback gateway shares this host, so the host timezone defines "today"
/// for the usage store's local-day buckets. std exposes no timezone API and
/// the `time` local-offset feature is not enabled, so probe `date +%z`
/// (locale-independent on macOS/Linux) and fall back to UTC.
fn local_utc_offset() -> time::UtcOffset {
    let Ok(output) = std::process::Command::new("date").arg("+%z").output() else {
        return time::UtcOffset::UTC;
    };
    let trimmed = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let bytes = trimmed.as_bytes();
    if trimmed.len() != 5 || (bytes[0] != b'+' && bytes[0] != b'-') {
        return time::UtcOffset::UTC;
    }
    let sign = if bytes[0] == b'-' { -1 } else { 1 };
    let (Ok(hours), Ok(minutes)) = (trimmed[1..3].parse::<i8>(), trimmed[3..5].parse::<i8>())
    else {
        return time::UtcOffset::UTC;
    };
    // Real offsets stay within ±14h; anything else is a malformed probe.
    if hours > 14 || minutes > 59 {
        return time::UtcOffset::UTC;
    }
    time::UtcOffset::from_hms(sign * hours, sign * minutes, 0).unwrap_or(time::UtcOffset::UTC)
}

fn rfc3339(moment: OffsetDateTime) -> String {
    moment
        .format(&Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into())
}

// A fall-back transition can make N local calendar dates span more than N
// 24-hour days. Fetch one day of headroom; the chart selects exact local keys.
fn usage_trend_window(period: &str, now: OffsetDateTime) -> Result<(String, String), String> {
    let days = match period {
        "7d" => 7,
        "30d" => 30,
        _ => return Err(ERR_PERIOD.into()),
    };
    Ok((rfc3339(now - time::Duration::days(days + 1)), rfc3339(now)))
}

/// (startDate, endDate) for the panel periods: today starts at local midnight
/// rendered in UTC, so the store's string comparisons and its local-day
/// buckets agree (never UTC midnight masquerading as "today"); 7d/30d are
/// rolling windows ending now.
fn usage_window(period: &str) -> Result<(String, String), String> {
    let now = OffsetDateTime::now_utc();
    let start = match period {
        "today" => now
            .to_offset(local_utc_offset())
            .replace_time(time::Time::MIDNIGHT),
        "7d" => now - time::Duration::days(7),
        "30d" => now - time::Duration::days(30),
        _ => return Err(ERR_PERIOD.into()),
    };
    Ok((rfc3339(start.to_offset(time::UtcOffset::UTC)), rfc3339(now)))
}

fn usage_period_window(period: &str) -> Result<Option<(String, String)>, String> {
    if period == "all" {
        Ok(None)
    } else {
        usage_window(period).map(Some)
    }
}

fn usage_query(window: Option<&(String, String)>, filters: &UsageFilters) -> Vec<String> {
    let mut query = Vec::new();
    if let Some((start, end)) = window {
        query.push(format!("startDate={}", encode_query(start)));
        query.push(format!("endDate={}", encode_query(end)));
    }
    query.extend(
        filters
            .pairs()
            .map(|(key, value)| format!("{key}={}", encode_query(value))),
    );
    query
}

fn usage_page_path(mut query: Vec<String>, page: u32, page_size: u32) -> String {
    query.push(format!("page={page}&pageSize={page_size}"));
    format!("/api/usage?{}", query.join("&"))
}

fn counter(summary: &Value, key: &str) -> u64 {
    summary
        .get(key)
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0)
        .map(|value| value as u64)
        .unwrap_or(0)
}

/// counter() analogue that keeps absence: missing, non-numeric, or negative
/// values become None instead of 0.
fn optional_counter(value: &Value, key: &str) -> Option<u64> {
    value
        .get(key)
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0)
        .map(|value| value as u64)
}

// Gateways predating the inclusive count omit its key. A present null is authoritative.
fn effective_input_counter(
    value: &Value,
    effective: &str,
    input: &str,
    read: &str,
    write: &str,
) -> Option<u64> {
    if value.get(effective).is_none() && counter(value, read) == 0 && counter(value, write) == 0 {
        optional_counter(value, input)
    } else {
        optional_counter(value, effective)
    }
}

/// Partial coverage for a fail-closed bucket: only when the inclusive caliber
/// is unknown AND strictly fewer than all successful requests are confirmable.
/// Every field must be a real u64 (mirrors the strict snapshot-level gate) and
/// the covered subset must be internally consistent, so a malformed payload
/// yields None instead of a truncated or impossible subset. Legacy gateways
/// without the covered fields also yield None, leaving behavior unchanged.
fn bucket_covered(value: &Value) -> Option<BucketCovered> {
    if !matches!(value.get("effectiveInputTokens"), Some(Value::Null)) {
        return None;
    }
    let requests = value.get("coveredRequests")?.as_u64()?;
    let success = value.get("successCount")?.as_u64()?;
    if requests == 0 || requests >= success {
        return None;
    }
    let covered = BucketCovered {
        requests,
        input_tokens: value.get("coveredInputTokens")?.as_u64()?,
        output_tokens: value.get("coveredOutputTokens")?.as_u64()?,
        cache_read_tokens: value.get("coveredCacheReadTokens")?.as_u64()?,
        cache_write_tokens: value.get("coveredCacheCreationTokens")?.as_u64()?,
    };
    // Cache reads are part of the inclusive input; a larger read count would
    // produce a negative cache-miss input.
    (covered.cache_read_tokens <= covered.input_tokens).then_some(covered)
}

/// Finite-only float metric: missing, non-numeric, or non-finite → None.
fn optional_metric(value: &Value, key: &str) -> Option<f64> {
    value
        .get(key)
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0)
}

fn buckets(summary: &Value, key: &str, cap: usize, sort_desc: bool) -> Vec<UsageBucket> {
    let mut entries: Vec<UsageBucket> = summary
        .get(key)
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|map| map.iter())
        .map(|(name, value)| UsageBucket {
            name: name.clone(),
            requests: counter(value, "count"),
            success_count: counter(value, "successCount"),
            input_tokens: counter(value, "inputTokens"),
            effective_input_tokens: effective_input_counter(
                value,
                "effectiveInputTokens",
                "inputTokens",
                "cacheReadInputTokens",
                "cacheCreationInputTokens",
            ),
            covered: bucket_covered(value),
            output_tokens: counter(value, "outputTokens"),
            cache_read_tokens: counter(value, "cacheReadInputTokens"),
            cache_write_tokens: counter(value, "cacheCreationInputTokens"),
        })
        .filter(|bucket| !bucket.name.is_empty())
        .collect();
    if sort_desc {
        entries.sort_by(|a, b| b.requests.cmp(&a.requests).then(a.name.cmp(&b.name)));
    } else {
        entries.sort_by(|a, b| a.name.cmp(&b.name));
    }
    entries.truncate(cap);
    entries
}

// The gateway summary already reflects all dimensions. The local historical
// queries match dates and counters only, so cannot establish filtered coverage.
fn apply_filtered_historical_input(snapshot: &mut UsageSnapshot, summary: &Value) {
    if snapshot.effective_input_tokens.is_none() {
        snapshot.effective_input_tokens = summary["totalHistoricalInputTokens"]
            .as_u64()
            .filter(|input| *input >= snapshot.cache_read_tokens);
        snapshot.historical_input_estimate = snapshot.effective_input_tokens.is_some();
    }
    for (key, buckets) in [
        ("byDay", &mut snapshot.by_day),
        ("byModel", &mut snapshot.by_model),
        ("byProvider", &mut snapshot.by_provider),
    ] {
        for bucket in buckets {
            if bucket.effective_input_tokens.is_none() {
                bucket.effective_input_tokens = summary[key][&bucket.name]["historicalInputTokens"]
                    .as_u64()
                    .filter(|input| *input >= bucket.cache_read_tokens);
            }
        }
    }
}

fn usage_filter_keys(summary: &Value, bucket: &str) -> Vec<String> {
    let mut names: Vec<_> = summary[bucket]
        .as_object()
        .into_iter()
        .flat_map(|map| map.keys())
        .filter(|name| !name.is_empty())
        .cloned()
        .collect();
    names.sort_unstable();
    names
}

fn usage_snapshot_from(summary: &Value, period: &str) -> Result<UsageSnapshot, String> {
    if !summary.is_object() {
        return Err(ERR_USAGE.into());
    }
    // A partial summary uses the same successful requests for every counter.
    let covered = (|| {
        let requests = summary["coveredRequests"].as_u64()?;
        let success = summary["successCount"].as_u64()?;
        if requests == 0
            || requests >= success
            || !summary.get("totalEffectiveInputTokens")?.is_null()
        {
            return None;
        }
        Some(CoveredUsage {
            requests,
            input_tokens: summary["coveredInputTokens"].as_u64()?,
            output_tokens: summary["coveredOutputTokens"].as_u64()?,
            estimated: summary["coveredEstimatedCount"].as_u64()? > 0,
            cache_read_tokens: summary["coveredCacheReadTokens"].as_u64()?,
            cache_write_tokens: summary.get("coveredCacheCreationTokens").and_then(Value::as_u64),
        })
    })();
    Ok(UsageSnapshot {
        filter_options: UsageFilterOptions {
            clients: usage_filter_keys(summary, "byClient"),
            providers: usage_filter_keys(summary, "byProvider"),
            models: usage_filter_keys(summary, "byModel"),
            original_models: usage_filter_keys(summary, "byOriginalModel"),
        },
        covered,
        historical_input_estimate: false,
        period: period.into(),
        total_requests: counter(summary, "totalRequests"),
        success_count: counter(summary, "successCount"),
        error_count: counter(summary, "errorCount"),
        input_tokens: counter(summary, "totalInputTokens"),
        effective_input_tokens: effective_input_counter(
            summary,
            "totalEffectiveInputTokens",
            "totalInputTokens",
            "totalCacheReadInputTokens",
            "totalCacheCreationInputTokens",
        ),
        output_tokens: counter(summary, "totalOutputTokens"),
        cache_read_tokens: counter(summary, "totalCacheReadInputTokens"),
        cache_write_tokens: counter(summary, "totalCacheCreationInputTokens"),
        estimated_count: counter(summary, "estimatedCount"),
        by_model: buckets(summary, "byModel", MAX_MODEL_BUCKETS, true),
        by_provider: buckets(summary, "byProvider", MAX_PROVIDER_BUCKETS, true),
        by_day: buckets(
            summary,
            "byDay",
            if period == "all" {
                usize::MAX
            } else {
                MAX_DAY_BUCKETS
            },
            false,
        ),
        avg_ttft_ms: optional_counter(summary, "avgTtft"),
        avg_tokens_per_second: optional_metric(summary, "avgTokensPerSecond"),
        updated_at: rfc3339(OffsetDateTime::now_utc()),
    })
}

/// Char-boundary-safe truncation so the IPC payload can never split a codepoint
/// or carry an unbounded upstream error body.
fn truncate_error_message(value: Option<&Value>) -> Option<String> {
    projected_text(value).map(|text| {
        text.chars()
            .take(MAX_USAGE_ERROR_MESSAGE_CHARS)
            .collect::<String>()
    })
}

/// Non-object entries are skipped rather than defaulted, mirroring the client
/// projection's treatment of unknown ids.
fn usage_record_view(entry: &Value) -> Option<UsageRecordView> {
    // get() resolves keys only on objects, so this doubles as the object check.
    entry.as_object()?;
    Some(UsageRecordView {
        timestamp: projected_text(entry.get("timestamp")).unwrap_or_default(),
        provider: projected_text(entry.get("provider")).unwrap_or_default(),
        model: projected_text(entry.get("model")).unwrap_or_default(),
        original_model: projected_text(entry.get("originalModel")),
        upstream_model: projected_text(entry.get("upstreamModel")),
        model_family: projected_text(entry.get("modelFamily")),
        client_type: projected_text(entry.get("clientType")),
        scenario_type: projected_text(entry.get("scenarioType")).unwrap_or_default(),
        input_tokens: counter(entry, "inputTokens"),
        effective_input_tokens: effective_input_counter(
            entry,
            "effectiveInputTokens",
            "inputTokens",
            "cacheReadInputTokens",
            "cacheCreationInputTokens",
        ),
        output_tokens: counter(entry, "outputTokens"),
        cache_read_tokens: counter(entry, "cacheReadInputTokens"),
        cache_write_tokens: counter(entry, "cacheCreationInputTokens"),
        ttft_ms: optional_counter(entry, "ttft"),
        tokens_per_second: optional_metric(entry, "tokensPerSecond"),
        duration_ms: counter(entry, "durationMs"),
        status: projected_text(entry.get("status")).unwrap_or_default(),
        usage_estimated: entry
            .get("usageEstimated")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        error_message: truncate_error_message(entry.get("errorMessage")),
    })
}

/// Whitelisted usage records projection: non-object payloads, non-array
/// records, and sensitive fields (responseBody, sessionId, stream, id) never
/// cross IPC; the pager echoes the clamped values the gateway was queried with.
fn usage_records_from(
    response: &Value,
    period: &str,
    page: u32,
    page_size: u32,
) -> Result<UsageRecordsPage, String> {
    if !response.is_object() {
        return Err(ERR_USAGE.into());
    }
    let entries = response
        .get("records")
        .and_then(Value::as_array)
        .ok_or(ERR_USAGE)?;
    Ok(UsageRecordsPage {
        period: period.into(),
        page,
        page_size,
        total: counter(response, "total"),
        records: entries.iter().filter_map(usage_record_view).collect(),
    })
}

/// Percent-encodes everything outside the unreserved set. Used for query
/// values here and for project id path segments in `projects`.
pub(crate) fn encode_query(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                encoded.push(byte as char)
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

// ============================== Clients projection ==============================

fn projected_text(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
        .map(str::to_owned)
}

/// Only the shared CLIENT_IDS allowlist is projected; configPath, details,
/// and any unknown fields are dropped here, never crossing IPC.
fn project_clients(response: &Value) -> ClientSnapshot {
    let mut clients = Vec::new();
    if let Some(entries) = response.get("clients").and_then(Value::as_array) {
        for entry in entries {
            let Some(id) = entry
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| CLIENT_IDS.contains(id))
            else {
                continue;
            };
            clients.push(ClientView {
                id: id.into(),
                name: projected_text(entry.get("name")).unwrap_or_else(|| id.to_string()),
                enabled: entry
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                managed: entry
                    .get("managed")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                exists: entry
                    .get("exists")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                active_model: projected_text(entry.get("activeModel")),
                model_alias: projected_text(entry.get("modelAlias")),
            });
        }
    }
    ClientSnapshot {
        clients,
        success: true,
        message: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::mock::{response, Mock};

    #[tokio::test]
    #[ignore = "reads the configured local gateway and its usage database"]
    async fn verify_local_daily_chart_metrics() {
        let settings = crate::settings::ConnectionSettings::from_environment().unwrap();
        let service = ControlService::new(Some(AdminClient::new(settings).unwrap()));
        let trend = service
            .usage_trend_snapshot("7d", &UsageFilters::default())
            .await
            .unwrap();
        for day in trend.by_day.iter().rev().take(7) {
            println!(
                "{} {}",
                day.name,
                day.effective_input_tokens
                    .expect("expected local historical fixture")
                    + day.output_tokens
            );
        }
        assert!(trend.by_day.len() >= 7);
    }

    #[tokio::test]
    #[ignore = "reads the configured local gateway and its usage database"]
    async fn verify_local_seven_day_usage_metrics() {
        let settings = crate::settings::ConnectionSettings::from_environment().unwrap();
        let service = ControlService::new(Some(AdminClient::new(settings).unwrap()));
        let snapshot = service
            .usage_snapshot("7d", &UsageFilters::default())
            .await
            .unwrap();
        let input = snapshot.effective_input_tokens.unwrap();
        assert!(input > 0 && input >= snapshot.cache_read_tokens);
        println!(
            "success={} total={} missed_input={} hit_rate={:.1}%",
            snapshot.success_count,
            input + snapshot.output_tokens,
            input - snapshot.cache_read_tokens,
            100.0 * snapshot.cache_read_tokens as f64 / input as f64
        );
    }

    fn config() -> Value {
        json!({
            "APIKEY": "$ADMIN",
            "Providers": [
                {"name": "alpha", "models": ["one", "two"], "api_key": "${UPSTREAM}"},
                {"name": "beta", "models": ["three"], "enabled": false}
            ],
            "Router": {
                "default": "alpha,one",
                "background": "alpha,two",
                "enableFamilyRouting": true,
                "families": {
                    "opus": {
                        "default": "alpha,one",
                        "think": "alpha,two",
                        "fallback": {"think": ["alpha,one"]}
                    }
                },
                "models": {"fast": "alpha,two"}
            },
            "fallback": {"default": ["alpha,two", "beta,three"]},
            "unknown": {"deep": [true, null, 2, "$SECRET"]}
        })
    }

    fn route<'a>(snapshot: &'a RoutingSnapshot, scope: &str, field: &str) -> &'a RoutingRoute {
        snapshot
            .routes
            .iter()
            .find(|route| route.scope == scope && route.field == field)
            .unwrap_or_else(|| panic!("missing route {scope}/{field}"))
    }

    /// A mock whose GET /api/config replies carry a gateway-shaped (64-hex)
    /// config-revision header — `config_with_revision` validates the format,
    /// so the desktop-local `rev-…` FNV digest cannot stand in for it. The
    /// header value itself is opaque to the code under test: conflict checks
    /// recompute the digest from the fetched document.
    fn config_mock(replies: Vec<(u16, String)>, _revision_source: &Value) -> crate::api::mock::Mock {
        crate::api::mock::Mock::with_config_revision(replies, Some(HEX_REVISION))
    }
    const HEX_REVISION: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn serialized(value: &impl Serialize) -> String {
        serde_json::to_string(value).unwrap()
    }

    #[test]
    fn snapshot_projects_all_scopes_flags_and_revision() {
        let snapshot = routing_snapshot_from(&config());
        assert_eq!(snapshot.providers.len(), 2);
        assert_eq!(snapshot.providers[0].name, "alpha");
        assert!(snapshot.providers[0].enabled);
        assert_eq!(snapshot.providers[1].name, "beta");
        assert_eq!(snapshot.providers[1].models, ["three"]);
        assert!(!snapshot.providers[1].enabled);
        assert!(snapshot.family_routing);
        assert_eq!(
            route(&snapshot, "global", "default").fallback,
            ["alpha,two", "beta,three"]
        );
        assert_eq!(
            route(&snapshot, "global", "default").target.as_deref(),
            Some("alpha,one")
        );
        assert_eq!(route(&snapshot, "global", "webSearch").target, None);
        assert_eq!(
            route(&snapshot, "opus", "think").target.as_deref(),
            Some("alpha,two")
        );
        assert_eq!(route(&snapshot, "opus", "think").fallback, ["alpha,one"]);
        assert_eq!(route(&snapshot, "sonnet", "default").target, None);
        assert_eq!(
            route(&snapshot, "models", "fast").target.as_deref(),
            Some("alpha,two")
        );
        assert!(snapshot.revision.starts_with("rev-"));
        assert_eq!(snapshot.revision, revision_of(&config()));
    }

    #[test]
    fn snapshot_serialization_never_carries_raw_config() {
        let snapshot = routing_snapshot_from(&config());
        let rendered = serialized(&snapshot);
        for secret in ["$SECRET", "api_key", "$UPSTREAM", "$ADMIN", "unknown"] {
            assert!(!rendered.contains(secret), "leaked {secret}");
        }
    }

    #[test]
    fn clearing_one_fallback_preserves_other_scenarios() {
        for scope in ["global", "opus"] {
            let mut cfg = config();
            let base = if scope == "global" {
                "/fallback"
            } else {
                "/Router/families/opus/fallback"
            };
            let map = cfg.pointer_mut(base).unwrap().as_object_mut().unwrap();
            map.insert("image".into(), json!(["alpha,one"]));
            map.insert("think".into(), json!(["alpha,two"]));
            let expected = apply_change(
                &mut cfg,
                &RoutingChange {
            base: None,
                    revision: String::new(),
                    scope: scope.into(),
                    field: "think".into(),
                    target: None,
                    fallback: Some(vec![]),
                },
            )
            .unwrap();
            assert_eq!(
                cfg.pointer(&format!("{base}/image")),
                Some(&json!(["alpha,one"]))
            );
            assert!(cfg.pointer(&format!("{base}/think")).is_none());
            assert!(expected.iter().all(|check| check.matches(&cfg)));
        }
    }

    #[test]
    fn aliases_with_pointer_characters_verify_the_actual_key() {
        let mut cfg = config();
        let checks = apply_change(
            &mut cfg,
            &RoutingChange {
            base: None,
                revision: String::new(),
                scope: "models".into(),
                field: "custom/fast~v2".into(),
                target: Some("alpha,one".into()),
                fallback: None,
            },
        )
        .unwrap();
        assert!(checks.iter().all(|check| check.matches(&cfg)));
        assert_eq!(
            cfg["Router"]["models"]["custom/fast~v2"],
            json!("alpha,one")
        );
    }

    #[test]
    fn fallback_switch_follows_engine_flag_not_list_presence() {
        let mut cfg = config();
        assert!(!routing_snapshot_from(&cfg).fallback_enabled);
        cfg["Router"]["enableFallback"] = json!(true);
        assert!(routing_snapshot_from(&cfg).fallback_enabled);
        cfg.as_object_mut().unwrap().remove("fallback");
        assert!(routing_snapshot_from(&cfg).fallback_enabled);
    }

    #[test]
    fn revision_changes_with_any_field_and_is_stable() {
        assert_eq!(revision_of(&config()), revision_of(&config()));
        let mut changed = config();
        changed["Router"]["webSearch"] = json!("alpha,one");
        assert_ne!(revision_of(&config()), revision_of(&changed));
        changed = config();
        changed["unknown"]["deep"][3] = json!("other");
        assert_ne!(revision_of(&config()), revision_of(&changed));
    }

    #[tokio::test]
    async fn save_posts_preserving_raw_config_and_returns_refreshed_snapshot() {
        let original = config();
        let mut expected = original.clone();
        expected["Router"]["webSearch"] = json!("alpha,two");
        let mock = config_mock(
            vec![
                response(original.clone()),
                response(json!({ "success": true })),
                response(expected.clone()),
            ],
            &original,
        );
        let service = ControlService::new(Some(mock.client()));
        let snapshot = service
            .routing_save(RoutingChange {
            base: None,
                revision: revision_of(&original),
                scope: "global".into(),
                field: "webSearch".into(),
                target: Some("alpha,two".into()),
                fallback: None,
            })
            .await
            .unwrap();
        assert_eq!(
            route(&snapshot, "global", "webSearch").target.as_deref(),
            Some("alpha,two")
        );
        assert_eq!(snapshot.revision, revision_of(&expected));
        let requests = mock.finish().await;
        assert_eq!(requests.len(), 3);
        assert!(requests[1].starts_with("PUT /api/config "));
        let envelope: Value =
            serde_json::from_str(requests[1].split_once("\r\n\r\n").unwrap().1).unwrap();
        assert!(envelope.get("revision").and_then(Value::as_str).is_some());
        let posted = envelope["config"].clone();
        // Unrelated raw fields (placeholders, unknown keys) preserved verbatim.
        assert_eq!(posted, expected);
    }

    fn group_change(revision: &str, scope: &str, field: &str, target: &str) -> RoutingChange {
        RoutingChange {
            base: None,
            revision: revision.into(),
            scope: scope.into(),
            field: field.into(),
            target: Some(target.into()),
            fallback: None,
        }
    }

    #[tokio::test]
    async fn group_save_posts_once_and_verifies_all_changes() {
        let original = config();
        let revision = revision_of(&original);
        let mut expected = original.clone();
        expected["Router"]["families"]["opus"]["think"] = json!("alpha,one");
        expected["Router"]["families"]["opus"]["fallback"]["think"] = json!(["beta,three", "alpha,two"]);
        expected["Router"]["families"]["sonnet"] = json!({"default": "alpha,two"});
        let mut opus = group_change(&revision, "opus", "think", "alpha,one");
        opus.fallback = Some(vec!["beta,three".into(), "alpha,two".into()]);
        let changes = vec![
            opus,
            group_change(&revision, "sonnet", "default", "alpha,two"),
        ];
        for readback in [expected.clone(), original.clone()] {
            let confirmed = readback == expected;
            let mock = config_mock(
                vec![
                    response(original.clone()),
                    response(json!({"success": true})),
                    response(readback),
                ],
                &original,
            );
            let service = ControlService::new(Some(mock.client()));
            let result = service.routing_save_groups(changes.clone()).await;
            if confirmed {
                assert_eq!(result.unwrap().revision, revision_of(&expected));
            } else {
                assert_eq!(result.unwrap_err(), ERR_SAVE_NOT_CONFIRMED);
            }
            let requests = mock.finish().await;
            assert_eq!(requests.len(), 3);
            assert!(requests[1].starts_with("PUT /api/config "));
            let envelope: Value =
                serde_json::from_str(requests[1].split_once("\r\n\r\n").unwrap().1).unwrap();
            assert!(envelope.get("revision").and_then(Value::as_str).is_some());
            let posted = envelope["config"].clone();
            assert_eq!(posted, expected);
        }
    }

    // ==================== revision-rebase (2026-12-11 regression) ====================
    // The revision digest covers the whole document, so ANY unrelated write
    // (gateway provider sync, another panel) between snapshot and save used to
    // hard-fail the save with "Routing draft is stale". A restart-time client
    // sync flipped Clients.*.managed on every ccr restart, making this the
    // common case. The save must rebase when the route slots it writes still
    // hold the client's base values, and fail naming the key only when the
    // same slot genuinely moved.

    fn base_for(config: &Value, scope: &str, field: &str) -> RouteBase {
        let pointers = route_pointers(scope, field).expect("test route pointers");
        RouteBase {
            target: config
                .pointer(&pointers.0)
                .and_then(Value::as_str)
                .map(str::to_owned),
            fallback: pointers
                .1
                .map(|pointer| string_list(config, &pointer)),
        }
    }

    #[tokio::test]
    async fn save_rebases_when_only_unrelated_slots_moved() {
        let original = config();
        let stale_revision = revision_of(&original);
        // External write: an unrelated provider edit elsewhere in the document.
        let mut live = original.clone();
        live["Providers"][0]["api_key"] = json!("${UPSTREAM_ROTATED}");
        assert_ne!(revision_of(&live), stale_revision);

        let mut expected = live.clone();
        expected["Router"]["families"]["opus"]["think"] = json!("alpha,one");
        let mock = config_mock(
            vec![
                response(live.clone()),
                response(json!({ "success": true })),
                response(expected.clone()),
            ],
            &live,
        );
        let service = ControlService::new(Some(mock.client()));
        let snapshot = service
            .routing_save(RoutingChange {
                base: Some(RouteBase {
                    target: Some("alpha,two".into()),
                    fallback: None,
                }),
                revision: stale_revision.clone(),
                scope: "opus".into(),
                field: "think".into(),
                target: Some("alpha,one".into()),
                fallback: None,
            })
            .await
            .expect("unrelated external change must rebase, not fail");
        assert_eq!(snapshot.revision, revision_of(&expected));
        let requests = mock.finish().await;
        assert_eq!(requests.len(), 3);
        let envelope: Value =
            serde_json::from_str(requests[1].split_once("\r\n\r\n").unwrap().1).unwrap();
        let posted = envelope["config"].clone();
        // The rebased write carries the external mutation too.
        assert_eq!(
            posted.pointer("/Providers/0/api_key"),
            Some(&json!("${UPSTREAM_ROTATED}"))
        );
        assert_eq!(
            posted.pointer("/Router/families/opus/think"),
            Some(&json!("alpha,one"))
        );
    }

    #[tokio::test]
    async fn save_conflict_names_the_moved_route_key() {
        let original = config();
        let stale_revision = revision_of(&original);
        // External write took over the SAME route slot the draft edits.
        let mut live = original.clone();
        live["Router"]["families"]["opus"]["think"] = json!("beta,three");
        let mock = config_mock(vec![response(live.clone())], &live);
        let service = ControlService::new(Some(mock.client()));
        let error = service
            .routing_save(RoutingChange {
                base: Some(base_for(&original, "opus", "think")),
                revision: stale_revision.clone(),
                scope: "opus".into(),
                field: "think".into(),
                target: Some("alpha,one".into()),
                fallback: None,
            })
            .await
            .unwrap_err();
        assert!(error.starts_with(ERR_STALE), "{error}");
        assert!(error.contains("opus/think"), "{error}");
        assert_eq!(mock.finish().await.len(), 1);
    }

    #[tokio::test]
    async fn save_conflict_covers_fallback_slots_and_order() {
        let original = config();
        let stale_revision = revision_of(&original);
        // External write reordered the fallback list the draft also rewrites.
        let mut live = original.clone();
        live["Router"]["families"]["opus"]["fallback"]["think"] = json!(["alpha,two", "alpha,one"]);
        let mock = config_mock(vec![response(live.clone())], &live);
        let service = ControlService::new(Some(mock.client()));
        let error = service
            .routing_save(RoutingChange {
                base: Some(base_for(&original, "opus", "think")),
                revision: stale_revision.clone(),
                scope: "opus".into(),
                field: "think".into(),
                target: Some("alpha,one".into()),
                fallback: Some(vec!["alpha,one".into(), "alpha,two".into()]),
            })
            .await
            .unwrap_err();
        assert!(error.contains("opus/think"), "{error}");
        assert!(error.contains("opus/think"), "{error}");

        // Same-route fallback with an UNCHANGED list rebases fine.
        let live_untouched = original.clone();
        let mut expected = original.clone();
        expected["Router"]["families"]["opus"]["think"] = json!("alpha,one");
        expected["Router"]["families"]["opus"]["fallback"]["think"] = json!(["alpha,one", "alpha,two"]);
        let mock = config_mock(
            vec![
                response(live_untouched),
                response(json!({ "success": true })),
                response(expected.clone()),
            ],
            &original,
        );
        let service = ControlService::new(Some(mock.client()));
        let snapshot = service
            .routing_save(RoutingChange {
                base: Some(base_for(&original, "opus", "think")),
                revision: stale_revision.clone(),
                scope: "opus".into(),
                field: "think".into(),
                target: Some("alpha,one".into()),
                fallback: Some(vec!["alpha,one".into(), "alpha,two".into()]),
            })
            .await
            .expect("unchanged slots must rebase");
        assert_eq!(snapshot.revision, revision_of(&expected));
        assert_eq!(mock.finish().await.len(), 3);
    }

    // ==================== conditional PUT: fetch→write race closure ====================
    // The gateway rejects the write when the document changed between OUR
    // fetch and the write (409). A rebasable draft must then re-check against
    // the gateway's CURRENT document and save; a draft whose slot was also
    // moved in that window must report the conflict instead of silently
    // overwriting the concurrent edit.

    #[tokio::test]
    async fn conditional_put_rebases_after_interleaved_external_write() {
        let original = config();
        let stale_revision = revision_of(&original);
        let mut snapshot_doc = original.clone();
        snapshot_doc["Providers"][0]["api_key"] = json!("snapshot-time");
        // What the gateway holds by the time our write lands: ANOTHER external
        // edit after our snapshot fetch.
        let mut live = original.clone();
        live["Providers"][0]["api_key"] = json!("interleaved");
        let mut expected = live.clone();
        expected["Router"]["families"]["opus"]["think"] = json!("alpha,one");
        let mock = config_mock(
            vec![
                response(snapshot_doc.clone()),          // GET /api/config (snapshot fetch)
                (409, json!({"success": false}).to_string()), // PUT rejected: doc moved
                response(live.clone()),                  // GET /api/config (retry fetch)
                response(json!({ "success": true })),    // PUT accepted
                response(expected.clone()),              // readback
            ],
            &original,
        );
        let service = ControlService::new(Some(mock.client()));
        let snapshot = service
            .routing_save(RoutingChange {
                base: Some(RouteBase {
                    target: Some("alpha,two".into()),
                    fallback: None,
                }),
                revision: stale_revision,
                scope: "opus".into(),
                field: "think".into(),
                target: Some("alpha,one".into()),
                fallback: None,
            })
            .await
            .expect("rebasable draft must survive the interleaved write");
        assert_eq!(snapshot.revision, revision_of(&expected));
        let requests = mock.finish().await;
        assert_eq!(requests.len(), 5);
        let envelope: Value =
            serde_json::from_str(requests[3].split_once("\r\n\r\n").unwrap().1).unwrap();
        let posted = envelope["config"].clone();
        // The retried write carries the INTERLEAVED external edit, not the
        // stale snapshot one.
        assert_eq!(
            posted.pointer("/Providers/0/api_key"),
            Some(&json!("interleaved"))
        );
    }

    #[tokio::test]
    async fn conditional_put_conflict_with_same_slot_move_reports_conflict() {
        let original = config();
        let stale_revision = revision_of(&original);
        let mut snapshot_doc = original.clone();
        snapshot_doc["Providers"][0]["api_key"] = json!("snapshot-time");
        // The interleaved edit moved the SAME slot the draft writes.
        let mut live = original.clone();
        live["Router"]["families"]["opus"]["think"] = json!("beta,three");
        let mock = config_mock(
            vec![
                response(snapshot_doc.clone()),
                (409, json!({"success": false}).to_string()),
                response(live.clone()),
            ],
            &original,
        );
        let service = ControlService::new(Some(mock.client()));
        let error = service
            .routing_save(RoutingChange {
                base: Some(RouteBase {
                    target: Some("alpha,two".into()),
                    fallback: None,
                }),
                revision: stale_revision,
                scope: "opus".into(),
                field: "think".into(),
                target: Some("alpha,one".into()),
                fallback: None,
            })
            .await
            .unwrap_err();
        assert!(error.contains("opus/think"), "{error}");
        assert_eq!(mock.finish().await.len(), 3);
    }

    // ==================== revision == live must STILL consult the base ====================
    // MAJOR-1 (run 24575e7f): the old `revision == live_revision { continue; }`
    // fast path skipped the base check. A dirty draft shows its DRAFT value, so
    // revision equality never proves the user saw the live slot value. After a
    // refresh onto an externally moved document the save's revision equals live
    // and the frozen base is the only record of what the user saw. These drive
    // the REAL controller (not a hand-computed mirror) so restoring the fast
    // path fails them.

    #[tokio::test]
    async fn revision_equal_to_live_still_conflicts_when_base_slot_moved() {
        let mut live = config();
        live["Router"]["families"]["opus"]["think"] = json!("beta,three");
        let live_revision = revision_of(&live);
        let mock = config_mock(vec![response(live.clone())], &live);
        let service = ControlService::new(Some(mock.client()));
        let error = service
            .routing_save(RoutingChange {
                base: Some(RouteBase {
                    target: Some("alpha,two".into()),
                    fallback: None,
                }),
                revision: live_revision,
                scope: "opus".into(),
                field: "think".into(),
                target: Some("alpha,one".into()),
                fallback: None,
            })
            .await
            .unwrap_err();
        assert!(error.starts_with(ERR_STALE), "{error}");
        assert!(error.contains("opus/think"), "{error}");
        // Rejected before any write: only the snapshot GET happened.
        assert_eq!(mock.finish().await.len(), 1);
    }

    #[tokio::test]
    async fn revision_equal_to_live_with_intact_base_saves_normally() {
        let live = config();
        let live_revision = revision_of(&live);
        let mut expected = live.clone();
        expected["Router"]["families"]["opus"]["think"] = json!("alpha,one");
        let mock = config_mock(
            vec![
                response(live.clone()),
                response(json!({ "success": true })),
                response(expected.clone()),
            ],
            &live,
        );
        let service = ControlService::new(Some(mock.client()));
        let snapshot = service
            .routing_save(RoutingChange {
                base: Some(RouteBase {
                    target: Some("alpha,two".into()),
                    fallback: None,
                }),
                revision: live_revision,
                scope: "opus".into(),
                field: "think".into(),
                target: Some("alpha,one".into()),
                fallback: None,
            })
            .await
            .expect("intact base at equal revision must save, not over-reject");
        assert_eq!(snapshot.revision, revision_of(&expected));
        assert_eq!(mock.finish().await.len(), 3);
    }

    #[tokio::test]
    async fn revision_equal_to_live_creates_a_new_alias_with_null_base() {
        // A brand-new models alias has no live slot; its null base target must
        // match the absent slot (mirrors the preview fake fix, MAJOR-A).
        let live = config();
        let live_revision = revision_of(&live);
        let mut expected = live.clone();
        expected["Router"]["models"]["brand-new"] = json!("alpha,one");
        let mock = config_mock(
            vec![
                response(live.clone()),
                response(json!({ "success": true })),
                response(expected.clone()),
            ],
            &live,
        );
        let service = ControlService::new(Some(mock.client()));
        let snapshot = service
            .routing_save(RoutingChange {
                base: Some(RouteBase {
                    target: None,
                    fallback: None,
                }),
                revision: live_revision,
                scope: "models".into(),
                field: "brand-new".into(),
                target: Some("alpha,one".into()),
                fallback: None,
            })
            .await
            .expect("new alias creation must not be rejected as stale");
        assert_eq!(
            route(&snapshot, "models", "brand-new").target.as_deref(),
            Some("alpha,one")
        );
        assert_eq!(mock.finish().await.len(), 3);
    }

    // ==================== ERR_REVISION_MISSING (older gateways) ====================
    // Mirrors general.rs missing_or_invalid_gateway_revision_blocks_writes: a
    // gateway without a valid 64-hex config-revision header cannot support the
    // conditional write, so routing saves hard-fail instead of silently
    // degrading to the overwrite-prone unconditional POST.

    #[tokio::test]
    async fn missing_or_invalid_gateway_revision_blocks_routing_writes() {
        let original = config();
        let change = RoutingChange {
            base: Some(RouteBase {
                target: Some("alpha,two".into()),
                fallback: None,
            }),
            revision: revision_of(&original),
            scope: "opus".into(),
            field: "think".into(),
            target: Some("alpha,one".into()),
            fallback: None,
        };
        for revision in [None, Some("malformed")] {
            let mock = crate::api::mock::Mock::with_config_revision(
                vec![response(original.clone())],
                revision,
            );
            let service = ControlService::new(Some(mock.client()));
            let error = service.routing_save(change.clone()).await.unwrap_err();
            assert!(error.contains("revision"), "{error}");
            assert_eq!(mock.finish().await.len(), 1);

            let mock = crate::api::mock::Mock::with_config_revision(
                vec![response(original.clone())],
                revision,
            );
            let service = ControlService::new(Some(mock.client()));
            let error = service
                .routing_flags(revision_of(&original), false, false, None)
                .await
                .unwrap_err();
            assert!(error.contains("revision"), "{error}");
            assert_eq!(mock.finish().await.len(), 1);
        }
    }

    #[tokio::test]
    async fn save_without_base_keeps_whole_document_rejection() {
        let original = config();
        let stale_revision = revision_of(&original);
        let mut live = original.clone();
        live["Providers"][0]["api_key"] = json!("whatever");
        let mock = Mock::new(vec![response(live)]);
        let service = ControlService::new(Some(mock.client()));
        let error = service
            .routing_save(RoutingChange {
                base: None,
                revision: stale_revision.clone(),
                scope: "global".into(),
                field: "webSearch".into(),
                target: Some("alpha,one".into()),
                fallback: None,
            })
            .await
            .unwrap_err();
        // Older clients keep the rejection, now naming the unverifiable key.
        assert!(error.starts_with(ERR_STALE), "{error}");
        assert!(error.contains("global/webSearch"), "{error}");
        assert_eq!(mock.finish().await.len(), 1);
    }

    #[tokio::test]
    async fn flags_rebase_on_unrelated_change_and_conflict_on_moved_flag() {
        let original = config();
        let stale_revision = revision_of(&original);
        let mut live = original.clone();
        live["Providers"][0]["api_key"] = json!("rotated");
        let mut expected = live.clone();
        expected["Router"]["enableFamilyRouting"] = json!(false);
        expected["Router"]["enableFallback"] = json!(false);
        let mock = config_mock(
            vec![
                response(live.clone()),
                response(json!({ "success": true })),
                response(expected.clone()),
            ],
            &live,
        );
        let service = ControlService::new(Some(mock.client()));
        let snapshot = service
            .routing_flags(
                stale_revision.clone(),
                false,
                false,
                Some(FlagsBase {
                    family_routing: true,
                    fallback_enabled: false,
                }),
            )
            .await
            .expect("flags rebase onto unrelated external change");
        assert_eq!(snapshot.revision, revision_of(&expected));
        let requests = mock.finish().await;
        assert_eq!(requests.len(), 3);

        // A flag the panel did not see move is a real conflict.
        let mut moved = original.clone();
        moved["Router"]["enableFallback"] = json!(false);
        let mock = config_mock(vec![response(moved.clone())], &moved);
        let service = ControlService::new(Some(mock.client()));
        let error = service
            .routing_flags(
                stale_revision.clone(),
                false,
                false,
                Some(FlagsBase {
                    family_routing: true,
                    fallback_enabled: true,
                }),
            )
            .await
            .unwrap_err();
        assert!(error.starts_with(ERR_STALE), "{error}");
        assert!(error.contains("flags"), "{error}");
        assert_eq!(mock.finish().await.len(), 1);
    }

    #[tokio::test]
    async fn group_save_rejects_invalid_or_stale_batch_without_posting() {
        let original = config();
        let revision = revision_of(&original);
        let valid = group_change(&revision, "opus", "default", "alpha,two");
        for (other, expected_part) in [
            (
                group_change(&revision, "sonnet", "think", "alpha,missing"),
                "does not list model",
            ),
            (
                group_change("stale", "sonnet", "think", "alpha,one"),
                ERR_STALE,
            ),
        ] {
            let mock = Mock::new(vec![response(original.clone())]);
            let service = ControlService::new(Some(mock.client()));
            let error = service
                .routing_save_groups(vec![valid.clone(), other])
                .await
                .unwrap_err();
            assert!(
                error.contains(expected_part),
                "expected {expected_part} in {error}"
            );
            assert_eq!(mock.finish().await.len(), 1);
        }
        for other in [
            valid.clone(),
            group_change(&revision, "opus", "background", "alpha,two"),
            group_change(&revision, "global", "default", "alpha,two"),
        ] {
            let mock = Mock::new(vec![]);
            let service = ControlService::new(Some(mock.client()));
            assert!(service
                .routing_save_groups(vec![valid.clone(), other])
                .await
                .is_err());
            assert!(mock.finish().await.is_empty());
        }
    }

    #[tokio::test]
    async fn save_updates_fallback_lists_and_is_reflected_in_snapshot() {
        let original = config();
        let mut expected = original.clone();
        expected["Router"]["families"]["opus"]["fallback"]["webSearch"] = json!(["alpha,one"]);
        let mock = config_mock(
            vec![
                response(original.clone()),
                response(json!({ "success": true })),
                response(expected.clone()),
            ],
            &original,
        );
        let service = ControlService::new(Some(mock.client()));
        let snapshot = service
            .routing_save(RoutingChange {
            base: None,
                revision: revision_of(&original),
                scope: "opus".into(),
                field: "webSearch".into(),
                target: None,
                fallback: Some(vec!["alpha,one".into()]),
            })
            .await
            .unwrap();
        assert_eq!(
            route(&snapshot, "opus", "webSearch").fallback,
            ["alpha,one"]
        );
        assert_eq!(snapshot.revision, revision_of(&expected));
        assert_eq!(mock.finish().await.len(), 3);
    }

    #[tokio::test]
    async fn save_disabled_target_and_reordered_fallback_survive_reenable() {
        let original = config();
        let mut expected = original.clone();
        expected["Router"]["default"] = json!("beta,three");
        expected["fallback"]["default"] = json!(["beta,three", "alpha,two"]);
        let mock = config_mock(
            vec![
                response(original.clone()),
                response(json!({ "success": true })),
                response(expected.clone()),
            ],
            &original,
        );
        let service = ControlService::new(Some(mock.client()));
        let mut change = group_change(&revision_of(&original), "global", "default", "beta,three");
        change.fallback = Some(vec!["beta,three".into(), "alpha,two".into()]);
        let saved = service.routing_save(change).await.unwrap();
        let requests = mock.finish().await;
        let envelope: Value =
            serde_json::from_str(requests[1].split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(envelope["config"], expected);
        assert!(!saved.providers[1].enabled);
        expected["Providers"][1]["enabled"] = json!(true);
        let restored = routing_snapshot_from(&expected);
        assert!(restored.providers[1].enabled);
        assert_eq!(restored.routes, saved.routes);
    }

    #[tokio::test]
    async fn save_rejects_stale_unavailable_and_malformed_without_posting() {
        // Stale revision: config fetched, nothing posted.
        let mock = Mock::new(vec![response(config())]);
        let service = ControlService::new(Some(mock.client()));
        let error = service
            .routing_save(RoutingChange {
            base: None,
                revision: "rev-deadbeefdeadbeef".into(),
                scope: "global".into(),
                field: "webSearch".into(),
                target: Some("alpha,one".into()),
                fallback: None,
            })
            .await
            .unwrap_err();
        assert!(error.contains("stale"));
        assert_eq!(mock.finish().await.len(), 1);

        // Unavailable target and fallback entries: validated after the fresh
        // fetch, still no post, even when the provider is disabled.
        for (target, fallback, expected_reason) in [
            (Some("alpha,ghost".into()), None, "does not list model"),
            (None, Some(vec!["beta,ghost".into()]), "does not list model"),
            (Some("unknown,three".into()), None, "is not configured"),
        ] {
            let mock = Mock::new(vec![response(config())]);
            let service = ControlService::new(Some(mock.client()));
            let error = service
                .routing_save(RoutingChange {
            base: None,
                    revision: revision_of(&config()),
                    scope: "global".into(),
                    field: "webSearch".into(),
                    target,
                    fallback,
                })
                .await
                .unwrap_err();
            assert!(error.starts_with("Routing choice \""), "{error}");
            assert!(error.contains("is no longer available"), "{error}");
            assert!(error.contains(expected_reason), "{error}");
            assert_eq!(mock.finish().await.len(), 1);
        }

        // Unknown scope/field/alias and alias fallback lists are rejected
        // before any request at all.
        for (scope, field, target, fallback) in [
            ("plugins", "default", None, None),
            ("global", "notAScenario", None, None),
            ("models", "bad,alias", Some("alpha,one".to_string()), None),
            (
                "models",
                "ok",
                Some("alpha,one".to_string()),
                Some(vec!["alpha,two".to_string()]),
            ),
        ] {
            let mock = Mock::new(vec![]);
            let service = ControlService::new(Some(mock.client()));
            assert!(service
                .routing_save(RoutingChange {
            base: None,
                    revision: "rev-1".into(),
                    scope: scope.into(),
                    field: field.into(),
                    target,
                    fallback,
                })
                .await
                .is_err());
            assert!(mock.finish().await.is_empty());
        }
    }

    #[tokio::test]
    async fn save_clears_targets_aliases_and_family_fallback() {
        let original = config();
        let mut after_post = original.clone();
        // Clearing an already-absent choice (webSearch) is allowed; the null
        // target removes the family scenario; an empty fallback clears the
        // family fallback map. Unrelated entries (models alias) stay intact.
        after_post["Router"]["families"]["opus"]
            .as_object_mut()
            .unwrap()
            .remove("think");
        after_post["Router"]["families"]["opus"]
            .as_object_mut()
            .unwrap()
            .remove("fallback");
        let mock = config_mock(
            vec![
                response(original.clone()),
                response(json!({ "success": true })),
                response(after_post.clone()),
            ],
            &original,
        );
        let service = ControlService::new(Some(mock.client()));
        let snapshot = service
            .routing_save(RoutingChange {
            base: None,
                revision: revision_of(&original),
                scope: "opus".into(),
                field: "think".into(),
                target: None,
                fallback: Some(Vec::new()),
            })
            .await
            .unwrap();
        assert_eq!(route(&snapshot, "opus", "think").target, None);
        assert_eq!(
            route(&snapshot, "opus", "think").fallback,
            Vec::<String>::new()
        );
        // Unrelated scopes (the models alias) survive untouched.
        assert_eq!(
            route(&snapshot, "models", "fast").target.as_deref(),
            Some("alpha,two")
        );
        assert_eq!(snapshot.revision, revision_of(&after_post));
        let requests = mock.finish().await;
        assert_eq!(requests.len(), 3);
        let posted: Value =
            serde_json::from_str(requests[1].split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(posted.pointer("/Router/families/opus/think"), None);
        assert_eq!(posted.pointer("/Router/families/opus/fallback"), None);
    }

    #[tokio::test]
    async fn flags_toggle_engine_switches_without_removing_fallback_map() {
        let original = config();
        let mut expected = original.clone();
        expected["Router"]["enableFamilyRouting"] = json!(false);
        expected["Router"]["enableFallback"] = json!(false);
        let mock = config_mock(
            vec![
                response(original.clone()),
                response(json!({ "success": true })),
                response(expected.clone()),
            ],
            &original,
        );
        let service = ControlService::new(Some(mock.client()));
        let snapshot = service
            .routing_flags(revision_of(&original), false, false, None)
            .await
            .unwrap();
        assert!(!snapshot.family_routing);
        assert!(!snapshot.fallback_enabled);
        let requests = mock.finish().await;
        assert_eq!(requests.len(), 3);
        let envelope: Value =
            serde_json::from_str(requests[1].split_once("\r\n\r\n").unwrap().1).unwrap();
        let posted = envelope["config"].clone();
        assert_eq!(posted.get("fallback"), original.get("fallback"));
        assert_eq!(
            posted.pointer("/Router/families"),
            original.pointer("/Router/families")
        );
        assert_eq!(
            posted.pointer("/Router/enableFallback"),
            Some(&json!(false))
        );
        assert_eq!(
            posted.pointer("/Router/enableFamilyRouting"),
            Some(&json!(false))
        );

        // Stale revision: config fetched, nothing posted.
        let mock = Mock::new(vec![response(original.clone())]);
        let service = ControlService::new(Some(mock.client()));
        assert!(service
            .routing_flags("rev-0000000000000000".into(), true, true, None)
            .await
            .is_err());
        assert_eq!(mock.finish().await.len(), 1);
    }

    #[test]
    fn usage_whitelisted_counters_and_sorted_buckets_only() {
        let summary = json!({
            "totalRequests": 12, "successCount": 10, "errorCount": 2,
            "totalInputTokens": 100.0, "totalEffectiveInputTokens": 170, "totalOutputTokens": 200,
            "totalCacheReadInputTokens": 30, "totalCacheCreationInputTokens": 40,
            "estimatedCount": 3, "avgTtft": 999, "avgTokensPerSecond": 42,
            "byProvider": {
                "beta": {"count": 2, "inputTokens": 5, "outputTokens": 6},
                "alpha": {"count": 10, "inputTokens": 7, "outputTokens": 8, "cacheReadInputTokens": 1},
                "$SECRET": {"count": 1}
            },
            "byDay": {"2026-11-17": {"count": 9}, "2026-11-16": {"count": 3}},
            "byModel": {"model-a": {"count": 4, "inputTokens": 12, "effectiveInputTokens": 12, "outputTokens": 3, "cacheReadInputTokens": 9, "cacheCreationInputTokens": 2, "secret": "sekret"}},
            "byClient": {"unknown": {"count": 4, "private": "client-secret"}}
        });
        let snapshot = usage_snapshot_from(&summary, "7d").unwrap();
        assert_eq!(snapshot.period, "7d");
        assert_eq!(snapshot.total_requests, 12);
        assert_eq!(snapshot.error_count, 2);
        assert_eq!(snapshot.input_tokens, 100);
        assert_eq!(snapshot.effective_input_tokens, Some(170));
        assert_eq!(snapshot.by_model[0].effective_input_tokens, Some(12));
        assert_eq!(snapshot.by_provider[0].effective_input_tokens, None);
        assert_eq!(snapshot.cache_read_tokens, 30);
        assert_eq!(snapshot.cache_write_tokens, 40);
        assert_eq!(snapshot.estimated_count, 3);
        // Optional aggregates are surfaced from the same summary payload.
        assert_eq!(snapshot.avg_ttft_ms, Some(999));
        assert_eq!(snapshot.avg_tokens_per_second, Some(42.0));
        assert_eq!(snapshot.by_provider[0].name, "alpha");
        assert_eq!(snapshot.by_provider[0].requests, 10);
        assert_eq!(snapshot.by_day.first().unwrap().name, "2026-11-16");
        let rendered = serialized(&snapshot);
        assert!(rendered.contains("\"avgTtftMs\":999"));
        assert!(rendered.contains("\"avgTokensPerSecond\":42.0"));
        assert_eq!(snapshot.by_model[0].name, "model-a");
        assert_eq!(snapshot.by_model[0].cache_read_tokens, 9);
        assert_eq!(snapshot.by_model[0].cache_write_tokens, 2);
        assert!(!rendered.contains("byScenario"));
        assert!(!rendered.contains("byFamily"));
        assert!(!rendered.contains("byClient"));
        assert_eq!(
            serde_json::to_value(&snapshot.filter_options).unwrap(),
            json!({
                "clients": ["unknown"], "providers": ["$SECRET", "alpha", "beta"], "models": ["model-a"],
                "originalModels": []
            })
        );
        assert!(!rendered.contains("client-secret"));
        assert!(!rendered.contains("sekret"));
        assert!(snapshot.updated_at.contains('T'));

        // Bucket counts are capped for the compact panel.
        let mut overflowing = json!({ "byProvider": {}, "byDay": {}, "byModel": {} });
        let providers = overflowing["byProvider"].as_object_mut().unwrap();
        for index in 0..(MAX_PROVIDER_BUCKETS + 10) {
            providers.insert(format!("p{index:03}"), json!({ "count": index }));
        }
        let days = overflowing["byDay"].as_object_mut().unwrap();
        for index in 0..(MAX_DAY_BUCKETS + 10) {
            days.insert(format!("2026-01-{index:02}"), json!({ "count": index }));
        }
        for index in 0..(MAX_MODEL_BUCKETS + 10) {
            overflowing["byModel"]
                .as_object_mut()
                .unwrap()
                .insert(format!("m{index:03}"), json!({"count": index}));
        }
        let snapshot = usage_snapshot_from(&overflowing, "30d").unwrap();
        assert_eq!(snapshot.by_model.len(), MAX_MODEL_BUCKETS);
        assert_eq!(
            snapshot.by_model[0].requests,
            (MAX_MODEL_BUCKETS + 9) as u64
        );
        assert_eq!(snapshot.by_provider.len(), MAX_PROVIDER_BUCKETS);
        assert_eq!(
            snapshot.filter_options.providers.len(),
            MAX_PROVIDER_BUCKETS + 10
        );
        assert_eq!(snapshot.filter_options.models.len(), MAX_MODEL_BUCKETS + 10);
        assert_eq!(snapshot.by_day.len(), MAX_DAY_BUCKETS);
    }

    #[test]
    fn bucket_covered_only_for_partial_fail_closed_buckets() {
        let summary = json!({
            "totalRequests": 10, "successCount": 10, "errorCount": 0,
            "totalInputTokens": 18, "totalOutputTokens": 8,
            "totalCacheReadInputTokens": 3, "totalCacheCreationInputTokens": 1,
            "totalEffectiveInputTokens": null,
            "coveredRequests": 4, "coveredInputTokens": 8, "coveredOutputTokens": 4,
            "coveredCacheReadTokens": 2, "coveredEstimatedCount": 0, "estimatedCount": 0,
            "byProvider": {
                "partial": {
                    "count": 6, "successCount": 6,
                    "coveredRequests": 4, "coveredInputTokens": 8, "coveredOutputTokens": 4,
                    "coveredCacheReadTokens": 2, "coveredCacheCreationTokens": 1,
                    "effectiveInputTokens": null, "historicalInputTokens": null,
                    "inputTokens": 9, "outputTokens": 5, "cacheReadInputTokens": 3, "cacheCreationInputTokens": 1
                },
                "complete": {
                    "count": 2, "successCount": 2,
                    "coveredRequests": 2, "coveredInputTokens": 4, "coveredOutputTokens": 2,
                    "coveredCacheReadTokens": 1, "coveredCacheCreationTokens": 0,
                    "effectiveInputTokens": 4, "historicalInputTokens": 4,
                    "inputTokens": 3, "outputTokens": 2, "cacheReadInputTokens": 1, "cacheCreationInputTokens": 0
                },
                "allUnknown": {
                    "count": 1, "successCount": 1,
                    "coveredRequests": 0, "coveredInputTokens": 0, "coveredOutputTokens": 0,
                    "coveredCacheReadTokens": 0, "coveredCacheCreationTokens": 0,
                    "effectiveInputTokens": null, "historicalInputTokens": null,
                    "inputTokens": 5, "outputTokens": 1, "cacheReadInputTokens": 0, "cacheCreationInputTokens": 0
                },
                "legacyNoFields": {
                    "count": 1, "effectiveInputTokens": null, "inputTokens": 5, "outputTokens": 1,
                    "cacheReadInputTokens": 0, "cacheCreationInputTokens": 0
                },
                "missingWrite": {
                    "count": 2, "successCount": 2, "coveredRequests": 1,
                    "coveredInputTokens": 8, "coveredOutputTokens": 4, "coveredCacheReadTokens": 2,
                    "effectiveInputTokens": null, "historicalInputTokens": null,
                    "inputTokens": 9, "outputTokens": 5, "cacheReadInputTokens": 3, "cacheCreationInputTokens": 1
                },
                "readExceedsInput": {
                    "count": 2, "successCount": 2, "coveredRequests": 1,
                    "coveredInputTokens": 2, "coveredOutputTokens": 4, "coveredCacheReadTokens": 9,
                    "coveredCacheCreationTokens": 0,
                    "effectiveInputTokens": null, "historicalInputTokens": null,
                    "inputTokens": 9, "outputTokens": 5, "cacheReadInputTokens": 3, "cacheCreationInputTokens": 1
                },
                "fractional": {
                    "count": 2, "successCount": 2, "coveredRequests": 1.5,
                    "coveredInputTokens": 8, "coveredOutputTokens": 4, "coveredCacheReadTokens": 2,
                    "coveredCacheCreationTokens": 1,
                    "effectiveInputTokens": null, "historicalInputTokens": null,
                    "inputTokens": 9, "outputTokens": 5, "cacheReadInputTokens": 3, "cacheCreationInputTokens": 1
                }
            },
            "byModel": {}, "byDay": {}, "byScenario": {}, "byFamily": {}, "byClient": {}
        });
        let snapshot = usage_snapshot_from(&summary, "7d").unwrap();
        let get = |name: &str| snapshot.by_provider.iter().find(|b| b.name == name).unwrap().clone();
        let partial = get("partial");
        assert_eq!(partial.success_count, 6);
        let covered = partial.covered.expect("partial bucket must carry coverage");
        assert_eq!(
            (covered.requests, covered.input_tokens, covered.output_tokens, covered.cache_read_tokens, covered.cache_write_tokens),
            (4, 8, 4, 2, 1)
        );
        // Fully-covered, all-unknown, legacy (no covered fields) and malformed
        // subsets stay bare: no truncated counters, no missing field, no
        // negative cache-miss input.
        assert!(get("complete").covered.is_none());
        assert!(get("allUnknown").covered.is_none());
        assert!(get("legacyNoFields").covered.is_none());
        assert!(get("missingWrite").covered.is_none());
        assert!(get("readExceedsInput").covered.is_none());
        assert!(get("fractional").covered.is_none());
        assert_eq!(get("legacyNoFields").success_count, 0);
    }

    #[test]
    fn usage_malformed_summary_is_a_safe_error() {
        assert_eq!(
            usage_snapshot_from(&json!([]), "today").unwrap_err(),
            ERR_USAGE
        );
        let snapshot =
            usage_snapshot_from(&json!({"totalRequests": "leak", "errorCount": -5}), "today")
                .unwrap();
        assert_eq!(snapshot.total_requests, 0);
        assert_eq!(snapshot.error_count, 0);
        assert_eq!(snapshot.avg_ttft_ms, None);
        assert_eq!(snapshot.avg_tokens_per_second, None);
    }

    #[test]
    fn usage_projection_distinguishes_missing_and_null_inclusive_input() {
        let mut summary = json!({"totalInputTokens":100,"byModel":{"old":{"inputTokens":100},"unknown":{"inputTokens":100,"effectiveInputTokens":null}}});
        let legacy = usage_snapshot_from(&summary, "7d").unwrap();
        assert_eq!(legacy.effective_input_tokens, Some(100));
        assert_eq!(legacy.by_model[0].effective_input_tokens, Some(100));
        assert_eq!(legacy.by_model[1].effective_input_tokens, None);
        summary["totalEffectiveInputTokens"] = Value::Null;
        assert_eq!(
            usage_snapshot_from(&summary, "7d")
                .unwrap()
                .effective_input_tokens,
            None
        );
        for (name, expected) in [("old", Some(100)), ("unknown", None)] {
            assert_eq!(
                usage_record_view(&summary["byModel"][name])
                    .unwrap()
                    .effective_input_tokens,
                expected
            );
        }
    }

    #[test]
    fn partial_usage_requires_matched_counters_and_incomplete_coverage() {
        let mut summary = json!({"totalEffectiveInputTokens":null,"successCount":2,"estimatedCount":1,"coveredRequests":1,
            "coveredInputTokens":100,"coveredOutputTokens":10,"coveredCacheReadTokens":90,"coveredEstimatedCount":0});
        let covered = usage_snapshot_from(&summary, "7d")
            .unwrap()
            .covered
            .unwrap();
        assert_eq!(
            (
                covered.requests,
                covered.input_tokens,
                covered.output_tokens,
                covered.cache_read_tokens
            ),
            (1, 100, 10, 90)
        );
        // Legacy gateways omit covered cache writes: keep the subset usable
        // and let the UI render the write column as unknown.
        assert_eq!(covered.cache_write_tokens, None);
        assert!(!serialized(&covered).contains("cacheWriteTokens"));
        summary["coveredCacheCreationTokens"] = json!(8);
        let covered = usage_snapshot_from(&summary, "7d")
            .unwrap()
            .covered
            .unwrap();
        assert_eq!(covered.cache_write_tokens, Some(8));
        assert!(!covered.estimated);
        summary["coveredOutputTokens"] = Value::Null;
        assert!(usage_snapshot_from(&summary, "7d")
            .unwrap()
            .covered
            .is_none());
    }

    #[test]
    fn usage_snapshot_optional_metrics_follow_summary_availability() {
        // Absent, null, non-numeric, and negative metrics are all None.
        let snapshot = usage_snapshot_from(
            &json!({"avgTtft": null, "avgTokensPerSecond": "leak"}),
            "today",
        )
        .unwrap();
        assert_eq!(snapshot.avg_ttft_ms, None);
        assert_eq!(snapshot.avg_tokens_per_second, None);
        let snapshot =
            usage_snapshot_from(&json!({"avgTtft": -5, "avgTokensPerSecond": 12.5}), "today")
                .unwrap();
        assert_eq!(snapshot.avg_ttft_ms, None);
        assert_eq!(snapshot.avg_tokens_per_second, Some(12.5));
    }

    #[tokio::test]
    async fn usage_unknown_period_and_transport_failures_are_safe() {
        let mock = Mock::new(vec![]);
        let service = ControlService::new(Some(mock.client()));
        assert_eq!(
            service
                .usage_snapshot("90d", &UsageFilters::default())
                .await
                .unwrap_err(),
            ERR_PERIOD
        );
        assert!(mock.finish().await.is_empty());

        let mock = Mock::new(vec![(500, "LEAK_SECRET".into())]);
        let service = ControlService::new(Some(mock.client()));
        let error = service
            .usage_snapshot("today", &UsageFilters::default())
            .await
            .unwrap_err();
        assert!(!error.contains("LEAK_SECRET"));
        assert_eq!(mock.finish().await.len(), 1);
    }

    #[tokio::test]
    async fn usage_records_project_whitelist_and_echo_clamped_pager() {
        let payload = json!({
            "records": [
                {
                    "id": "row-1", "timestamp": "2026-11-17T09:30:00.000Z",
                    "sessionId": "sess-LEAK", "stream": true,
                    "provider": "alpha", "originalModel": "claude-opus-4,group:main",
                    "model": "claude-opus-4", "upstreamModel": "claude-opus-4-5",
                    "modelFamily": "opus", "scenarioType": "think",
                    "clientType": "claude-code", "usageEstimated": true,
                    "inputTokens": 100, "effectiveInputTokens": 170, "outputTokens": 200.7,
                    "cacheReadInputTokens": 30, "cacheCreationInputTokens": 40,
                    "ttft": 820, "tokensPerSecond": 55.5, "durationMs": 3600,
                    "status": "success", "responseBody": "LEAK_SECRET_BODY"
                },
                {
                    "timestamp": "2026-11-17T10:00:00.000Z", "provider": "beta",
                    "model": "model-b", "scenarioType": "default",
                    "inputTokens": "leak", "outputTokens": -5,
                    "ttft": null, "tokensPerSecond": null, "durationMs": 10,
                    "status": "error", "errorMessage": "upstream exploded"
                },
                "not-an-object",
                {"APIKEY": "$SECRET"}
            ],
            "summary": {"totalRequests": "unused"},
            "total": 41, "page": 3, "pageSize": 10
        });
        let mock = Mock::new(vec![response(payload)]);
        let service = ControlService::new(Some(mock.client()));
        let page = service
            .usage_records("7d", None, None, &UsageFilters::default())
            .await
            .unwrap();

        // The pager echoes the clamped request values, not the gateway's.
        assert_eq!(page.period, "7d");
        assert_eq!(page.page, 1);
        assert_eq!(page.page_size, 20);
        assert_eq!(page.total, 41);

        let full = &page.records[0];
        assert_eq!(full.timestamp, "2026-11-17T09:30:00.000Z");
        assert_eq!(full.provider, "alpha");
        assert_eq!(full.model, "claude-opus-4");
        assert_eq!(
            full.original_model.as_deref(),
            Some("claude-opus-4,group:main")
        );
        assert_eq!(full.upstream_model.as_deref(), Some("claude-opus-4-5"));
        assert_eq!(full.client_type.as_deref(), Some("claude-code"));
        assert_eq!(full.scenario_type, "think");
        assert_eq!(full.model_family.as_deref(), Some("opus"));
        assert_eq!(full.input_tokens, 100);
        assert_eq!(full.effective_input_tokens, Some(170));
        assert_eq!(full.output_tokens, 200);
        assert_eq!(full.cache_read_tokens, 30);
        assert_eq!(full.cache_write_tokens, 40);
        assert_eq!(full.ttft_ms, Some(820));
        assert_eq!(full.tokens_per_second, Some(55.5));
        assert_eq!(full.duration_ms, 3600);
        assert_eq!(full.status, "success");
        assert!(full.usage_estimated);
        assert_eq!(full.error_message, None);

        // Null, missing, and non-numeric fields default to None/0.
        let errored = &page.records[1];
        assert_eq!(errored.input_tokens, 0);
        assert_eq!(errored.effective_input_tokens, None);
        assert_eq!(errored.output_tokens, 0);
        assert_eq!(errored.ttft_ms, None);
        assert_eq!(errored.tokens_per_second, None);
        assert_eq!(errored.status, "error");
        assert_eq!(errored.error_message.as_deref(), Some("upstream exploded"));
        assert!(!errored.usage_estimated);

        // Non-object entries are skipped, object entries survive without any
        // unknown-key leakage.
        assert_eq!(page.records.len(), 3);
        let rendered = serialized(&page);
        for secret in [
            "LEAK_SECRET_BODY",
            "sess-LEAK",
            "\"sessionId\"",
            "\"stream\"",
            "row-1",
            "responseBody",
            "summary",
            "APIKEY",
            "$SECRET",
            "\"leak\"",
        ] {
            assert!(!rendered.contains(secret), "leaked {secret}");
        }

        let requests = mock.finish().await;
        assert_eq!(requests.len(), 1);
        assert!(requests[0].starts_with("GET /api/usage?startDate="));
        assert!(requests[0].contains("&page=1&pageSize=20"));
    }

    #[tokio::test]
    async fn all_time_omits_date_filters_and_keeps_older_days_and_pagination() {
        let days: serde_json::Map<String, Value> = (0..90)
            .map(|i| {
                (
                    (OffsetDateTime::UNIX_EPOCH.date() + time::Duration::days(i)).to_string(),
                    json!({"count":1}),
                )
            })
            .collect();
        let mock = Mock::new(vec![
            response(json!({"byDay":days})),
            response(json!({"records":[],"total":90})),
        ]);
        let service = ControlService::new(Some(mock.client()));
        assert_eq!(
            service
                .usage_snapshot("all", &UsageFilters::default())
                .await
                .unwrap()
                .by_day
                .len(),
            90
        );
        service
            .usage_records("all", Some(2), Some(20), &UsageFilters::default())
            .await
            .unwrap();
        let requests = mock.finish().await;
        assert!(requests[0].starts_with("GET /api/usage/summary HTTP/"));
        assert!(requests[1].starts_with("GET /api/usage?summary=0&page=2&pageSize=20 HTTP/"));
    }

    #[tokio::test]
    async fn usage_filters_reach_snapshot_trend_and_records_as_encoded_query_values() {
        let filters: UsageFilters = serde_json::from_value(json!({
            "clientType": "unknown", "provider": "A &B/1", "model": "模+#?%"
        }))
        .unwrap();
        let summary = json!({
            "totalRequests": 4, "totalEffectiveInputTokens": null, "totalHistoricalInputTokens": 20,
            "byModel": {"m": {"effectiveInputTokens":null, "historicalInputTokens":20}},
            "byProvider": {"p": {"effectiveInputTokens":null, "historicalInputTokens":2, "cacheReadInputTokens":12}},
            "byDay": {
                "2026-11-10": {"effectiveInputTokens": null, "historicalInputTokens": 11},
                "2026-11-11": {"effectiveInputTokens": 9, "historicalInputTokens": 19},
                "2026-11-12": {"effectiveInputTokens": null, "historicalInputTokens": null}
            }
        });
        let envelope = json!({"summary": summary, "records": [{"responseBody":"secret-record"}], "totalRequests": 999});
        let mock = Mock::new(vec![
            response(envelope.clone()),
            response(envelope),
            response(json!({"records":[], "total":4})),
        ]);
        let service = ControlService::new(Some(mock.client()));
        let snapshot = service.usage_snapshot("all", &filters).await.unwrap();
        assert_eq!(snapshot.total_requests, 4);
        assert_eq!(snapshot.effective_input_tokens, Some(20));
        assert!(snapshot.historical_input_estimate);
        assert_eq!(snapshot.by_model[0].effective_input_tokens, Some(20));
        assert_eq!(snapshot.by_provider[0].effective_input_tokens, None);
        assert!(!serialized(&snapshot).contains("secret-record"));
        let trend = service.usage_trend_snapshot("7d", &filters).await.unwrap();
        assert_eq!(
            trend
                .by_day
                .iter()
                .map(|day| day.effective_input_tokens)
                .collect::<Vec<_>>(),
            vec![Some(11), Some(9), None]
        );
        let page = service
            .usage_records("30d", Some(3), Some(900), &filters)
            .await
            .unwrap();
        assert_eq!((page.total, page.page, page.page_size), (4, 3, 50));

        let requests = mock.finish().await;
        let dimensions = "clientType=unknown&provider=A%20%26B%2F1&model=%E6%A8%A1%2B%23%3F%25";
        assert!(requests[0].starts_with(&format!(
            "GET /api/usage?{dimensions}&page=1&pageSize=1 HTTP/"
        )));
        // usage_records additionally carries summary=0 (record paging skips
        // the full-window aggregate); the filtered trend snapshot keeps its
        // summary because it reads response.summary directly.
        for (request, middle) in requests[1..]
            .iter()
            .zip(["page=1&pageSize=1", "summary=0&page=3&pageSize=50"])
        {
            assert!(request.starts_with("GET /api/usage?startDate="));
            assert!(request.contains("&endDate="));
            assert!(request.contains(&format!("&{dimensions}&{middle} HTTP/")));
        }
        assert!(requests[1].contains(&format!("&endDate={}&", encode_query(&trend.updated_at))));
    }

    #[tokio::test]
    async fn empty_usage_filters_use_summary_and_single_dimension_requires_nested_summary() {
        let empty = serde_json::from_value(json!({"model":"", "provider":null})).unwrap();
        let single = serde_json::from_value(json!({"provider":"p"})).unwrap();
        let mock = Mock::new(vec![
            response(json!({"totalRequests":8})),
            response(json!({"totalRequests":9})),
            response(json!({"summary":[]})),
            response(json!({"summary":{
                "successCount":1, "totalInputTokens":4, "totalEffectiveInputTokens":null,
                "totalOutputTokens":2, "totalCacheReadInputTokens":3, "totalCacheCreationInputTokens":0
            }})),
        ]);
        let service = ControlService::new(Some(mock.client()));
        assert_eq!(
            service
                .usage_snapshot("7d", &empty)
                .await
                .unwrap()
                .total_requests,
            8
        );
        for _ in 0..2 {
            assert_eq!(
                service.usage_snapshot("all", &single).await.unwrap_err(),
                ERR_USAGE
            );
        }
        let snapshot = service.usage_snapshot("all", &single).await.unwrap();
        assert_eq!(snapshot.effective_input_tokens, None);
        assert!(!snapshot.historical_input_estimate);
        let requests = mock.finish().await;
        assert!(requests[0].starts_with("GET /api/usage/summary?startDate="));
        for request in &requests[1..] {
            assert!(request.starts_with("GET /api/usage?provider=p&page=1&pageSize=1 HTTP/"));
        }
    }

    #[tokio::test]
    async fn usage_records_clamp_page_and_page_size_bounds() {
        for (page, page_size, expected) in [
            (None, None, "&page=1&pageSize=20"),
            (Some(0), Some(0), "&page=1&pageSize=1"),
            (Some(7), Some(999), "&page=7&pageSize=50"),
        ] {
            let mock = Mock::new(vec![response(json!({"records": [], "total": 0}))]);
            let service = ControlService::new(Some(mock.client()));
            service
                .usage_records("today", page, page_size, &UsageFilters::default())
                .await
                .unwrap();
            let requests = mock.finish().await;
            assert_eq!(requests.len(), 1);
            assert!(requests[0].contains(expected), "missing {expected}");
        }
    }

    #[tokio::test]
    async fn usage_records_truncate_error_messages_on_char_boundaries() {
        let long = "E".repeat(600) + "TAIL_LEAK";
        let multibyte = "中".repeat(600);
        let payload = json!({
            "records": [
                {"status": "error", "errorMessage": long},
                {"status": "error", "errorMessage": multibyte}
            ],
            "total": 2
        });
        let mock = Mock::new(vec![response(payload)]);
        let service = ControlService::new(Some(mock.client()));
        let page = service
            .usage_records("today", None, None, &UsageFilters::default())
            .await
            .unwrap();
        assert_eq!(
            page.records[0].error_message,
            Some("E".repeat(MAX_USAGE_ERROR_MESSAGE_CHARS))
        );
        // Truncation counts characters, not bytes, so no codepoint is split.
        assert_eq!(
            page.records[1].error_message,
            Some("中".repeat(MAX_USAGE_ERROR_MESSAGE_CHARS))
        );
        let rendered = serialized(&page);
        assert!(!rendered.contains("TAIL_LEAK"));
    }

    #[tokio::test]
    async fn usage_records_malformed_and_failures_are_safe() {
        // Unknown period is rejected before any request.
        let mock = Mock::new(vec![]);
        let service = ControlService::new(Some(mock.client()));
        assert_eq!(
            service
                .usage_records("90d", None, None, &UsageFilters::default())
                .await
                .unwrap_err(),
            ERR_PERIOD
        );
        assert!(mock.finish().await.is_empty());

        // Non-object payloads and non-array records are fixed safe errors.
        let mock = Mock::new(vec![
            response(json!([])),
            response(json!({"records": "leak"})),
        ]);
        let service = ControlService::new(Some(mock.client()));
        assert_eq!(
            service
                .usage_records("today", None, None, &UsageFilters::default())
                .await
                .unwrap_err(),
            ERR_USAGE
        );
        assert_eq!(
            service
                .usage_records("today", None, None, &UsageFilters::default())
                .await
                .unwrap_err(),
            ERR_USAGE
        );
        assert_eq!(mock.finish().await.len(), 2);

        // Transport failures stay sanitized.
        let mock = Mock::new(vec![(500, "LEAK_SECRET".into())]);
        let service = ControlService::new(Some(mock.client()));
        let error = service
            .usage_records("today", None, None, &UsageFilters::default())
            .await
            .unwrap_err();
        assert!(!error.contains("LEAK_SECRET"));
        assert_eq!(mock.finish().await.len(), 1);
    }

    #[test]
    fn trend_window_covers_the_full_first_date_across_fall_back() {
        // 23:30 PST on Nov 2; the oldest midnights were still PDT (UTC-7).
        let now = OffsetDateTime::parse("2026-11-03T07:30:00Z", &Rfc3339).unwrap();
        for (period, days, midnight) in [
            ("7d", 7, "2026-10-27T07:00:00Z"),
            ("30d", 30, "2026-10-04T07:00:00Z"),
        ] {
            let first = OffsetDateTime::parse(midnight, &Rfc3339).unwrap();
            assert!(now - time::Duration::days(days) > first);
            let (start, end) = usage_trend_window(period, now).unwrap();
            assert!(OffsetDateTime::parse(&start, &Rfc3339).unwrap() <= first);
            assert_eq!(OffsetDateTime::parse(&end, &Rfc3339).unwrap(), now);
        }
        assert_eq!(usage_trend_window("today", now).unwrap_err(), ERR_PERIOD);
    }

    #[test]
    fn today_window_is_local_midnight_rendered_as_utc() {
        let (start, end) = usage_window("today").unwrap();
        let parsed_start = OffsetDateTime::parse(&start, &Rfc3339).unwrap();
        let parsed_end = OffsetDateTime::parse(&end, &Rfc3339).unwrap();
        assert!(parsed_start <= parsed_end);
        // The window start is midnight of the current local day (offset probed
        // on this host, matching the loopback gateway's local-day buckets).
        let local_start = parsed_start.to_offset(local_utc_offset());
        let local_now = parsed_end.to_offset(local_utc_offset());
        assert_eq!(local_start.time(), time::Time::MIDNIGHT);
        assert_eq!(local_start.date(), local_now.date());
        // Rolling windows end at now and span their period.
        let (start_7, _) = usage_window("7d").unwrap();
        let parsed_7 = OffsetDateTime::parse(&start_7, &Rfc3339).unwrap();
        let window = parsed_end - parsed_7;
        assert!((window - time::Duration::days(7)).abs() < time::Duration::seconds(5));
    }

    #[tokio::test]
    async fn clients_snapshot_projects_safe_fields_and_drops_paths_and_details() {
        let statuses = json!({"clients": [
            {"id": "claudeCode", "name": "Claude Code", "enabled": true, "managed": true,
             "exists": true, "activeModel": "alpha,one", "modelAlias": "fast",
             "configPath": "/Users/x/.claude/settings.json", "details": "LEAK_SECRET"},
            {"id": "codex", "name": "Codex", "enabled": false, "managed": false, "exists": false},
            {"id": "evilClient", "name": "Injected", "enabled": true},
            {"id": "pi", "api_key": "$SECRET"}
        ]});
        let snapshot = project_clients(&statuses);
        assert!(snapshot.success);
        assert!(snapshot.message.is_none());
        assert_eq!(snapshot.clients.len(), 3);
        assert_eq!(
            snapshot.clients[0].active_model.as_deref(),
            Some("alpha,one")
        );
        assert_eq!(snapshot.clients[0].model_alias.as_deref(), Some("fast"));
        assert!(!snapshot.clients[1].enabled);
        let rendered = serialized(&snapshot);
        for secret in [
            "configPath",
            "details",
            "LEAK_SECRET",
            "$SECRET",
            "evilClient",
        ] {
            assert!(!rendered.contains(secret), "leaked {secret}");
        }

        // Fetch failure -> success:false with a fixed safe message.
        let mock = Mock::new(vec![(500, "LEAK_SECRET".into())]);
        let service = ControlService::new(Some(mock.client()));
        let snapshot = service.clients_snapshot().await;
        assert!(!snapshot.success);
        assert_eq!(snapshot.clients, Vec::<ClientView>::new());
        assert!(!snapshot.message.unwrap().contains("LEAK_SECRET"));
        assert_eq!(mock.finish().await.len(), 1);
    }

    #[tokio::test]
    async fn clients_update_allowlists_ids_and_surfaces_partial_failure() {
        let mock = Mock::new(vec![]);
        let service = ControlService::new(Some(mock.client()));
        assert_eq!(
            service
                .clients_update("evilClient", "disable")
                .await
                .unwrap_err(),
            ERR_CLIENT_INPUT
        );
        assert_eq!(
            service.clients_update("pi", "takeover").await.unwrap_err(),
            ERR_CLIENT_INPUT
        );
        assert!(mock.finish().await.is_empty());

        // Operation succeeds but top-level success is false (project takeover
        // sync failed): the distinction must survive projection, and the raw
        // `config` embedded in the mutation response must never surface.
        let statuses = json!({"clients": [
            {"id": "pi", "name": "pi", "enabled": false, "managed": false, "exists": true}
        ]});
        let mutation = json!({
            "success": false,
            "result": {"id": "pi", "action": "disable", "success": true},
            "clients": statuses["clients"],
            "config": {"APIKEY": "$SECRET", "Clients": {"pi": {"enabled": false}}}
        });
        let refresh = json!({"clients": [
            {"id": "pi", "name": "pi", "enabled": false, "managed": true, "exists": true,
             "configPath": "/secret/path", "details": "LEAK"}
        ]});
        let mock = Mock::new(vec![response(mutation), response(refresh)]);
        let service = ControlService::new(Some(mock.client()));
        let snapshot = service.clients_update("pi", "disable").await.unwrap();
        assert!(!snapshot.success);
        assert_eq!(snapshot.message.as_deref(), Some(ERR_CLIENT_SYNC));
        assert_eq!(snapshot.clients.len(), 1);
        assert!(snapshot.clients[0].managed);
        let rendered = serialized(&snapshot);
        for secret in ["$SECRET", "configPath", "LEAK", "\"config\""] {
            assert!(!rendered.contains(secret), "leaked {secret}");
        }
        let requests = mock.finish().await;
        assert_eq!(requests.len(), 2);
        assert!(requests[0].starts_with("POST /api/clients/pi/disable "));
        assert!(requests[1].starts_with("GET /api/clients "));
    }

    #[tokio::test]
    async fn clients_update_refresh_failure_falls_back_and_reports() {
        let mutation = json!({
            "success": true,
            "result": {"id": "codex", "action": "restore", "success": true},
            "clients": [
                {"id": "codex", "name": "Codex", "enabled": false, "managed": false, "exists": true}
            ]
        });
        let mock = Mock::new(vec![response(mutation), (500, "LEAK_SECRET".into())]);
        let service = ControlService::new(Some(mock.client()));
        let snapshot = service.clients_update("codex", "restore").await.unwrap();
        assert!(!snapshot.success);
        assert_eq!(snapshot.message.as_deref(), Some(ERR_CLIENT_REFRESH));
        assert_eq!(snapshot.clients.len(), 1);
        assert!(!snapshot.clients[0].enabled);
        assert_eq!(mock.finish().await.len(), 2);
    }

    #[tokio::test]
    async fn clients_update_transport_failure_is_safe() {
        let mock = Mock::new(vec![(401, "LEAK_SECRET".into())]);
        let service = ControlService::new(Some(mock.client()));
        let error = service.clients_update("pi", "enable").await.unwrap_err();
        assert!(!error.contains("LEAK_SECRET"));
        assert_eq!(mock.finish().await.len(), 1);
    }

    #[tokio::test]
    async fn config_reload_returns_the_gateway_contract_json() {
        let payload = json!({"success": true, "restartRequired": ["PORT"], "extra": "LEAK_SECRET"});
        let mock = Mock::new(vec![response(payload)]);
        let service = ControlService::new(Some(mock.client()));
        assert_eq!(
            service.config_reload().await.unwrap(),
            json!({"success": true, "restartRequired": ["PORT"]})
        );
        let requests = mock.finish().await;
        assert_eq!(requests.len(), 1);
        assert!(requests[0].starts_with("POST /api/config/reload "));
    }

    #[tokio::test]
    async fn config_reload_rejects_non_contract_bodies() {
        for body in [
            json!(["array"]),
            json!({"success": false}),
            json!({"success": "yes"}),
        ] {
            let mock = Mock::new(vec![response(body)]);
            let service = ControlService::new(Some(mock.client()));
            assert_eq!(
                service.config_reload().await.unwrap_err(),
                ERR_CONFIG_RELOAD
            );
        }
    }

    #[tokio::test]
    async fn config_reload_failures_use_fixed_safe_messages() {
        // Non-200: the upstream error body must never surface.
        let mock = Mock::new(vec![(500, "LEAK_SECRET".into())]);
        let service = ControlService::new(Some(mock.client()));
        assert_eq!(
            service.config_reload().await.unwrap_err(),
            ERR_CONFIG_RELOAD
        );
        assert_eq!(mock.finish().await.len(), 1);

        // Connection refused: release a bound loopback port before calling.
        let address = {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            listener.local_addr().unwrap()
        };
        let client = AdminClient::new(crate::settings::ConnectionSettings {
            base_url: format!("http://{address}"),
            api_key: Some("test-key".into()),
        })
        .unwrap();
        let service = ControlService::new(Some(client));
        assert_eq!(
            service.config_reload().await.unwrap_err(),
            ERR_CONFIG_RELOAD
        );
    }

    #[tokio::test]
    async fn offline_service_reports_fixed_safe_errors() {
        let service = ControlService::new(None);
        assert_eq!(service.routing_snapshot().await.unwrap_err(), ERR_OFFLINE);
        assert_eq!(service.config_reload().await.unwrap_err(), ERR_OFFLINE);
        assert_eq!(
            service
                .usage_snapshot("today", &UsageFilters::default())
                .await
                .unwrap_err(),
            ERR_OFFLINE
        );
        assert_eq!(
            service
                .usage_records("today", None, None, &UsageFilters::default())
                .await
                .unwrap_err(),
            ERR_OFFLINE
        );
        assert!(!service.clients_snapshot().await.success);
    }

    #[test]
    fn encode_query_percent_encodes_dates() {
        assert_eq!(
            encode_query("2026-11-17T00:00:00Z"),
            "2026-11-17T00%3A00%3A00Z"
        );
    }
}
