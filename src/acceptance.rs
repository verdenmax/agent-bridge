//! Guide: docs/testing.md
//! Shared invariants, against the actual daemon modules.
use crate::{
    store::{Access, Store},
    wire::*,
};
use serde_json::{Value, json};
use tempfile::tempdir;

fn send(session: &str, id: &str, text: &str) -> Op {
    Op::Send {
        effort: None,
        reviewer: None,
        permission: None,
        attachments: vec![],
        parts: vec![],
        session: session.into(),
        text: text.into(),
        id: id.into(),
        model: None,
    }
}
fn db() -> Store {
    Store::open(std::path::Path::new(":memory:")).unwrap()
}

#[test]
fn wire_unknown_writes_and_extra_fields_are_rejected() {
    for input in [
        json!({"op":"approve"}),
        json!({"op":"agy_active"}),
        json!({"op":"agy_join"}),
        json!({"op":"claude_join"}),
        json!({"op":"shutdown","role":"owner"}),
        json!({"op":"list","peer":"owner-local"}),
        json!({"op":"send","id":"a","session":"s","text":"hi","cmd":"echo"}),
        json!({"op":"steer","id":"b","text":"hi","session":"s"}),
    ] {
        assert!(decode(input).is_err())
    }
}
#[test]
fn wire_valid_round_trip() {
    let v = json!({"op":"send","session":"c","id":"q1","text":"好","model":"b"});
    assert_eq!(serde_json::to_value(decode(v.clone()).unwrap()).unwrap(), v)
}
#[test]
fn wire_invalid_id_or_text() {
    for (id, text) in [("", "a"), ("contains space", "a"), ("a", "  ")] {
        assert!(send("s", id, text).validate().is_err())
    }
    assert!(send("s", "b", &"a".repeat(32769)).validate().is_err())
}
#[tokio::test]
async fn wire_incomplete_or_oversize() {
    for raw in ["{}", "0123456789\n", "{\n"] {
        assert!(line(&mut raw.as_bytes(), 8).await.is_err())
    }
}
#[tokio::test]
async fn eng_instance_identity() {
    use crate::{
        engine::{Config, claude, task},
        host::Host,
    };
    use std::fs;
    assert_ne!(
        binding("claude", "pid-a", "s"),
        binding("claude", "pid-b", "s")
    );
    assert_ne!(binding("codex", "a", "s"), binding("claude", "a", "s"));
    assert_ne!(binding("codex", "a", "s"), binding("codex", "a", "other"));

    let dir = tempdir().unwrap();
    let root = crate::platform::canonical_project(dir.path()).unwrap();
    let cfg = Config {
        #[cfg(unix)]
        installations: {
            use std::os::unix::fs::PermissionsExt;
            let bin = root.join("bin");
            fs::create_dir(&bin).unwrap();
            let exe = bin.join("claude");
            fs::write(&exe, b"#!/bin/sh\nexit 1\n").unwrap();
            fs::set_permissions(exe, fs::Permissions::from_mode(0o700)).unwrap();
            crate::platform::Installations([bin].into()).into()
        },
        #[cfg(windows)]
        installations: {
            // Exercise Windows preflight without a global PATH mutation or a real CLI.
            // The moved project must reject the send before this file can be launched.
            let exe = root.join("claude.exe");
            fs::write(&exe, b"not executable").unwrap();
            let mut layout = crate::platform::engines::Layout::default();
            layout.overrides.insert("claude", exe);
            crate::platform::Installations::fixture(layout).await.into()
        },
        project: root.join("project"),
        codex: root.join("codex"),
        claude: root.join("claude"),
        agy: root.join("agy"),
    };
    fs::create_dir(&cfg.project).unwrap();
    // A running background CLI still owns its UUID when its entrypoint is unsupported.
    let pid = std::process::id();
    let id = uuid::Uuid::new_v4().to_string();
    let mut registration = json!({"kind":"bg","entrypoint":"other","pid":pid,"sessionId":id,
        "cwd":cfg.project,"version":"unknown","jobId":"12345678"});
    #[cfg(target_os = "linux")]
    {
        registration["procStart"] = json!(process(pid).unwrap());
    }
    let sessions = cfg.claude.join("sessions");
    fs::create_dir_all(&sessions).unwrap();
    let file = sessions.join(format!("{pid}.json"));
    fs::write(&file, registration.to_string()).unwrap();
    assert!(claude::list(&cfg).await.unwrap().is_empty());
    assert!(
        task::attached(&cfg, "claude", &id)
            .await
            .is_err_and(|e| e.to_string() == "READ_ONLY")
    );
    registration["entrypoint"] = json!("cli");
    registration["version"] = json!("99.1.0");
    fs::write(&file, registration.to_string()).unwrap();
    let live = task::attached(&cfg, "claude", &id).await.unwrap().unwrap();
    assert_eq!(live.actions.contains(&"claude_join"), cfg!(unix));
    assert!(live.actions.contains(&"fork"));
    assert!(!live.actions.contains(&"send_peer"));
    #[cfg(windows)]
    {
        assert_eq!(live.actions, vec!["history", "fork"]);
        assert_eq!(live.readonly_reason, Some("READ_ONLY"));
    }

    #[cfg(unix)]
    {
        // A leftover socket can still pass discovery after its listener exits.
        use std::os::unix::{fs::PermissionsExt, net::UnixListener};
        let socket = sessions.join(format!("{pid}.sock"));
        fs::set_permissions(&sessions, fs::Permissions::from_mode(0o700)).unwrap();
        drop(UnixListener::bind(&socket).unwrap());
        registration["messagingSocketPath"] = json!(socket);
        registration["peerProtocol"] = json!(2);
        fs::write(&file, registration.to_string()).unwrap();
        let s = task::attached(&cfg, "claude", &id).await.unwrap().unwrap();
        assert!(s.actions.contains(&"history") && !s.actions.contains(&"send_peer"));
        registration["peerProtocol"] = json!(1);
        fs::write(&file, registration.to_string()).unwrap();
        let s = task::attached(&cfg, "claude", &id).await.unwrap().unwrap();
        assert!(s.actions.contains(&"send_peer"));
        let err = claude::send(&cfg, &s.session, "sample", "marker", None, false)
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), "CLAUDE_INBOX_UNAVAILABLE");
    }

    // Project identity is checked again before launch. A rejected selection cannot
    // change the next turn's model or add a pending message to the transcript.
    let host = Host::new(cfg.clone(), db());
    let create =
        decode(json!({"op":"create","harness":"claude","model":"sonnet","id":"create"})).unwrap();
    let row = host.handle(LOCAL, create).await.unwrap();
    let session = row["session"].as_str().unwrap().to_string();
    fs::rename(&cfg.project, root.join("moved")).unwrap();
    let change =
        decode(json!({"op":"send","session":session,"model":"haiku","id":"change","text":"test"}))
            .unwrap();
    let rejected = host.handle(LOCAL, change).await.unwrap();
    assert_eq!(rejected["detail"], "PROJECT_UNAVAILABLE");
    let history = Op::History {
        session: session.clone(),
    };
    let view = host.handle(LOCAL, history.clone()).await.unwrap();
    assert_eq!(view["settings"]["model"], "sonnet");
    assert_eq!(view["events"], json!([]));
    assert_eq!(
        host.handle(LOCAL, Op::Close { session }).await.unwrap()["closed"],
        true
    );
    assert_eq!(
        host.handle(LOCAL, history).await.unwrap_err().to_string(),
        "STALE_BINDING"
    );
}
#[test]
fn tool_reverse_order_and_duplicate() {
    let mut rows = vec![];
    for (id, s) in [
        ("a", "running"),
        ("b", "running"),
        ("b", "failed"),
        ("a", "done"),
        ("b", "running"),
    ] {
        push(&mut rows, tool(&json!(id), &json!("echo"), s));
    }
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["status"], "done");
    assert_eq!(rows[1]["status"], "failed");

    let input = json!({"file_path":"plan.md\n","cwd":"/work\u{7f}"});
    let shown = detail(
        tool(&json!("file"), &json!("Edit"), "running"),
        "input",
        &input,
    );
    assert_eq!(
        serde_json::from_str::<Value>(shown["input"].as_str().unwrap()).unwrap(),
        json!({"file_path":"[已隐藏]","cwd":"[已隐藏]"})
    );

    let plain = json!({"path":"[1, 2]"});
    for (name, field) in [("Other", "input"), ("imageView", "output")] {
        let preview = detail(tool(&json!("plain"), &json!(name), "done"), field, &plain);
        assert!(!preview[field].as_str().unwrap().contains("[已隐藏]"));
    }

    for (name, field) in [("view_image", "path"), ("NotebookEdit", "notebook_path")] {
        let input = json!({(field):"sample.txt","content":"x".repeat(4600)});
        let row = detail(tool(&json!("read"), &json!(name), "done"), "input", &input);
        assert_eq!(
            row["_tool_paths"]["attachments"],
            json!([{"path":"sample.txt"}])
        );
    }

    // Location updates can arrive without input and require both grants.
    let path = std::env::temp_dir().join("example.rs");
    let mut row = tool(&json!("loc"), &json!("inspect"), "running");
    tool_locations(
        &mut row,
        &[
            json!({"path":path, "line":2}),
            json!({"path":path}),
            json!({"path":"relative.rs"}),
            json!({"path":path.with_file_name("token=test")}),
        ],
    );
    let mut changed = tool(&json!("loc"), &Value::Null, "done");
    merge_tool(&mut row, &changed);
    for (details, files) in [(false, true), (true, false), (true, true)] {
        let view = project_view(snapshot(vec![row.clone()], None, false), details, files);
        let event = &view["events"][0];
        assert!(event.get("_locations").is_none());
        if details && files {
            assert_eq!(event["attachments"], json!([{"path":path,"line":2}]));
        } else {
            assert!(event["attachments"].is_null());
        }
    }
    tool_locations(&mut changed, &[]);
    merge_tool(&mut row, &changed);
    let view = project_view(snapshot(vec![row], None, false), true, true);
    assert!(view["events"][0]["attachments"].is_null());

    // A result can arrive before a large file change. Preserve the input
    // paths without exposing extra data to a peer lacking file access.
    let id = json!("change");
    let mut rows = vec![tool(&id, &Value::Null, "done")];
    let input = json!({"cwd":"/work/src","changes":[
        {"path":"main.rs","diff":"界".repeat(2000)},
        {"path":"main.rs"}, {"path":"lib.rs"}, {"path":"token=hidden.txt"}
    ]});
    push(
        &mut rows,
        detail(tool(&id, &json!("fileChange"), "running"), "input", &input),
    );
    let view = snapshot(rows, None, false);
    for (details, files) in [(false, false), (true, false), (true, true)] {
        let event = &project_view(view.clone(), details, files)["events"][0];
        assert_eq!(event["status"], "done");
        assert!(event.get("_tool_paths").is_none());
        if files {
            assert_eq!(event["cwd"], "/work/src");
            assert_eq!(
                event["attachments"],
                json!([{"path":"main.rs"},{"path":"lib.rs"}])
            );
        } else {
            assert!(event["cwd"].is_null() && event["attachments"].is_null());
        }
    }
}
#[test]
fn tool_unkeyed_is_unknown() {
    let mut rows = vec![];
    push(&mut rows, tool(&Value::Null, &json!("echo"), "done"));
    push(&mut rows, tool(&json!("1"), &json!("echo"), "running"));
    assert_eq!(rows[0]["status"], "unknown");
    assert_eq!(rows.len(), 2)
}
#[test]
fn history_bounds_and_escapes() {
    let mut rows = vec![];
    for _ in 0..200 {
        push(&mut rows, text_event("assistant", "\x1b[31m"))
    }
    assert_eq!(rows.len(), 128);
    assert!(!rows[0]["text"].as_str().unwrap().contains('\x1b'));
    let long = text_event("user", &"文".repeat(5000));
    let page = |events, details| {
        project_view(snapshot(events, None, false), details, false)["events"][0].clone()
    };
    let expanded = page(vec![long.clone()], true);
    let clipped = page(
        vec![
            long.clone(),
            text_event("assistant", &"a".repeat(640 * 1024 - 2)),
        ],
        true,
    );
    assert_eq!(expanded["truncated"], false);
    assert_eq!(clipped["truncated"], true);
    assert!(expanded["text_revision"].is_string());
    assert_eq!(expanded["text_revision"], clipped["text_revision"]);
    let restricted = page(vec![long], false);
    assert_eq!(restricted["truncated"], true);
    assert!(restricted.get("text_revision").is_none());
    use crate::engine::TimelinePage;
    let page_at = TimelinePage::summary;
    let mut timeline = crate::engine::Timeline::default();
    for i in 0..260 {
        timeline.append(text_event("user", &i.to_string()));
    }
    let latest = timeline.view(None, false, "", page_at(None)).unwrap();
    let cursor = latest["before"].as_u64();
    assert_eq!(latest["events"][0]["text"], "132");
    timeline.append(text_event("user", "new"));
    let prior = timeline.view(None, false, "", page_at(cursor)).unwrap();
    assert_eq!(prior["events"][127]["text"], "131");
    let oldest = timeline
        .view(None, false, "", page_at(prior["before"].as_u64()))
        .unwrap();
    assert_eq!(oldest["events"].as_array().unwrap().len(), 4);
    assert!(oldest["before"].is_null());
    assert!(timeline.view(None, false, "", page_at(Some(1))).is_err());

    // An interruption landing at the start of a full page belongs with
    // its call. Appending another message must not move that saved cursor.
    timeline.append(json!({"kind":"tool","status":"running","id":"last"}));
    timeline.append(json!({"role":"system","notice":"turn_aborted"}));
    for _ in 0..127 {
        timeline.append(text_event("user", "next"));
    }
    let page = timeline.view(None, false, "", page_at(None)).unwrap();
    assert_eq!(page["events"].as_array().unwrap().len(), 127);
    timeline.append(text_event("assistant", "done"));
    let older = timeline
        .view(None, false, "", page_at(page["before"].as_u64()))
        .unwrap();
    assert_eq!(older["events"][126]["id"], "last");
    assert_eq!(older["events"][127]["notice"], "turn_aborted");
}
#[test]
fn timeline_tool_updates_change_only_authorized_records() {
    use crate::engine::{Timeline, TimelinePage};
    let mut timeline = Timeline::default();
    let update = |value| {
        native(
            tool(&json!("one"), &json!("read"), "done"),
            &json!({"part":value}),
        )
    };
    timeline.append(update(1));
    let read = |timeline: &mut Timeline| {
        timeline
            .view(None, false, "", TimelinePage::summary(None))
            .unwrap()
    };
    let first = read(&mut timeline);
    assert!(first["events"][0].get("_native").is_none());
    assert_eq!(first, read(&mut timeline));
    timeline.append(update(2));
    let last = read(&mut timeline);
    for details in [false, true] {
        let old = project_view(first.clone(), details, false);
        let new = project_view(last.clone(), details, false);
        assert_eq!(new["events"][0]["record"].is_string(), details);
        assert_eq!(old["revision"] != new["revision"], details);
    }
    let detail = Op::ToolDetail {
        session: "task-a".into(),
        call: "one".into(),
        offset: None,
        before: None,
        raw: true,
    };
    let raw = timeline
        .view(None, false, "", TimelinePage::request(&detail).unwrap())
        .unwrap();
    assert_eq!(raw["events"][0]["_native"], json!([{"part":1},{"part":2}]));
    assert_eq!(
        project_view(last, true, true),
        project_view(raw, true, true)
    );
}

