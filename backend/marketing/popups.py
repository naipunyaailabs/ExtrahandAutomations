"""In-App Pop-up Notifications (Advertisement agent and Customer Engagement → Pop-up Notifications).

  - Regions: plan a notification for a city's helpers or customers on a date (whole city, one area, or a helper work
    area). The worker sends it on that date at its time (India time); "Send now" sends it at once.
  - Send to Users: find customers / helpers by phone number (or list a city / area) and send to the ones picked.
  - History: every notification with its status, ExtraHand campaign id and how many users it went to.

Sending goes through ExtraHand's notification API (notify_client.py). Two safety switches:
  - EXTRAHAND_MODE=live and EXTRAHAND_NOTIFY_TOKEN must be set, otherwise nothing is sent.
  - Sending mode (app setting popup_sending_mode), "test" by default: only sends to specific users (at most
    TEST_MAX_USERS) go out, so a test never reaches a whole city. "live" allows city / area / all sends.
"""

from __future__ import annotations

import json
import logging
import re
from datetime import datetime, timedelta, timezone
from typing import List, Literal, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import and_, delete, insert, select, update

from app.database import SessionLocal
from app.models import AppSetting

from . import notify_client
from .database import ad_popups, engine, init_advestiment_db

log = logging.getLogger("marketing.popups")
router = APIRouter(prefix="/popups", tags=["In-App Pop-up Notifications"])

IST = timezone(timedelta(hours=5, minutes=30))
DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
TIME = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
MODE_KEY = "popup_sending_mode"
CITY_OFF_KEY = "popup_cities_off"  # JSON list of the cities switched off on the Regions page
TEST_MAX_USERS = 5
Audience = Literal["helper", "customer"]
Target = Literal["city", "area", "work_area", "selected", "all"]


class Recipient(BaseModel):
    uid: str
    name: str = ""
    phone: str = ""


class PopupPayload(BaseModel):
    city: str = Field(default="", max_length=120)
    state: str = ""
    audience: Audience
    target: Target = "city"
    area: str = Field(default="", max_length=160)
    work_area: str = Field(default="", max_length=160)
    recipients: List[Recipient] = []
    date: str = ""
    send_time: str = "10:00"
    title: str = Field(min_length=1, max_length=120)
    message: str = Field(default="", max_length=1000)


class PopupUpdate(BaseModel):
    date: Optional[str] = None
    send_time: Optional[str] = None
    title: Optional[str] = Field(default=None, min_length=1, max_length=120)
    message: Optional[str] = Field(default=None, max_length=1000)
    target: Optional[Target] = None
    area: Optional[str] = None
    work_area: Optional[str] = None


class ModePayload(BaseModel):
    mode: Literal["test", "live"]


# ------------------------------------------------------------------ helpers
def _now_ist() -> datetime:
    return datetime.now(IST)


def _stamp() -> str:
    return _now_ist().strftime("%Y-%m-%d %H:%M:%S")


def _check_date(value: str) -> str:
    if not DATE.match(value or ""):
        raise HTTPException(400, "Date must be YYYY-MM-DD")
    try:
        datetime.strptime(value, "%Y-%m-%d")
    except ValueError:
        raise HTTPException(400, "Not a real date")
    return value


def _check_time(value: str) -> str:
    if not TIME.match(value or ""):
        raise HTTPException(400, "Time must be HH:MM")
    return value


def _row(r) -> dict:
    d = dict(r._mapping)
    d["user_ids"] = json.loads(d.get("user_ids") or "[]")
    d["recipients"] = json.loads(d.get("recipients") or "[]")
    return d


def _get(conn, popup_id: int):
    return conn.execute(select(ad_popups).where(ad_popups.c.id == popup_id)).first()


def get_mode() -> str:
    with SessionLocal() as db:
        row = db.get(AppSetting, MODE_KEY)
        return row.value if row and row.value in ("test", "live") else "test"


def set_mode(mode: str) -> None:
    with SessionLocal() as db:
        row = db.get(AppSetting, MODE_KEY) or AppSetting(key=MODE_KEY)
        row.value = mode
        db.add(row)
        db.commit()


def _check_target(values: dict) -> None:
    """The fields a target needs (city for city/area, area, work area, at least one user)."""
    t = values["target"]
    if t in ("city", "area") and not values.get("city"):
        raise HTTPException(400, "City is required")
    if t == "area" and not values.get("area"):
        raise HTTPException(400, "Area is required")
    if t == "work_area" and not values.get("work_area"):
        raise HTTPException(400, "Work area is required")
    if t == "selected" and not json.loads(values.get("user_ids") or "[]"):
        raise HTTPException(400, "Pick at least one user")
    if t in ("city", "area") and values["audience"] != "customer":
        raise HTTPException(400, "Helpers are reached by work area, not city / area")


