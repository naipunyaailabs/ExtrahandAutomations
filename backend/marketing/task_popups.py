"""Task Alerts: In-App Pop-ups to the nearest matching helpers as soon as a customer posts a new task.

Every minute (worker step) while the switch is on:
  1. New open tasks from GET /tasks-postedBy-customer (status=open, newest first), posted after the switch was turned
     on, by real customers (no team-posted tasks, no test accounts).
  2. Wave 1, at once: Aadhaar-VERIFIED helpers only (the first preference) - the verified preferred partners of the
     task's area (GET /assignment-management/preferred-partners) first, then approved verified partners of the city
     who do that service (GET /users?role=partner...), nearest first.
  3. Wave 2, WAVE2_AFTER (10 min) later, only while the task is still open with nobody assigned (re-read from
     GET /tasks/{id}): the remaining approved helpers of the city and service (not verified), nearest first.
     A task assigned, cancelled or done before then gets no second wave (saved as "stopped" in the history).
  At most `max_helpers` per wave (Test mode: at most popups.TEST_MAX_USERS). Nobody gets the same task twice.
  Each wave is one pop-up (recipientType "selected", the helpers' uid), saved in the pop-up history with the task id.

The pop-up text is a template the team edits (Calling Agent → Templates): {service} {task} {where} {when} {pay}.
Calls and WhatsApp messages follow the same order (verified first, then the rest after 10 minutes) but have their
own switches (Calling Agent, WhatsApp Agent); this module only sends pop-ups.
"""

from __future__ import annotations

import json
import logging
import math
import re
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from fastapi import APIRouter
from pydantic import BaseModel, Field
from sqlalchemy import insert, select, update

from app.database import SessionLocal
from app.models import AppSetting

from . import notify_client, popups
from .database import ad_popups, engine, init_advestiment_db

log = logging.getLogger("marketing.task_popups")
router = APIRouter(prefix="/popups/task-alerts", tags=["In-App Pop-up Notifications"])

ACTIVE_KEY = "task_popup_active"
SINCE_KEY = "task_popup_since"
MAX_KEY = "task_popup_max_helpers"
TITLE_KEY = "task_popup_title_template"
MESSAGE_KEY = "task_popup_message_template"
DEFAULT_MAX = 15
DEFAULT_TITLE = "New work near you: {service}"
DEFAULT_MESSAGE = "{task} · {where} · {when} · {pay}. Open ExtraHand to accept it."
PLACEHOLDERS = {
    "service": "Service (task category)", "task": "Task title", "where": "Area, city",
    "when": "Date and time", "pay": "Price (₹)",
}
WAVE2_AFTER = timedelta(minutes=10)
RUN_EVERY_S = 60
OPEN_STATUSES = {"open"}
_last_run = {"at": 0.0, "error": "", "checked_at": ""}

# Task category / slug → partner category key of GET /users (Doc: cleaning_related is the whole cleaning group)
_PARTNER_CATEGORY = [
    (("plumb",), "plumbing"),
    (("electric",), "electrician"),
    (("ac-", "ac_", "air-condition"), "ac_service"),
    (("appliance",), "appliance_repair"),
    (("carpent", "furniture", "assembly"), "carpentry"),
    (("pest",), "pest_control"),
    (("paint",), "painting"),
    (("packers", "movers", "delivery", "logistic"), "delivery_logistics"),
    (("driver", "driving", "chauffeur"), "driving"),
    (("beauty", "grooming", "salon", "spa"), "beauty_services"),
    (("clean", "bathroom", "kitchen", "full-house", "sofa", "car-wash", "laundry"), "cleaning_related"),
]


# ------------------------------------------------------------------ settings
def _get_setting(key: str) -> Optional[str]:
    with SessionLocal() as db:
        row = db.get(AppSetting, key)
        return row.value if row else None


def _set_setting(key: str, value: str) -> None:
    with SessionLocal() as db:
        row = db.get(AppSetting, key) or AppSetting(key=key)
        row.value = value
        db.add(row)
        db.commit()


