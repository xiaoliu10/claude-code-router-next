//! Read-only quota projection. Config and upstream payloads never cross the IPC boundary.
pub(crate) mod codex_reset;
pub(crate) mod codex_service_tier;
mod step_plan;
use crate::api::{admin_auth_failed, AdminClient};
use reqwest::Method;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::{hash_map::RandomState, HashMap, HashSet},
    hash::BuildHasher,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use step_plan::StepPlan;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use tokio::{sync::Mutex, task::JoinSet};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindow {
    label: String,
    used: Option<f64>,
    limit: Option<f64>,
    remaining: Option<f64>,
    unit: Option<String>,
    reset_at: Option<String>,
    // When the balance itself expires (e.g. a dedicated credit package);
    // unlike reset_at this is NOT a replenishment.
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_at: Option<String>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderQuota {
    pub name: String,
    enabled: bool,
    // True for plugin/preset-managed providers; the enable/disable toggle
    // must stay disabled for these because their lifecycle belongs to the card.
    managed: bool,
    codex_reset_eligible: bool,
    plan: Option<String>,
    status: QuotaStatus,
    message: Option<String>,
    windows: Vec<QuotaWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    step_plan: Option<StepPlan>,
    updated_at: Option<u64>,
    // Internal, never serialized: a qoder account disconnect/reauth must not
    // revive the previous identity's cached balances.
    #[serde(skip)]
    drop_cached: bool,
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum QuotaStatus {
    Ready,
    Unavailable,
    Reauth,
    Cooling,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaSnapshot {
    providers: Vec<ProviderQuota>,
    updated_at: u64,
    online: bool,
    error: Option<String>,
}
#[derive(Clone, Copy, Debug)]
pub(crate) enum SourceError {
    Unavailable,
    Reauth,
    Cooling,
}
#[derive(Clone, Copy, Debug, PartialEq)]
enum Adapter {
    Aggregate,
    Codex,
    Kiro,
    Gemini,
    Workbuddy,
    WorkbuddyAi,
    Qoder,
    QoderCn,
}
#[derive(Clone)]
struct ConfiguredProvider {
    row: ProviderQuota,
    adapter: Adapter,
    coding_plan: bool,
    local_limits: [bool; 3],
    step_plan_fingerprint: u64,
}

const CODEX_PROVIDER: &str = "codex-subscription";
const REFRESH_THROTTLE_MS: u64 = 3_000;
// Managed-card reads can reuse a Step Plan observation for at most the gateway's stale window.
const STEP_PLAN_REUSE_MAX_AGE: Duration = Duration::from_secs(5 * 60);

#[derive(Clone, Copy)]
struct StepPlanIdentity {
    fingerprint: u64,
    cached_at: Instant,
}

struct QuotaCache {
    snapshot: QuotaSnapshot,
    attempts: HashMap<Option<String>, u64>,
    step_plan_identities: HashMap<String, StepPlanIdentity>,
}

pub struct QuotaService {
    client: Option<AdminClient>,
    // A per-service key lets us compare raw config without retaining credentials or endpoints.
    step_plan_hasher: RandomState,
    // Holding this lock through refresh gives all callers one shared in-flight refresh.
    cache: Mutex<QuotaCache>,
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn text(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 256 && !s.chars().any(char::is_control))
        .map(str::to_owned)
}
fn number(value: &Value) -> Option<f64> {
    value.as_f64().filter(|n| n.is_finite() && *n >= 0.0)
}
fn reset(value: &Value) -> Option<String> {
    let date = if let Some(raw) = value.as_str() {
        OffsetDateTime::parse(raw, &Rfc3339).ok()?
    } else {
        let ms = value.as_i64()?;
        OffsetDateTime::from_unix_timestamp_nanos(ms as i128 * 1_000_000).ok()?
    };
    date.format(&Rfc3339).ok()
}
fn live(value: &Value) -> bool {
    if value.is_null() {
        return true;
    }
    reset(value)
        .and_then(|s| OffsetDateTime::parse(&s, &Rfc3339).ok())
        .is_some_and(|date| date.unix_timestamp_nanos() > now() as i128 * 1_000_000)
}
fn codex_managed(entry: &Value, credential: Option<&str>) -> bool {
    entry["codex_managed"] == true
        || entry["codexManaged"] == true
        || credential == Some("ccr-managed-codex")
}

fn provider_credential(entry: &Value) -> Option<&str> {
    entry["api_key"]
        .as_str()
        .or_else(|| entry["apiKey"].as_str())
}

fn configured(config: &Value, step_plan_hasher: &RandomState) -> Vec<ConfiguredProvider> {
    let mut seen = HashSet::new();
    let entries = config[crate::api::provider_list_key(config)]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let unique_codex = entries
        .iter()
        .filter(|p| p["name"] == CODEX_PROVIDER)
        .count()
        == 1;
    entries
        .iter()
        .filter_map(|entry| {
            let name = text(&entry["name"])?;
            if name.contains(',') || name.trim() != name || !seen.insert(name.clone()) {
                return None;
            }
            let credential = provider_credential(entry);
            let endpoint = entry["api_base_url"].as_str();
            let enabled = entry["enabled"] != false;
            let key = credential.unwrap_or("");
            let flag = |a: &str, b: &str| entry[a] == true || entry[b] == true;
            let adapter = match name.as_str() {
                CODEX_PROVIDER if codex_managed(entry, credential) => Adapter::Codex,
                "kiro-subscription"
                    if flag("kiro_managed", "kiroManaged") || key == "ccr-managed-kiro" =>
                {
                    Adapter::Kiro
                }
                "gemini-oauth"
                    if flag("gemini_oauth_managed", "geminiOauthManaged")
                        || key == "ccr-managed-gemini-oauth" =>
                {
                    Adapter::Gemini
                }
                "workbuddy" if entry["ccr_managed"] == true || key == "ccr-managed-workbuddy" => {
                    Adapter::Workbuddy
                }
                "workbuddy-ai"
                    if entry["ccr_managed"] == true || key == "ccr-managed-workbuddy-ai" =>
                {
                    Adapter::WorkbuddyAi
                }
                "qoder-subscription"
                    if flag("qoder_managed", "qoderManaged") || key == "ccr-managed-qoder" =>
                {
                    Adapter::Qoder
                }
                "qoder-cn-subscription"
                    if flag("qoder_managed", "qoderManaged") || key == "ccr-managed-qoder-cn" =>
                {
                    Adapter::QoderCn
                }
                _ => Adapter::Aggregate,
            };
            Some(ConfiguredProvider {
                row: ProviderQuota {
                    name,
                    enabled,
                    managed: crate::providers::provider_is_managed(entry),
                    codex_reset_eligible: unique_codex
                        && adapter == Adapter::Codex
                        && matches!(entry.get("enabled"), None | Some(Value::Bool(true))),
                    plan: None,
                    status: QuotaStatus::Unavailable,
                    message: None,
                    windows: vec![],
                    step_plan: None,
                    updated_at: None,
                    drop_cached: false,
                },
                adapter,
                coding_plan: crate::credentials::coding_plan_provider(entry),
                local_limits: [
                    !entry["quota"]["limit5h"].is_null(),
                    !entry["quota"]["limit7d"].is_null(),
                    !entry["quota"]["limit30d"].is_null(),
                ],
                step_plan_fingerprint: step_plan_hasher.hash_one((credential, endpoint, enabled)),
            })
        })
        .collect()
}
impl QuotaCache {
    fn throttled(&self, provider: &Option<String>, stamp: u64) -> bool {
        self.attempts
            .get(provider)
            .is_some_and(|at| stamp.saturating_sub(*at) < REFRESH_THROTTLE_MS)
    }

    fn invalidate_step_plans(&mut self, rows: &[ConfiguredProvider], stamp: u64) {
        self.snapshot.providers.retain_mut(|row| {
            if row.step_plan.is_none() {
                return true;
            }
            let current = rows.iter().find(|entry| entry.row.name == row.name);
            if current.is_some_and(|entry| {
                self.step_plan_identities.get(&row.name).is_some_and(|old| {
                    old.fingerprint == entry.step_plan_fingerprint
                        && old.cached_at.elapsed() < STEP_PLAN_REUSE_MAX_AGE
                })
            }) {
                return true;
            }
            self.step_plan_identities.remove(&row.name);
            self.attempts.remove(&Some(row.name.clone()));
            self.attempts.remove(&None);
            self.snapshot.updated_at = stamp;
            if let Some(entry) = current {
                *row = entry.row.clone();
                true
            } else {
                false
            }
        });
    }
}

impl QuotaService {
    pub fn new(client: Option<AdminClient>) -> Self {
        Self {
            client,
            step_plan_hasher: RandomState::new(),
            cache: Mutex::new(QuotaCache {
                snapshot: QuotaSnapshot {
                    providers: vec![],
                    updated_at: now(),
                    online: false,
                    error: None,
                },
                attempts: HashMap::new(),
                step_plan_identities: HashMap::new(),
            }),
        }
    }
    pub async fn snapshot(&self, provider: Option<String>) -> Result<QuotaSnapshot, String> {
        let mut cache = self.cache.lock().await;
        let stamp = now();
        // No fast-path return before the config read: enabled/managed are
        // config-derived and must stay current even while adapter probes are
        // throttled (e.g. right after provider_set_enabled). The throttled
        // short-circuit below skips only the upstream probes.
        let config = match &self.client {
            Some(client) => match client.config().await {
                Ok(config) => Some(config),
                Err(error) if admin_auth_failed(&error) => {
                    cache.snapshot.providers.clear();
                    cache.step_plan_identities.clear();
                    cache.attempts.clear();
                    cache.snapshot.online = false;
                    cache.snapshot.error = Some("本地 CCR 认证失败，请检查连接凭证".into());
                    return Ok(cache.snapshot.clone());
                }
                Err(_) => None,
            },
            None => None,
        };
        let Some(config) = config else {
            cache.attempts.insert(provider.clone(), now());
            cache.snapshot.online = false;
            cache.snapshot.error = Some("无法连接本地 CCR，显示上次已知数据（可能过期）".into());
            cache.step_plan_identities.clear();
            for row in &mut cache.snapshot.providers {
                row.codex_reset_eligible = false;
                if row.step_plan.is_some() {
                    *row = project_step_plan(row.clone(), &Value::Null);
                }
                prune_expired_windows(row);
            }
            return Ok(cache.snapshot.clone());
        };
        let rows = configured(&config, &self.step_plan_hasher);
        drop(config);
        cache.invalidate_step_plans(&rows, stamp);
        // Even a throttled result must reflect any freshly observed loss of eligibility.
        for row in &mut cache.snapshot.providers {
            if row.codex_reset_eligible {
                row.codex_reset_eligible = rows.iter().any(|r| r.row.codex_reset_eligible);
            }
        }
        // enabled/managed are config-derived, not probe results: a throttled
        // snapshot must still show the flags as just written (e.g. right after
        // provider_set_enabled), so sync them from the current config rows.
        for row in &mut cache.snapshot.providers {
            if let Some(current) = rows.iter().find(|r| r.row.name == row.name) {
                row.enabled = current.row.enabled;
                row.managed = current.row.managed;
            }
        }
        if provider
            .as_ref()
            .is_some_and(|name| !rows.iter().any(|r| &r.row.name == name))
        {
            cache.attempts.remove(&provider);
            return Err("Provider is no longer configured".into());
        }
        if cache.throttled(&provider, stamp) {
            for row in &mut cache.snapshot.providers {
                prune_expired_windows(row);
            }
            return Ok(cache.snapshot.clone());
        }
        let client = self.client.as_ref().expect("config requires client");
        let chosen: Vec<_> = rows
            .iter()
            .filter(|r| provider.as_ref().is_none_or(|name| &r.row.name == name))
            .cloned()
            .collect();
        let aggregate = if chosen.iter().any(|r| r.adapter == Adapter::Aggregate) {
            Some(
                client
                    .quota_json(Method::GET, "/api/providers/quota", None)
                    .await,
            )
        } else {
            None
        };
        let mut refreshed = Vec::new();
        // At most four adapters concurrently; each adapter uses at most two 5s requests.
        for batch in chosen.chunks(4) {
            let mut tasks = JoinSet::new();
            for entry in batch {
                let entry = entry.clone();
                let client = client.clone();
                let aggregate = aggregate.clone();
                tasks.spawn(async move { refresh(&client, entry, aggregate.as_ref()).await });
            }
            while let Some(result) = tasks.join_next().await {
                if let Ok(row) = result {
                    refreshed.push(row);
                }
            }
        }
        cache.invalidate_step_plans(&rows, stamp);
        let mut step_plan_identities = HashMap::new();
        let providers = rows
            .into_iter()
            .map(|entry| {
                let previous = cache
                    .snapshot
                    .providers
                    .iter()
                    .find(|r| r.name == entry.row.name);
                let row = if let Some(row) = refreshed.iter().find(|r| r.name == entry.row.name) {
                    preserve_stale(row.clone(), previous)
                } else if let Some(result) = aggregate
                    .as_ref()
                    .filter(|_| entry.adapter == Adapter::Aggregate)
                {
                    // A per-card aggregate read can also revoke another Step Plan account.
                    let plan = result
                        .as_ref()
                        .ok()
                        .and_then(|v| aggregate_row(v, &entry.row.name))
                        .and_then(|q| q.get("stepPlan"));
                    if let Some(plan) = plan.filter(|_| entry.row.enabled) {
                        project_step_plan(entry.row, plan)
                    } else if previous.is_some_and(|p| p.step_plan.is_some()) {
                        entry.row
                    } else {
                        reuse_row(entry.row, previous)
                    }
                } else {
                    if let Some(identity) = cache.step_plan_identities.get(&entry.row.name) {
                        step_plan_identities.insert(entry.row.name.clone(), *identity);
                    }
                    return reuse_row(entry.row, previous);
                };
                if row.step_plan.is_some() {
                    step_plan_identities.insert(
                        row.name.clone(),
                        StepPlanIdentity {
                            fingerprint: entry.step_plan_fingerprint,
                            cached_at: Instant::now(),
                        },
                    );
                }
                row
            })
            .collect();
        let completed = now();
        cache.attempts.insert(provider.clone(), completed);
        if provider.is_none() {
            for row in &refreshed {
                cache.attempts.insert(Some(row.name.clone()), completed);
            }
        }
        cache.step_plan_identities = step_plan_identities;
        let mut providers = providers;
        for row in &mut providers {
            prune_expired_windows(row);
        }
        cache.snapshot = QuotaSnapshot {
            providers,
            updated_at: stamp,
            online: true,
            error: None,
        };
        Ok(cache.snapshot.clone())
    }
}
fn reuse_row(configured: ProviderQuota, previous: Option<&ProviderQuota>) -> ProviderQuota {
    match previous {
        // A row flagged drop_cached lost its account identity; never revive it.
        Some(previous) if !previous.drop_cached => ProviderQuota {
            enabled: configured.enabled,
            managed: configured.managed,
            codex_reset_eligible: configured.codex_reset_eligible,
            ..previous.clone()
        },
        _ => configured,
    }
}
fn is_qoder_quota_name(name: &str) -> bool {
    matches!(name, "qoder-subscription" | "qoder-cn-subscription")
}

// A package whose own expiry has passed must never remain displayed as a
// consumable balance, including across offline reads and throttled snapshots.
fn prune_expired_windows(row: &mut ProviderQuota) {
    row.windows.retain(|w| {
        w.expires_at
            .as_deref()
            .and_then(|s| OffsetDateTime::parse(s, &Rfc3339).ok())
            .is_none_or(|date| date.unix_timestamp_nanos() > now() as i128 * 1_000_000)
    });
}
fn preserve_stale(mut row: ProviderQuota, previous: Option<&ProviderQuota>) -> ProviderQuota {
    // The gateway owns Step Plan staleness and credential invalidation. Never merge account samples.
    if row.step_plan.is_some() || previous.is_some_and(|old| old.step_plan.is_some()) {
        return row;
    }
    if matches!(
        row.status,
        QuotaStatus::Unavailable | QuotaStatus::Reauth | QuotaStatus::Cooling
    ) {
        if let Some(previous) = previous.filter(|r| !r.windows.is_empty()) {
            // A re-authorized / switched / disconnected account can no longer
            // trust the old identity's balances: Qoder drops them instead of
            // resurfacing them. Transient network failures leave the flag off.
            let drop_for_identity = is_qoder_quota_name(&row.name) && row.drop_cached;
            if !drop_for_identity {
                // Never resurrect a package whose own expiry has passed.
                let fresh: Vec<QuotaWindow> = previous
                    .windows
                    .iter()
                    .filter(|w| {
                        w.expires_at
                            .as_deref()
                            .and_then(|s| OffsetDateTime::parse(s, &Rfc3339).ok())
                            .is_none_or(|date| {
                                date.unix_timestamp_nanos() > now() as i128 * 1_000_000
                            })
                    })
                    .cloned()
                    .collect();
                if !fresh.is_empty() {
                    row.windows = fresh;
                    row.updated_at = previous.updated_at;
                    if row.plan.is_none() {
                        row.plan = previous.plan.clone();
                    }
                    row.message = Some("刷新失败，显示上次已知数据（可能过期）".into());
                }
            }
        }
    }
    row
}
fn aggregate_row<'a>(value: &'a Value, provider: &str) -> Option<&'a Value> {
    value["quotas"]
        .as_array()?
        .iter()
        .find(|q| q["provider"].as_str() == Some(provider))
}
fn project_step_plan(mut row: ProviderQuota, raw: &Value) -> ProviderQuota {
    let plan = StepPlan::project(raw);
    row.updated_at = plan.observed_at;
    row.status = if plan.state == "unavailable" {
        QuotaStatus::Unavailable
    } else {
        QuotaStatus::Ready
    };
    row.step_plan = Some(plan);
    row
}
async fn refresh(
    client: &AdminClient,
    entry: ConfiguredProvider,
    aggregate: Option<&Result<Value, SourceError>>,
) -> ProviderQuota {
    let mut row = entry.row.clone();
    if entry.adapter == Adapter::Aggregate {
        match aggregate {
            Some(Ok(value)) if value["quotas"].is_array() => {
                if let Some(quota) = aggregate_row(value, &row.name) {
                    if let Some(raw) = quota.get("stepPlan") {
                        if row.enabled {
                            return project_step_plan(row, raw);
                        }
                    } else {
                        let mut windows =
                            project_aggregate_windows(quota, entry.local_limits, entry.coding_plan);
                        if let Some(key) = project_key_budget(quota) {
                            windows.push(key);
                        }
                        row.windows = windows;
                    }
                }
                let has_data = row.windows.iter().any(|window| window.limit.is_some());
                row.status = if has_data {
                    QuotaStatus::Ready
                } else {
                    QuotaStatus::Unavailable
                };
                row.message = Some(
                    if !has_data {
                        "未提供可用额度数据（来源未声明查询能力）"
                    } else {
                        "服务端聚合统计，可能包含本地用量；读取时间不代表上游采样时间。单卡刷新仍读取聚合缓存"
                    }
                    .into(),
                );
            }
            _ => fail(&mut row, SourceError::Unavailable),
        }
    } else {
        let (status_path, usage_path, method, body) = match entry.adapter {
            Adapter::Codex => (
                "/api/codex/status",
                "/api/codex/usage",
                Method::POST,
                Some(json!({})),
            ),
            Adapter::Kiro => (
                "/api/kiro/status",
                "/api/kiro/usage",
                Method::POST,
                Some(json!({})),
            ),
            Adapter::Gemini => (
                "/api/gemini-oauth/status",
                "/api/gemini-oauth/quota",
                Method::GET,
                None,
            ),
            Adapter::Workbuddy => (
                "/api/workbuddy/status?site=workbuddy",
                "/api/workbuddy/usage",
                Method::POST,
                Some(json!({"site":"workbuddy"})),
            ),
            Adapter::WorkbuddyAi => (
                "/api/workbuddy/status?site=workbuddy-ai",
                "/api/workbuddy/usage",
                Method::POST,
                Some(json!({"site":"workbuddy-ai"})),
            ),
            Adapter::Qoder => (
                "/api/qoder/status",
                "/api/qoder/usage",
                Method::POST,
                Some(json!({})),
            ),
            Adapter::QoderCn => (
                "/api/qoder/cn/status",
                "/api/qoder/cn/usage",
                Method::POST,
                Some(json!({})),
            ),
            Adapter::Aggregate => unreachable!(),
        };
        let (status, usage) = tokio::join!(
            client.quota_json(Method::GET, status_path, None),
            client.quota_json(method, usage_path, body.as_ref())
        );
        match usage {
            Ok(value) => {
                row.windows = adapter_windows(entry.adapter, &value);
                row.plan = text(&value["plan"]).or_else(|| text(&value["usage"]["plan"]));
                row.status = if row.windows.is_empty() {
                    QuotaStatus::Unavailable
                } else {
                    QuotaStatus::Ready
                };
                if entry.adapter == Adapter::Kiro && value["stale"] == true {
                    row.status = QuotaStatus::Unavailable;
                    row.message = Some("来源报告数据已过期".into());
                }
                if matches!(entry.adapter, Adapter::Qoder | Adapter::QoderCn) {
                    // The plugin owns upstream sampling. Only adopt its
                    // observation time when a balance actually rendered, so an
                    // unknown sample cannot backdate/refresh the card.
                    if row.status == QuotaStatus::Ready {
                        if let Some(observed) = value["observedAt"]
                            .as_u64()
                            .filter(|t| *t > 0 && *t <= now() + 60_000)
                        {
                            row.updated_at = Some(observed);
                        }
                    }
                    if value["stale"] == true && row.status == QuotaStatus::Ready {
                        row.message = Some("插件报告为缓存数据，可能不是最新用量".into());
                    }
                }
            }
            Err(error) => fail(&mut row, error),
        }
        if status.is_err() && row.status == QuotaStatus::Ready {
            row.message = Some("额度已读取；账号状态暂不可用".into());
        }
        if let Ok(status) = status {
            row.plan = row
                .plan
                .or_else(|| text(&status["plan"]))
                .or_else(|| text(&status["tier"]));
            let is_qoder = matches!(entry.adapter, Adapter::Qoder | Adapter::QoderCn);
            apply_status(&mut row, &status, entry.adapter);
            if is_qoder {
                // An expired credential or an explicit disconnect changes the
                // account identity; the previous balances must not be revived.
                // A failed status *request* (network error) leaves this off so a
                // transient outage can still show last-known data.
                let disconnected = status["connected"] == false
                    || matches!(
                        status["status"].as_str(),
                        Some("not_connected" | "disconnected")
                    );
                if row.status == QuotaStatus::Reauth || disconnected {
                    row.drop_cached = true;
                }
                if row.status == QuotaStatus::Reauth {
                    row.message = Some("Qoder 凭据已过期，请在插件卡片重新连接".into());
                }
            }
        }
    }
    // Only adapters without an upstream sample time are stamped with the read
    // time. A Qoder row that failed to adopt observedAt must not pretend the
    // (possibly stale) balance was sampled now.
    let is_qoder = matches!(entry.adapter, Adapter::Qoder | Adapter::QoderCn);
    if row.status == QuotaStatus::Ready && row.updated_at.is_none() && !is_qoder {
        row.updated_at = Some(now());
    }
    if row.message.is_none() && row.status == QuotaStatus::Unavailable {
        row.message = Some("未提供可用额度数据".into());
    }
    row
}
fn fail(row: &mut ProviderQuota, error: SourceError) {
    let (status, message) = match error {
        SourceError::Unavailable => (QuotaStatus::Unavailable, "配额暂不可用"),
        SourceError::Reauth => (QuotaStatus::Reauth, "请在 CCR UI 重新授权"),
        SourceError::Cooling => (QuotaStatus::Cooling, "账号冷却中"),
    };
    row.status = status;
    row.message = Some(message.into());
}
fn apply_status(row: &mut ProviderQuota, status: &Value, adapter: Adapter) {
    let code = status["lastErrorCode"]
        .as_str()
        .or_else(|| status["lastError"]["code"].as_str())
        .unwrap_or("");
    let accounts = status["accounts"].as_array();
    // The top-level `expired` boolean is qoder/cursor taxonomy; only the
    // qoder adapters honor it so a future plugin can't inherit the mapping.
    let expired_bool =
        matches!(adapter, Adapter::Qoder | Adapter::QoderCn) && status["expired"] == true;
    if matches!(
        code,
        "codex_reauth_required" | "gemini_oauth_reauth_required" | "qoder_reauth_required"
    ) || status["status"] == "expired"
        || expired_bool
        || accounts.is_some_and(|a| !a.is_empty() && a.iter().all(|a| a["needReauth"] == true))
    {
        fail(row, SourceError::Reauth);
    } else if number(&status["coolingUntil"])
        .or_else(|| number(&status["cooldownUntil"]))
        .is_some_and(|until| until > now() as f64)
        || accounts.is_some_and(|a| {
            !a.is_empty()
                && a.iter()
                    .all(|a| number(&a["coolingUntil"]).is_some_and(|until| until > now() as f64))
        })
    {
        fail(row, SourceError::Cooling);
    } else if status["connected"] == false
        || matches!(
            status["status"].as_str(),
            Some("not_connected" | "disconnected")
        )
    {
        fail(row, SourceError::Unavailable);
    }
}
fn measured(
    label: String,
    used: Option<f64>,
    limit: f64,
    unit: Option<String>,
    reset_at: Option<String>,
) -> QuotaWindow {
    QuotaWindow {
        label,
        used,
        limit: Some(limit),
        remaining: used.map(|u| (limit - u).max(0.0)),
        unit,
        reset_at,
        expires_at: None,
    }
}
pub(crate) fn step_plan_tray_lines(value: &Value) -> Vec<String> {
    StepPlan::project(value).tray_lines()
}

#[cfg(test)]
fn aggregate_windows(value: &Value, local_limits: [bool; 3]) -> Vec<QuotaWindow> {
    project_aggregate_windows(value, local_limits, false)
}

fn project_aggregate_windows(
    value: &Value,
    local_limits: [bool; 3],
    coding_plan: bool,
) -> Vec<QuotaWindow> {
    let ark_periods = coding_plan
        && ["type5h", "type7d", "type30d"]
            .iter()
            .any(|k| value[*k] == "rateLimit");
    ["5h", "7d", "30d"]
        .into_iter()
        .enumerate()
        .filter_map(|(index, slot)| {
            let kind = value[format!("type{slot}")].as_str();
            let period = ["5 小时", "7 天", "30 天"][index];
            let limit = number(&value[format!("limit{slot}")]).filter(|n| *n > 0.0);
            let raw_reset = &value[format!("reset{slot}")];
            if ark_periods
                && kind != Some("balance")
                && (kind != Some("rateLimit") || limit.is_none() || !live(raw_reset))
            {
                return Some(QuotaWindow {
                    label: period.into(),
                    used: None,
                    remaining: None,
                    limit: None,
                    unit: None,
                    reset_at: None,
                    expires_at: None,
                });
            }
            let limit = limit?;
            if local_limits[index] && kind.is_none() {
                return None;
            }
            if !live(raw_reset) {
                return None;
            }
            let unit = value["currency"]
                .as_str()
                .filter(|s| s.len() == 3 && s.bytes().all(|c| c.is_ascii_uppercase()))
                .map(str::to_owned);
            // Balance-only sources may synthesize used=0. Preserve the total without
            // claiming that a full balance is available. Other finite usage is the
            // existing aggregate contract, explicitly marked as such in the card.
            let used = number(&value[format!("used{slot}")]);
            let used = if kind == Some("balance") && used == Some(0.0) {
                None
            } else {
                used
            };
            let label = if kind == Some("balance") {
                "余额"
            } else if kind.is_none() {
                // Untyped samples include generic x-ratelimit-* merges with no
                // real window duration — keep the generic label.
                "配额"
            } else {
                period
            };
            Some(measured(label.into(), used, limit, unit, reset(raw_reset)))
        })
        .collect()
}
/// Key-scoped budget (`/api/providers/quota` keyBudget, e.g. a LiteLLM key's
/// 30-day cap). Appended as its own window after the 5h/7d/30d slots so it is
/// never read as a generic balance or local token usage. Same staleness rule
/// as the 30d slot: an expired reset drops the whole sample. No currency is
/// guessed — an undeclared currency stays unitless, CNY renders as 元.
fn project_key_budget(value: &Value) -> Option<QuotaWindow> {
    let budget = &value["keyBudget"];
    if !budget.is_object() {
        return None;
    }
    if !live(&budget["resetAt"]) {
        return None;
    }
    let limit = number(&budget["limit"]).filter(|n| *n > 0.0)?;
    let used = number(&budget["used"]);
    let unit = budget["currency"]
        .as_str()
        .filter(|s| s.len() == 3 && s.bytes().all(|c| c.is_ascii_uppercase()))
        .map(|code| {
            if code == "CNY" {
                "元".to_owned()
            } else {
                code.to_owned()
            }
        });
    let duration = budget["duration"]
        .as_str()
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .and_then(|d| {
            // Common budget_duration spellings map to the shared period label;
            // anything else is shown verbatim, never guessed.
            match d.to_ascii_lowercase().as_str() {
                "30d" | "30days" | "1mo" | "1month" => Some("30 天".to_owned()),
                "7d" | "7days" | "1w" => Some("7 天".to_owned()),
                _ => Some(d.to_owned()),
            }
        });
    let label = match duration {
        Some(d) => format!("Key 预算（{d}）"),
        None => "Key 预算".to_owned(),
    };
    Some(measured(
        label,
        used,
        limit,
        unit,
        reset(&budget["resetAt"]),
    ))
}
fn adapter_windows(adapter: Adapter, value: &Value) -> Vec<QuotaWindow> {
    match adapter {
        Adapter::Codex => ["primary", "secondary"]
            .into_iter()
            .filter_map(|key| {
                let v = &value[key];
                let used = number(&v["usedPercent"])?;
                if used > 100.0 || !live(&v["resetAt"]) {
                    return None;
                }
                let label = match number(&v["windowSeconds"]) {
                    Some(18000.0) => "5 小时",
                    Some(604800.0) => "7 天",
                    _ => "配额",
                };
                Some(measured(
                    label.into(),
                    Some(used),
                    100.0,
                    Some("%".into()),
                    reset(&v["resetAt"]),
                ))
            })
            .collect(),
        Adapter::Kiro => value["windows"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| {
                let limit = number(&v["limit"]).filter(|n| *n > 0.0)?;
                if !live(&v["resetsAt"]) || !live(&v["expiresAt"]) {
                    return None;
                }
                Some(measured(
                    text(&v["name"]).unwrap_or("配额".into()),
                    number(&v["amount"]),
                    limit,
                    text(&v["unit"]),
                    reset(&v["resetsAt"]),
                ))
            })
            .collect(),
        Adapter::Gemini => {
            let mut result = Vec::new();
            for v in value["pools"].as_array().into_iter().flatten() {
                let Some(pool) = text(&v["pool"]) else {
                    continue;
                };
                let label = text(&v["window"])
                    .map(|w| format!("{pool} · {w}"))
                    .unwrap_or(pool);
                if let Some(window) = gemini_window(label, v) {
                    result.push(window);
                }
            }
            if let Some(models) = value["models"].as_object() {
                for (id, v) in models {
                    if let Some(label) = text(&Value::String(id.clone())) {
                        if let Some(window) = gemini_window(label, v) {
                            result.push(window);
                        }
                    }
                }
            }
            result
        }
        Adapter::Workbuddy | Adapter::WorkbuddyAi => {
            let v = &value["usage"];
            number(&v["limit"])
                .filter(|n| *n > 0.0)
                .map(|limit| {
                    vec![measured(
                        "配额".into(),
                        number(&v["used"]),
                        limit,
                        text(&v["unit"]),
                        None,
                    )]
                })
                .unwrap_or_default()
        }
        Adapter::Qoder | Adapter::QoderCn => {
            // Qoder has its own strict contract; the generic projection
            // cannot validate the snapshot envelope.
            qoder_windows(value).unwrap_or_default()
        }
        Adapter::Aggregate => vec![],
    }
}
fn qoder_windows(value: &Value) -> Option<Vec<QuotaWindow>> {
    // Only the plugin's "known" snapshot may render a balance. An unknown
    // sample and every malformed envelope fail closed to no windows.
    if value["known"] != true {
        return None;
    }
    let mut result = Vec::new();
    match value.get("pools") {
        // Structured pools (plugin >= 0.3.8): validate every field strictly.
        Some(Value::Array(rows)) if !rows.is_empty() => {
            for v in rows.iter().take(64) {
                let Some(label) = text(&v["name"]) else {
                    continue;
                };
                let Some(total) = number(&v["total"]).filter(|n| *n > 0.0) else {
                    continue;
                };
                // A disabled or expired package is not a consumable balance.
                if v["available"] == false {
                    continue;
                }
                let expires = reset(&v["expiresAt"]);
                if v["expiresAt"].is_string() && expires.is_none()
                    || expires.is_some() && !live(&v["expiresAt"])
                {
                    continue;
                }
                // A missing/non-numeric used must not be silently filled with
                // the full amount: drop the row instead of claiming exhaustion.
                let Some(used) = number(&v["used"]) else {
                    continue;
                };
                if used > total {
                    continue;
                }
                let remaining = match number(&v["remaining"]) {
                    Some(rem) if rem <= total => rem,
                    // Derive only when the upstream balance is absent/invalid.
                    _ => total - used,
                };
                result.push(QuotaWindow {
                    label,
                    used: Some(used),
                    limit: Some(total),
                    remaining: Some(remaining.max(0.0)),
                    unit: text(&v["unit"]),
                    reset_at: None,
                    expires_at: expires,
                });
            }
        }
        // Only a plugin with NO pools field may fall back to the legacy percent
        // windows. An explicit empty array is an authoritative "no pools" result
        // and must not bypass the structured validation via legacy windows.
        None => {
            for v in value["windows"].as_array().into_iter().flatten() {
                let Some(used) = number(&v["used"]) else {
                    continue;
                };
                if !(0.0..=100.0).contains(&used) {
                    continue;
                }
                result.push(QuotaWindow {
                    label: text(&v["name"]).unwrap_or_else(|| "配额".into()),
                    used: Some(used),
                    limit: Some(100.0),
                    remaining: Some(100.0 - used),
                    unit: Some("%".into()),
                    reset_at: None,
                    expires_at: None,
                });
            }
        }
        // pools present as an empty array (no consumable pools) or a wrong type
        // (malformed): do not guess. Empty array yields an empty card; a wrong
        // type fails closed to None.
        Some(Value::Array(_)) => {}
        Some(_) => return None,
    }
    Some(result)
}

fn gemini_window(label: String, value: &Value) -> Option<QuotaWindow> {
    let remaining = number(&value["remaining"]).filter(|n| *n <= 1.0)?;
    if !live(&value["resetAt"]) {
        return None;
    }
    Some(QuotaWindow {
        label,
        used: Some((1.0 - remaining) * 100.0),
        limit: Some(100.0),
        remaining: Some(remaining * 100.0),
        unit: Some("%".into()),
        reset_at: reset(&value["resetAt"]),
        expires_at: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn configured_rows(config: &Value) -> Vec<ConfiguredProvider> {
        configured(config, &RandomState::new())
    }

    struct Mock {
        client: AdminClient,
        requests: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
        worker: std::thread::JoinHandle<()>,
    }
    impl Mock {
        fn new(config: Value, responses: Vec<(String, u16, Value)>) -> Self {
            use std::io::{Read, Write};
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let client = AdminClient::new(crate::settings::ConnectionSettings {
                base_url: format!("http://{}", listener.local_addr().unwrap()),
                api_key: Some("PRIVATE_ADMIN".into()),
            })
            .unwrap();
            let requests = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
            let recorded = requests.clone();
            let worker = std::thread::spawn(move || {
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
                while std::time::Instant::now() < deadline {
                    let (mut stream, _) = match listener.accept() {
                        Ok(socket) => socket,
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(std::time::Duration::from_millis(2));
                            continue;
                        }
                        Err(error) => panic!("{error}"),
                    };
                    stream.set_nonblocking(false).unwrap();
                    stream
                        .set_read_timeout(Some(std::time::Duration::from_secs(2)))
                        .unwrap();
                    let mut bytes = Vec::new();
                    loop {
                        let mut chunk = [0; 4096];
                        let count = stream.read(&mut chunk).unwrap();
                        if count == 0 {
                            break;
                        }
                        bytes.extend_from_slice(&chunk[..count]);
                        if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                            let headers = String::from_utf8_lossy(&bytes[..end]);
                            let size = headers
                                .lines()
                                .find_map(|l| {
                                    l.to_ascii_lowercase()
                                        .strip_prefix("content-length:")
                                        .map(|s| s.trim().parse::<usize>().unwrap())
                                })
                                .unwrap_or(0);
                            if bytes.len() >= end + 4 + size {
                                break;
                            }
                        }
                    }
                    let request = String::from_utf8(bytes).unwrap();
                    let line = request.lines().next().unwrap().to_owned();
                    if line == "GET /done HTTP/1.1" {
                        break;
                    }
                    recorded.lock().unwrap().push(request);
                    let (status, value) = if line == "GET /api/config HTTP/1.1" {
                        (200, config.clone())
                    } else {
                        responses
                            .iter()
                            .find(|r| line == r.0)
                            .map(|r| (r.1, r.2.clone()))
                            .unwrap_or((500, json!({"error":"RAW_SECRET"})))
                    };
                    let body = value.to_string();
                    write!(stream,"HTTP/1.1 {status} Mock\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
                }
            });
            Self {
                client,
                requests,
                worker,
            }
        }
        async fn finish(self) -> Vec<String> {
            let _ = self.client.quota_json(Method::GET, "/done", None).await;
            self.worker.join().unwrap();
            self.requests.lock().unwrap().clone()
        }
    }
    #[tokio::test]
    async fn single_card_refresh_is_scoped_merged_cached_and_read_only() {
        let mock = Mock::new(
            json!({"Providers":[{"name":"codex-subscription","codex_managed":true,"api_key":"SECRET"},{"name":"disabled","enabled":false}]}),
            vec![
                (
                    "GET /api/codex/status HTTP/1.1".into(),
                    200,
                    json!({"status":"connected","plan":"plus"}),
                ),
                (
                    "POST /api/codex/usage HTTP/1.1".into(),
                    200,
                    json!({"plan":"plus","primary":{"usedPercent":25,"windowSeconds":18000,"resetAt":4102444800000_i64}}),
                ),
            ],
        );
        let service = QuotaService::new(Some(mock.client.clone()));
        let snapshot = service
            .snapshot(Some("codex-subscription".into()))
            .await
            .unwrap();
        assert_eq!(snapshot.providers.len(), 2);
        assert!(!snapshot.providers[1].enabled);
        assert_eq!(snapshot.providers[0].windows[0].remaining, Some(75.0));
        service
            .snapshot(Some("codex-subscription".into()))
            .await
            .unwrap();
        let requests = mock.finish().await;
        // 1) config GET + 2) status + 3) usage for the first read; the second
        // (throttled) read re-reads the config for config-derived flags but
        // must not fire any adapter probe.
        assert_eq!(requests.len(), 4);
        assert!(requests[3].starts_with("GET /api/config "));
        assert!(requests.iter().all(|r| !r.contains("/api/providers/quota")
            && !r.contains("/sync")
            && !r.contains("/login")
            && !r.starts_with("POST /api/config")));
        let encoded = serde_json::to_string(&snapshot).unwrap();
        assert!(!encoded.contains("SECRET"));
        assert!(!encoded.contains("PRIVATE_ADMIN"));
    }
    #[tokio::test]
    async fn partial_network_failure_and_offline_keep_last_snapshot() {
        let mock = Mock::new(
            json!({"Providers":[{"name":"good"},{"name":"kiro-subscription","kiro_managed":true}]}),
            vec![
                (
                    "GET /api/providers/quota HTTP/1.1".into(),
                    200,
                    json!({"quotas":[{"provider":"good","used5h":40,"limit5h":100,"type5h":"rateLimit"}]}),
                ),
                (
                    "GET /api/kiro/status HTTP/1.1".into(),
                    503,
                    json!({"error":"RAW_SECRET"}),
                ),
                (
                    "POST /api/kiro/usage HTTP/1.1".into(),
                    502,
                    json!({"error":"RAW_SECRET"}),
                ),
            ],
        );
        let service = QuotaService::new(Some(mock.client.clone()));
        let snapshot = service.snapshot(None).await.unwrap();
        assert!(snapshot.online);
        assert_eq!(snapshot.providers[0].status, QuotaStatus::Ready);
        assert_eq!(snapshot.providers[0].windows[0].used, Some(40.0));
        assert_eq!(snapshot.providers[1].status, QuotaStatus::Unavailable);
        assert!(!serde_json::to_string(&snapshot)
            .unwrap()
            .contains("RAW_SECRET"));
        mock.finish().await;
        service.cache.lock().await.attempts.clear();
        let stale = service.snapshot(None).await.unwrap();
        assert!(!stale.online);
        assert!(stale.error.is_some());
        assert_eq!(stale.providers[0].windows[0].used, Some(40.0));
        assert_eq!(stale.updated_at, snapshot.updated_at);
    }
    #[tokio::test]
    async fn ark_snapshot_preserves_all_three_named_periods_in_order() {
        let config = json!({"Providers":[{"name":"custom-plan", "api_base_url":"https://ark.cn-beijing.volces.com/api/coding/v3"}]});
        let balance = json!({"type7d":"balance","limit7d":25,"used7d":0,"currency":"USD"});
        let ws = project_aggregate_windows(&balance, [false; 3], true);
        assert_eq!(
            (
                ws[0].label.as_str(),
                ws[0].limit,
                ws[0].remaining,
                ws[0].unit.as_deref()
            ),
            ("余额", Some(25.0), None, Some("USD"))
        );
        for (extra, expected) in [
            (
                json!({"type5h":"rateLimit","limit5h":100,"used5h":0,"type7d":"rateLimit","limit7d":100,"used7d":12}),
                [Some(0.0), Some(12.0), Some(32.0)],
            ),
            (
                json!({"used5h":999,"limit5h":100,"type7d":"rateLimit","limit7d":100,"used7d":12,"reset7d":"2000-01-01T00:00:00Z"}),
                [None, None, Some(32.0)],
            ),
        ] {
            let mut row =
                json!({"provider":"custom-plan","type30d":"rateLimit","limit30d":100,"used30d":32});
            row.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            let mock = Mock::new(
                config.clone(),
                vec![(
                    "GET /api/providers/quota HTTP/1.1".into(),
                    200,
                    json!({"quotas":[row]}),
                )],
            );
            let snapshot = QuotaService::new(Some(mock.client.clone()))
                .snapshot(None)
                .await
                .unwrap();
            let ws = &snapshot.providers[0].windows;
            assert_eq!(
                ws.iter().map(|w| w.label.as_str()).collect::<Vec<_>>(),
                ["5 小时", "7 天", "30 天"]
            );
            assert_eq!(ws.iter().map(|w| w.used).collect::<Vec<_>>(), expected);
            mock.finish().await;
        }
    }

    #[tokio::test]
    async fn step_plan_replaces_accounts_and_clears_on_auth_failure() {
        use crate::api::mock::{response, Mock as Sequence};
        let config = response(json!({"Providers":[{"name":"step"},{"name":"other"}]}));
        let exact = "9007199254740993.0100";
        let token = json!({"state":"partial","family":"token","name":"Plus","observedAt":123,"allowed":true,
        "account":{"id":"SECRET"},"creditBuckets":[
            {"type":"subscription","total":exact,"remaining":"0","usedPercent":100,"expiresAt":456,"id":"SECRET"},
            {"type":"topup","total":"3.00","remaining":"1.21","resetsAt":456,"expiresAt":678},
            {"type":"topup","total":"2","remaining":"2","usedPercent":0,"expiresAt":789},
            {"type":"topup","total":"SECRET","remaining":"9"}
        ]});
        let mut unavailable = token.clone();
        unavailable["state"] = json!("unavailable");
        let aggregate = |plan| {
            response(
                json!({"quotas":[{"provider":"step","stepPlan":plan,"used5h":5,"limit5h":10}]}),
            )
        };
        let mock = Sequence::new(vec![
            config.clone(),
            aggregate(token.clone()),
            config.clone(),
            aggregate(unavailable),
            config.clone(),
            aggregate(token),
            (403, "SECRET".into()),
        ]);
        let service = QuotaService::new(Some(mock.client()));
        let first = service.snapshot(None).await.unwrap();
        let row = serde_json::to_value(&first.providers[0]).unwrap();
        assert_eq!(row["windows"], json!([]));
        assert_eq!(row["updatedAt"], 123);
        let buckets = row["stepPlan"]["creditBuckets"].as_array().unwrap();
        assert_eq!(buckets.len(), 3);
        assert_eq!(buckets[0]["total"], exact);
        assert_eq!(buckets[1]["usedPercent"], Value::Null);
        assert_eq!(buckets[2]["expiresAt"], 789);
        assert!(!row.to_string().contains("SECRET"));
        service.cache.lock().await.attempts.clear();
        let cleared = service.snapshot(Some("other".into())).await.unwrap();
        let plan = serde_json::to_value(&cleared.providers[0]).unwrap();
        assert_eq!(
            plan["stepPlan"],
            json!({"state":"unavailable","family":"none","name":null,"allowed":null,"observedAt":null,"creditBuckets":[],"windows":[]})
        );
        service.cache.lock().await.attempts.clear();
        assert_eq!(
            service.snapshot(None).await.unwrap().providers[0].status,
            QuotaStatus::Ready
        );
        service.cache.lock().await.attempts.clear();
        let rejected = service.snapshot(None).await.unwrap();
        assert!(rejected.providers.is_empty());
        assert!(!rejected.online);
        mock.finish().await;
    }
    #[tokio::test]
    async fn throttled_snapshot_syncs_enabled_and_managed_from_current_config() {
        use crate::api::mock::{response, Mock as Sequence};

        // First read populates the cache with enabled=true, managed=false.
        let first_config = response(json!({"Providers":[
            {"name":"Example","api_base_url":"https://example.com/v1","api_key":"test-key","models":["model-a"],"enabled":true}
        ]}));
        // Config-derived flags flip between reads while the probe is throttled
        // (e.g. provider_set_enabled just wrote enabled=false and a plugin took
        // ownership): a throttled snapshot must still report the fresh flags.
        let second_config = response(json!({"Providers":[
            {"name":"Example","api_base_url":"https://example.com/v1","api_key":"test-key","models":["model-a"],"enabled":false,"gemini_oauth_managed":true}
        ]}));
        // Adapter probes (quota GET) so the unthrottled first read succeeds.
        let quota = response(json!({"quotas":[]}));
        let mock = Sequence::new(vec![first_config, quota.clone(), second_config]);
        let service = QuotaService::new(Some(mock.client()));

        let first = service.snapshot(None).await.unwrap();
        assert!(first.providers[0].enabled);
        assert!(!first.providers[0].managed);

        // Second read is inside the 3s throttle window: no probe fires, but
        // enabled/managed must still reflect the current config.
        let second = service.snapshot(None).await.unwrap();
        assert!(!second.providers[0].enabled);
        assert!(second.providers[0].managed);
        let requests = mock.finish().await;
        // Exactly one config GET + one quota probe; the throttled read issued
        // only the config GET.
        assert_eq!(requests.len(), 3);
        assert!(requests[2].starts_with("GET /api/config "));
    }

    async fn managed_refresh_drops_step_plan_after_key_replacement() {
        use crate::api::mock::{response, Mock as Sequence};

        let config = |key| {
            response(json!({"Providers":[
                {"name":"step","api_key":key,"api_base_url":"https://api.stepfun.com/v1"},
                {"name":"codex-subscription","codex_managed":true}
            ]}))
        };
        let plan = response(json!({"quotas":[{"provider":"step","stepPlan":{
            "state":"known","family":"token","observedAt":123,
            "creditBuckets":[{"type":"subscription","total":"20","remaining":"15"}]
        }}]}));
        let codex = json!({"status":"connected","plan":"plus",
            "primary":{"usedPercent":25,"windowSeconds":18000,"resetAt":4102444800000_i64}});
        let managed = Some("codex-subscription".to_owned());

        for throttled in [false, true] {
            let mut replies = vec![
                config("FIRST_KEY"),
                plan.clone(),
                config("FIRST_KEY"),
                response(codex.clone()),
                response(codex.clone()),
                config("SECOND_KEY"),
            ];
            if !throttled {
                replies.extend([response(codex.clone()), response(codex.clone())]);
            }
            let mock = Sequence::new(replies);
            let service = QuotaService::new(Some(mock.client()));
            service.snapshot(Some("step".into())).await.unwrap();
            let unchanged = service.snapshot(managed.clone()).await.unwrap();
            let old = serde_json::to_value(&unchanged.providers[0]).unwrap();
            assert_eq!(old["stepPlan"]["creditBuckets"][0]["remaining"], "15");
            assert_eq!(unchanged.providers[1].windows[0].remaining, Some(75.0));
            if !throttled {
                service.cache.lock().await.attempts.remove(&managed);
            }

            let changed = service.snapshot(managed.clone()).await.unwrap();
            assert_eq!(changed.providers[0].name, "step");
            assert_eq!(changed.providers[0].status, QuotaStatus::Unavailable);
            assert!(changed.providers[0].step_plan.is_none());
            assert!(changed.providers[0].updated_at.is_none());
            assert_eq!(changed.providers[1].windows[0].remaining, Some(75.0));
            let encoded = serde_json::to_string(&changed).unwrap();
            for private in ["FIRST_KEY", "SECOND_KEY", "api.stepfun.com", "fingerprint"] {
                assert!(!encoded.contains(private));
            }
            let requests = mock.finish().await;
            assert_eq!(
                requests
                    .iter()
                    .filter(|r| r.starts_with("GET /api/config "))
                    .count(),
                3
            );
            assert_eq!(
                requests
                    .iter()
                    .filter(|r| r.starts_with("GET /api/providers/quota "))
                    .count(),
                1
            );
            assert_eq!(
                requests
                    .iter()
                    .filter(|r| r.starts_with("POST /api/codex/usage "))
                    .count(),
                if throttled { 1 } else { 2 }
            );
        }
    }

    #[test]
    fn step_plan_identity_expires_and_rejects_endpoint_or_enabled_changes() {
        let make_config = |endpoint, enabled| json!({"Providers":[{"name":"step","api_key":"KEY","api_base_url":endpoint,"enabled":enabled}]});
        let hasher = RandomState::new();
        let initial = configured(&make_config("first", true), &hasher).remove(0);
        for (config, age) in [
            (make_config("second", true), Duration::ZERO),
            (make_config("first", false), Duration::ZERO),
            (make_config("first", true), STEP_PLAN_REUSE_MAX_AGE),
        ] {
            let mut cache = QuotaCache {
                snapshot: QuotaSnapshot {
                    providers: vec![project_step_plan(
                        initial.row.clone(),
                        &json!({"state":"known","family":"token","observedAt":123}),
                    )],
                    updated_at: 123,
                    online: true,
                    error: None,
                },
                attempts: [(None, 123), (Some("step".into()), 123)].into(),
                step_plan_identities: [(
                    "step".into(),
                    StepPlanIdentity {
                        fingerprint: initial.step_plan_fingerprint,
                        cached_at: Instant::now() - age,
                    },
                )]
                .into(),
            };
            cache.invalidate_step_plans(&configured(&config, &hasher), 456);
            assert!(cache.step_plan_identities.is_empty());
            assert!(cache.attempts.is_empty());
            assert!(cache.snapshot.providers[0].step_plan.is_none());
            assert_eq!(
                cache.snapshot.providers[0].enabled,
                config["Providers"][0]["enabled"] == true
            );
        }
    }

    #[test]
    fn all_configured_rows_in_order_without_models_or_enabled_filter() {
        let providers: Vec<_> = (0..25)
            .map(|i| json!({"name": format!("p{i}"), "enabled": i % 2 == 0}))
            .chain([
                json!({"name": ""}),
                json!({"name": "bad,name"}),
                json!({"name": 2}),
                json!({"name":"p1"}),
            ])
            .collect();
        let rows = configured_rows(&json!({"Providers": providers}));
        assert_eq!(rows.len(), 25);
        assert_eq!(rows[24].row.name, "p24");
        assert!(!rows[1].row.enabled);
    }
    #[test]
    fn local_counts_and_config_limits_are_not_upstream_available_quota() {
        assert!(aggregate_windows(&json!({"used5h": 800, "used7d": 1200}), [false; 3]).is_empty());
        assert!(
            aggregate_windows(&json!({"used5h": 0, "limit5h": 100}), [true, false, false])
                .is_empty()
        );
        let windows = aggregate_windows(
            &json!({"used7d": 0, "limit7d": 25, "type7d": "balance", "currency":"USD"}),
            [false; 3],
        );
        assert_eq!(windows[0].label, "余额");
        assert!(windows[0].used.is_none());
        assert!(windows[0].remaining.is_none());
        let rate = aggregate_windows(
            &json!({"used5h": 34, "limit5h": 100, "type5h":"rateLimit"}),
            [false; 3],
        );
        assert_eq!(rate[0].used, Some(34.0));
        assert_eq!(rate[0].remaining, Some(66.0));
        assert_eq!(rate[0].label, "5 小时");
        let untyped = aggregate_windows(&json!({"used5h": 34, "limit5h": 100}), [false; 3]);
        assert_eq!(untyped[0].label, "配额");
        let monthly = aggregate_windows(
            &json!({"used30d": 14.6, "limit30d": 100, "type30d":"rateLimit"}),
            [false; 3],
        );
        assert_eq!(monthly[0].label, "30 天");
        assert_eq!(monthly[0].limit, Some(100.0));
        assert_eq!(monthly[0].remaining, Some(85.4));
        assert!(
            adapter_windows(Adapter::Codex, &json!({"primary":{"windowSeconds":18000}})).is_empty()
        );
    }
    #[tokio::test]
    async fn key_budget_projects_as_its_own_window_with_explicit_semantics() {
        // A live LiteLLM-style key budget: own label stating the window
        // duration, used/limit/remaining, reset, and CNY as 元 — never folded
        // into the 5h/7d/30d slots or the generic 余额 row.
        let future = "2100-01-01T00:00:00Z";
        let kb = project_key_budget(&json!({
            "keyBudget": {"limit": 200.0, "used": 46.5, "duration": "30d", "resetAt": future, "currency": "CNY"}
        }))
        .expect("live key budget must project");
        assert_eq!(kb.label, "Key 预算（30 天）");
        assert_eq!(kb.used, Some(46.5));
        assert_eq!(kb.limit, Some(200.0));
        assert_eq!(kb.remaining, Some(153.5));
        assert_eq!(kb.unit.as_deref(), Some("元"));
        assert_eq!(kb.reset_at.as_deref(), Some(future));

        // No currency is guessed: an undeclared currency stays unitless.
        let bare =
            project_key_budget(&json!({"keyBudget": {"limit": 50.0, "used": 10.0}})).unwrap();
        assert_eq!(bare.unit, None);
        assert_eq!(bare.label, "Key 预算");

        // Unknown durations pass through verbatim instead of being guessed.
        let odd =
            project_key_budget(&json!({"keyBudget": {"limit": 50.0, "duration": "90d"}})).unwrap();
        assert_eq!(odd.label, "Key 预算（90d）");

        // An expired reset drops the sample: the window already rolled over.
        assert!(project_key_budget(&json!({
            "keyBudget": {"limit": 200.0, "used": 200.0, "resetAt": "2000-01-01T00:00:00Z"}
        }))
        .is_none());
        // Non-positive limits and non-object payloads never project.
        assert!(project_key_budget(&json!({"keyBudget": {"limit": 0.0}})).is_none());
        assert!(project_key_budget(&json!({"keyBudget": "junk"})).is_none());
        assert!(project_key_budget(&json!({})).is_none());

        // End-to-end through the aggregate route: the key budget window rides
        // after the named slots and alone makes the card Ready.
        let config = json!({"Providers":[{"name":"relay"}]});
        let row = json!({"provider":"relay", "keyBudget": {"limit": 200.0, "used": 46.5, "duration": "30d", "resetAt": future, "currency": "CNY"}});
        let mock = Mock::new(
            config,
            vec![(
                "GET /api/providers/quota HTTP/1.1".into(),
                200,
                json!({"quotas":[row]}),
            )],
        );
        let snapshot = QuotaService::new(Some(mock.client.clone()))
            .snapshot(None)
            .await
            .unwrap();
        assert_eq!(snapshot.providers[0].status, QuotaStatus::Ready);
        assert_eq!(snapshot.providers[0].windows.len(), 1);
        assert_eq!(snapshot.providers[0].windows[0].label, "Key 预算（30 天）");
        mock.finish().await;
    }
    #[test]
    fn exact_plugin_fixtures_preserve_units_pools_and_plan_sources() {
        let codex = adapter_windows(
            Adapter::Codex,
            &json!({"plan":"plus", "primary":{"usedPercent":30,"windowSeconds":18000,"resetAt":4102444800000_i64},"secondary":{"usedPercent":40,"windowSeconds":604800,"resetAt":4102444800000_i64}}),
        );
        assert_eq!(codex[0].remaining, Some(70.0));
        assert_eq!(codex[1].label, "7 天");
        let kiro = adapter_windows(
            Adapter::Kiro,
            &json!({"known":true,"stale":false,"plan":"Pro","windows":[{"name":"Credits","used":25,"amount":50,"limit":200,"unit":"credits","resetsAt":"2100-01-01T00:00:00Z"}]}),
        );
        assert_eq!(kiro[0].used, Some(50.0));
        assert_eq!(kiro[0].remaining, Some(150.0));
        let gemini = adapter_windows(
            Adapter::Gemini,
            &json!({"pools":[{"pool":"Argon","window":"5h","remaining":0.2},{"pool":"Hydrogen","window":"weekly","remaining":0.8}],"models":{"claude-opus":{"remaining":0.4},"missing":{}}}),
        );
        assert_eq!(gemini.len(), 3);
        assert_eq!(gemini[0].remaining, Some(20.0));
        assert!(gemini[1].label.contains("Hydrogen"));
    }
    #[test]
    fn partial_error_preserves_previous_numbers_and_no_credentials_serialize() {
        let mut old = configured_rows(&json!({"Providers":[{"name":"one","api_key":"SECRET","api_base_url":"https://secret.invalid","quotaToken":"TOKEN"}]})).remove(0).row;
        old.windows = vec![measured("配额".into(), Some(5.0), 10.0, None, None)];
        old.updated_at = Some(123);
        let mut failed = old.clone();
        failed.windows.clear();
        fail(&mut failed, SourceError::Unavailable);
        let stale = preserve_stale(failed, Some(&old));
        assert_eq!(stale.windows[0].used, Some(5.0));
        assert_eq!(stale.updated_at, Some(123));
        let encoded = serde_json::to_string(&stale).unwrap();
        for forbidden in [
            "SECRET",
            "TOKEN",
            "secret.invalid",
            "api_key",
            "apiKey",
            "baseUrl",
        ] {
            assert!(!encoded.contains(forbidden));
        }
    }
    #[test]
    fn guards_status_and_malformed_numbers_without_echoing_errors() {
        let mut row = configured_rows(
            &json!({"Providers":[{"name":"codex-subscription","codex_managed":true}]}),
        )
        .remove(0)
        .row;
        apply_status(
            &mut row,
            &json!({"lastErrorCode":"codex_reauth_required","lastError":"SECRET"}),
            Adapter::Codex,
        );
        assert_eq!(row.status, QuotaStatus::Reauth);
        assert!(!row.message.unwrap().contains("SECRET"));
        assert!(adapter_windows(
            Adapter::Gemini,
            &json!({"pools":[{"pool":"Argon","remaining":null},{"pool":"Other","remaining":2}]})
        )
        .is_empty());
        assert!(adapter_windows(Adapter::Kiro, &json!({"windows":[{"name":"old","amount":1,"limit":2,"resetsAt":"2000-01-01T00:00:00Z"}]})).is_empty());
    }

    #[tokio::test]
    async fn qoder_snapshot_renders_structured_pools_and_flags_expiry() {
        let future = now() as i64 + 86_400_000;
        let observed = now() - 30_000;
        let config = json!({"Providers":[
            {"name":"qoder-subscription","qoder_managed":true},
            {"name":"qoder-cn-subscription","api_key":"ccr-managed-qoder-cn"}
        ]});
        let usage = json!({
            "known": true, "stale": false, "observedAt": observed, "plan": "Pro",
            "windows": [
                {"name":"Credits","used":39.11,"display":"7822 / 20000 credits"},
                {"name":"Add-on credits","used":25,"display":"100 / 400 credits"},
                {"name":"Dedicated credits","used":35.82,"display":"3582 / 10000 credits"}
            ],
            "pools": [
                {"name":"Credits","used":7822,"total":20000,"remaining":12178,"unit":"credits"},
                {"name":"Add-on credits","used":100,"total":400,"remaining":300,"unit":"credits"},
                {"name":"Dedicated credits","used":3582,"total":10000,"remaining":6418,"unit":"credits","expiresAt":future,"available":true},
                {"name":"Expired package","used":500,"total":1000,"remaining":500,"unit":"credits","expiresAt":1000},
                {"name":"Disabled package","used":0,"total":800,"remaining":800,"unit":"credits","available":false}
            ]
        });
        let cn = json!({"known":true,"stale":false,"observedAt":observed,
            "windows":[{"name":"Credits","used":100,"display":"2000 / 2000 credits"}],
            "pools":[{"name":"Credits","used":2000,"total":2000,"remaining":0,"unit":"credits"}]});
        let mock = Mock::new(
            config,
            vec![
                (
                    "GET /api/qoder/status HTTP/1.1".into(),
                    200,
                    json!({"status":"connected"}),
                ),
                ("POST /api/qoder/usage HTTP/1.1".into(), 200, usage),
                (
                    "GET /api/qoder/cn/status HTTP/1.1".into(),
                    200,
                    json!({"status":"connected"}),
                ),
                ("POST /api/qoder/cn/usage HTTP/1.1".into(), 200, cn),
            ],
        );
        let snapshot = QuotaService::new(Some(mock.client.clone()))
            .snapshot(None)
            .await
            .unwrap();
        let intl = snapshot
            .providers
            .iter()
            .find(|r| r.name == "qoder-subscription")
            .unwrap();
        assert_eq!(intl.status, QuotaStatus::Ready);
        assert_eq!(intl.plan.as_deref(), Some("Pro"));
        let labels: Vec<_> = intl.windows.iter().map(|w| w.label.as_str()).collect();
        assert_eq!(labels, ["Credits", "Add-on credits", "Dedicated credits"]);
        let dedicated = &intl.windows[2];
        assert_eq!(
            (dedicated.used, dedicated.limit, dedicated.remaining),
            (Some(3582.0), Some(10000.0), Some(6418.0))
        );
        // A package expiry is an expiry, never a reset.
        assert!(dedicated.expires_at.is_some() && dedicated.reset_at.is_none());
        assert_eq!(intl.windows[0].unit.as_deref(), Some("credits"));
        // The plugin's observation time, not the desktop read time.
        assert_eq!(intl.updated_at, Some(observed));
        let cn_row = snapshot
            .providers
            .iter()
            .find(|r| r.name == "qoder-cn-subscription")
            .unwrap();
        assert_eq!(cn_row.windows.len(), 1);
        // A fully consumed balance still renders, at zero.
        assert_eq!(cn_row.windows[0].remaining, Some(0.0));
        assert_eq!(cn_row.status, QuotaStatus::Ready);
        mock.finish().await;
    }

    #[tokio::test]
    async fn qoder_legacy_snapshot_renders_percent_windows_and_reauth_override() {
        let config = json!({"Providers":[{"name":"qoder-subscription","qoder_managed":true}]});
        let mock = Mock::new(
            config,
            vec![
                (
                    "GET /api/qoder/status HTTP/1.1".into(),
                    200,
                    json!({"status":"connected","expired":true}),
                ),
                (
                    "POST /api/qoder/usage HTTP/1.1".into(),
                    200,
                    json!({
                        "known": true,
                        "stale": true,
                        "windows": [{"name":"Credits","used":39.11,"display":"7822 / 20000 credits"}]
                    }),
                ),
            ],
        );
        let snapshot = QuotaService::new(Some(mock.client.clone()))
            .snapshot(Some("qoder-subscription".into()))
            .await
            .unwrap();
        let row = snapshot
            .providers
            .iter()
            .find(|r| r.name == "qoder-subscription")
            .unwrap();
        assert_eq!(row.status, QuotaStatus::Reauth);
        assert_eq!(
            row.message.as_deref(),
            Some("Qoder 凭据已过期，请在插件卡片重新连接")
        );
        // Legacy payloads (no pools) still render as percent windows.
        assert_eq!(row.windows.len(), 1);
        assert_eq!(
            (
                row.windows[0].used,
                row.windows[0].limit,
                row.windows[0].unit.as_deref()
            ),
            (Some(39.11), Some(100.0), Some("%"))
        );
        mock.finish().await;
    }

    #[tokio::test]
    async fn qoder_unmanaged_same_name_stays_aggregate_and_not_connected_is_unavailable() {
        let config = json!({"Providers":[
            {"name":"qoder-subscription"},
            {"name":"qoder-cn-subscription","qoder_managed":true}
        ]});
        let mock = Mock::new(
            config.clone(),
            vec![
                (
                    "GET /api/providers/quota HTTP/1.1".into(),
                    200,
                    json!({"quotas":[]}),
                ),
                (
                    "GET /api/qoder/cn/status HTTP/1.1".into(),
                    200,
                    json!({"status":"not_connected"}),
                ),
                (
                    "POST /api/qoder/cn/usage HTTP/1.1".into(),
                    500,
                    json!({"success":false,"error":"qoder_not_connected"}),
                ),
            ],
        );
        let rows = configured_rows(&config);
        assert_eq!(rows[0].adapter, Adapter::Aggregate);
        assert_eq!(rows[1].adapter, Adapter::QoderCn);
        let snapshot = QuotaService::new(Some(mock.client.clone()))
            .snapshot(Some("qoder-cn-subscription".into()))
            .await
            .unwrap();
        let row = snapshot
            .providers
            .iter()
            .find(|r| r.name == "qoder-cn-subscription")
            .unwrap();
        assert_eq!(row.status, QuotaStatus::Unavailable);
        assert_eq!(row.message.as_deref(), Some("配额暂不可用"));
        mock.finish().await;
    }

    #[test]
    fn qoder_windows_fail_closed_on_unknown_and_malformed_envelopes() {
        // An unknown snapshot never renders a balance: it returns None (rejected),
        // which the caller turns into an empty/Unavailable card.
        assert!(qoder_windows(&json!({
            "known": false, "pools": [{"name":"p","total":100,"used":1,"remaining":99}]
        }))
        .is_none());
        // A present-but-wrong-typed pools is NOT legacy: no windows fallback.
        assert!(qoder_windows(&json!({
            "known": true, "pools": "junk", "windows": [{"name":"w","used":50}]
        }))
        .is_none());
        // Missing used must not be filled as a fully consumed pool.
        let missing_used = qoder_windows(&json!({
            "known": true, "pools": [{"name":"p","total":100,"remaining":99}]
        }))
        .unwrap();
        assert!(missing_used.is_empty());
        // An unparseable expiry drops just that row; a live sibling survives.
        let expiry = qoder_windows(&json!({
            "known": true, "pools": [
                {"name":"bad","total":10,"used":1,"remaining":9,"expiresAt":"garbage"},
                {"name":"good","total":10,"used":1,"remaining":9,"expiresAt":"2100-01-01T00:00:00Z"}
            ]
        }))
        .unwrap();
        assert_eq!(expiry.len(), 1);
        assert_eq!(expiry[0].label, "good");
        // A string-typed availability is ignored, not treated as true/false.
        let avail = qoder_windows(&json!({
            "known": true, "pools": [{"name":"p","total":100,"used":0,"remaining":100,"available":"false"}]
        }))
        .unwrap();
        assert_eq!(avail.len(), 1);
        // used > total fails closed for that row.
        assert!(qoder_windows(&json!({
            "known": true, "pools": [{"name":"p","total":10,"used":110,"remaining":0}]
        }))
        .unwrap()
        .is_empty());
        // An expired numeric epoch is dropped.
        assert!(qoder_windows(&json!({
            "known": true, "pools": [{"name":"p","total":10,"used":1,"remaining":9,"expiresAt":1000}]
        }))
        .unwrap()
        .is_empty());
        // m4: an explicit empty pools array is authoritative "no pools" and
        // does NOT fall back to legacy windows (only a missing field does).
        let empty_pools = qoder_windows(&json!({
            "known": true, "pools": [], "windows": [{"name":"Credits","used":40}]
        }))
        .unwrap();
        assert!(empty_pools.is_empty());
        // A missing pools field does fall back to legacy percent windows.
        let legacy = qoder_windows(&json!({
            "known": true, "windows": [{"name":"Credits","used":40}]
        }))
        .unwrap();
        assert_eq!(legacy.len(), 1);
        assert_eq!(legacy[0].unit.as_deref(), Some("%"));
        // A non-array, non-null pools is malformed and does NOT fall back.
        assert!(qoder_windows(&json!({
            "known": true, "pools": {}, "windows": [{"name":"Credits","used":40}]
        }))
        .is_none());
    }

    #[test]
    fn expired_bool_only_maps_qoder_adapters_to_reauth() {
        // m9: the shared status predicate must not leak qoder's boolean
        // `expired` taxonomy onto other adapters.
        let payload = json!({"status":"connected","expired":true});
        let mut qoder_row = configured_rows(&json!({"Providers":[
            {"name":"qoder-subscription","qoder_managed":true}
        ]}))
        .remove(0)
        .row;
        apply_status(&mut qoder_row, &payload, Adapter::Qoder);
        assert_eq!(qoder_row.status, QuotaStatus::Reauth);
        let mut codex_row = configured_rows(&json!({"Providers":[
            {"name":"codex-subscription","codex_managed":true}
        ]}))
        .remove(0)
        .row;
        apply_status(&mut codex_row, &payload, Adapter::Codex);
        assert_ne!(codex_row.status, QuotaStatus::Reauth);
    }

    #[tokio::test]
    async fn qoder_stale_snapshot_keeps_ready_status_with_cache_message() {
        // m6: pin the stale-cache wording end to end so a mutation cannot
        // silently drop it while keeping every suite green.
        let config = json!({"Providers":[{"name":"qoder-subscription","qoder_managed":true}]});
        let observed = now() - 1_000;
        let mock = Mock::new(
            config.clone(),
            vec![
                (
                    "GET /api/qoder/status HTTP/1.1".into(),
                    200,
                    json!({"status":"connected"}),
                ),
                (
                    "POST /api/qoder/usage HTTP/1.1".into(),
                    200,
                    json!({
                        "known": true, "stale": true, "observedAt": observed,
                        "pools": [{"kind":"dedicated","name":"p","total":10,"used":1,
                            "remaining":9,"unit":"credits","available":true}]
                    }),
                ),
            ],
        );
        let snapshot = QuotaService::new(Some(mock.client.clone()))
            .snapshot(Some("qoder-subscription".into()))
            .await
            .unwrap();
        let row = &snapshot.providers[0];
        assert_eq!(row.status, QuotaStatus::Ready);
        assert_eq!(
            row.message.as_deref(),
            Some("插件报告为缓存数据，可能不是最新用量")
        );
        assert_eq!(row.updated_at, Some(observed));
        mock.finish().await;
    }

    #[test]
    fn qoder_reauth_drops_cached_balances_and_expired_packages_are_pruned() {
        let previous = ProviderQuota {
            name: "qoder-subscription".into(),
            enabled: true,
            managed: true,
            codex_reset_eligible: false,
            plan: Some("Pro".into()),
            status: QuotaStatus::Ready,
            message: None,
            windows: vec![
                QuotaWindow {
                    label: "live".into(),
                    used: Some(1.0),
                    limit: Some(10.0),
                    remaining: Some(9.0),
                    unit: Some("credits".into()),
                    reset_at: None,
                    expires_at: Some("2100-01-01T00:00:00Z".into()),
                },
                QuotaWindow {
                    label: "expired-package".into(),
                    used: Some(1.0),
                    limit: Some(10.0),
                    remaining: Some(9.0),
                    unit: Some("credits".into()),
                    reset_at: None,
                    expires_at: Some("2000-01-01T00:00:00Z".into()),
                },
            ],
            step_plan: None,
            updated_at: Some(123),
            drop_cached: false,
        };
        // Reauth for Qoder clears the old identity's balances entirely. The
        // refresh path sets drop_cached on an expired credential.
        let mut reauth_row = ProviderQuota {
            status: QuotaStatus::Reauth,
            drop_cached: true,
            ..previous.clone()
        };
        reauth_row.windows = vec![];
        let merged = preserve_stale(reauth_row, Some(&previous));
        assert!(
            merged.windows.is_empty(),
            "reauth must drop cached balances"
        );
        assert_eq!(merged.status, QuotaStatus::Reauth);
        // A disconnected row also carries the flag and must not revive data.
        let disconnected = ProviderQuota {
            status: QuotaStatus::Unavailable,
            drop_cached: true,
            windows: vec![],
            ..previous.clone()
        };
        assert!(preserve_stale(disconnected.clone(), Some(&previous))
            .windows
            .is_empty());
        // On a later throttled/offline read, the flagged row is now the cached
        // previous: reuse_row must not revive its old balances either.
        let fresh_configured = ProviderQuota {
            status: QuotaStatus::Unavailable,
            drop_cached: false,
            windows: vec![],
            ..previous.clone()
        };
        assert!(reuse_row(fresh_configured, Some(&disconnected))
            .windows
            .is_empty());
        // A plain transient Unavailable (no identity change) keeps non-expired windows.
        let unavailable = ProviderQuota {
            status: QuotaStatus::Unavailable,
            drop_cached: false,
            windows: vec![],
            ..previous.clone()
        };
        let kept = preserve_stale(unavailable, Some(&previous));
        assert_eq!(kept.windows.len(), 1);
        assert_eq!(kept.windows[0].label, "live");
        // prune helper used on the offline/throttled paths.
        let mut offline = previous.clone();
        prune_expired_windows(&mut offline);
        assert_eq!(offline.windows.len(), 1);
        assert_eq!(offline.windows[0].label, "live");
    }

    // A stateful mock that returns queued responses per request line, letting a
    // single QuotaService observe a healthy then a disconnected account.
    async fn stateful_mock(
        responses: std::sync::Arc<
            std::sync::Mutex<std::collections::VecDeque<(String, u16, Value)>>,
        >,
    ) -> AdminClient {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let client = AdminClient::new(crate::settings::ConnectionSettings {
            base_url: format!("http://127.0.0.1:{port}"),
            api_key: Some("PRIVATE_ADMIN".into()),
        })
        .unwrap();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = match stream {
                    Ok(s) => s,
                    Err(_) => continue,
                };
                let mut bytes = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let n = stream.read(&mut chunk).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    bytes.extend_from_slice(&chunk[..n]);
                    if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&bytes[..end]);
                        let size = headers
                            .to_ascii_lowercase()
                            .lines()
                            .find_map(|l| {
                                l.strip_prefix("content-length:")
                                    .map(|s| s.trim().parse::<usize>().unwrap_or(0))
                            })
                            .unwrap_or(0);
                        if bytes.len() >= end + 4 + size {
                            break;
                        }
                    }
                }
                let line = String::from_utf8_lossy(&bytes)
                    .lines()
                    .next()
                    .unwrap_or("")
                    .to_owned();
                let fallback_line = line.clone();
                let (_matched, status, value) = responses.lock().unwrap().pop_front().unwrap_or((
                    fallback_line,
                    500,
                    json!({"error":"unexpected"}),
                ));
                let body = value.to_string();
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} Mock\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        client
    }

    #[tokio::test]
    async fn qoder_disconnect_clears_balances_and_missing_observed_at_keeps_no_fake_time() {
        let config = json!({"Providers":[{"name":"qoder-subscription","qoder_managed":true}]});
        let observed = now() - 2_000;
        let healthy_usage = json!({
            "known": true, "stale": false, "observedAt": observed,
            "pools": [{"kind":"dedicated","name":"pkg","total":10000,"used":1,
                "remaining":9999,"unit":"credits","available":true}]
        });
        // Round 1 healthy; round 2 disconnect on both status and usage.
        let responses =
            std::sync::Arc::new(std::sync::Mutex::new(std::collections::VecDeque::from([
                ("GET /api/config HTTP/1.1".into(), 200, config.clone()),
                (
                    "GET /api/qoder/status HTTP/1.1".into(),
                    200,
                    json!({"status":"connected"}),
                ),
                ("POST /api/qoder/usage HTTP/1.1".into(), 200, healthy_usage),
                ("GET /api/config HTTP/1.1".into(), 200, config.clone()),
                (
                    "GET /api/qoder/status HTTP/1.1".into(),
                    200,
                    json!({"status":"not_connected"}),
                ),
                (
                    "POST /api/qoder/usage HTTP/1.1".into(),
                    500,
                    json!({"success":false,"error":"qoder_not_connected"}),
                ),
            ])));
        let service = QuotaService::new(Some(stateful_mock(responses).await));
        let first = service
            .snapshot(Some("qoder-subscription".into()))
            .await
            .unwrap();
        let row = &first.providers[0];
        assert_eq!(row.status, QuotaStatus::Ready);
        assert_eq!(row.windows.len(), 1);
        assert_eq!(row.updated_at, Some(observed));
        // Second round: the account is gone, so the previous balance must not survive.
        service.cache.lock().await.attempts.clear();
        let second = service
            .snapshot(Some("qoder-subscription".into()))
            .await
            .unwrap();
        let row = &second.providers[0];
        assert_eq!(row.status, QuotaStatus::Unavailable);
        assert!(
            row.windows.is_empty(),
            "a disconnected qoder account must not revive cached balances"
        );
        // A Ready qoder row without observedAt keeps no fabricated read time.
        assert!(qoder_windows(&json!({"known":true,"pools":[
            {"name":"p","total":10,"used":1,"remaining":9,"unit":"credits"}
        ]}))
        .is_some());
    }
}
