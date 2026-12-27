//! Guide: docs/components/relay.md
use crate::{
    ledger::{Ledger, now},
    router::{self, Bus, Event, Session},
};
use iroh_base::{EndpointId as Id, SecretKey};
use iroh_relay::protos::relay::Datagrams;
use serde_json::{Value, json};
use tokio::sync::oneshot;

fn id(n: u8) -> Id {
    SecretKey::from_bytes(&[n; 32]).public()
}
fn invite() -> Value {
    json!({"op":"invite","label":"example","days":1,"redeem_days":1,"phones":1,"bytes":90000,"bps":5000000})
}
fn enroll(db: &mut Ledger, host: Id, phone: Id, t: u64) -> String {
    let offer = db.control(id(1), invite(), t).unwrap();
    let request = json!({"op":"redeem","token":offer["token"]});
    let member = db.control(host, request.clone(), t).unwrap();
    assert_eq!(
        db.control(host, request.clone(), t + 1).unwrap()["until"],
        member["until"]
    );
    assert!(db.control(id(10), request, t).is_err());
    let ticket = db.control(host, json!({"op":"ticket"}), t).unwrap();
    let claim = json!({"op":"claim","host":host,"token":ticket["token"]});
    db.control(phone, claim.clone(), t).unwrap();
    assert!(db.control(id(10), claim, t).is_err());
    db.control(
        host,
        json!({"op":"approve","phone":phone,"token":ticket["token"],"until":t+100000}),
        t,
    )
    .unwrap();
    offer["id"].as_str().unwrap().to_owned()
}

#[test]
fn deadlines_revocation_and_replacement_preserve_the_original_grant() {
    let dir = tempfile::tempdir().unwrap();
    let mut db = Ledger::open(&dir.path().join("members"), id(1), 1 << 26).unwrap();
    let t = 100;
    let offer = db.control(id(1), invite(), t).unwrap();
    let redeem = json!({"op":"redeem","token":offer["token"]});
    assert!(db.control(id(3), redeem.clone(), t + 86400).is_err());
    db.control(id(1), json!({"op":"void","id":offer["id"]}), t)
        .unwrap();
    assert!(db.control(id(3), redeem, t).is_err());
    let mid = enroll(&mut db, id(2), id(3), t);
    assert!(db.members[&mid].route(id(3), id(2), t + 86399));
    assert!(!db.members[&mid].route(id(2), id(3), t + 86400));
    db.charge(&mid, id(3), 400, t).unwrap();
    let before = db.control(id(1), json!({"op":"overview"}), t).unwrap();
    let revision = &before["members"][0]["binding_revision"];
    let replace = json!({"op":"replace","id":mid,"if_binding_revision":revision});
    let replaced = db.control(id(1), replace.clone(), t + 5).unwrap();
    assert!(db.owner_of(id(3), t + 5).is_none());
    let overview = json!({"op":"overview"});
    let stale = db.control(id(1), overview.clone(), t + 86400).unwrap();
    assert_eq!(stale["members"][0]["state"], "expired");
    assert_eq!(stale["members"][0]["unclaimed"], true);
    let reissue = json!({"op":"reissue","id":mid});
    assert!(db.control(id(1), reissue.clone(), t + 86400).is_err());
    assert!(db.control(id(2), reissue.clone(), t + 6).is_err());
    let fresh = db.control(id(1), reissue.clone(), t + 6).unwrap();
    let old = json!({"op":"redeem","token":replaced["token"]});
    assert!(db.control(id(4), old, t + 6).is_err());
    let m = db
        .control(id(4), json!({"op":"redeem","token":fresh["token"]}), t + 6)
        .unwrap();
    assert!(db.control(id(1), reissue, t + 6).is_err());
    assert_eq!(m["used"], 400);
    assert_eq!(m["until"], t + 86400);
    assert!(m.get("unclaimed").is_none());
    assert!(m.get("binding_revision").is_none());
    // A second confirmation for the previous computer cannot unbind the new one.
    assert_eq!(
        db.control(id(1), replace, t + 6).unwrap_err().to_string(),
        "STALE_MEMBER"
    );
    let current = db.control(id(1), overview, t + 6).unwrap();
    assert_eq!(current["members"][0]["unclaimed"], false);
    let first = db.control(id(4), json!({"op":"ticket"}), t + 6).unwrap();
    assert!(
        db.control(
            id(5),
            json!({"op":"claim","host":id(4),"token":first["token"]}),
            t + 126
        )
        .is_err()
    );
}