def is_active() -> bool:
    return _get_setting(ACTIVE_KEY) == "1"


def max_helpers() -> int:
    try:
        return min(max(int(_get_setting(MAX_KEY) or DEFAULT_MAX), 1), 100)
    except ValueError:
        return DEFAULT_MAX


def _since() -> Optional[datetime]:
    v = _get_setting(SINCE_KEY)
    try:
        return datetime.fromisoformat(v) if v else None
    except ValueError:
        return None


def templates() -> tuple[str, str]:
    return (_get_setting(TITLE_KEY) or DEFAULT_TITLE, _get_setting(MESSAGE_KEY) or DEFAULT_MESSAGE)


# ------------------------------------------------------------------ ExtraHand reads
def _client():
    from app.integrations.extrahand import get_source

    src = get_source()
    live = getattr(src, "live", src)
    if not hasattr(live, "_main"):
        raise notify_client.NotConnected("ExtraHand is not in live mode")
    return live


def _list(body: Any) -> list[dict]:
    from app.integrations.mapping import extract_list

    return [x for x in extract_list(body) if isinstance(x, dict)]


def _time(v: Any) -> Optional[datetime]:
    try:
        return datetime.fromisoformat(str(v).replace("Z", "+00:00")) if v else None
    except ValueError:
        return None


def partner_category(task: dict) -> str:
    """The partner category key for the task ('' = any helper of the city, e.g. hourly helper / other)."""
    text = f"{task.get('categorySlug') or ''} {task.get('category') or ''}".lower()
    for needles, key in _PARTNER_CATEGORY:
        if any(n in text for n in needles):
            return key
    return ""


def _point(loc: Any) -> Optional[tuple[float, float]]:
    """(lat, lng) of a GeoJSON point {coordinates: [lng, lat]}."""
    c = (loc or {}).get("coordinates") if isinstance(loc, dict) else None
    try:
        lng, lat = float(c[0]), float(c[1])
    except (TypeError, ValueError, IndexError):
        return None
    return (lat, lng) if (lat or lng) else None


def _km(a: Optional[tuple[float, float]], b: Optional[tuple[float, float]]) -> Optional[float]:
    if not a or not b:
        return None
    p1, p2 = math.radians(a[0]), math.radians(b[0])
    dp, dl = p2 - p1, math.radians(b[1] - a[1])
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * 6371.0 * math.asin(math.sqrt(h))


def new_tasks(since: datetime) -> list[dict]:
    """Open tasks posted by real customers after `since`, oldest first."""
    from user_engagement.extrahand_data import is_real_customer_work, test_accounts

    body = _client()._main("GET", "/tasks-postedBy-customer", params={
        "status": "open", "sortBy": "createdAt", "sortOrder": "desc", "page": 1, "limit": 50})
    tests = test_accounts()
    out = []
    for t in _list(body):
        created = _time(t.get("createdAt"))
        if created and created >= since and is_real_customer_work(t, tests):
            out.append(t)
    return sorted(out, key=lambda t: str(t.get("createdAt") or ""))


def get_task(task_id: str) -> dict:
    from app.integrations.mapping import extract_obj

    return extract_obj(_client()._main("GET", f"/tasks/{task_id}"))


def still_open(task: dict) -> bool:
    """Open and nobody assigned (ExtraHand sets status 'assigned' and the helper's uid when someone takes it)."""
    if str(task.get("status") or "").lower() not in OPEN_STATUSES:
        return False
    return not any(task.get(k) for k in ("assigneeUid", "assigneeId", "partnerUid", "partnerId"))


def _usable(u: dict) -> bool:
    from app.services.real_data import is_real_user

    return (bool(u.get("uid")) and is_real_user(u, u.get("uid")) and u.get("isActive") is not False
            and not u.get("bannedAt") and not u.get("suspendedAt"))


_preferred_cache: dict[tuple, tuple[float, dict[str, dict]]] = {}