#[test]
fn snapshot_visible_changes_invalidate_revision() {
    let a = snapshot(vec![], None, false);
    assert_eq!(a, snapshot(vec![], None, false));
    assert_ne!(
        a["revision"],
        snapshot(vec![], Some("a".into()), false)["revision"]
    );
    assert_ne!(a["revision"], snapshot(vec![], None, true)["revision"]);
}
#[tokio::test]
async fn send_concurrent_duplicates_have_one_winner() {
    let db = db();
    let a = Access::local();
    let op = send("s", "1", "test");
    let (x, y) = tokio::join!(db.begin(&a, &op), db.begin(&a, &op));
    assert_ne!(x.unwrap().is_some(), y.unwrap().is_some())
}
#[tokio::test]
async fn send_same_id_different_model_or_target_conflicts() {
    let db = db();
    let a = Access::local();
    let mut op = send("s", "1", "a");
    db.begin(&a, &op).await.unwrap();
    if let Op::Send { model, .. } = &mut op {
        *model = Some("b".into())
    }
    for other in [op, send("s", "1", "b"), send("z", "1", "a")] {
        assert!(db.begin(&a, &other).await.is_err())
    }
}
#[tokio::test]
async fn send_restart_never_replays_uncertain() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("cmd.db");
    let a = Access::local();
    let op = send("s", "q", "test");
    let db = Store::open(&path).unwrap();
    let marker = db.begin(&a, &op).await.unwrap().unwrap();
    drop(db);
    let db = Store::open(&path).unwrap();
    assert!(db.begin(&a, &op).await.unwrap().is_none());
    let receipt = db.get(&a, "q", None).await.unwrap().unwrap();
    assert_eq!(receipt["state"], "unknown");
    assert_eq!(receipt["detail"], "DISPATCH_RESTARTED");
    db.finish(marker.clone(), "recorded", String::new())
        .await
        .unwrap();
    db.finish(marker, "unknown", String::new()).await.unwrap();
    assert_eq!(
        db.get(&a, "q", None).await.unwrap().unwrap()["state"],
        "recorded"
    )
}
#[tokio::test]
async fn send_distinct_messages_same_prefix() {
    let db = db();
    let a = Access::local();
    let prefix = "x".repeat(40);
    let first = db
        .begin(&a, &send("s", "a", &prefix))
        .await
        .unwrap()
        .unwrap();
    for (key, text) in [("b", prefix.clone()), ("c", format!("{prefix}y"))] {
        let second = db.begin(&a, &send("s", key, &text)).await.unwrap().unwrap();
        db.finish(second, "recorded", String::new()).await.unwrap();
    }
    assert_eq!(
        db.get(&a, "a", None).await.unwrap().unwrap()["state"],
        "dispatching"
    );
    db.finish(first, "recorded", String::new()).await.unwrap();
}
#[tokio::test]
async fn policy_revocation_at_commit() {
    let db = db();
    db.grant("p".into(), "s".into(), true, false, 60)
        .await
        .unwrap();
    let a = db.access("p").await.unwrap();
    db.revoke("p".into(), None).await.unwrap();
    assert!(db.access("p").await.is_err());
    db.grant("p".into(), "s".into(), true, false, 60)
        .await
        .unwrap();
    assert!(db.begin(&a, &send("s", "x", "hello")).await.is_err());
    assert!(db.get(&a, "x", None).await.unwrap().is_none());
}
#[tokio::test]
async fn policy_grants_have_bounded_lifetime() {
    for secs in [0, 86401] {
        assert!(
            db().grant("p".into(), "s".into(), true, false, secs)
                .await
                .is_err()
        )
    }
}
#[tokio::test]
async fn policy_read_only_never_writes_or_administers() {
    let db = db();
    db.grant("p".into(), "s".into(), false, false, 10)
        .await
        .unwrap();
    let a = db.access("p").await.unwrap();
    for op in [
        Op::Shutdown,
        Op::Probe,
        Op::New { resume: None },
        Op::Address,
        Op::Close {
            session: "s".into(),
        },
        Op::Cancel {
            session: "s".into(),
        },
        Op::Revoke {
            peer: "p".into(),
            if_revision: None,
        },
        send("s", "1", "x"),
        Op::History {
            session: "other".into(),
        },
    ] {
        assert!(!a.permits(&op));
    }
    assert!(a.permits(&Op::History {
        session: "s".into()
    }));
}
#[tokio::test]
async fn policy_device_scoped_ids() {
    let db = db();
    let op = send("s", "x", "one");
    db.grant("p".into(), "s".into(), true, false, 10)
        .await
        .unwrap();
    let peer = db.access("p").await.unwrap();
    db.begin(&Access::local(), &op).await.unwrap();
    assert!(db.get(&peer, "x", None).await.unwrap().is_none());
    assert!(db.begin(&peer, &op).await.unwrap().is_some())
}
#[test]
fn device_identity_persists_and_fails_closed() {
    let dir = tempdir().unwrap();
    let p = dir.path();
    let expected = crate::net::secret(p).unwrap().public();
    assert_eq!(expected, crate::net::secret(p).unwrap().public());
    std::fs::write(p.join("endpoint.key"), b"bad").unwrap();
    assert!(crate::net::secret(p).is_err())
}

