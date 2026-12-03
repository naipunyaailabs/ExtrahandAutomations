"""Who gets called for a task: only helpers allowed to work, and only when free (one helper, one task)."""

import pytest

from app.config import public_url_dns_problem
from app.models import Helper
from app.services.dispatch import _can_take_task
from tests.factories import make_ticket


def _helper(db, hid="h9", **kw) -> Helper:
    h = Helper(id=hid, name="Ramu", phone="+919000000009", **kw)
    db.add(h)
    db.flush()
    return h


def test_a_free_active_helper_can_be_called(db):
    ticket = make_ticket(db, assignee_id=None, assignee_name=None, assignee_phone=None)
    _helper(db)
    assert _can_take_task(db, ticket, "h9")


@pytest.mark.parametrize("kw", [
    {"status": "rejected"}, {"status": "Pending Review"}, {"status": "suspended"},
    {"is_active": False}, {"can_accept_tasks": False},
])
def test_blocked_helpers_are_never_called(db, kw):
    ticket = make_ticket(db, assignee_id=None, assignee_name=None, assignee_phone=None)
    _helper(db, **kw)
    assert not _can_take_task(db, ticket, "h9")


def test_a_helper_busy_on_another_open_task_is_skipped(db):
    ticket = make_ticket(db, assignee_id=None, assignee_name=None, assignee_phone=None)
    _helper(db)
    make_ticket(db, id="t2", assignee_id="h9", status="assigned")
    assert not _can_take_task(db, ticket, "h9")


def test_a_helper_whose_other_task_is_finished_is_free_again(db):
    ticket = make_ticket(db, assignee_id=None, assignee_name=None, assignee_phone=None)
    _helper(db)
    make_ticket(db, id="t2", assignee_id="h9", status="completed")
    assert _can_take_task(db, ticket, "h9")


@pytest.mark.real_dns
def test_an_address_that_does_not_exist_is_reported():
    assert "does not exist" in (public_url_dns_problem("https://nothing-here.invalid") or "")


def test_verified_helpers_are_called_first_and_the_rest_after_10_minutes(db, monkeypatch):
    """Aadhaar-verified helpers are called at once (verified preferred partners first); everyone else, preferred
    partners included, only 10 minutes after the dispatch began."""
    from datetime import timedelta
    from types import SimpleNamespace

    from app.models import CallAttempt, DispatchRun, DispatchStatus, utcnow
    from app.services import dispatch

    placed = []
    provider = SimpleNamespace(name="fake", place_call=lambda a: placed.append(a.helper_id) or f"call{len(placed)}")
    monkeypatch.setattr(dispatch, "get_provider_safe", lambda: (provider, None))
    monkeypatch.setattr(dispatch, "calling_hours_state", lambda db_: {"open": True, "label": "always"})
    monkeypatch.setattr(dispatch, "runtime_settings", lambda db_: SimpleNamespace(emergency_stop_calls=False, calling_agent_active=True))
    t = make_ticket(db, assignee_id=None, assignee_name=None, assignee_phone=None)
    t.dispatch_status = DispatchStatus.DISPATCHING
    candidates = [{"helper_id": "v1", "name": "A", "phone": "+919000000001", "aadhaar_verified": True, "distance_km": 1},
                  {"helper_id": "vp", "name": "B", "phone": "+919000000002", "aadhaar_verified": True, "preferred": True, "distance_km": 5},
                  {"helper_id": "p1", "name": "C", "phone": "+919000000003", "preferred": True, "distance_km": 0.5},
                  {"helper_id": "u1", "name": "D", "phone": "+919000000004", "distance_km": 0.2}]
    candidates.sort(key=dispatch.helper_priority)
    assert [c["helper_id"] for c in candidates] == ["vp", "v1", "p1", "u1"]  # verified first, then preferred, then nearest
    run = DispatchRun(ticket_id=t.id, candidates=candidates, started_at=utcnow())
    db.add(run)
    db.commit()

    def finish_last_call():
        a = db.query(CallAttempt).filter_by(run_id=run.id).order_by(CallAttempt.id.desc()).first()
        a.status, a.outcome = "ended", "no_answer"
        dispatch.on_call_finished(db, a)
        db.commit()

    dispatch._call_next(db, run)
    finish_last_call()
    assert placed == ["vp", "v1"]
    finish_last_call()
    assert placed == ["vp", "v1"] and run.reason == dispatch.WAITING_FOR_UNVERIFIED  # p1 (not verified) waits
    assert dispatch.resume_waiting_runs(db) == 0  # not 10 minutes yet

    run.started_at = utcnow() - timedelta(minutes=11)
    db.commit()
    assert dispatch.resume_waiting_runs(db) == 1 and placed == ["vp", "v1", "p1"]
    finish_last_call()
    assert placed == ["vp", "v1", "p1", "u1"]