def _city_key(city: str) -> str:
    return " ".join((city or "").split()).lower()


def off_cities() -> set[str]:
    """Cities whose pop-ups are switched off on the Regions page (lower-case names)."""
    with SessionLocal() as db:
        row = db.get(AppSetting, CITY_OFF_KEY)
    try:
        return {_city_key(c) for c in json.loads(row.value or "[]")} if row else set()
    except ValueError:
        return set()


def city_on(city: str) -> bool:
    return _city_key(city) not in off_cities() if city else True


def set_city(city: str, on: bool) -> set[str]:
    off = off_cities()
    (off.discard if on else off.add)(_city_key(city))
    with SessionLocal() as db:
        row = db.get(AppSetting, CITY_OFF_KEY) or AppSetting(key=CITY_OFF_KEY)
        row.value = json.dumps(sorted(off))
        db.add(row)
        db.commit()
    return off


def _blocked_reason(row: dict) -> str:
    """Why this notification may not go out now ('' = it may)."""
    if not notify_client.connected():
        return "ExtraHand notifications are not connected (EXTRAHAND_MODE=live and EXTRAHAND_NOTIFY_TOKEN needed)."
    # A city switched off: its city / area notifications and its task pop-ups (Task Alerts, Helper assigned) are held.
    # Sends to users picked by hand (Send to Users) still go out.
    if row.get("city") and (row["target"] in ("city", "area") or row.get("task_id")) and not city_on(row["city"]):
        return f"Pop-ups are off for {row['city']}. Turn the city on in In-App Popup → Regions."
    if get_mode() == "test":
        if row["target"] != "selected":
            return "Test mode is on: only sends to specific users go out. Switch Sending mode to Live to send to a whole city or area."
        if len(row["user_ids"]) > TEST_MAX_USERS:
            return f"Test mode is on: at most {TEST_MAX_USERS} users per send."
    return ""


def send_popup(popup_id: int) -> dict:
    """Send one notification now. Only one caller can take it (scheduled / failed → sending)."""
    init_advestiment_db()
    with engine.begin() as conn:
        row = _get(conn, popup_id)
        if not row:
            raise HTTPException(404, "Notification not found")
        p = _row(row)
        if p["status"] in ("sent", "sending"):
            raise HTTPException(409, f"Already {p['status']}")
        reason = _blocked_reason(p)
        if reason:
            conn.execute(update(ad_popups).where(ad_popups.c.id == popup_id).values(error=reason, updated_at=_stamp()))
            raise HTTPException(400, reason)
        taken = conn.execute(update(ad_popups).where(and_(ad_popups.c.id == popup_id, ad_popups.c.status == p["status"]))
                             .values(status="sending", updated_at=_stamp())).rowcount
        if not taken:
            raise HTTPException(409, "Someone else is sending it")
    try:
        res = notify_client.send(p["audience"], p["target"], p["title"], p["message"], user_ids=p["user_ids"],
                                 city=p["city"], area=p["area"], work_area=p["work_area"])
        values = {"status": "sent", "sent_at": _stamp(), "campaign_id": res["campaign_id"],
                  "recipient_count": res["recipient_count"], "error": ""}
    except notify_client.NotifyError as e:
        log.warning("[Popups] #%s failed: %s", popup_id, e)
        values = {"status": "failed", "error": str(e)}
    values["updated_at"] = _stamp()
    with engine.begin() as conn:
        conn.execute(update(ad_popups).where(ad_popups.c.id == popup_id).values(**values))
        return _row(_get(conn, popup_id))


def run_popups() -> None:
    """Worker step: send the notifications due now; ones whose day has passed unsent are marked missed."""
    init_advestiment_db()
    now = _now_ist()
    today, hhmm = now.strftime("%Y-%m-%d"), now.strftime("%H:%M")
    with engine.begin() as conn:
        conn.execute(update(ad_popups).where(and_(ad_popups.c.status == "scheduled", ad_popups.c.date < today))
                     .values(status="missed", error="Its day passed before it was sent.", updated_at=_stamp()))
        due = conn.execute(select(ad_popups.c.id).where(and_(
            ad_popups.c.status == "scheduled", ad_popups.c.date == today, ad_popups.c.send_time <= hhmm))).scalars().all()
    for popup_id in due:
        try:
            send_popup(popup_id)
        except HTTPException as e:  # blocked (test mode / not connected): mark it so the team sees why
            with engine.begin() as conn:
                conn.execute(update(ad_popups).where(and_(ad_popups.c.id == popup_id, ad_popups.c.status == "scheduled"))
                             .values(status="failed", error=str(e.detail), updated_at=_stamp()))