#[tokio::test]
async fn interrupt_migration_and_revocation() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("old.db");
    rusqlite::Connection::open(&path).unwrap().execute_batch(
        "CREATE TABLE grants(peer TEXT PRIMARY KEY, session TEXT, writable INTEGER, until_ts INTEGER, rev TEXT);
        INSERT INTO grants VALUES('p','s',1,9999999999,'old');
        CREATE TABLE pins(identity TEXT PRIMARY KEY);
        INSERT INTO pins VALUES('legacy-project-key');"
    ).unwrap();
    let db = Store::open(&path).unwrap();
    assert!(
        db.pins(&Access::local())
            .await
            .unwrap()
            .contains("legacy-project-key")
    );
    let op = Op::Interrupt {
        session: "s".into(),
        turn: "turn-1".into(),
        id: "stop1".into(),
    };
    let writer = db.access("p").await.unwrap();
    assert!(writer.permits(&send("s", "1", "go")));
    assert!(!writer.permits(&op));
    assert!(
        db.grant("p".into(), "s".into(), false, true, 30)
            .await
            .is_err()
    );
    db.grant("p".into(), "s".into(), true, true, 30)
        .await
        .unwrap();
    let granted = db.access("p").await.unwrap();
    assert!(granted.permits(&op));
    db.grant("p".into(), "s".into(), true, false, 30)
        .await
        .unwrap();
    assert!(db.begin(&granted, &op).await.is_err());
    assert!(db.get(&granted, "stop1", None).await.unwrap().is_none());
}

