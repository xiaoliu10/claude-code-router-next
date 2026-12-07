use super::*;
use crate::api::mock::{response, Mock};
const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
fn config() -> Value {
    json!({"Providers":[{"name":"qoder-subscription","qoder_managed":true}]})
}
fn status(id: &str) -> Value {
    json!({"status":"connected","connectionId":id})
}
fn pool() -> Value {
    json!({"kind":"dedicated","name":"Dedicated credits","total":10000,"used":100,"remaining":9900,"unit":"credits","expiresAt":"2100-01-01T00:00:00Z","available":true})
}
fn usage(id: &str) -> Value {
    json!({"known":true,"stale":false,"observedAt":now(),"connectionId":id,"pools":[pool(),pool()]})
}
fn round(id: &str, sample: Value) -> Vec<(u16, String)> {
    vec![
        response(config()),
        response(status(id)),
        response(sample),
        response(status(id)),
    ]
}
async fn refresh(service: &QuotaService) -> QuotaSnapshot {
    service
        .snapshot(Some("qoder-subscription".into()))
        .await
        .unwrap()
}

#[test]
fn parser_requires_valid_envelope_and_rejects_invalid_metadata() {
    let good = usage(A);
    for (key, value) in [
        ("known", json!(false)),
        ("stale", json!("false")),
        ("observedAt", json!(0)),
        ("observedAt", json!(now() + 120000)),
        ("pools", json!({})),
    ] {
        let mut bad = good.clone();
        bad[key] = value;
        assert!(qoder_windows(&bad).is_none(), "{key}");
    }
    for (key, value) in [
        ("expiresAt", json!({})),
        ("expiresAt", json!("bad")),
        ("expiresAt", json!("2000-01-01T00:00:00Z")),
        ("available", json!("false")),
        ("available", json!(false)),
        ("used", Value::Null),
        ("remaining", json!(10001)),
        ("kind", json!("unknown")),
    ] {
        let mut bad = pool();
        bad[key] = value;
        let mut sample = good.clone();
        sample["pools"] = json!([bad, pool()]);
        assert_eq!(qoder_windows(&sample).unwrap().len(), 1, "{key}");
    }
    let mut sample = good.clone();
    sample["pools"] = json!([]);
    sample["windows"] = json!([{"name":"Credits","used":20}]);
    assert!(qoder_windows(&sample).unwrap().is_empty());
    sample.as_object_mut().unwrap().remove("pools");
    assert_eq!(
        qoder_windows(&sample).unwrap()[0].unit.as_deref(),
        Some("%")
    );
    sample["pools"] = json!([pool()]);
    sample["pools"][0]["remaining"] = json!(0);
    sample["pools"][0]["used"] = json!(10000);
    assert_eq!(qoder_windows(&sample).unwrap()[0].remaining, Some(0.0));
}

#[tokio::test]
async fn fresh_connection_is_checked_before_and_after_usage_and_sites_do_not_mix() {
    let sample = usage(A);
    let at = sample["observedAt"].as_u64();
    let mock = Mock::new(round(A, sample));
    let service = QuotaService::new(Some(mock.client()));
    let snap = refresh(&service).await;
    let row = &snap.providers[0];
    assert_eq!(row.status, QuotaStatus::Ready);
    assert_eq!(row.windows.len(), 2);
    assert_eq!(row.updated_at, at);
    assert!(row
        .windows
        .iter()
        .all(|w| w.reset_at.is_none() && w.expires_at.is_some()));
    assert_eq!(snap.providers.len(), 1);
    let req = mock.finish().await;
    let lines: Vec<_> = req.iter().map(|r| r.lines().next().unwrap()).collect();
    assert_eq!(
        lines,
        [
            "GET /api/config HTTP/1.1",
            "GET /api/qoder/status HTTP/1.1",
            "POST /api/qoder/usage HTTP/1.1",
            "GET /api/qoder/status HTTP/1.1"
        ]
    );
}

#[tokio::test]
async fn disconnect_http_reauth_unknown_status_and_network_error_clear_existing_sample() {
    for failure in [
        response(json!({"status":"not_connected"})),
        (500, json!({"error":"qoder_reauth_required"}).to_string()),
        response(json!({"status":"unknown"})),
        (503, "unavailable".into()),
    ] {
        let mut replies = round(A, usage(A));
        replies.extend([response(config()), failure]);
        let mock = Mock::new(replies);
        let service = QuotaService::new(Some(mock.client()));
        assert_eq!(refresh(&service).await.providers[0].windows.len(), 2);
        let second = refresh(&service).await;
        assert!(second.providers[0].windows.is_empty());
        assert_ne!(second.providers[0].status, QuotaStatus::Ready);
        assert!(second.providers[0].updated_at.is_none());
        let req = mock.finish().await;
        assert_eq!(req.len(), 6);
    }
}