def preferred_partners(task: dict) -> dict[str, dict]:
    """uid → partner, preferred for the task's area (all the city's rules when none is for that area), work type and
    category. Cached 10 minutes per city / work type / category. Empty when ExtraHand cannot be read."""
    loc = task.get("location") or {}
    city = str(loc.get("city") or "").strip()
    if not city:
        return {}
    area = str(loc.get("taskArea") or "").strip().lower()
    hourly = bool(task.get("isHourly"))
    category = partner_category(task)
    params = {"city": city, "workType": "hourly" if hourly else "book_now"}
    if not hourly and category:
        params["category"] = category.replace("_related", "")
    key = tuple(sorted(params.items()))
    hit = _preferred_cache.get(key)
    if hit and time.monotonic() - hit[0] < 600:
        rules = hit[1]["rules"]
    else:
        try:
            rules = [r for r in _list(_client()._main("GET", "/assignment-management/preferred-partners", params=params))
                     if r.get("active") is not False]
        except Exception as e:  # noqa: BLE001 - preferred partners are a bonus; the city list still works
            log.info("[TaskAlerts] preferred partners unavailable for %s: %s", city, e)
            return {}
        _preferred_cache[key] = (time.monotonic(), {"rules": rules})
    mine = [r for r in rules if area and str(r.get("area") or "").strip().lower() == area] or rules
    out: dict[str, dict] = {}
    for r in mine:
        for p in r.get("preferredPartners") or []:
            if p.get("uid") and p.get("active") is not False and p["uid"] not in out and _usable(p):
                out[p["uid"]] = p
    return out


def preferred_uids_for_ticket(raw: Any) -> set[str]:
    """Preferred partner uids for a synced ticket (its raw ExtraHand task): used to call / message them first."""
    try:
        return set(preferred_partners(raw)) if isinstance(raw, dict) else set()
    except Exception:  # noqa: BLE001
        return set()


def find_helpers(task: dict, limit: int, *, verified: Optional[bool] = True, exclude: frozenset = frozenset()) -> list[dict]:
    """Helpers for one wave, nearest first.

    verified=True (wave 1): Aadhaar-verified helpers only - verified preferred partners of the area first, then the
                            approved verified partners of the city and service.
    verified=None (wave 2): everyone else not in `exclude` (the ones already sent) - preferred partners first.
    """
    loc = task.get("location") or {}
    city = str(loc.get("city") or "").strip()
    if not city:
        return []
    here = _point(loc)
    category = partner_category(task)
    picked: dict[str, dict] = {}
    for uid, p in preferred_partners(task).items():
        if uid not in exclude and (not verified or p.get("isAadhaarVerified")):
            picked[uid] = {"uid": uid, "name": p.get("name") or "", "phone": p.get("phone") or "", "preferred": True,
                           "verified": bool(p.get("isAadhaarVerified")), "km": None}

    q: dict[str, Any] = {"role": "partner", "status": "approved", "city": city, "limit": 100}
    if verified:
        q["isAadhaarVerified"] = "true"
    if category:
        q["category"] = category
    others = []
    live = _client()
    for page in range(1, 6):
        body = live._main("GET", "/users", params={**q, "page": page})
        for u in _list(body):
            if u.get("uid") not in picked and u.get("uid") not in exclude and _usable(u):
                others.append({"uid": u["uid"], "name": u.get("name") or "", "phone": u.get("phone") or "", "preferred": False,
                               "verified": bool(u.get("isAadhaarVerified")), "km": _km(here, _point(u.get("location")))})
        if page >= int((body.get("pagination") or {}).get("pages") or 1):
            break
    others.sort(key=lambda h: (h["km"] is None, h["km"] or 0))
    for h in others:
        picked.setdefault(h["uid"], h)
    return list(picked.values())[:limit]


# ------------------------------------------------------------------ the alert text
def _ist(v: Any) -> str:
    t = _time(v)
    return t.astimezone(popups.IST).strftime("%d %b") if t else ""


