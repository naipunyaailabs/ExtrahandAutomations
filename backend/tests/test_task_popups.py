"""Task Alerts: pop-up to the nearest helpers when a customer posts a task (ExtraHand reads and sends mocked)."""

from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import delete

from marketing import notify_client, popups, task_popups
from marketing.database import ad_popups, engine, init_advestiment_db

NOW = datetime.now(timezone.utc)
UID = "A" * 28


def _uid(n: int) -> str:
    return f"{UID[:-2]}{n:02d}"


def _task(task_id: str, created: datetime, slug="plumbing-toilet", **kw):
    return {"_id": task_id, "taskId": task_id, "createdAt": created.isoformat().replace("+00:00", "Z"), "status": "open",
            "category": "plumbing", "categorySlug": slug, "categoryLabel": slug, "title": "Fix the flush", "budget": 349,
            "isHourly": False, "isTeamPosted": False, "customerName": "Ravi", "customerId": "c1",
            "scheduledDate": "2026-12-04T18:30:00.000Z", "scheduledTimeStart": "10:00 AM",
            "location": {"city": "Siddipet", "state": "Telangana", "taskArea": "Srinivas Nagar",
                         "coordinates": [78.85, 18.10]}, **kw}


class FakeLive:
    """ExtraHand admin API: tasks, preferred partners and approved partners."""

    def __init__(self, tasks):
        self.tasks, self.calls, self.status = tasks, [], {}

    def _main(self, method, path, params=None, **kw):
        self.calls.append((path, dict(params or {})))
        if path == "/tasks-postedBy-customer":
            return {"data": self.tasks, "pagination": {"pages": 1}}
        if path.startswith("/tasks/"):
            task_id = path.rsplit("/", 1)[1]
            task = next(t for t in self.tasks if t["_id"] == task_id)
            return {"data": {**task, **self.status.get(task_id, {})}}
        if path == "/assignment-management/preferred-partners":
            return {"data": [
                {"area": "Srinivas Nagar", "active": True, "preferredPartners": [
                    {"uid": _uid(1), "name": "Pref", "phone": "1", "isAadhaarVerified": True},
                    {"uid": _uid(8), "name": "Pref not verified", "phone": "8"}]},
                {"area": "Other Area", "active": True, "preferredPartners": [{"uid": _uid(2), "name": "Far pref", "phone": "2"}]},
            ]}
        if path == "/users":
            # nearest last in the list, to check the sort; one banned and one test account left out
            return {"data": [
                {"uid": _uid(3), "name": "Far", "location": {"coordinates": [78.95, 18.20]}},
                {"uid": _uid(4), "name": "Near", "location": {"coordinates": [78.851, 18.101]}},
                {"uid": _uid(5), "name": "Banned", "bannedAt": "2026-01-01", "location": {"coordinates": [78.85, 18.1]}},
                {"uid": _uid(6), "name": "Test helper", "location": {"coordinates": [78.85, 18.1]}},
                {"uid": _uid(1), "name": "Pref", "location": {"coordinates": [78.85, 18.1]}},
            ] + ([] if (params or {}).get("isAadhaarVerified") else [  # not verified: only without the filter
                {"uid": _uid(7), "name": "Unverified", "location": {"coordinates": [78.852, 18.102]}},
            ]), "pagination": {"pages": 1}}
        raise AssertionError(path)


@pytest.fixture
def alerts(monkeypatch, db):
    init_advestiment_db()
    with engine.begin() as conn:
        conn.execute(delete(ad_popups))
    popups.set_mode("live")
    task_popups._last_run["at"] = 0.0
    sent = []
    monkeypatch.setattr(notify_client, "connected", lambda: True)

    def fake_send(audience, target, title, message, **kw):
        sent.append({"audience": audience, "target": target, "title": title, "message": message, **kw})
        return {"campaign_id": f"c{len(sent)}", "recipient_count": len(kw.get("user_ids") or []), "status": "sending"}

    monkeypatch.setattr(notify_client, "send", fake_send)
    monkeypatch.setattr(notify_client, "campaigns", lambda limit=100: {})
    import user_engagement.extrahand_data as ed

    monkeypatch.setattr(ed, "test_accounts", lambda: {"ids": {"tester"}, "names": [], "count": 1})
    live = FakeLive([])
    monkeypatch.setattr(task_popups, "_client", lambda: live)
    return live, sent


