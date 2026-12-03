"""In-App Pop-up Notifications: plan, send (ExtraHand notification API mocked), test-mode guard, worker."""

import pytest
from sqlalchemy import delete

from marketing import notify_client, popups
from marketing.database import ad_popups, engine, init_advestiment_db


@pytest.fixture
def notify(monkeypatch, db):
    """ExtraHand connected; sends and searches recorded instead of made."""
    init_advestiment_db()
    with engine.begin() as conn:
        conn.execute(delete(ad_popups))
    popups.set_mode("test")
    sent, fail = [], {"on": False}
    monkeypatch.setattr(notify_client, "connected", lambda: True)

    def fake_send(audience, target, title, message, **kw):
        if fail["on"]:
            raise notify_client.NotifyError("ExtraHand answered 500: boom")
        sent.append({"audience": audience, "target": target, "title": title, **kw})
        return {"campaign_id": f"c{len(sent)}", "recipient_count": len(kw.get("user_ids") or []) or 42, "status": "sending"}

    monkeypatch.setattr(notify_client, "send", fake_send)
    monkeypatch.setattr(notify_client, "campaigns", lambda limit=100: {})
    monkeypatch.setattr(notify_client, "search", lambda audience, **kw: {"users": [{"uid": "u1", "name": "A", "phone": "9", "role": audience}],
                                                                           "total": 37, "page": 1, "pages": 1})
    return sent, fail


CITY = {"city": "Siddipet", "state": "Telangana", "audience": "customer", "target": "city", "date": "2026-12-05",
        "send_time": "09:30", "title": "New offer", "message": "20% off"}


def test_plan_list_update_delete(client, notify):
    made = client.post("/api/advestiment/popups", json=CITY).json()
    assert made["status"] == "scheduled" and made["send_time"] == "09:30"
    client.post("/api/advestiment/popups", json={**CITY, "date": "2027-01-02"})
    dec = client.get("/api/advestiment/popups", params={"city": "Siddipet", "year": 2026, "month": 12}).json()
    assert [p["id"] for p in dec] == [made["id"]]
    assert client.put(f"/api/advestiment/popups/{made['id']}", json={"title": " More "}).json()["title"] == "More"
    assert client.post("/api/advestiment/popups", json={**CITY, "date": "2026-02-30"}).status_code == 400
    assert client.post("/api/advestiment/popups", json={**CITY, "target": "area"}).status_code == 400  # no area
    assert client.post("/api/advestiment/popups", json={**CITY, "audience": "helper"}).status_code == 400  # helpers: work area
    assert client.delete(f"/api/advestiment/popups/{made['id']}").json()["ok"]
    assert client.delete(f"/api/advestiment/popups/{made['id']}").status_code == 404


def test_test_mode_blocks_city_sends_until_live(client, notify):
    sent, _ = notify
    made = client.post("/api/advestiment/popups", json=CITY).json()
    res = client.post(f"/api/advestiment/popups/{made['id']}/send")
    assert res.status_code == 400 and "Test mode" in res.json()["detail"] and sent == []

    client.put("/api/advestiment/popups/settings", json={"mode": "live"})
    done = client.post(f"/api/advestiment/popups/{made['id']}/send").json()
    assert done["status"] == "sent" and done["campaign_id"] == "c1" and done["recipient_count"] == 42
    assert sent[0]["target"] == "city" and sent[0]["city"] == "Siddipet"
    assert client.post(f"/api/advestiment/popups/{made['id']}/send").status_code == 409  # never twice
    assert client.put(f"/api/advestiment/popups/{made['id']}", json={"title": "x"}).status_code == 409