def task_values(task: dict) -> dict[str, str]:
    label = str(task.get("categoryLabel") or task.get("categorySlug") or task.get("category") or "").strip()
    loc = task.get("location") or {}
    budget = task.get("budget")
    try:
        pay = f"₹{int(float(budget)):,}" if budget else ""
    except (TypeError, ValueError):
        pay = ""
    return {
        "service": label.replace("-", " ").replace("_", " ").strip().capitalize() or str(task.get("title") or "New work").strip(),
        "task": str(task.get("title") or "").strip(),
        "where": ", ".join(x for x in (str(loc.get("taskArea") or "").strip(), str(loc.get("city") or "").strip()) if x),
        "when": " ".join(x for x in (_ist(task.get("scheduledDate")), str(task.get("scheduledTimeStart") or "")) if x),
        "pay": pay,
    }


def render(template: str, values: dict[str, str]) -> str:
    """Fill {placeholders}; separators left around an empty value are tidied ("a ·  · b" → "a · b")."""
    out = re.sub(r"\{(\w+)\}", lambda m: values.get(m.group(1), m.group(0)), template)
    out = re.sub(r"(\s*·\s*)+(?=\s*·)", "", out)  # repeated separators
    out = re.sub(r"\s*·\s*(?=[.,!?]|$)", "", out)  # separator before the end / punctuation
    out = re.sub(r"^\s*·\s*", "", out)  # separator at the start
    out = re.sub(r":\s*$", "", out)
    return re.sub(r"[ \t]{2,}", " ", out).strip()


def alert_text(task: dict) -> tuple[str, str]:
    title_t, message_t = templates()
    v = task_values(task)
    return render(title_t, v)[:120] or "New work near you", render(message_t, v)[:1000]


# ------------------------------------------------------------------ waves
def _task_rows(task_id: str) -> list[dict]:
    with engine.connect() as conn:
        return [popups._row(r) for r in conn.execute(
            select(ad_popups).where(ad_popups.c.task_id == task_id, ad_popups.c.audience == "helper")
            .order_by(ad_popups.c.id)).all()]


def _save_and_send(task: dict, wave: int, helpers: list[dict], error: str, status: str = "") -> dict:
    task_id = str(task.get("_id") or task.get("taskId") or "")
    loc = task.get("location") or {}
    title, message = alert_text(task)
    now = popups._now_ist()
    recipients = [{"uid": h["uid"], "name": h["name"], "phone": h["phone"]} for h in helpers]
    values = {
        "city": str(loc.get("city") or ""), "state": str(loc.get("state") or ""), "audience": "helper", "target": "selected",
        "area": str(loc.get("taskArea") or ""), "work_area": "", "task_id": task_id, "wave": wave,
        "user_ids": json.dumps([r["uid"] for r in recipients]), "recipients": json.dumps(recipients),
        "date": now.strftime("%Y-%m-%d"), "send_time": now.strftime("%H:%M"), "title": title, "message": message,
        "status": status or ("failed" if error else "scheduled"), "error": error,
        "created_at": popups._stamp(), "updated_at": popups._stamp(),
    }
    with engine.begin() as conn:
        new_id = conn.execute(insert(ad_popups).values(**values)).inserted_primary_key[0]
    if values["status"] == "scheduled":
        try:
            popups.send_popup(new_id)
        except Exception as e:  # noqa: BLE001 - blocked or failed: kept in history with the reason
            detail = getattr(e, "detail", None) or str(e)
            with engine.begin() as conn:
                conn.execute(update(ad_popups).where(ad_popups.c.id == new_id, ad_popups.c.status == "scheduled")
                             .values(status="failed", error=str(detail), updated_at=popups._stamp()))
    log.info("[TaskAlerts] task %s wave %d → %d helper(s)%s", task_id, wave, len(helpers), f" ({error})" if error else "")
    with engine.connect() as conn:
        return popups._row(conn.execute(select(ad_popups).where(ad_popups.c.id == new_id)).first())


def _wave_limit() -> int:
    limit = max_helpers()
    return min(limit, popups.TEST_MAX_USERS) if popups.get_mode() == "test" else limit


