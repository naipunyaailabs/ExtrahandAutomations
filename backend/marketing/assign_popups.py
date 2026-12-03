"""Helper assigned: an In-App Pop-up to the customer as soon as a helper is assigned to their task.

Worker step (at most every RUN_EVERY_S) while the switch is on: every task that got a helper after the switch was
turned on, and whose customer has not been told about THAT helper yet, gets one pop-up (customer app, recipientType
"selected", the customer's uid). A new helper (re-assignment) gets a new pop-up. Saved in the pop-up history with the
task id, kind "helper_assigned" and the helper's uid.

The text is a template the team edits (Calling Agent → Templates → Helper assigned):
{customer} {helper} {service} {task} {when}.

The task page shows whether it was sent and, from ExtraHand's delivery results, whether it reached the phone.
"""

from __future__ import annotations

import json
import logging
import threading
import time
from datetime import datetime, timedelta
from typing import Optional

from fastapi import APIRouter
from pydantic import BaseModel, Field
from sqlalchemy import insert, select, update

from app.database import SessionLocal
from app.models import AppSetting, Ticket

from . import notify_client, popups
from .database import ad_popups, engine, init_advestiment_db
from .task_popups import render

log = logging.getLogger("marketing.assign_popups")
router = APIRouter(prefix="/popups/helper-assigned", tags=["In-App Pop-up Notifications"])

KIND = "helper_assigned"
ACTIVE_KEY = "assign_popup_active"
SINCE_KEY = "assign_popup_since"
TITLE_KEY = "assign_popup_title_template"
MESSAGE_KEY = "assign_popup_message_template"
DEFAULT_TITLE = "Your helper is assigned"
DEFAULT_MESSAGE = "{helper} will do your {service} work · {when}. Open ExtraHand to see the details."
PLACEHOLDERS = {
    "customer": "Customer's first name", "helper": "Assigned helper", "service": "Service (task category)",
    "task": "Task title", "when": "Date and time",
}
SAMPLE = {"customer": "Laya", "helper": "Ramadevi", "service": "Cleaning", "task": "ExtraHand Assist · 1 hour",
          "when": "3 Dec, 06:30 PM"}
RUN_EVERY_S = 30
LOOKBACK = timedelta(days=2)  # a task assigned longer ago than this is never told late
_last_run = {"at": 0.0}


# ------------------------------------------------------------------ settings
def _get(key: str) -> Optional[str]:
    with SessionLocal() as db:
        row = db.get(AppSetting, key)
        return row.value if row else None


def _set(key: str, value: str) -> None:
    with SessionLocal() as db:
        row = db.get(AppSetting, key) or AppSetting(key=key)
        row.value = value
        db.add(row)
        db.commit()


def is_active() -> bool:
    return _get(ACTIVE_KEY) == "1"


def _since() -> Optional[datetime]:
    """Naive UTC, like Ticket.assigned_at."""
    v = _get(SINCE_KEY)
    try:
        return datetime.fromisoformat(v) if v else None
    except ValueError:
        return None


def templates() -> tuple[str, str]:
    return (_get(TITLE_KEY) or DEFAULT_TITLE, _get(MESSAGE_KEY) or DEFAULT_MESSAGE)


# ------------------------------------------------------------------ text
def values_for(t: Ticket) -> dict[str, str]:
    from app.integrations.mapping import ist_text

    service = str(t.category or "").replace("-", " ").replace("_", " ").strip().capitalize()
    return {
        "customer": (t.customer_name or "").strip().split(" ")[0] if t.customer_name else "",
        "helper": (t.assignee_name or "").strip() or "Your helper",
        "service": service or (t.title or "").strip(),
        "task": (t.title or "").strip(),
        "when": ist_text(t.scheduled_at, default=""),
    }


def popup_text(t: Ticket) -> tuple[str, str]:
    title_t, message_t = templates()
    v = values_for(t)
    return render(title_t, v)[:120] or DEFAULT_TITLE, render(message_t, v)[:1000]


