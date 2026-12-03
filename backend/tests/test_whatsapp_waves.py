"""WhatsApp task alerts in waves: verified helpers at once (up to 15), the others 10 minutes later (10), then 10 more
every hour while nobody is assigned; never after the task's time; nobody gets the same task twice."""

from datetime import timedelta

import pytest

from app.models import DispatchStatus, Event, Helper, utcnow
from app.services import dispatch
from tests.factories import make_ticket
from whatsapp import waves
from whatsapp.service import WhatsAppDispatchService as WhatsAppService
from whatsapp.models import WhatsAppMessageResponse


@pytest.fixture
def setup(db, monkeypatch):
    """An open task in Hyderabad and 30 matching helpers (12 Aadhaar verified); WhatsApp sends are recorded."""
    t = make_ticket(db, id="taskwave1", scheduled_at=utcnow() + timedelta(hours=10), lat=17.47, lng=78.36,
                    assignee_id=None, assignee_name=None, assignee_phone=None)
    for i in range(30):
        db.add(Helper(id=f"helper{i:02d}".ljust(24, "x"), name=f"Ravi {i}", phone=f"+9190000001{i:02d}",
                      is_verified=i % 5 < 2, city="Hyderabad", lat=17.47 + i * 0.001, lng=78.36,
                      skills=["cleaning"], categories=["cleaning"]))
    db.commit()
    sent: list[str] = []

    async def send(self, payload):
        sent.append(payload.helper_id)
        return WhatsAppMessageResponse(status="sent", message_id=f"wamid.{len(sent)}")

    monkeypatch.setattr(dispatch, "find_candidates", lambda db_, ticket: ([], "db_cache"))
    monkeypatch.setattr(WhatsAppService, "send_dispatch_notification", send)
    return t, sent


def _wave(db, t, now=None):
    claimed = waves.claim_wave(db, t.id, now)
    if claimed:
        waves._send(t.id, claimed[1])
    return claimed


def test_first_wave_is_the_verified_helpers_only(db, setup):
    t, sent = setup
    n, batch = _wave(db, t)
    verified = {h.id for h in db.query(Helper).filter(Helper.is_verified.is_(True))}
    assert n == 1 and len(sent) == 12 and set(sent) == verified  # the 12 verified helpers, nobody else yet
    assert waves.claim_wave(db, t.id) is None  # the 10 minutes are not up: nothing more yet
    assert waves.claim_wave(db, t.id, utcnow() + timedelta(minutes=9)) is None


def test_the_others_10_minutes_later_then_hourly_and_nobody_twice(db, setup):
    t, sent = setup
    _wave(db, t)
    later = utcnow() + timedelta(minutes=11)
    n, batch = _wave(db, t, later)
    verified = {h.id for h in db.query(Helper).filter(Helper.is_verified.is_(True))}
    assert n == 2 and len(batch) == 10 and len(sent) == 22 and len(set(sent)) == 22
    assert not set(sent[12:]) & verified  # wave 2: the unverified helpers
    assert waves.claim_wave(db, t.id, later + timedelta(minutes=30)) is None  # later waves: hourly
    n, batch = _wave(db, t, later + timedelta(hours=1, minutes=1))
    assert n == 3 and len(batch) == 8 and len(set(sent)) == 30  # only 8 left
    assert waves.claim_wave(db, t.id, later + timedelta(hours=3)) is None  # nobody left: waves stop
    assert "nobody left" in waves.waves_sent(db, t.id)[-1].message


def test_waves_stop_once_someone_is_assigned(db, setup):
    t, sent = setup
    _wave(db, t)
    t.assignee_id, t.dispatch_status = "helper00".ljust(24, "x"), DispatchStatus.ASSIGNED
    db.commit()
    assert waves.claim_wave(db, t.id, utcnow() + timedelta(hours=2)) is None and len(sent) == 12


def test_nothing_is_sent_once_the_task_time_has_passed(db, setup):
    t, sent = setup
    _wave(db, t)
    assert waves.claim_wave(db, t.id, t.scheduled_at + timedelta(minutes=1)) is None
    late = make_ticket(db, id="tasklate1", scheduled_at=utcnow() - timedelta(minutes=5),
                       assignee_id=None, assignee_name=None, assignee_phone=None)
    db.commit()
    assert waves.claim_wave(db, late.id) is None and len(sent) == 12


def test_the_worker_sends_the_next_wave_when_due(db, setup, monkeypatch):
    t, sent = setup
    # the worker's own path, sending right away instead of in a background thread
    monkeypatch.setattr(waves, "start_due_wave", lambda tid, wait=False: bool(_wave(db, db.get(type(t), tid))))
    assert waves.run_waves(db) == 1 and len(sent) == 12
    assert waves.run_waves(db) == 0  # within the 10 minutes
    for e in db.query(Event).filter(Event.kind == waves.WAVE_EVENT):
        e.created_at -= timedelta(minutes=11)  # 10 minutes later
    db.commit()
    assert waves.run_waves(db) == 1 and len(sent) == 22


def test_no_verified_helper_means_the_others_after_10_minutes(db, setup):
    t, sent = setup
    db.query(Helper).update({Helper.is_verified: False})
    db.commit()
    assert _wave(db, t) is None and sent == []  # wave 1 recorded, nobody to message yet
    assert "get it in 10 minutes" in waves.waves_sent(db, t.id)[-1].message
    n, batch = _wave(db, t, utcnow() + timedelta(minutes=11))
    assert n == 2 and len(sent) == 10