#[tokio::test]
async fn reconnect_to_b_and_mid_query_switch_never_reuse_a() {
    let mut replies = round(A, usage(A));
    let mut b = usage(B);
    b["pools"] = json!([pool()]);
    b["pools"][0]["remaining"] = json!(7);
    replies.extend(round(B, b));
    replies.extend([
        response(config()),
        response(status(B)),
        response(usage(B)),
        response(status(A)),
    ]);
    let mock = Mock::new(replies);
    let service = QuotaService::new(Some(mock.client()));
    assert_eq!(refresh(&service).await.providers[0].windows.len(), 2);
    let b = refresh(&service).await;
    assert_eq!(b.providers[0].windows.len(), 1);
    assert_eq!(b.providers[0].windows[0].remaining, Some(7.0));
    assert!(refresh(&service).await.providers[0].windows.is_empty());
    assert_eq!(mock.finish().await.len(), 12);
}

#[tokio::test]
async fn usage_error_disconnect_after_usage_and_invalid_time_cannot_keep_current_or_old_windows() {
    for tail in [
        vec![(500, json!({"error":"qoder_reauth_required"}).to_string())],
        vec![
            response(usage(A)),
            response(json!({"status":"not_connected"})),
        ],
        vec![
            response({
                let mut u = usage(A);
                u.as_object_mut().unwrap().remove("observedAt");
                u
            }),
            response(status(A)),
        ],
    ] {
        let mut replies = round(A, usage(A));
        replies.extend([response(config()), response(status(A))]);
        replies.extend(tail);
        let count = replies.len();
        let mock = Mock::new(replies);
        let service = QuotaService::new(Some(mock.client()));
        assert_eq!(refresh(&service).await.providers[0].windows.len(), 2);
        let bad = refresh(&service).await;
        assert!(bad.providers[0].windows.is_empty());
        assert!(bad.providers[0].updated_at.is_none());
        assert_eq!(mock.finish().await.len(), count);
    }
}

#[tokio::test]
async fn offline_and_disabled_or_unmanaged_config_clear_samples_without_upstream_calls() {
    for reply in [
        (503, "offline".into()),
        response(
            json!({"Providers":[{"name":"qoder-subscription","qoder_managed":true,"enabled":false}]}),
        ),
        response(json!({"Providers":[{"name":"qoder-subscription"}]})),
    ] {
        let mut replies = round(A, usage(A));
        replies.push(reply);
        let mock = Mock::new(replies);
        let service = QuotaService::new(Some(mock.client()));
        assert_eq!(refresh(&service).await.providers[0].windows.len(), 2);
        assert!(refresh(&service).await.providers[0].windows.is_empty());
        assert_eq!(mock.finish().await.len(), 5);
    }
}

#[tokio::test]
async fn targeted_refresh_revalidates_both_sites_without_blanking_or_mixing_balances() {
    let config = json!({"Providers":[{"name":"qoder-subscription","qoder_managed":true},{"name":"qoder-cn-subscription","qoder_managed":true}]});
    let mut replies = Vec::new();
    for round in 0..2 {
        replies.push(("GET /api/config HTTP/1.1", 200, config.to_string()));
        for (id, status_path, usage_path, balance) in [
            (
                A,
                "GET /api/qoder/status HTTP/1.1",
                "POST /api/qoder/usage HTTP/1.1",
                11,
            ),
            (
                B,
                "GET /api/qoder/cn/status HTTP/1.1",
                "POST /api/qoder/cn/usage HTTP/1.1",
                22,
            ),
        ] {
            replies.push((status_path, 200, status(id).to_string()));
            let mut sample = usage(id);
            sample["pools"][0]["remaining"] = json!(balance);
            if round == 1 && id == A {
                replies.pop();
                replies.push((
                    status_path,
                    200,
                    json!({"status":"not_connected"}).to_string(),
                ));
                continue;
            }
            replies.push((usage_path, 200, sample.to_string()));
            replies.push((status_path, 200, status(id).to_string()));
        }
    }
    let mock = Mock::routed(replies);
    let service = QuotaService::new(Some(mock.client()));
    let first = refresh(&service).await;
    assert_eq!(first.providers[0].windows[0].remaining, Some(11.0));
    assert_eq!(first.providers[1].windows[0].remaining, Some(22.0));
    let next = refresh(&service).await;
    assert!(next.providers[0].windows.is_empty());
    assert_eq!(next.providers[1].windows[0].remaining, Some(22.0));
    let requests = mock.finish().await;
    assert_eq!(requests.len(), 12);
    assert_eq!(
        requests
            .iter()
            .filter(|r| r.starts_with("POST /api/qoder/cn/usage "))
            .count(),
        2
    );
}

#[tokio::test]
async fn stale_sample_is_marked_unavailable_but_preserves_real_observation_time() {
    let mut u = usage(A);
    u["stale"] = json!(true);
    let at = now() - 120000;
    u["observedAt"] = json!(at);
    let mock = Mock::new(round(A, u));
    let service = QuotaService::new(Some(mock.client()));
    let s = refresh(&service).await;
    assert_eq!(s.providers[0].status, QuotaStatus::Unavailable);
    assert_eq!(s.providers[0].updated_at, Some(at));
    assert!(s.providers[0].message.as_deref().unwrap().contains("缓存"));
    mock.finish().await;
}