#[test]
fn shared_strict_active_inventory() {
    use crate::engine::shared::active_ids;
    let id = "9b2a4c11-e081-4f3d-a516-2e8c4b7d1a93";
    let saved = "0f6f107f-c720-4c9a-8e12-7d4b1f9a2c08";
    let output = format!(
        "Saved conversations: 2 (total 35.8 MB)\n\nID   SIZE   MODIFIED   STATUS TITLE\n{saved} 21.6 MB 2026-11-20 14:32 idle active\n{id} 14.2 MB 2026-11-27 09:15 active Fix cache miss"
    );
    assert_eq!(active_ids(&output).unwrap(), [id]);
    assert!(active_ids(&output.replace(id, saved)).is_err());
    assert!(active_ids(&output.replace("idle", "pending")).is_err());
    assert!(active_ids(&output.replace("STATUS", "STATE")).is_err());
    assert!(
        active_ids("No saved conversations found.")
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn decisions_once_cancel_deny_and_secrets() {
    use crate::engine::decision::Decisions;
    let hub = Decisions::default();
    let (channel, mut replies) = hub.channel("s");
    let request = json!({"id":1,"method":"item/commandExecution/requestApproval","params":{"command":"test"}});
    assert!(channel.offer(&request).await);
    assert!(channel.offer(&request).await);
    assert_eq!(hub.list("s").await.len(), 1);
    let key = hub.list("s").await[0]["request"].clone();
    let op =
        decode(json!({"op":"resolve","session":"s","id":"one","request":key,"decision":"approve"}))
            .unwrap();
    let send = async {
        let v = replies.recv().await.unwrap();
        assert_eq!(v.body, json!({"id":1,"result":{"decision":"accept"}}));
        v.ack.send(()).unwrap()
    };
    let (a, b, _) = tokio::join!(hub.resolve(&op), hub.resolve(&op), send);
    assert_ne!(a.is_ok(), b.is_ok());
    assert!(channel.offer(&request).await);
    channel.clear(Some(&json!(1))).await;
    assert!(hub.list("s").await.is_empty());
    assert!(!channel.offer(&json!({"id":2,"method":"item/tool/requestUserInput","params":{"questions":[{"id":"secret","isSecret":true,"question":"private"}]}})).await);
    assert!(channel.offer(&json!({"id":3,"method":"item/fileChange/requestApproval","params":{"reason":"edit"}})).await);
    drop(replies);
    assert!(hub.list("s").await.is_empty());
}

#[tokio::test]
async fn native_interactions_round_trip() {
    use crate::engine::decision::Decisions;
    let schema = json!({"type":"object","required":["enabled","count","items"],"properties":{
        "enabled":{"type":"boolean"},"count":{"type":"integer","minimum":1,"maximum":3},
        "items":{"type":"array","minItems":1,"maxItems":1,"items":{"type":"string","enum":["a","b"]}}
    }});
    let form = json!({"action":"accept","content":{"enabled":true,"count":2,"items":["a"]}});
    let hub = Decisions::default();
    let (channel, mut replies) = hub.channel("s");
    for (request, decision, values, expected) in [
        (
            json!({"id":"n","method":"item/commandExecution/requestApproval","params":{"networkApprovalContext":{"host":"example.test"}}}),
            "deny",
            json!([]),
            json!({"decision":"decline"}),
        ),
        (
            json!({"id":"n","method":"item/commandExecution/requestApproval","params":{"kind":"writeStdin","command":"echo ok"}}),
            "approve",
            json!([]),
            json!({"decision":"accept"}),
        ),
        (
            json!({"id":"n","method":"item/commandExecution/requestApproval","params":{"command":"echo ok","availableDecisions":["acceptForSession","cancel"]}}),
            "cancel",
            json!([]),
            json!({"decision":"cancel"}),
        ),
        (
            json!({"id":"n","method":"item/fileChange/requestApproval","params":{"itemId":"f"}}),
            "approve",
            json!([]),
            json!({"decision":"accept"}),
        ),
        (
            json!({"id":"n","method":"item/permissions/requestApproval","params":{"permissions":{"network":{"enabled":true}}}}),
            "approve",
            json!([]),
            json!({"permissions":{"network":{"enabled":true}},"scope":"turn"}),
        ),
        (
            json!({"id":"n","method":"item/permissions/requestApproval","params":{"permissions":{"network":{"enabled":true}}}}),
            "deny",
            json!([]),
            json!({"permissions":{},"scope":"turn"}),
        ),
        (
            json!({"id":"n","method":"execCommandApproval","params":{"command":["echo","ok"]}}),
            "approve",
            json!([]),
            json!({"decision":"approved"}),
        ),
        (
            json!({"id":"n","method":"applyPatchApproval","params":{"fileChanges":{"file":{}}}}),
            "deny",
            json!([]),
            json!({"decision":{"denied":{"rejection":"Denied by owner"}}}),
        ),
        (
            json!({"id":"n","method":"item/tool/requestUserInput","params":{"questions":[{"id":"scope","question":"Choose"}]}}),
            "answer",
            json!(["Project"]),
            json!({"answers":{"scope":{"answers":["Project"]}}}),
        ),
        (
            json!({"id":"n","method":"mcpServer/elicitation/request","params":{"mode":"form","serverName":"lab","message":"Choose","requestedSchema":schema}}),
            "answer",
            json!(["2", "true", "[\"a\"]"]),
            form.clone(),
        ),
        (
            json!({"type":"control_request","request_id":"n","request":{"subtype":"elicitation","mcp_server_name":"lab","message":"Choose","requested_schema":schema}}),
            "answer",
            json!(["2", "true", "[\"a\"]"]),
            form,
        ),
        (
            json!({"type":"control_request","request_id":"n","request":{"subtype":"can_use_tool","tool_name":"ExitPlanMode","input":{"plan":"check"}}}),
            "approve",
            json!([]),
            json!({"behavior":"allow","updatedInput":{"plan":"check"}}),
        ),
        (
            json!({"type":"control_request","request_id":"n","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","input":{"questions":[{"question":"Pick","multiSelect":true}]}}}),
            "answer",
            json!(["A, B"]),
            json!({"behavior":"allow","updatedInput":{"questions":[{"question":"Pick","multiSelect":true}],"answers":{"Pick":"A, B"}}}),
        ),
        (
            json!({"id":"n","method":"session/request_permission","params":{"options":[{"kind":"allow_once","optionId":"one"},{"kind":"reject_once","optionId":"no"}]}}),
            "deny",
            json!([]),
            json!({"outcome":{"outcome":"selected","optionId":"no"}}),
        ),
    ] {
        assert!(channel.offer(&request).await);
        let posted = hub.list("s").await;
        let key = &posted[0]["request"];
        let op = |answers: Value| {
            decode(
                json!({"op":"resolve","session":"s","id":"one","request":key,
            "decision":decision,"answers":answers}),
            )
            .unwrap()
        };
        if decision == "cancel" {
            assert_eq!(posted[0]["decisions"], json!(["cancel"]));
        }
        for invalid in if decision == "cancel" {
            &["approve", "deny"][..]
        } else {
            &["cancel"][..]
        } {
            let forged = decode(json!({"op":"resolve","session":"s","id":"invalid","request":key,"decision":invalid})).unwrap();
            assert!(
                tokio::time::timeout(std::time::Duration::from_secs(1), hub.resolve(&forged))
                    .await
                    .unwrap()
                    .is_err()
            );
            assert_eq!(hub.list("s").await, posted);
        }
        if values.as_array().unwrap().len() == 3 {
            assert_eq!(posted[0]["questions"][2]["minItems"], 1);
            assert_eq!(posted[0]["questions"][2]["maxItems"], 1);
            assert!(hub.resolve(&op(json!(["2", "true", "[]"]))).await.is_err());
            assert!(
                hub.resolve(&op(json!(["5", "true", "[\"a\"]"])))
                    .await
                    .is_err()
            );
            assert_eq!(hub.list("s").await, posted);
        }
        let op = op(values);
        let accept = async {
            let reply = replies.recv().await.unwrap();
            let value = if request["type"] == "control_request" {
                &reply.body["response"]["response"]
            } else {
                &reply.body["result"]
            };
            assert_eq!(value, &expected);
            reply.ack.send(()).unwrap();
        };
        let (result, _) = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            tokio::join!(hub.resolve(&op), accept)
        })
        .await
        .unwrap();
        assert!(result.is_ok() && hub.list("s").await.is_empty());
    }
    for unsupported in [
        json!({"id":"n","method":"session/request_permission","params":{"options":[{"kind":"allow_always","optionId":"always"}]}}),
        json!({"id":"n","method":"mcpServer/elicitation/request","params":{"mode":"url","url":"https://example.test"}}),
        json!({"id":"n","method":"mcpServer/elicitation/request","params":{"mode":"form","message":"Login","serverName":"lab","requestedSchema":{"type":"object","properties":{"password":{"type":"string"}}}}}),
        json!({"id":"n","method":"account/chatgptAuthTokens/refresh"}),
        json!({"id":"n","method":"attestation/generate"}),
        json!({"id":"n","method":"item/tool/call"}),
    ] {
        assert!(!channel.offer(&unsupported).await);
    }
}