def test_send_now_to_selected_users_works_in_test_mode(client, notify):
    sent, fail = notify
    body = {"audience": "helper", "target": "selected", "title": "Hi", "message": "Test",
            "recipients": [{"uid": "u1", "name": "Ravi", "phone": "98480"}]}
    done = client.post("/api/advestiment/popups/send-now", json=body).json()
    assert done["status"] == "sent" and done["recipients"][0]["name"] == "Ravi" and sent[0]["user_ids"] == ["u1"]

    many = {**body, "recipients": [{"uid": f"u{i}"} for i in range(6)]}
    assert client.post("/api/advestiment/popups/send-now", json=many).status_code == 400
    fail["on"] = True
    assert client.post("/api/advestiment/popups/send-now", json=body).json()["status"] == "failed"
    monkeypatch_campaigns = {"c1": {"delivered": 1, "failed": 0, "recipients": 1, "status": "sent", "reason": ""}}
    notify_client.campaigns = lambda limit=100: monkeypatch_campaigns  # restored by the fixture's monkeypatch below
    popups._delivery_cache["at"] = 0
    hist = client.get("/api/advestiment/popups/history").json()
    assert hist["delivery"]["c1"]["delivered"] == 1
    statuses = [p["status"] for p in hist["items"]]
    assert statuses == ["failed", "failed", "sent"]
    # Sends to specific users stay out of the city calendars
    assert client.get("/api/advestiment/popups", params={"city": ""}).json() == []


def test_worker_sends_due_and_marks_missed(client, notify, monkeypatch):
    sent, _ = notify
    popups.set_mode("live")
    from datetime import datetime
    monkeypatch.setattr(popups, "_now_ist", lambda: datetime(2026, 12, 5, 10, 0, tzinfo=popups.IST))
    due = client.post("/api/advestiment/popups", json=CITY).json()  # 09:30 today
    later = client.post("/api/advestiment/popups", json={**CITY, "send_time": "18:00"}).json()
    old = client.post("/api/advestiment/popups", json={**CITY, "date": "2026-12-04"}).json()
    popups.run_popups()
    by_id = {p["id"]: p["status"] for p in client.get("/api/advestiment/popups/history").json()["items"]}
    assert by_id == {due["id"]: "sent", later["id"]: "scheduled", old["id"]: "missed"} and len(sent) == 1


def test_search_and_reach(client, notify):
    assert client.get("/api/advestiment/popups/recipients", params={"audience": "customer"}).status_code == 400
    res = client.get("/api/advestiment/popups/recipients", params={"audience": "customer", "search": "98480"}).json()
    assert res["users"][0]["uid"] == "u1"
    assert client.get("/api/advestiment/popups/reach", params={"audience": "customer", "target": "city", "city": "Siddipet"}).json() == {"total": 37}


def test_city_switched_off_holds_its_popups(client, notify):
    sent, _ = notify
    popups.set_mode("live")
    out = client.put("/api/advestiment/popups/cities", json={"city": " siddipet ", "on": False}).json()
    assert out["off"] == ["siddipet"] and out["cities"]["siddipet"]["on"] is False
    made = client.post("/api/advestiment/popups", json=CITY).json()
    r = client.post(f"/api/advestiment/popups/{made['id']}/send")
    assert r.status_code == 400 and "off for Siddipet" in r.json()["detail"] and not sent
    # Picked by hand (Send to Users): still goes out
    hand = {**CITY, "target": "selected", "recipients": [{"uid": "u1"}]}
    assert client.post("/api/advestiment/popups/send-now", json=hand).json()["status"] == "sent"
    # Another city is not touched; on again → sends
    assert client.post("/api/advestiment/popups/send-now", json={**CITY, "city": "Warangal"}).json()["status"] == "sent"
    out = client.put("/api/advestiment/popups/cities", json={"city": "Siddipet", "on": True}).json()
    assert out["off"] == [] and out["cities"]["siddipet"]["on"] and out["cities"]["siddipet"]["sent"] == 1
    assert out["cities"]["siddipet"]["planned"] == 1
    assert client.post(f"/api/advestiment/popups/{made['id']}/send").json()["status"] == "sent"


def test_city_off_holds_task_popups(client, notify):
    from marketing import assign_popups
    from tests.factories import make_ticket
    from app.database import SessionLocal

    popups.set_city("Hyderabad", False)
    with SessionLocal() as db:
        t = make_ticket(db, id="tc", customer_id="cust", city="Hyderabad")
        db.commit()
        row = assign_popups.notify_customer(t)
    assert row["status"] == "failed" and "off for Hyderabad" in row["error"] and not notify[0]