def alert_task(task: dict) -> dict:
    """Wave 1: preferred partners and verified helpers, nearest first."""
    loc = task.get("location") or {}
    try:
        helpers, error = find_helpers(task, _wave_limit(), verified=True), ""
    except Exception as e:  # noqa: BLE001
        helpers, error = [], f"Could not read the helpers: {e}"
    if not helpers and not error:
        error = (f"No verified helpers for {partner_category(task) or 'this work'} in {loc.get('city') or 'the task city'}"
                 f"; the other helpers get it in {int(WAVE2_AFTER.total_seconds() // 60)} minutes.")
    return _save_and_send(task, 1, helpers, error)


def second_wave(task_id: str, sent_uids: set[str]) -> dict:
    """Wave 2: the remaining helpers, only while the task is open and unassigned."""
    try:
        task = get_task(task_id)
    except Exception as e:  # noqa: BLE001
        return _save_and_send({"_id": task_id}, 2, [], f"Could not read the task: {e}")
    if not still_open(task):
        who = task.get("assigneeName") or task.get("assignedHelperName")
        why = f"assigned to {who}" if who and str(task.get("status")).lower() == "assigned" else str(task.get("status") or "closed")
        return _save_and_send(task, 2, [], f"Stopped: the task was {why} before the second wave.", status="stopped")
    try:
        helpers = find_helpers(task, _wave_limit(), verified=None, exclude=frozenset(sent_uids))
    except Exception as e:  # noqa: BLE001
        return _save_and_send(task, 2, [], f"Could not read the helpers: {e}")
    if not helpers:
        return _save_and_send(task, 2, [], "Stopped: no other helpers for this service in the city.", status="stopped")
    return _save_and_send(task, 2, helpers, "")


def _due_second_waves(now: datetime) -> list[tuple[str, set[str]]]:
    """Tasks whose wave 1 went out WAVE2_AFTER ago or more and that have no wave 2 yet."""
    cutoff = (now - WAVE2_AFTER).strftime("%Y-%m-%d %H:%M:%S")
    with engine.connect() as conn:
        rows = conn.execute(select(ad_popups.c.task_id, ad_popups.c.wave, ad_popups.c.created_at, ad_popups.c.user_ids)
                            .where(ad_popups.c.task_id != "", ad_popups.c.audience == "helper")).all()
    by_task: dict[str, dict] = {}
    for task_id, wave, created, user_ids in rows:
        d = by_task.setdefault(task_id, {"waves": set(), "first": None, "uids": set()})
        d["waves"].add(wave or 1)
        if (wave or 1) == 1:
            d["first"] = created
        d["uids"].update(json.loads(user_ids or "[]"))
    return [(tid, d["uids"]) for tid, d in by_task.items()
            if 2 not in d["waves"] and d["first"] and d["first"] <= cutoff]


def run_task_popups() -> int:
    """Worker step (at most once a minute): wave 1 for new tasks, wave 2 when due. Returns how many waves went out."""
    if time.monotonic() - _last_run["at"] < RUN_EVERY_S:
        return 0
    _last_run["at"] = time.monotonic()
    if not is_active() or not notify_client.connected():
        return 0
    init_advestiment_db()
    since = _since()
    if since is None:
        since = datetime.now(timezone.utc)
        _set_setting(SINCE_KEY, since.isoformat())
    try:
        tasks = new_tasks(since)
        _last_run.update(error="", checked_at=popups._stamp())
    except Exception as e:  # noqa: BLE001
        _last_run.update(error=str(e)[:300], checked_at=popups._stamp())
        log.warning("[TaskAlerts] could not read new tasks: %s", e)
        tasks = []
    done = 0
    for t in tasks:
        task_id = str(t.get("_id") or t.get("taskId") or "")
        if task_id and not _task_rows(task_id):
            alert_task(t)
            done += 1
    for task_id, sent in _due_second_waves(popups._now_ist()):
        second_wave(task_id, sent)
        done += 1
    return done