# ------------------------------------------------------------------ sending
def notify_customer(t: Ticket) -> dict:
    """Save and send the pop-up for this task's current helper (failed / blocked ones stay in history with why)."""
    init_advestiment_db()
    title, message = popup_text(t)
    now = popups._now_ist()
    uid = (t.customer_id or "").strip()
    error = "" if uid else "The customer's ExtraHand id is not known, so the pop-up cannot be sent."
    recipients = [{"uid": uid, "name": t.customer_name or "", "phone": t.customer_phone or ""}] if uid else []
    values = {
        "city": t.city or "", "state": "", "audience": "customer", "target": "selected", "area": "", "work_area": "",
        "task_id": t.id, "wave": 1, "kind": KIND, "helper_uid": t.assignee_id or "",
        "user_ids": json.dumps([uid] if uid else []), "recipients": json.dumps(recipients),
        "date": now.strftime("%Y-%m-%d"), "send_time": now.strftime("%H:%M"), "title": title, "message": message,
        "status": "failed" if error else "scheduled", "error": error,
        "created_at": popups._stamp(), "updated_at": popups._stamp(),
    }
    with engine.begin() as conn:
        new_id = conn.execute(insert(ad_popups).values(**values)).inserted_primary_key[0]
    if not error:
        try:
            popups.send_popup(new_id)
        except Exception as e:  # noqa: BLE001 - blocked or failed: kept in history with the reason
            detail = getattr(e, "detail", None) or str(e)
            with engine.begin() as conn:
                conn.execute(update(ad_popups).where(ad_popups.c.id == new_id, ad_popups.c.status == "scheduled")
                             .values(status="failed", error=str(detail), updated_at=popups._stamp()))
    log.info("[HelperAssigned] task %s → customer %s (helper %s)%s", t.id, uid or "?", t.assignee_name, f" ({error})" if error else "")
    with engine.connect() as conn:
        return popups._row(conn.execute(select(ad_popups).where(ad_popups.c.id == new_id)).first())


def due_tickets(db, since: datetime) -> list[Ticket]:
    """Tasks with a helper assigned after `since` (and in the last LOOKBACK) whose customer was not told about that helper."""
    from app.models import utcnow

    start = max(since, utcnow() - LOOKBACK)
    rows = (db.query(Ticket).filter(Ticket.assignee_id.isnot(None), Ticket.assigned_at.isnot(None),
                                    Ticket.assigned_at >= start).order_by(Ticket.assigned_at).limit(200).all())
    if not rows:
        return []
    told: dict[str, str] = {}  # task id → helper of its latest pop-up (one query for all the tasks)
    with engine.connect() as conn:
        for task_id, helper_uid in conn.execute(
                select(ad_popups.c.task_id, ad_popups.c.helper_uid)
                .where(ad_popups.c.kind == KIND, ad_popups.c.task_id.in_([t.id for t in rows]))
                .order_by(ad_popups.c.id)).all():
            told[task_id] = helper_uid or ""
    return [t for t in rows if told.get(t.id) != (t.assignee_id or "")]


def run_assign_popups() -> int:
    """Worker step: one pop-up per newly assigned helper. Returns how many went out (or were tried)."""
    if time.monotonic() - _last_run["at"] < RUN_EVERY_S:
        return 0
    _last_run["at"] = time.monotonic()
    if not is_active() or not notify_client.connected():
        return 0
    init_advestiment_db()
    since = _since()
    if since is None:
        from app.models import utcnow

        since = utcnow()
        _set(SINCE_KEY, since.isoformat())
    done = 0
    with SessionLocal() as db:
        for t in due_tickets(db, since):
            notify_customer(t)
            done += 1
    return done


# ------------------------------------------------------------------ task page
def delivery_of(row: dict, delivery: Optional[dict]) -> str:
    """not_sent | sending | sent (waiting for the phone) | delivered | not_delivered."""
    if row["status"] in ("scheduled", "sending"):
        return "sending"
    if row["status"] != "sent":
        return "not_sent"
    if delivery:
        if delivery.get("delivered"):
            return "delivered"
        if delivery.get("failed"):
            return "not_delivered"
    return "sent"


_refreshing = threading.Lock()