#[tokio::test]
async fn stream_sends_only_new_bytes_and_recovers_without_the_old_cursor() {
    let feed = crate::engine::live::Feed::default();
    let delta = |kind: &str, text: &str| feed.ingest(kind, &json!({"itemId":"step","delta":text}));
    let kind = "item/agentMessage/delta";
    delta(kind, &"文".repeat(16000));
    let initial = feed.poll(None, false).await;
    delta(kind, "完成");
    let next = feed.poll(initial["cursor"].as_str(), false).await;
    assert_eq!(next["parts"][0]["text"], "完成");
    assert_eq!(next["parts"][0]["append"], true);
    assert!(next.to_string().len() < 256);
    delta("item/reasoning/textDelta", "hidden");
    delta("item/commandExecution/outputDelta", "privileged");
    let owner = feed.poll(None, true).await;
    assert!(owner.to_string().contains("privileged"));
    assert!(!owner.to_string().contains("hidden"));
    let scoped = feed.poll(None, false).await;
    assert!(!scoped.to_string().contains("privileged"));
    for _ in 0..65 {
        delta(kind, "新");
    }
    let reset = feed.poll(initial["cursor"].as_str(), false).await;
    assert_eq!(reset["parts"][0]["append"], false);
    assert!(
        reset["parts"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("文")
    );
    delta(kind, &"界".repeat(15000));
    let clipped = feed.poll(reset["cursor"].as_str(), false).await;
    assert_eq!(clipped["parts"][0]["clipped"], true);
    assert_eq!(clipped["parts"][0]["append"], false);
    feed.ingest("turn/completed", &Value::Null);
    assert_eq!(feed.poll(None, true).await["parts"], json!([]));

    // Feed can be the only source of a plan's turn. Keep it on appends,
    // but never use a cursor to append across turns with reused item IDs.
    let plan = |turn: &str, text: &str| {
        feed.ingest(
            "item/plan/delta",
            &json!({"turnId":turn,"itemId":"step","delta":text}),
        );
    };
    plan("first", "a");
    let start = feed.poll(None, false).await;
    plan("first", "b");
    let more = feed.poll(start["cursor"].as_str(), false).await;
    let step = &more["parts"][0];
    assert_eq!(step["turn"], "first");
    assert_eq!(step["id"], start["parts"][0]["id"]);
    assert!(step.get("message_ref").is_none());
    assert_eq!(step["append"], true);
    assert_eq!(step["text"], "b");
    feed.ingest("turn/started", &Value::Null);
    plan("second", "c");
    let next = feed.poll(more["cursor"].as_str(), false).await;
    assert_eq!(next["parts"][0]["turn"], "second");
    assert_ne!(step["id"], next["parts"][0]["id"]);
    assert_eq!(next["parts"][0]["append"], false);
}

#[tokio::test]
async fn upload_validation_survives_chunk_boundaries() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let files = crate::engine::files::Uploads::default();
    let owner = Access::local();
    let chunk = |prev: &Value, bytes: &[u8], finish| Op::Upload {
        session: "task-a".into(),
        name: "sample".into(),
        data: STANDARD.encode(bytes),
        token: prev["token"].as_str().map(String::from),
        offset: prev["offset"].as_u64().unwrap_or_default() as usize,
        finish,
    };
    for (start, end) in [
        (&b"RIFF\0\0\0\0W"[..], &b"EBP"[..]),
        (&b"abcdefghijkl\xf0\x9f"[..], &b"\x92\xa1"[..]),
    ] {
        let first = files
            .append(&owner, &chunk(&Value::Null, start, false))
            .await
            .unwrap();
        files
            .append(&owner, &chunk(&first, end, true))
            .await
            .unwrap();
    }
    // Exercise the public limits independently of the implementation constants.
    let mut tokens = vec![];
    let mut prev = Value::Null;
    for i in 0..9 {
        prev = Value::Null;
        let mut block = vec![b'a' + i; 32 * 1024];
        for n in 0..128 {
            if n == 0 && (i == 0 || i == 8) {
                block[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
            }
            let finish = n == 127 && i != 8;
            prev = files
                .append(&owner, &chunk(&prev, &block, finish))
                .await
                .unwrap();
            block[..8].fill(b'a' + i);
        }
        tokens.push(prev["token"].clone());
    }
    let mut request = json!({"op":"send","session":"task-a","id":"max-batch","text":"check","attachments":tokens});
    assert!(
        decode(request.clone())
            .and_then(|op| op.validate())
            .is_err()
    );
    request["attachments"].as_array_mut().unwrap().pop();
    let op = decode(request).unwrap();
    op.validate().unwrap();
    let (prepared, _) = files.prepare(&owner, &op).await.unwrap();
    let mut rows = Vec::new();
    let mut data = json!({"type":"response_item","payload":{"type":"message","role":"user"}});
    data["payload"]["content"] = Value::Array(prepared.input());
    crate::engine::codex::record(&data, &mut rows);
    assert_eq!(rows[0]["text"], "check");
    let attachments = rows[0]["attachments"].as_array().unwrap();
    assert_eq!(attachments.len(), 8);
    for (file, part) in attachments.iter().zip(prepared.parts()) {
        assert_eq!(file["size"], 4 * 1024 * 1024);
        assert_eq!(file["id"], part.file["id"]);
    }
    // Reject an extra byte even before the final chunk.
    for bad in [
        chunk(&prev, b"y", false),
        chunk(&Value::Null, b"abcdefghijkl\0", false),
        chunk(&Value::Null, b"abcdefghijkl\xff", false),
        chunk(&Value::Null, b"\xc3", true),
    ] {
        assert_eq!(
            files.append(&owner, &bad).await.unwrap_err().to_string(),
            "BAD_ATTACHMENT"
        );
    }
}

#[tokio::test]
async fn upload_capacity_protects_pending_attachments() {
    let files = crate::engine::files::Uploads::default();
    let owner = Access::local();
    let root = tempdir().unwrap();
    let store = Store::open(&root.path().join("bridge.db")).unwrap();
    store
        .grant("phone".into(), "task-a".into(), true, false, 300)
        .await
        .unwrap();
    let phone = store.access("phone").await.unwrap();
    let part = decode(json!({"op":"upload","name":"note.txt","session":"task-a",
        "data":"YQ==","finish":true}))
    .unwrap();
    let mut tokens = Vec::new();
    files.append(&phone, &part).await.unwrap();
    for _ in 1..128 {
        let token = files.append(&owner, &part).await.unwrap();
        tokens.push(token["token"].as_str().unwrap().to_string());
    }
    assert_eq!(
        files.append(&owner, &part).await.unwrap_err().to_string(),
        "UPLOAD_FULL"
    );
    assert!(!files.reclaim_retired(&store).await);
    store.revoke("phone".into(), None).await.unwrap();
    assert!(files.reclaim_retired(&store).await);
    files.append(&owner, &part).await.unwrap();
    // The untouched first token must outlive the second, already used, token.
    files.submitted(&tokens[1..2]).await;
    files.append(&owner, &part).await.unwrap();
    let send = |i: usize| {
        decode(json!({"op":"send","session":"task-a","id":"m",
        "text":"","attachments":[tokens[i]]}))
        .unwrap()
    };
    files.prepare(&owner, &send(0)).await.unwrap();
    assert!(files.prepare(&owner, &send(1)).await.is_err());
    files.close("task-a").await;
    assert!(files.prepare(&owner, &send(0)).await.is_err());
}

#[tokio::test]
async fn uploads_require_same_session_peer_and_grant_and_cannot_inject_native_input() {
    let files = crate::engine::files::Uploads::default();
    let owner = Access::local();
    let part = decode(
        json!({"op":"upload","name":"input.txt","session":"codex-s","data":"YWJj","finish":true}),
    )
    .unwrap();
    let token = files.append(&owner, &part).await.unwrap()["token"].clone();
    let mut data =
        json!({"op":"send","session":"codex-s","id":"send","text":"","attachments":[token]});
    let op = decode(data.clone()).unwrap();
    op.validate().unwrap();
    assert_eq!(
        files.prepare(&owner, &op).await.unwrap().0.input()[0]["text"],
        "附件 input.txt\nabc"
    );
    let issued = crate::engine::files::Issued::default();
    let mut rows = Vec::new();
    crate::engine::codex::record(
        &json!({"type":"response_item","payload":{"type":"message","role":"user","content":[
            {"type":"input_image","image_url":"data:image/png;base64,iVBORw0KGgo="},
            {"type":"input_text","text":"inspect"}
        ]}}),
        &mut rows,
    );
    let view = project_view(snapshot(rows, None, false), false, false);
    let id = view["events"][0]["attachments"][0]["id"].as_str().unwrap();
    assert!(!view.to_string().contains("base64"));
    assert!(issued.read(&owner, "codex-s", id, 0, None).is_err());
    issued.show(&owner, "codex-s", &view);
    assert_eq!(
        issued.read(&owner, "codex-s", id, 0, None).unwrap()["data"],
        "iVBORw0KGgo="
    );
    let prefix = issued.read(&owner, "codex-s", id, 0, Some(1)).unwrap();
    assert_eq!(prefix["next"], 1);
    assert!(issued.read(&owner, "codex-t", id, 0, None).is_err());
    assert!(
        issued
            .read(&owner, "codex-s", id, usize::MAX, None)
            .is_err()
    );
    for other in [
        Access {
            peer: "phone".into(),
            ..owner.clone()
        },
        Access {
            revision: "new".into(),
            ..owner.clone()
        },
    ] {
        assert!(files.prepare(&other, &op).await.is_err());
        assert!(issued.read(&other, "codex-s", id, 0, None).is_err());
    }
    data["session"] = json!("codex-t");
    assert!(
        files
            .prepare(&owner, &decode(data.clone()).unwrap())
            .await
            .is_err()
    );
    data["parts"] = json!([{"type":"localImage","path":"untrusted"}]);
    assert!(decode(data).is_err());

    let mut local = vec![];
    crate::engine::codex::record(
        &json!({"type":"response_item","payload":{"type":"message","role":"user","content":[
            {"type":"localImage","path":""},
            {"type":"localImage","path":"image.png\u{7f}"},
            {"type":"localImage","path":"image.png"}
        ]}}),
        &mut local,
    );
    assert_eq!(
        local[0]["attachments"],
        json!([
            {"unavailable":true}, {"unavailable":true}, {"path":"image.png"}
        ])
    );

    // The old index used only bytes and caption. A unique label is usable,
    // but a collision in an upgraded database must leave ordinary prose alone.
    use crate::engine::files::{Labels, label_message, message_keys};
    let store = db();
    let mut events = vec![];
    crate::engine::codex::record(
        &json!({"type":"response_item","payload":{"type":"message","role":"user","content":[
            {"type":"input_text","text":"附件 input.txt\nabc"}
        ]}}),
        &mut events,
    );
    let signature = digest(serde_json::to_vec(&(vec![digest("abc")], "")).unwrap());
    for (name, attached) in [("input.txt", true), ("other.txt", false)] {
        let scopes = vec!["codex-s".to_string()];
        let labels = Labels {
            signature: signature.clone(),
            names: vec![name.into()],
        };
        store.remember_names(scopes.clone(), labels).await.unwrap();
        let mut event = events[0].clone();
        let keys = message_keys(&mut event).unwrap();
        let names = store
            .media_names(scopes, vec![keys])
            .await
            .unwrap()
            .remove(0);
        label_message(&mut event, names);
        assert_eq!(event["attachments"].is_array(), attached);
        assert_eq!(
            event["text"],
            if attached {
                ""
            } else {
                "附件 input.txt\nabc"
            }
        );
    }
}

#[tokio::test]
async fn persistent_device_requires_explicit_opt_in_and_can_be_revoked() {
    let storage = tempdir().unwrap();
    let path = storage.path().join("test.db");
    let store = Store::open(&path).unwrap();
    let flags = crate::store::GrantOptions {
        persistent: true,
        decide: true,
        ..Default::default()
    };
    store
        .grant_access("p".into(), Some("codex-s".into()), true, false, 3600, flags)
        .await
        .unwrap();
    drop(store);
    let store = Store::open(&path).unwrap();
    let devices = store.devices().await.unwrap();
    assert_eq!(devices[0]["persistent"], true);
    assert!(devices[0]["expires"].is_null());
    let a = store.access("p").await.unwrap();
    assert!(a.decide && !a.workspace && !a.interrupt && !a.files);
    let preset=decode(json!({"op":"send","session":"codex-s","text":"test","id":"mode","permission":"full_access"})).unwrap();
    assert!(!a.permits(&preset));
    for (profile, reviewer, policy, sandbox) in [
        ("user", "user", "on-request", "workspaceWrite"),
        ("auto_review", "auto_review", "on-request", "workspaceWrite"),
        ("full_access", "user", "never", "dangerFullAccess"),
    ] {
        let request=decode(json!({"op":"send","session":"codex-s","text":"test","id":"profile","permission":profile})).unwrap();
        request.validate().unwrap();
        let mut params = json!({});
        use crate::engine::codex::{Preset, apply_permission};
        let mut preset = Preset::new(request.permission().unwrap());
        apply_permission(&mut params, request.reviewer(), Some(&preset));
        assert_eq!(params["sandboxPolicy"]["type"], sandbox);
        assert_eq!(params["approvalPolicy"], policy);
        assert_eq!(params["approvalsReviewer"], reviewer);
        let mut opened = json!({"sandbox":params["sandboxPolicy"],"approvalPolicy":policy});
        assert!(preset.confirmed(&opened));
        use crate::engine::codex::reviewer_compatible;
        assert!(reviewer_compatible(&opened, reviewer));
        opened["approvalsReviewer"] = json!(reviewer);
        assert!(reviewer_compatible(&opened, reviewer));
        opened["approvals_reviewer"] = json!("guardian_subagent");
        assert_eq!(
            reviewer_compatible(&opened, reviewer),
            reviewer == "auto_review"
        );
        if profile != "full_access" {
            for network in [json!(true), json!("true"), Value::Null] {
                opened["sandbox"]["networkAccess"] = network;
                assert!(!preset.confirmed(&opened));
            }
            for status in ["ready", "notConfigured", "updateRequired"] {
                let mut p = Preset::new(profile);
                p.check_windows(&json!({"status":status})).unwrap();
                let mut open = json!({});
                p.open(&mut open);
                apply_permission(&mut params, request.reviewer(), Some(&p));
                let (mode, policy) = if status == "ready" {
                    ("workspace-write", "workspaceWrite")
                } else {
                    ("read-only", "readOnly")
                };
                assert_eq!(open["sandbox"], mode);
                assert_eq!(
                    params["sandboxPolicy"],
                    json!({"type":policy,"networkAccess":false})
                );
                assert_eq!(params["approvalPolicy"], "on-request");
                assert_eq!(params["approvalsReviewer"], reviewer);
            }
            assert!(preset.check_windows(&json!({"status":"unknown"})).is_err());
        }
    }
    assert!(
        store
            .scope("p".into(), false, true, None, true, None)
            .await
            .is_err()
    );
    store
        .grant_access(
            "whole".into(),
            None,
            true,
            false,
            3600,
            crate::store::GrantOptions {
                scope_root: "*".into(),
                workspace: true,
                decide: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(!store.access("whole").await.unwrap().permits(&preset));
    store
        .scope("whole".into(), true, true, None, true, None)
        .await
        .unwrap();
    let allowed = store.access("whole").await.unwrap();
    assert!(allowed.permits(&preset));
    store
        .scope(
            "whole".into(),
            true,
            true,
            None,
            false,
            Some(allowed.revision.clone()),
        )
        .await
        .unwrap();
    // An older editor must not restore revoked sandbox rights while changing files.
    let stale = store
        .scope(
            "whole".into(),
            true,
            true,
            Some(Default::default()),
            true,
            Some(allowed.revision.clone()),
        )
        .await
        .unwrap_err();
    assert_eq!(stale.to_string(), "STALE_GRANT");
    assert!(!store.access("whole").await.unwrap().files);
    assert!(store.check(&allowed).await.is_err());
    assert!(!store.access("whole").await.unwrap().permits(&preset));
    store.revoke("p".into(), None).await.unwrap();
    assert!(store.check(&a).await.is_err());
}

#[tokio::test]
async fn workspace_pairing_has_no_implicit_session_or_cross_project_fallback() {
    let temp = tempdir().unwrap();
    let path = temp.path().join("store.db");
    let db = Store::open(&path).unwrap().for_project(temp.path());
    assert!(
        db.grant_access("p".into(), None, false, false, 90, Default::default())
            .await
            .is_err()
    );
    db.grant_access(
        "p".into(),
        None,
        false,
        false,
        90,
        crate::store::GrantOptions {
            workspace: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let a = db.access("p").await.unwrap();
    assert!(a.workspace && a.session.is_none() && !a.permits(&send("s", "m", "test")));
    assert!(
        db.scope("p".into(), false, false, None, false, None)
            .await
            .is_err()
    );
    let other = Store::open(&path)
        .unwrap()
        .for_project(&temp.path().join("other"));
    assert!(other.access("p").await.is_err());
    assert!(
        other
            .scope("p".into(), true, false, None, false, None)
            .await
            .is_err()
    );
    assert_eq!(other.devices().await.unwrap(), json!([]));
    db.revoke("p".into(), None).await.unwrap();
    assert!(db.check(&a).await.is_err());
}

#[tokio::test]
async fn windows_engine_discovery() {
    use crate::platform::engines::{InventoryCache, Layout, distributions};
    let tmp = tempdir().unwrap();
    let bin = tmp.path().join("npm 空格");
    let app = tmp.path().join("OpenAI.Codex/app");
    let create = |file: &std::path::Path| {
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, b"discovery must not execute this").unwrap();
    };
    let mut dirs = Layout {
        search: vec![".".into(), bin.clone()],
        ..Default::default()
    };
    let report = |dirs: &Layout| dirs.inspect().remove("codex").unwrap();
    assert_eq!(report(&dirs).report(false)["status"], "not_found");
    let other = tmp.path().join("unrelated");
    create(&other.join("resources/app.asar"));
    dirs.search.push(other);
    assert_eq!(report(&dirs).report(false)["status"], "not_found");
    create(&bin.join("codex.cmd"));
    create(&bin.join("codex.ps1"));
    assert_eq!(
        report(&dirs).program().unwrap_err().to_string(),
        "HARNESS_WRAPPER_ONLY"
    );
    dirs.desktop.push(app.clone());
    create(&app.join("Codex.exe"));
    create(&app.join("resources/app.asar"));
    dirs.search.push(app.clone());
    assert_eq!(
        report(&dirs).program().unwrap_err().to_string(),
        "HARNESS_DESKTOP_ONLY"
    );
    let bundled = app.join("resources/codex.exe");
    create(&bundled);
    assert_eq!(report(&dirs).program().unwrap(), bundled);
    let (arch, target) = if cfg!(target_arch = "aarch64") {
        ("arm64", "aarch64")
    } else {
        ("x64", "x86_64")
    };
    let nested=bin.join(format!("node_modules/@openai/codex/node_modules/@openai/codex-win32-{arch}/vendor/{target}-pc-windows-msvc/bin/codex.exe"));
    create(&nested);
    // Desktop resources are fallback candidates, even if the GUI is on PATH.
    assert_eq!(report(&dirs).program().unwrap(), nested);
    let npm = report(&dirs);
    assert_eq!(npm.program().unwrap(), nested);
    assert_eq!(npm.report(true)["selected"], "npm");
    assert!(npm.report(false).get("path").is_none());
    assert!(
        npm.report(false)["sources"]
            .as_array()
            .unwrap()
            .contains(&json!("desktop"))
    );
    let native = bin.join("codex.exe");
    create(&native);
    assert_eq!(report(&dirs).program().unwrap(), native);
    // A PATH entry may point straight at the bundled CLI or npm vendor bin.
    // Neither should outrank a standalone CLI later on PATH.
    let mut direct = Layout {
        search: vec![
            app.join("resources"),
            nested.parent().unwrap().to_owned(),
            bin.clone(),
        ],
        ..Default::default()
    };
    assert_eq!(report(&direct).program().unwrap(), native);
    direct.overrides.insert("codex", bundled.clone());
    assert_eq!(report(&direct).program().unwrap(), bundled);
    direct.overrides.clear();
    direct.search.pop();
    assert_eq!(report(&direct).program().unwrap(), nested);
    direct.search.pop();
    assert_eq!(report(&direct).report(false)["selected"], "desktop");
    // A registered GUI without app.asar is still not a native CLI, even
    // if the spelling kept by the installer differs from the PATH entry.
    let gui = tmp.path().join("registered");
    create(&gui.join("codex.exe"));
    direct.search.insert(0, gui);
    direct.desktop.push(tmp.path().join("REGISTERED"));
    assert_eq!(report(&direct).program().unwrap(), bundled);
    let cache = InventoryCache::default();
    let initial = dirs.clone();
    let first = cache.read(None, move || initial).await.unwrap();
    let still = cache
        .read(Some("codex"), || panic!("unexpected rescan"))
        .await
        .unwrap();
    assert!(std::sync::Arc::ptr_eq(&first, &still));
    std::fs::remove_file(&native).unwrap();
    std::fs::create_dir(&native).unwrap();
    let changed = dirs.clone();
    let refreshed = cache.read(Some("codex"), move || changed).await.unwrap();
    assert_eq!(refreshed["codex"].program().unwrap(), nested);
    assert_eq!(first["codex"].program().unwrap(), native);
    dirs.overrides.insert("codex", bin.join("codex.cmd"));
    assert_eq!(
        report(&dirs).program().unwrap_err().to_string(),
        "HARNESS_BAD_PATH"
    );
    let data: Vec<_> = "\u{feff}Ubuntu\r\ndocker-desktop\r\nDebian\r\n"
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    assert_eq!(distributions(&data), ["Ubuntu", "Debian"]);
    assert_eq!(distributions(b"Ubuntu\n--bad\n"), ["Ubuntu"]);

    // A custom npm prefix may not yet be in the desktop process's PATH.
    let prefix = tmp.path().join("npm global");
    create(&prefix.join("claude.ps1"));
    let layout = Layout {
        npm: vec![prefix.clone()],
        ..Default::default()
    };
    assert_eq!(
        layout.inspect()["claude"]
            .program()
            .unwrap_err()
            .to_string(),
        "HARNESS_WRAPPER_ONLY"
    );
    let claude = prefix.join(format!(
        "node_modules/@anthropic-ai/claude-code-win32-{arch}/claude.exe"
    ));
    create(&claude);
    let codex = prefix.join(format!(
        "node_modules/@openai/codex-win32-{arch}/vendor/{target}-pc-windows-msvc/codex/codex.exe"
    ));
    create(&codex);
    assert_eq!(layout.inspect()["claude"].program().unwrap(), claude);
    assert_eq!(layout.inspect()["codex"].program().unwrap(), codex);
    let installed = prefix.join("node_modules/@anthropic-ai/claude-code/bin/claude.exe");
    create(&installed);
    std::fs::remove_file(&claude).unwrap();
    assert_eq!(
        layout.inspect()["claude"].report(false)["status"],
        "incomplete"
    );
    std::fs::write(&installed, b"MZ fixture").unwrap();
    assert_eq!(layout.inspect()["claude"].program().unwrap(), installed);
    // The active npm prefix precedes a stale global installation. Among
    // PATH entries, the wrapper's payload and a direct vendor bin keep order.
    let mut active = layout.clone();
    let alias = bin.join("node_modules/@Anthropic-AI/Claude-Code/bin/claude.exe");
    active.search.extend([
        bin.clone(),
        codex.parent().unwrap().to_owned(),
        alias.parent().unwrap().to_owned(),
    ]);
    create(&alias);
    let current = active.inspect();
    assert_eq!(current["codex"].program().unwrap(), nested);
    assert_eq!(current["claude"].program().unwrap(), installed);
    std::fs::write(&alias, b"MZ fixture").unwrap();
    active.search.swap(0, 1);
    let refreshed = active.inspect();
    assert_eq!(refreshed["codex"].program().unwrap(), codex);
    assert_eq!(refreshed["claude"].program().unwrap(), alias);
    let agy = bin.join("agy.exe");
    create(&agy);
    assert_eq!(dirs.inspect()["antigravity"].program().unwrap(), agy);

    // A GUI launched before installation has none of the new PATH entries.
    // Exercise the same profile layout as Windows on all three CI systems.
    let profile = tmp.path().join("user");
    let local = tmp.path().join("redirected local");
    let standalone = local.join("Programs/OpenAI/Codex/bin/codex.exe");
    let google = local.join("agy/bin/agy.exe");
    let anthropic = profile.join(".local/bin/claude.exe");
    let mut user = Layout::default();
    user.add_user_paths(&profile, |key| {
        (key == "LOCALAPPDATA").then(|| local.clone())
    });
    for file in [&standalone, &google, &anthropic] {
        create(file);
    }
    for (key, expected) in [
        ("codex", &standalone),
        ("claude", &anthropic),
        ("antigravity", &google),
    ] {
        let inventory = user.inspect();
        assert_eq!(inventory[key].program().unwrap(), *expected);
        assert!(inventory[key].report(false).get("path").is_none());
    }
    user.search.insert(0, bin.clone());
    assert_eq!(user.inspect()["antigravity"].program().unwrap(), agy);
    std::fs::remove_file(&anthropic).unwrap();
    create(&local.join("agy/bin/claude.exe"));
    assert_eq!(
        user.inspect()["claude"].report(false)["status"],
        "not_found"
    );
    let link = local.join("Microsoft/WinGet/Links/claude.exe");
    create(&link);
    assert_eq!(user.inspect()["claude"].program().unwrap(), link);

    // Keep inherited PATH first, then prefer active manager directories
    // over executable leftovers at their default locations.
    let home = tmp.path();
    let mut layout = Layout::default();
    layout.search.push(home.join("path"));
    layout.add_user_paths(home, |name| {
        matches!(
            name,
            "VOLTA_HOME" | "BUN_INSTALL" | "PNPM_HOME" | "NVM_SYMLINK" | "npm_config_prefix"
        )
        .then(|| home.join(name))
    });
    for dir in [
        ".bun/bin",
        "PNPM_HOME/bin",
        "BUN_INSTALL/bin",
        "VOLTA_HOME/bin",
        "path",
    ] {
        let file = home.join(dir).join("agy.exe");
        create(&file);
        assert_eq!(layout.inspect()["antigravity"].program().unwrap(), file);
    }
    for dir in ["AppData/Roaming/npm", "NVM_SYMLINK", "npm_config_prefix"] {
        let file = home
            .join(dir)
            .join("node_modules/@anthropic-ai/claude-code/bin/claude.exe");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, b"MZ fixture").unwrap();
        assert_eq!(layout.inspect()["claude"].program().unwrap(), file);
    }
}

#[test]
fn page_reuse_requires_the_same_authorized_prefix() {
    let original = json!([{"kind":"text","role":"user","text":"a"}]);
    let mut page = json!({"events":original,"before":8});
    page_delta(&mut page, "0", "grant", "log-a", None);
    let stamp = page["event_version"].as_str().unwrap();
    let next = json!({"events":[original[0],{"kind":"text","text":"b"}],"pending":[{"id":"fresh"}],"before":7});
    let mut delta = next.clone();
    page_delta(&mut delta, stamp, "grant", "log-a", None);
    assert_eq!(delta["reused_events"], 1);
    assert_eq!(delta["events"], json!([next["events"][1]]));
    assert_eq!(delta["pending"], next["pending"]);
    assert_eq!(delta["before"], 7);
    for (grant, session, before) in [
        ("replacement", "log-a", None),
        ("grant", "log-b", None),
        ("grant", "log-a", Some(10)),
    ] {
        let mut fresh = next.clone();
        page_delta(&mut fresh, stamp, grant, session, before);
        assert!(fresh["reused_events"].is_null());
        assert_eq!(fresh["events"], next["events"]);
    }
    let mut changed = next.clone();
    changed["events"][0]["text"] = json!("changed");
    page_delta(&mut changed, stamp, "grant", "log-a", None);
    assert!(changed["reused_events"].is_null());
    assert_eq!(changed["events"].as_array().unwrap().len(), 2);
}