def alerts_for_task(task_id: str) -> list[dict]:
    """Helpers this task's pop-ups went to (task page): one entry per helper, from the latest pop-up that had them."""
    if not task_id:
        return []
    init_advestiment_db()
    out: dict[str, dict] = {}
    for p in reversed(_task_rows(task_id)):
        stamp = p["sent_at"] or p["updated_at"] or p["created_at"] or ""
        at = stamp.replace(" ", "T") + "+05:30" if stamp else None  # stored in India time
        for r in p["recipients"]:
            if r.get("uid") and r["uid"] not in out:
                out[r["uid"]] = {"uid": r["uid"], "name": r.get("name") or "", "phone": r.get("phone") or "",
                                 "status": p["status"], "at": at, "error": p["error"], "popup_id": p["id"],
                                 "campaign_id": p["campaign_id"], "title": p["title"], "wave": p.get("wave") or 1}
    return list(out.values())


# ------------------------------------------------------------------ API
class TaskAlertSettings(BaseModel):
    active: Optional[bool] = None
    max_helpers: Optional[int] = Field(default=None, ge=1, le=100)


class TemplatePayload(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    message: str = Field(min_length=1, max_length=1000)


def _settings_out() -> dict:
    init_advestiment_db()
    with engine.connect() as conn:
        rows = [popups._row(r) for r in conn.execute(select(ad_popups).where(
            ad_popups.c.task_id != "", ad_popups.c.audience == "helper")).all()]
    since = _since()
    return {
        "active": is_active(), "max_helpers": max_helpers(), "since": since.isoformat() if since else None,
        "mode": popups.get_mode(), "test_max_users": popups.TEST_MAX_USERS, "connected": notify_client.connected(),
        "wave2_minutes": int(WAVE2_AFTER.total_seconds() // 60),
        "checked_at": _last_run["checked_at"], "error": _last_run["error"],
        "counts": {"tasks": len({r["task_id"] for r in rows}), "sent": sum(r["status"] == "sent" for r in rows),
                   "failed": sum(r["status"] == "failed" for r in rows),
                   "stopped": sum(r["status"] == "stopped" for r in rows),
                   "helpers": sum(len(r["user_ids"]) for r in rows if r["status"] == "sent")},
    }


SAMPLE_TASK = {"categoryLabel": "plumbing-toilet", "title": "Jet spray repair", "budget": 349,
               "scheduledDate": "2026-12-04T18:30:00.000Z", "scheduledTimeStart": "10:00 AM",
               "location": {"city": "Siddipet", "taskArea": "Srinivas Nagar"}}


def _template_out() -> dict:
    title, message = templates()
    v = task_values(SAMPLE_TASK)
    return {"title": title, "message": message, "default_title": DEFAULT_TITLE, "default_message": DEFAULT_MESSAGE,
            "placeholders": [{"key": k, "label": label, "example": v[k]} for k, label in PLACEHOLDERS.items()],
            "preview": {"title": render(title, v)[:120], "message": render(message, v)[:1000]},
            "wave2_minutes": int(WAVE2_AFTER.total_seconds() // 60)}


@router.get("")
def task_alert_settings():
    return _settings_out()


@router.put("")
def save_task_alert_settings(payload: TaskAlertSettings):
    if payload.max_helpers is not None:
        _set_setting(MAX_KEY, str(payload.max_helpers))
    if payload.active is not None:
        if payload.active and not is_active():
            # Only tasks posted from now on are alerted (no burst for the tasks already open)
            _set_setting(SINCE_KEY, datetime.now(timezone.utc).isoformat())
            _last_run["at"] = 0.0
        _set_setting(ACTIVE_KEY, "1" if payload.active else "0")
    return _settings_out()


@router.get("/template")
def get_template():
    return _template_out()


@router.put("/template")
def save_template(payload: TemplatePayload):
    _set_setting(TITLE_KEY, payload.title.strip())
    _set_setting(MESSAGE_KEY, payload.message.strip())
    return _template_out()


@router.delete("/template")
def reset_template():
    """Back to the default text."""
    _set_setting(TITLE_KEY, "")
    _set_setting(MESSAGE_KEY, "")
    return _template_out()
