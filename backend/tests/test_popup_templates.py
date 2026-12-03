"""Pop-up Templates and the Saturday 9 AM pop-up to every customer of the cities on (ExtraHand send mocked)."""

from datetime import datetime

import pytest
from sqlalchemy import delete, select

from marketing import notify_client, popup_templates as pt, popups
from marketing.database import ad_popups, engine, init_advestiment_db

FRI = datetime(2026, 12, 4, 10, 0, tzinfo=popups.IST)
SAT_0905 = datetime(2026, 12, 5, 9, 5, tzinfo=popups.IST)  # first Saturday of December 2026
CITIES = [{"city": "Hyderabad", "state": "Telangana", "total": 900}, {"city": "Siddipet", "state": "Telangana", "total": 300}]
DEC = ["2026-12-05", "2026-12-12", "2026-12-19", "2026-12-26"]
JAN = ["2027-01-02", "2027-01-09", "2027-01-16", "2027-01-23", "2027-01-30"]


@pytest.fixture
def sent(monkeypatch, db):
    init_advestiment_db()
    pt._ready()
    with engine.begin() as conn:
        conn.execute(delete(ad_popups))
        conn.execute(delete(pt.ad_weekend_plan))
        conn.execute(pt.ad_popup_templates.update().values(used_at=""))
    for key in (pt.WEEKEND_LAST_KEY, pt.WEEKEND_INFO_KEY, pt.WEEKEND_ACTIVE_KEY):
        pt._put_setting(key, "")
    popups.set_mode("live")
    out = []
    monkeypatch.setattr(notify_client, "connected", lambda: True)

    def fake_send(audience, target, title, message, **kw):
        out.append({"audience": audience, "target": target, "title": title, "message": message, **kw})
        return {"campaign_id": f"c{len(out)}", "recipient_count": 100, "status": "sending"}

    monkeypatch.setattr(notify_client, "send", fake_send)
    monkeypatch.setattr(pt, "top_cities", lambda: list(CITIES))
    monkeypatch.setattr(pt.random, "choice", lambda seq: seq[0])  # predictable here; randomness tested below
    _at(monkeypatch, FRI)
    return out


def _at(monkeypatch, when):
    monkeypatch.setattr(popups, "_now_ist", lambda: when)


def _plan(client, y, m):
    return client.get(f"/api/advestiment/popups/templates/plan?year={y}&month={m}").json()["saturdays"]


def test_defaults_seeded(client, sent):
    rows = client.get("/api/advestiment/popups/templates").json()
    assert len(rows) == 10 and rows[0]["name"] == "😂 Funny & Humorous" and rows[0]["used_at"] == ""


def test_this_month_planned_next_month_after_it(client, sent, monkeypatch):
    ids = [t["id"] for t in client.get("/api/advestiment/popups/templates").json()]
    dec = _plan(client, 2026, 12)
    assert [s["date"] for s in dec] == DEC and len({s["template_id"] for s in dec}) == 4
    assert all(s["editable"] and not s["skipped"] for s in dec)
    assert not any(s["planned"] for s in _plan(client, 2027, 1))  # next month: picked later

    # last Saturday of December sent → January filled with the next templates (then a new round)
    with engine.begin() as conn:  # 5, 12, 19 Dec were sent
        conn.execute(pt.ad_popup_templates.update().where(pt.ad_popup_templates.c.id.in_(ids[:3])).values(used_at="2026-12-19"))
    _at(monkeypatch, datetime(2026, 12, 26, 9, 1, tzinfo=popups.IST))
    pt.run_weekend_popups()
    jan = _plan(client, 2027, 1)
    assert [s["date"] for s in jan] == JAN and len({s["template_id"] for s in jan}) == 5 and {s["template_id"] for s in jan} <= set(ids[4:])  # random, no repeats