def test_partner_category():
    assert task_popups.partner_category({"categorySlug": "plumbing-toilet"}) == "plumbing"
    assert task_popups.partner_category({"categorySlug": "bathroom", "category": "cleaning"}) == "cleaning_related"
    assert task_popups.partner_category({"categorySlug": "ac-services"}) == "ac_service"
    assert task_popups.partner_category({"categorySlug": "electrician-fan"}) == "electrician"
    assert task_popups.partner_category({"categorySlug": "carpenter-cupboard-drawer"}) == "carpentry"
    assert task_popups.partner_category({"categorySlug": "senior-care-elder-care", "category": "other"}) == ""


def test_helpers_preferred_first_then_nearest(alerts):
    helpers = task_popups.find_helpers(_task("a" * 24, NOW), 10)
    assert [h["name"] for h in helpers] == ["Pref", "Near", "Far"]  # area's preferred partner, then nearest; banned / test out
    users = [p for path, p in alerts[0].calls if path == "/users"][0]
    assert users["category"] == "plumbing" and users["city"] == "Siddipet" and users["isAadhaarVerified"] == "true"
    assert task_popups.find_helpers(_task("a" * 24, NOW), 2)[-1]["name"] == "Near"
    rest = task_popups.find_helpers(_task("a" * 24, NOW), 10, verified=None, exclude=frozenset({_uid(1), _uid(4)}))
    assert [h["name"] for h in rest] == ["Pref not verified", "Unverified", "Far"]  # wave 2: preferred, then nearest


def test_off_by_default_then_only_new_tasks_once(client, alerts):
    live, sent = alerts
    live.tasks = [_task("a" * 24, NOW - timedelta(hours=2))]  # posted before the switch: never alerted
    assert task_popups.run_task_popups() == 0  # off
    assert client.put("/api/advestiment/popups/task-alerts", json={"active": True, "max_helpers": 2}).json()["active"]
    live.tasks.append(_task("b" * 24, datetime.now(timezone.utc) + timedelta(seconds=5)))
    live.tasks.append(_task("c" * 24, datetime.now(timezone.utc) + timedelta(seconds=5), customerId="tester"))
    live.tasks.append(_task("d" * 24, datetime.now(timezone.utc) + timedelta(seconds=5), isTeamPosted=True))
    assert task_popups.run_task_popups() == 1
    assert len(sent) == 1 and sent[0]["target"] == "selected" and sent[0]["audience"] == "helper"
    assert sent[0]["user_ids"] == [_uid(1), _uid(4)]
    assert sent[0]["title"] == "New work near you: Plumbing toilet"
    assert "Srinivas Nagar, Siddipet" in sent[0]["message"] and "₹349" in sent[0]["message"]

    task_popups._last_run["at"] = 0.0
    assert task_popups.run_task_popups() == 0 and len(sent) == 1  # once per task
    hist = client.get("/api/advestiment/popups/history").json()["items"]
    assert hist[0]["task_id"] == "b" * 24 and hist[0]["status"] == "sent"
    per_helper = task_popups.alerts_for_task("b" * 24)  # task page: pop-up status per helper
    assert [(h["uid"], h["status"]) for h in per_helper] == [(_uid(1), "sent"), (_uid(4), "sent")]
    assert per_helper[0]["at"].endswith("+05:30") and task_popups.alerts_for_task("z" * 24) == []
    s = client.get("/api/advestiment/popups/task-alerts").json()
    assert s["counts"] == {"tasks": 1, "sent": 1, "failed": 0, "stopped": 0, "helpers": 2}