def _refresh_delivery() -> None:
    try:
        popups._delivery_cache.update(data=notify_client.campaigns(), error="")
    except notify_client.NotifyError as e:
        popups._delivery_cache["error"] = str(e)
    finally:
        popups._delivery_cache["at"] = time.monotonic()
        _refreshing.release()


def _cached_delivery(campaign_id: str) -> Optional[dict]:
    """ExtraHand's delivery result from the shared cache, never waiting for ExtraHand: the task page polls every few
    seconds, so a stale or missing cache is refreshed in the background (one refresh at a time) and the next poll
    shows it."""
    hit = popups._delivery_cache["data"].get(campaign_id)
    stale = time.monotonic() - popups._delivery_cache["at"] > 30
    if (stale or hit is None) and not (hit and hit.get("delivered")) and _refreshing.acquire(blocking=False):
        if time.monotonic() - popups._delivery_cache["at"] > 10:  # a missing id is re-read at most every 10 s
            threading.Thread(target=_refresh_delivery, name="popup-delivery", daemon=True).start()
        else:
            _refreshing.release()
    return hit


def for_task(task_id: str) -> Optional[dict]:
    """The latest helper-assigned pop-up of a task with its delivery, or None when none was sent."""
    if not task_id:
        return None
    init_advestiment_db()
    with engine.connect() as conn:
        rows = [popups._row(r) for r in conn.execute(
            select(ad_popups).where(ad_popups.c.task_id == task_id, ad_popups.c.kind == KIND)
            .order_by(ad_popups.c.id.desc())).all()]
    if not rows:
        return None
    last = rows[0]
    delivery = _cached_delivery(last["campaign_id"]) if last["status"] == "sent" and last["campaign_id"] else None
    stamp = last["sent_at"] or last["updated_at"] or last["created_at"] or ""
    return {
        "popup_id": last["id"], "status": last["status"], "delivery": delivery_of(last, delivery),
        "delivery_reason": (delivery or {}).get("reason") or "", "delivery_error": popups._delivery_cache["error"],
        "at": stamp.replace(" ", "T") + "+05:30" if stamp else None, "error": last["error"],
        "campaign_id": last["campaign_id"], "title": last["title"], "message": last["message"],
        "helper_uid": last.get("helper_uid") or "", "customer": (last["recipients"] or [{}])[0].get("name", ""),
        "count": len(rows),
    }


# ------------------------------------------------------------------ API
class Settings(BaseModel):
    active: bool


class TemplatePayload(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    message: str = Field(min_length=1, max_length=1000)


def _out() -> dict:
    init_advestiment_db()
    title, message = templates()
    with engine.connect() as conn:
        rows = [popups._row(r) for r in conn.execute(select(ad_popups).where(ad_popups.c.kind == KIND)).all()]
    return {
        "active": is_active(), "connected": notify_client.connected(), "mode": popups.get_mode(),
        "title": title, "message": message, "default_title": DEFAULT_TITLE, "default_message": DEFAULT_MESSAGE,
        "placeholders": [{"key": k, "label": label, "example": SAMPLE[k]} for k, label in PLACEHOLDERS.items()],
        "preview": {"title": render(title, SAMPLE)[:120], "message": render(message, SAMPLE)[:1000]},
        "counts": {"sent": sum(r["status"] == "sent" for r in rows), "failed": sum(r["status"] == "failed" for r in rows)},
    }


@router.get("")
def get_settings_and_template():
    return _out()


@router.put("")
def save_settings(payload: Settings):
    if payload.active and not is_active():
        from app.models import utcnow

        # Only helpers assigned from now on are told (no burst for the tasks assigned before)
        _set(SINCE_KEY, utcnow().isoformat())
        _last_run["at"] = 0.0
    _set(ACTIVE_KEY, "1" if payload.active else "0")
    return _out()


@router.put("/template")
def save_template(payload: TemplatePayload):
    _set(TITLE_KEY, payload.title.strip())
    _set(MESSAGE_KEY, payload.message.strip())
    return _out()


@router.delete("/template")
def reset_template():
    _set(TITLE_KEY, "")
    _set(MESSAGE_KEY, "")
    return _out()