def _create(payload: PopupPayload, *, date: str, send_time: str) -> int:
    init_advestiment_db()
    recipients = [r.model_dump() for r in payload.recipients]
    values = {
        "city": payload.city.strip(), "state": payload.state.strip(), "audience": payload.audience, "target": payload.target,
        "area": payload.area.strip(), "work_area": payload.work_area.strip(),
        "user_ids": json.dumps([r["uid"] for r in recipients]), "recipients": json.dumps(recipients),
        "date": date, "send_time": send_time, "title": payload.title.strip(), "message": payload.message.strip(),
        "status": "scheduled", "created_at": _stamp(), "updated_at": _stamp(),
    }
    _check_target(values)
    with engine.begin() as conn:
        return conn.execute(insert(ad_popups).values(**values)).inserted_primary_key[0]


# ------------------------------------------------------------------ settings, search, reach
@router.get("/settings")
async def popup_settings():
    return {"mode": get_mode(), "connected": notify_client.connected(), "test_max_users": TEST_MAX_USERS}


@router.put("/settings")
async def save_popup_settings(payload: ModePayload):
    set_mode(payload.mode)
    return {"mode": payload.mode, "connected": notify_client.connected(), "test_max_users": TEST_MAX_USERS}


@router.get("/recipients")
def search_recipients(audience: Audience, search: str = "", city: str = "", area: str = "", work_area: str = "",
                      page: int = 1, limit: int = 20):
    """Customers / helpers by phone or name, by city (+ area), or by work area (ExtraHand search)."""
    if not any(v.strip() for v in (search, city, area, work_area)):
        raise HTTPException(400, "Type a phone number, or a city / area / work area")
    try:
        return notify_client.search(audience, search=search, city=city, area=area, work_area=work_area,
                                    page=max(1, page), limit=min(max(1, limit), 100))
    except notify_client.NotifyError as e:
        raise HTTPException(502, str(e))


@router.get("/reach")
def reach(audience: Audience, target: Target, city: str = "", area: str = "", work_area: str = ""):
    """How many users a city / area / work-area notification would reach right now (null when unknown)."""
    if target not in ("city", "area", "work_area"):
        return {"total": None}
    try:
        res = notify_client.search(audience, city=city if target != "work_area" else "",
                                   area=area if target == "area" else "",
                                   work_area=work_area if target == "work_area" else "", limit=1)
        return {"total": res["total"]}
    except notify_client.NotifyError as e:
        return {"total": None, "error": str(e)}


# ------------------------------------------------------------------ cities on / off (Regions page)
class CitySwitch(BaseModel):
    city: str = Field(min_length=1, max_length=120)
    on: bool


def _cities_out() -> dict:
    """Per city (lower-case key): on / off, notifications planned from today, sent in the last 30 days, last sent."""
    init_advestiment_db()
    today = _now_ist().strftime("%Y-%m-%d")
    month_ago = (_now_ist() - timedelta(days=30)).strftime("%Y-%m-%d")
    off = off_cities()
    out: dict[str, dict] = {c: {"on": False, "planned": 0, "sent": 0, "last_sent": ""} for c in off}
    with engine.connect() as conn:
        rows = conn.execute(select(ad_popups.c.city, ad_popups.c.status, ad_popups.c.date, ad_popups.c.sent_at)
                            .where(ad_popups.c.city != "", ad_popups.c.date >= month_ago)).all()
    for city, status, date, sent_at in rows:
        key = _city_key(city)
        d = out.setdefault(key, {"on": key not in off, "planned": 0, "sent": 0, "last_sent": ""})
        if status == "scheduled" and date >= today:
            d["planned"] += 1
        elif status == "sent":
            d["sent"] += 1
            d["last_sent"] = max(d["last_sent"], sent_at or "")
    return {"cities": out, "off": sorted(off)}


@router.get("/cities")
def popup_cities():
    return _cities_out()


@router.put("/cities")
def switch_city(payload: CitySwitch):
    set_city(payload.city, payload.on)
    log.info("[Popups] city %s switched %s", payload.city, "on" if payload.on else "off")
    return _cities_out()