#[test]
fn shared_budget_survives_crash_and_refunds_only_unused_reservations() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("members");
    let open = || Ledger::open(&path, id(1), 100000).unwrap();
    let mut db = open();
    let a = enroll(&mut db, id(2), id(3), 10);
    let b = enroll(&mut db, id(4), id(5), 10);
    db.charge(&a, id(3), 1024, 10).unwrap();
    drop(db);
    let mut db = open();
    assert_eq!(
        db.control(id(2), json!({"op":"usage"}), 10).unwrap()["used"],
        65536
    );
    db.charge(&a, id(3), 24464, 10).unwrap();
    assert!(db.charge(&a, id(3), 1, 10).is_err());
    db.charge(&b, id(5), 1000, 10).unwrap();
    db.settle().unwrap();
    drop(db);
    let mut db = open();
    assert_eq!(
        db.control(id(4), json!({"op":"usage"}), 10).unwrap()["used"],
        1000
    );
    assert!(db.charge(&b, id(5), 9001, 10).is_err());
    db.charge(&b, id(5), 9000, 10).unwrap();
}
async fn control(bus: &Bus, key: Id, v: Value) -> anyhow::Result<Value> {
    let (tx, rx) = oneshot::channel();
    bus.send(Event::Control(key, v, tx)).await.unwrap();
    rx.await.unwrap()
}
async fn open(bus: &Bus, n: u8) -> Session {
    let (tx, rx) = oneshot::channel();
    bus.send(Event::Open(id(n), n as u64, tx)).await.unwrap();
    rx.await.unwrap().unwrap()
}
#[tokio::test]
async fn simultaneous_claims_and_live_route_isolation() {
    let dir = tempfile::tempdir().unwrap();
    let mut db = Ledger::open(&dir.path().join("members"), id(1), 1 << 26).unwrap();
    let t = now();
    let a = enroll(&mut db, id(2), id(3), t);
    enroll(&mut db, id(4), id(5), t);
    let (bus, task) = router::start(db, 5000000);
    let offer = control(&bus, id(1), invite()).await.unwrap();
    let request = json!({"op":"redeem","token":offer["token"]});
    let (x, y) = tokio::join!(
        control(&bus, id(6), request.clone()),
        control(&bus, id(7), request)
    );
    assert_ne!(x.is_ok(), y.is_ok());
    let (mut first, mut second, third, mut fourth) = (
        open(&bus, 2).await,
        open(&bus, 3).await,
        open(&bus, 4).await,
        open(&bus, 5).await,
    );
    for (src, dst) in [(2, 5), (2, 3), (4, 5)] {
        bus.send(Event::Packet(
            id(src),
            src as u64,
            id(dst),
            Datagrams::from(&[7; 10]),
        ))
        .await
        .unwrap();
    }
    let queued = second.queue.recv().await.unwrap();
    assert!(queued.valid());
    control(&bus, id(1), json!({"op":"revoke","id":a}))
        .await
        .unwrap();
    assert!(!queued.valid());
    assert!(first.stop.changed().await.is_err());
    assert!(second.stop.changed().await.is_err());
    assert!(fourth.queue.recv().await.unwrap().valid());
    assert!(fourth.queue.try_recv().is_err() && third.stop.has_changed().is_ok());
    assert_eq!(
        control(&bus, id(4), json!({"op":"usage"})).await.unwrap()["used"],
        10
    );
    bus.send(Event::Shutdown).await.unwrap();
    task.await.unwrap().unwrap();
}
