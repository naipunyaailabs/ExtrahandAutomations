"""Helper assigned: pop-up to the customer when a helper is assigned to their task (ExtraHand send mocked)."""

from datetime import timedelta

import pytest
from sqlalchemy import delete

from app.models import utcnow
from marketing import assign_popups, notify_client, popups
from marketing.database import ad_popups, engine, init_advestiment_db
from tests.factories import make_ticket


@pytest.fixture
def sent(monkeypatch, db):
    init_advestiment_db()
    with engine.begin() as conn:
        conn.execute(delete(ad_popups))
    popups.set_mode("test")  # one customer per pop-up: allowed in Test mode too
    assign_popups._last_run["at"] = 0.0
    out = []
    monkeypatch.setattr(notify_client, "connected", lambda: True)

    def fake_send(audience, target, title, message, **kw):
        out.append({"audience": audience, "target": target, "title": title, "message": message, **kw})
        return {"campaign_id": f"c{len(out)}", "recipient_count": 1, "status": "sending"}

    monkeypatch.setattr(notify_client, "send", fake_send)
    monkeypatch.setattr(notify_client, "campaigns", lambda limit=100: {})
    popups._delivery_cache.update(at=0.0, data={}, error="")
    return out


def _run():
    assign_popups._last_run["at"] = 0.0
    return assign_popups.run_assign_popups()


def test_off_by_default_then_once_per_helper(client, db, sent, monkeypatch):
    make_ticket(db, id="old", customer_id="cust0", assigned_at=utcnow() - timedelta(hours=1))
    db.commit()
    assert _run() == 0  # switch off
    assert client.put("/api/advestiment/popups/helper-assigned", json={"active": True}).json()["active"]
    assert _run() == 0  # assigned before the switch: never told

    t = make_ticket(db, id="t2", customer_id="cust1", customer_name="Laya Reddy", assignee_name="Ramadevi",
                    category="cleaning", assigned_at=utcnow() + timedelta(seconds=1))
    db.commit()
    assert _run() == 1
    assert sent[0]["audience"] == "customer" and sent[0]["target"] == "selected" and sent[0]["user_ids"] == ["cust1"]
    assert sent[0]["title"] == "Your helper is assigned"
    assert sent[0]["message"].startswith("Ramadevi will do your Cleaning work")
    assert _run() == 0  # same helper: not again

    page = client.get("/api/tickets/t2").json()["customer_popup"]
    assert page["status"] == "sent" and page["delivery"] == "sent" and page["campaign_id"] == "c1"

    # ExtraHand reports it reached the phone
    popups._delivery_cache.update(at=0.0)
    monkeypatch.setattr(notify_client, "campaigns", lambda limit=100: {
        "c1": {"delivered": 1, "failed": 0, "recipients": 1, "status": "done", "reason": ""}})
    import time

    for _ in range(50):  # read in the background: the task page never waits for ExtraHand
        if client.get("/api/tickets/t2").json()["customer_popup"]["delivery"] == "delivered":
            break
        time.sleep(0.05)
    assert client.get("/api/tickets/t2").json()["customer_popup"]["delivery"] == "delivered"

    # Another helper takes it: the customer is told again
    t.assignee_id, t.assignee_name = "h2", "Mamatha"
    db.commit()
    assert _run() == 1 and sent[1]["message"].startswith("Mamatha")


def test_no_customer_id_is_saved_as_not_sent(client, db, sent):
    client.put("/api/advestiment/popups/helper-assigned", json={"active": True})
    make_ticket(db, id="t3", customer_id=None, assigned_at=utcnow() + timedelta(seconds=1))
    db.commit()
    assert _run() == 1 and not sent
    page = client.get("/api/tickets/t3").json()["customer_popup"]
    assert page["status"] == "failed" and page["delivery"] == "not_sent" and "id is not known" in page["error"]


def test_task_page_never_waits_for_extrahand(client, db, sent, monkeypatch):
    import threading
    import time

    client.put("/api/advestiment/popups/helper-assigned", json={"active": True})
    make_ticket(db, id="t5", customer_id="cust5", assigned_at=utcnow() + timedelta(seconds=1))
    db.commit()
    _run()
    gate = threading.Event()
    monkeypatch.setattr(notify_client, "campaigns", lambda limit=100: gate.wait(5) and {})  # a slow ExtraHand
    popups._delivery_cache.update(at=0.0)
    start = time.monotonic()
    assert client.get("/api/tickets/t5").json()["customer_popup"]["delivery"] == "sent"
    assert time.monotonic() - start < 1
    gate.set()


def test_template_edit_and_reset(client, sent):
    out = client.put("/api/advestiment/popups/helper-assigned/template",
                     json={"title": "{helper} is coming", "message": "Hi {customer}, {helper} · {when}"}).json()
    assert out["preview"]["title"] == "Ramadevi is coming" and out["preview"]["message"].startswith("Hi Laya, Ramadevi")
    out = client.delete("/api/advestiment/popups/helper-assigned/template").json()
    assert out["title"] == assign_popups.DEFAULT_TITLE


def test_task_alerts_ignore_the_customer_popup(client, db, sent):
    from marketing import task_popups

    client.put("/api/advestiment/popups/helper-assigned", json={"active": True})
    make_ticket(db, id="t4", customer_id="cust4", assigned_at=utcnow() + timedelta(seconds=1))
    db.commit()
    _run()
    assert task_popups.alerts_for_task("t4") == []
    assert task_popups._due_second_waves(popups._now_ist() + timedelta(hours=1)) == []