def test_test_mode_caps_helpers_and_no_helpers_is_recorded(client, alerts, monkeypatch):
    live, sent = alerts
    popups.set_mode("test")
    monkeypatch.setattr(popups, "TEST_MAX_USERS", 1)
    client.put("/api/advestiment/popups/task-alerts", json={"active": True})
    live.tasks = [_task("e" * 24, datetime.now(timezone.utc) + timedelta(seconds=5)),
                  _task("f" * 24, datetime.now(timezone.utc) + timedelta(seconds=6), location={"city": ""})]
    assert task_popups.run_task_popups() == 2
    assert sent[0]["user_ids"] == [_uid(1)]
    failed = [p for p in client.get("/api/advestiment/popups/history").json()["items"] if p["status"] == "failed"]
    assert failed[0]["task_id"] == "f" * 24 and "No verified helpers" in failed[0]["error"]


def _age_wave1(minutes=11):
    """Make the saved wave-1 pop-ups look `minutes` old."""
    from sqlalchemy import update

    old = (popups._now_ist() - timedelta(minutes=minutes)).strftime("%Y-%m-%d %H:%M:%S")
    with engine.begin() as conn:
        conn.execute(update(ad_popups).where(ad_popups.c.wave == 1).values(created_at=old))


def test_the_others_get_it_10_minutes_later_while_nobody_is_assigned(client, alerts):
    live, sent = alerts
    client.put("/api/advestiment/popups/task-alerts", json={"active": True, "max_helpers": 2})
    live.tasks = [_task("g" * 24, datetime.now(timezone.utc) + timedelta(seconds=5))]
    assert task_popups.run_task_popups() == 1 and sent[0]["user_ids"] == [_uid(1), _uid(4)]

    task_popups._last_run["at"] = 0.0
    assert task_popups.run_task_popups() == 0  # 10 minutes not up yet
    _age_wave1()
    task_popups._last_run["at"] = 0.0
    assert task_popups.run_task_popups() == 1
    assert sent[1]["user_ids"] == [_uid(8), _uid(7)]  # the rest: unverified preferred partner, then nearest
    task_popups._last_run["at"] = 0.0
    assert task_popups.run_task_popups() == 0 and len(sent) == 2  # two waves only
    waves = {h["uid"]: h["wave"] for h in task_popups.alerts_for_task("g" * 24)}
    assert waves == {_uid(1): 1, _uid(4): 1, _uid(8): 2, _uid(7): 2}


def test_no_second_wave_once_the_task_is_assigned(client, alerts):
    live, sent = alerts
    client.put("/api/advestiment/popups/task-alerts", json={"active": True})
    live.tasks = [_task("h" * 24, datetime.now(timezone.utc) + timedelta(seconds=5))]
    task_popups.run_task_popups()
    live.status["h" * 24] = {"status": "assigned", "assigneeUid": _uid(4), "assigneeName": "Near"}
    _age_wave1()
    task_popups._last_run["at"] = 0.0
    assert task_popups.run_task_popups() == 1 and len(sent) == 1  # nothing more sent
    stopped = [p for p in client.get("/api/advestiment/popups/history").json()["items"] if p["status"] == "stopped"]
    assert stopped[0]["wave"] == 2 and "assigned to Near" in stopped[0]["error"]


def test_template_is_editable_and_used(client, alerts):
    live, sent = alerts
    t = client.get("/api/advestiment/popups/task-alerts/template").json()
    assert t["title"] == task_popups.DEFAULT_TITLE and "Plumbing toilet" in t["preview"]["title"]
    saved = client.put("/api/advestiment/popups/task-alerts/template",
                       json={"title": "Kotha pani: {service}", "message": "{where} lo {pay}"}).json()
    assert saved["preview"] == {"title": "Kotha pani: Plumbing toilet", "message": "Srinivas Nagar, Siddipet lo ₹349"}
    client.put("/api/advestiment/popups/task-alerts", json={"active": True})
    live.tasks = [_task("i" * 24, datetime.now(timezone.utc) + timedelta(seconds=5))]
    task_popups.run_task_popups()
    assert sent[0]["title"] == "Kotha pani: Plumbing toilet" and sent[0]["message"] == "Srinivas Nagar, Siddipet lo ₹349"
    assert client.delete("/api/advestiment/popups/task-alerts/template").json()["title"] == task_popups.DEFAULT_TITLE