# ------------------------------------------------------------------ notifications
@router.get("")
async def list_popups(city: str, audience: Optional[str] = None, year: Optional[int] = None, month: Optional[int] = None):
    """Notifications planned for a city (one audience, or both), optionally in one month."""
    init_advestiment_db()
    conds = [ad_popups.c.city == city, ad_popups.c.target != "selected"]
    if audience:
        conds.append(ad_popups.c.audience == audience)
    if year and month:
        conds.append(ad_popups.c.date.like(f"{year:04d}-{month:02d}-%"))
    with engine.connect() as conn:
        rows = conn.execute(select(ad_popups).where(and_(*conds)).order_by(ad_popups.c.date, ad_popups.c.send_time, ad_popups.c.id)).all()
    return [_row(r) for r in rows]


@router.get("/history")
def popup_history(status: Optional[str] = None, audience: Optional[str] = None, limit: int = 300):
    init_advestiment_db()
    q = select(ad_popups)
    if status:
        q = q.where(ad_popups.c.status == status)
    if audience:
        q = q.where(ad_popups.c.audience == audience)
    with engine.connect() as conn:
        rows = [_row(r) for r in conn.execute(q.order_by(ad_popups.c.id.desc()).limit(min(max(1, limit), 1000))).all()]
    return {"items": rows, **_delivery(rows)}


_delivery_cache: dict = {"at": 0.0, "data": {}, "error": ""}


def _delivery(rows: list[dict]) -> dict:
    """Delivered / failed counts from ExtraHand for the sent ones (read at most every 30 s)."""
    import time

    if not any(r["campaign_id"] for r in rows):
        return {"delivery": {}, "delivery_error": ""}
    if time.monotonic() - _delivery_cache["at"] > 30:
        try:
            _delivery_cache.update(data=notify_client.campaigns(), error="")
        except notify_client.NotifyError as e:
            _delivery_cache["error"] = str(e)
        _delivery_cache["at"] = time.monotonic()
    data = _delivery_cache["data"]
    return {"delivery": {r["campaign_id"]: data[r["campaign_id"]] for r in rows if r["campaign_id"] in data},
            "delivery_error": _delivery_cache["error"]}


@router.post("")
async def create_popup(payload: PopupPayload):
    """Plan a notification for a date + time (sent by the worker then)."""
    new_id = _create(payload, date=_check_date(payload.date), send_time=_check_time(payload.send_time))
    with engine.connect() as conn:
        return _row(_get(conn, new_id))


@router.post("/send-now")
def create_and_send(payload: PopupPayload):
    """Send to users right away (Send to Users page): saved in history, then sent."""
    now = _now_ist()
    new_id = _create(payload, date=now.strftime("%Y-%m-%d"), send_time=now.strftime("%H:%M"))
    try:
        return send_popup(new_id)
    except HTTPException as e:
        with engine.begin() as conn:
            conn.execute(update(ad_popups).where(ad_popups.c.id == new_id).values(status="failed", error=str(e.detail)))
        raise


@router.post("/{popup_id:int}/send")
def send_now(popup_id: int):
    return send_popup(popup_id)


@router.put("/{popup_id:int}")
async def update_popup(popup_id: int, payload: PopupUpdate):
    init_advestiment_db()
    fields = {k: (v.strip() if isinstance(v, str) else v) for k, v in payload.model_dump(exclude_none=True).items()}
    if "date" in fields:
        _check_date(fields["date"])
    if "send_time" in fields:
        _check_time(fields["send_time"])
    if not fields:
        raise HTTPException(400, "Nothing to update")
    with engine.begin() as conn:
        row = _get(conn, popup_id)
        if not row:
            raise HTTPException(404, "Notification not found")
        p = _row(row)
        if p["status"] in ("sent", "sending"):
            raise HTTPException(409, "A sent notification cannot be changed")
        merged = {**p, **fields, "user_ids": json.dumps(p["user_ids"])}
        _check_target(merged)
        # Editing a failed / missed one plans it again
        fields.update(status="scheduled", error="", updated_at=_stamp())
        conn.execute(update(ad_popups).where(ad_popups.c.id == popup_id).values(**fields))
        return _row(_get(conn, popup_id))


@router.delete("/{popup_id:int}")
async def delete_popup(popup_id: int):
    init_advestiment_db()
    with engine.begin() as conn:
        if not conn.execute(delete(ad_popups).where(ad_popups.c.id == popup_id)).rowcount:
            raise HTTPException(404, "Notification not found")
    return {"ok": True}