def test_saturday_sends_its_template_once_then_marks_it_used(client, sent, monkeypatch):
    first = client.get("/api/advestiment/popups/templates").json()[0]
    _at(monkeypatch, SAT_0905.replace(hour=8, minute=59))
    pt.run_weekend_popups()
    assert sent == []  # before 9:00

    _at(monkeypatch, SAT_0905)
    pt.run_weekend_popups()
    assert [s["city"] for s in sent] == ["Hyderabad", "Siddipet"]
    assert all(s["audience"] == "customer" and s["target"] == "city" and s["title"] == first["title"] for s in sent)
    pt.run_weekend_popups()
    assert len(sent) == 2  # once per Saturday

    rows = client.get("/api/advestiment/popups/templates").json()
    assert rows[0]["used_at"] == "2026-12-05" and rows[1]["used_at"] == ""
    w = client.get("/api/advestiment/popups/templates/weekend").json()
    assert w["next_template"]["id"] == rows[1]["id"] and w["next_run"] == "2026-12-12 09:00"
    assert w["last"]["users"] == 200
    sat = _plan(client, 2026, 12)[0]
    assert sat["sent_cities"] == 2 and sat["users"] == 200 and not sat["editable"]
    with engine.connect() as conn:
        assert set(conn.execute(select(ad_popups.c.kind)).scalars()) == {"weekend"}
    assert client.post(f"/api/advestiment/popups/templates/{first['id']}/reactivate").json()["used_at"] == ""


def test_edit_and_take_off_a_saturday(client, sent, monkeypatch):
    ids = [t["id"] for t in client.get("/api/advestiment/popups/templates").json()]
    _plan(client, 2026, 12)
    # another template, then own text
    # no repeats: a template planned for another Saturday cannot be picked
    assert client.put("/api/advestiment/popups/templates/plan/2026-12-05", json={"template_id": ids[1]}).status_code == 409
    listed = client.get("/api/advestiment/popups/templates").json()
    assert listed[1]["planned_on"] == ["2026-12-12"] and listed[7]["planned_on"] == []
    r = client.put("/api/advestiment/popups/templates/plan/2026-12-05", json={"template_id": ids[7]}).json()
    assert r["template_id"] == ids[7] and not r["custom"]
    r = client.put("/api/advestiment/popups/templates/plan/2026-12-05", json={"title": "Hello!", "message": "Own"}).json()
    assert r["custom"] and r["title"] == "Hello!"
    # taken off → nothing sent; back on → sent
    assert client.put("/api/advestiment/popups/templates/plan/2026-12-12", json={"skipped": True}).json()["skipped"]
    assert client.put("/api/advestiment/popups/templates/plan/2026-12-11", json={"skipped": True}).status_code == 400

    _at(monkeypatch, SAT_0905)
    pt.run_weekend_popups()
    assert sent[0]["title"] == "Hello!" and sent[0]["message"] == "Own"

    _at(monkeypatch, datetime(2026, 12, 12, 9, 5, tzinfo=popups.IST))
    pt.run_weekend_popups()
    assert len(sent) == 2  # 12 Dec taken off
    assert "Taken off" in client.get("/api/advestiment/popups/templates/weekend").json()["last"]["note"]


def test_not_on_other_days_or_when_off(client, sent, monkeypatch):
    pt.run_weekend_popups()  # Friday
    assert sent == []
    assert client.put("/api/advestiment/popups/templates/weekend", json={"active": False}).json()["active"] is False
    _at(monkeypatch, SAT_0905)
    pt.run_weekend_popups()
    assert sent == []


def test_all_used_starts_a_new_round(client, sent, monkeypatch):
    with engine.begin() as conn:
        conn.execute(pt.ad_popup_templates.update().values(used_at="2026-11-28"))
    dec = _plan(client, 2026, 12)
    ids = [t["id"] for t in client.get("/api/advestiment/popups/templates").json()]
    assert [s["template_id"] for s in dec] == ids[:4]


def test_test_mode_holds_it_and_keeps_template_active(client, sent, monkeypatch):
    popups.set_mode("test")
    _at(monkeypatch, SAT_0905)
    pt.run_weekend_popups()
    assert sent == []
    assert client.get("/api/advestiment/popups/templates").json()[0]["used_at"] == ""
    last = client.get("/api/advestiment/popups/templates/weekend").json()["last"]
    assert len(last["failed_cities"]) == 2 and "Test mode" in last["failed_cities"][0]["error"]


def test_templates_are_picked_at_random_without_repeats(client, sent, monkeypatch):
    import random

    monkeypatch.setattr(pt.random, "choice", random.Random(7).choice)
    ids = [t["id"] for t in client.get("/api/advestiment/popups/templates").json()]
    dec = [s["template_id"] for s in _plan(client, 2026, 12)]
    assert len(set(dec)) == 4 and set(dec) <= set(ids) and dec != ids[:4]
