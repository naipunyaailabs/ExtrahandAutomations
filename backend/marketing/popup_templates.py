"""Pop-up Templates: ready-made In-App Pop-up texts the team picks from when planning or sending a notification.

Each template has a name (its style, e.g. "Funny & Humorous"), a title and a message. The first time the table is
created it is filled with the Saturday "Good morning" templates below; after that the team adds, edits and deletes
them on the Pop-up Templates page (deleting them all does not bring the defaults back).

Saturday Good Morning (worker step, own switch, on unless turned off): every Saturday at 09:00 India time that
Saturday's planned template goes to ALL customers of every top city whose pop-ups are on (Regions page: the top 10
cities by helpers + customers). The plan (ad_weekend_plan, one row per Saturday) is filled on its own: this month's
Saturdays now, next month's once this month's last Saturday is done. Each gets an unused template that no other coming
Saturday has, picked at random; when every template has been used they all become active again. In the
Regions calendar a Saturday can get another template, its own text, or be taken off (skipped = nothing sent).
A sent template is marked used (shown inactive on the Templates page). A Saturday missed by more than three hours
(worker down) is skipped, so a "Good morning" never arrives in the afternoon.
"""

from __future__ import annotations

import json
import random
import logging
from calendar import monthrange
from datetime import date as Date, datetime, timedelta
from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import Column, Integer, String, Table, Text, delete, func, insert, inspect, select, text, update

from app.database import SessionLocal
from app.models import AppSetting

from .database import ad_popups, engine, init_advestiment_db, metadata

log = logging.getLogger("marketing.popup_templates")
router = APIRouter(prefix="/popups/templates", tags=["In-App Pop-up Notifications"])

WEEKEND_ACTIVE_KEY = "weekend_popup_active"  # "0" = off; unset / "1" = on
WEEKEND_LAST_KEY = "weekend_popup_last"  # YYYY-MM-DD of the last Saturday handled
WEEKEND_INFO_KEY = "weekend_popup_info"  # what happened that Saturday, shown on the page
WEEKEND_KIND = "weekend"
SEND_AT = "09:00"
LATEST = "12:00"  # not sent by then (worker down) = that Saturday is skipped
TOP_CITIES = 10

ad_popup_templates = Table(
    "ad_popup_templates", metadata,
    Column("id", Integer, primary_key=True, autoincrement=True),
    Column("name", String(120), default=""),
    Column("title", Text, nullable=False),
    Column("message", Text, default=""),
    Column("used_at", String(32), default=""),  # sent by Saturday Good Morning on this day ("" = still active)
    Column("created_at", String(32)),
    Column("updated_at", String(32)),
)

# Saturday Good Morning plan: which template (or own text) goes out on each Saturday
ad_weekend_plan = Table(
    "ad_weekend_plan", metadata,
    Column("date", String(10), primary_key=True),  # YYYY-MM-DD, a Saturday
    Column("template_id", Integer, nullable=True),
    Column("title", Text, default=""),  # own text for that Saturday ("" = the template's text)
    Column("message", Text, default=""),
    Column("skipped", Integer, default=0),  # 1 = taken off in the calendar: nothing is sent
    Column("updated_at", String(32)),
)

SEEDED_KEY = "popup_templates_seeded"

DEFAULTS: list[tuple[str, str, str]] = [
    ("😂 Funny & Humorous", "శుభోదయం! ☀️",
     "ఈరోజు Saturday! పనులు చూస్తే Monday లా అనిపిస్తుందా? 😂 Don't Worry! మీ పనుల బాధ్యత ExtraHand కి ఇచ్చేయండి. "
     "మీరు మాత్రం Weekend ని Enjoy చేయండి! 😉"),
    ("😎 Chill & Relaxing", "శుభోదయం! 🌸",
     "ఈరోజు మీ రోజు! Work Tension పక్కన పెట్టండి, Relax అవ్వండి. మీ పనులు మేము చూసుకుంటాం. Enjoy Your Weekend with ExtraHand! ❤️"),
    ("🤣 Joke & Comedy", "శుభోదయం! 😂",
     "Saturday వచ్చింది... కానీ పనులు మాత్రం సెలవు తీసుకోలేదు కదా! 😜 వాటిని చూసుకోవడానికి ExtraHand ఉందిగా! మీరు మాత్రం హాయిగా ఉండండి!"),
    ("❤️ Caring & Friendly", "శుభోదయం! ☀️",
     "మీ Weekend మీకోసమే! కుటుంబంతో సమయం గడపండి, Friends తో Enjoy చేయండి. చిన్న చిన్న పనుల కోసం మీ ఆనందాన్ని తగ్గించుకోకండి. "
     "ExtraHand మీతోనే ఉంది! ❤️"),
    ("🎉 Exciting & Energetic", "శుభోదయం! 🥳",
     "Weekend Mode ON! 🔥 ఈరోజు కొత్తగా ఏదైనా చేయండి, సరదాగా గడపండి. పనుల గురించి ఆలోచించడం మానేయండి. ExtraHand చూసుకుంటుంది!"),
    ("😜 Naughty & Playful", "శుభోదయం!",
     "మీరు Weekend కోసం Wait చేస్తున్నారు... మీ పనులు మాత్రం మీ కోసం Wait చేస్తున్నాయి! 😂 Don't worry, వాటిని ExtraHand కి అప్పగించండి. "
     "మీరు Enjoy చేయండి!"),
    ("🌞 Positive & Motivational", "శుభోదయం! ✨",
     "ప్రతి Weekend ఒక కొత్త అవకాశం! మీకు ఇష్టమైన పనులు చేయండి, కొత్త జ్ఞాపకాలు సృష్టించండి. మిగతా పనుల కోసం ExtraHand ఉంది. "
     "Have a Beautiful Saturday! ❤️"),
    ("🛌 Lazy Saturday", "శుభోదయం! 😴",
     "ఈరోజు త్వరగా లేవాల్సిన అవసరం లేదు... పనుల గురించి టెన్షన్ పడాల్సిన అవసరం అంతకన్నా లేదు! 😂 హాయిగా Relax అవ్వండి. "
     "ExtraHand మీకు Help చేయడానికి Ready!"),
    ("💃 Weekend Party Mood", "శుభోదయం! 🎶",
     "Saturday అంటే Shopping, Movies, Friends & Family Time! 🥳 ఇంటి పనులు మీ Fun కి అడ్డురానివ్వకండి. "
     "ExtraHand తో మీ Weekend ని మరింత Special చేసుకోండి!"),
    ("💛 Emotional & Heartwarming", "శుభోదయం! 🌻",
     "రోజంతా అందరి కోసం కష్టపడుతున్నారు కదా! ఈ Weekend కొంచెం మీకోసం కూడా సమయం కేటాయించండి. "
     "మీ పనుల్లో సహాయం చేయడానికి ExtraHand ఎప్పుడూ సిద్ధంగా ఉంటుంది. Take Care & Stay Happy! ❤️"),
]


class TemplatePayload(BaseModel):
    name: str = Field(default="", max_length=120)
    title: str = Field(min_length=1, max_length=120)
    message: str = Field(default="", max_length=1000)


class WeekendPayload(BaseModel):
    active: bool


class PlanPayload(BaseModel):
    """One Saturday in the calendar: another template, its own text ("" = the template's), or taken off."""
    template_id: Optional[int] = None
    title: Optional[str] = Field(default=None, max_length=120)
    message: Optional[str] = Field(default=None, max_length=1000)
    skipped: Optional[bool] = None


_columns_checked = False


def _stamp() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _ready() -> None:
    """Create the table and, once ever, fill it with the default templates."""
    global _columns_checked
    init_advestiment_db()
    ad_popup_templates.create(engine, checkfirst=True)
    ad_weekend_plan.create(engine, checkfirst=True)
    if not _columns_checked:  # a table made before used_at existed
        if "used_at" not in {c["name"] for c in inspect(engine).get_columns("ad_popup_templates")}:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE ad_popup_templates ADD COLUMN used_at VARCHAR(32) DEFAULT ''"))
        _columns_checked = True
    with SessionLocal() as db:
        if db.get(AppSetting, SEEDED_KEY):
            return
        with engine.begin() as conn:
            if not conn.execute(select(func.count()).select_from(ad_popup_templates)).scalar():
                now = _stamp()
                conn.execute(insert(ad_popup_templates), [
                    {"name": n, "title": t, "message": m, "created_at": now, "updated_at": now} for n, t, m in DEFAULTS
                ])
        db.add(AppSetting(key=SEEDED_KEY, value="1"))
        db.commit()


def _clean(p: TemplatePayload) -> dict:
    title = p.title.strip()
    if not title:
        raise HTTPException(400, "The title is empty.")
    return {"name": p.name.strip(), "title": title, "message": p.message.strip(), "updated_at": _stamp()}


def _one(conn, template_id: int) -> dict:
    row = conn.execute(select(ad_popup_templates).where(ad_popup_templates.c.id == template_id)).mappings().first()
    if not row:
        raise HTTPException(404, "Template not found.")
    return dict(row)


@router.get("")
def list_templates():
    """Every template, with the coming Saturdays it is planned for (planned_on: In process on the page)."""
    ensure_plan()
    with engine.begin() as conn:
        rows = conn.execute(select(ad_popup_templates).order_by(ad_popup_templates.c.id)).mappings().all()
        planned = _planned_on(conn)
    return [{**dict(r), "planned_on": planned.get(r["id"], [])} for r in rows]


def _planned_on(conn, skip_day: str = "") -> dict[int, list[str]]:
    """template id → the coming Saturdays (not taken off, not own text, not yet sent) that will send it."""
    today = _now().strftime("%Y-%m-%d")
    done_today = _setting(WEEKEND_LAST_KEY) == today
    out: dict[int, list[str]] = {}
    for r in conn.execute(select(ad_weekend_plan).where(ad_weekend_plan.c.date >= today, ad_weekend_plan.c.skipped == 0,
                                                        ad_weekend_plan.c.title == "").order_by(ad_weekend_plan.c.date)).mappings():
        if r["template_id"] and r["date"] != skip_day and _pending(r["date"], today, done_today):
            out.setdefault(r["template_id"], []).append(r["date"])
    return out


@router.post("")
def create_template(payload: TemplatePayload):
    _ready()
    values = _clean(payload)
    with engine.begin() as conn:
        new_id = conn.execute(insert(ad_popup_templates).values(**values, created_at=values["updated_at"])).inserted_primary_key[0]
        return _one(conn, new_id)


@router.put("/{template_id:int}")
def update_template(template_id: int, payload: TemplatePayload):
    _ready()
    with engine.begin() as conn:
        _one(conn, template_id)
        conn.execute(update(ad_popup_templates).where(ad_popup_templates.c.id == template_id).values(**_clean(payload)))
        return _one(conn, template_id)


@router.delete("/{template_id:int}")
def delete_template(template_id: int):
    _ready()
    with engine.begin() as conn:
        _one(conn, template_id)
        conn.execute(delete(ad_popup_templates).where(ad_popup_templates.c.id == template_id))
    return {"ok": True}


@router.post("/{template_id:int}/reactivate")
def reactivate_template(template_id: int):
    """A used template becomes active again (it can be picked for a coming Saturday)."""
    _ready()
    with engine.begin() as conn:
        _one(conn, template_id)
        conn.execute(update(ad_popup_templates).where(ad_popup_templates.c.id == template_id).values(used_at=""))
        return _one(conn, template_id)


# ------------------------------------------------------------------ Saturday Good Morning
def _setting(key: str) -> str | None:
    with SessionLocal() as db:
        row = db.get(AppSetting, key)
        return row.value if row else None


def _put_setting(key: str, value: str) -> None:
    with SessionLocal() as db:
        row = db.get(AppSetting, key) or AppSetting(key=key)
        row.value = value
        db.add(row)
        db.commit()


def weekend_on() -> bool:
    return _setting(WEEKEND_ACTIVE_KEY) != "0"


def _now():
    from .popups import _now_ist

    return _now_ist()


def top_cities() -> list[dict] | None:
    """The Regions page's top cities (by helpers + customers) whose pop-ups are on. None while regions still load."""
    from user_engagement.regions import NO_CITY, NO_LOCATION, regions_summary

    from .popups import city_on

    data = regions_summary()
    if not data or data.get("loading") or not data.get("states"):
        return None
    rows = [{"city": c["name"], "state": s["name"],
             "total": int(c.get("customers") or 0) + int(c.get("helpers") or 0)}
            for s in data["states"] if s["name"] != NO_LOCATION
            for c in s.get("cities", []) if c["name"] != NO_CITY]
    top = [r for r in sorted(rows, key=lambda r: -r["total"])[:TOP_CITIES] if r["total"] > 0]
    return [r for r in top if city_on(r["city"])]


def saturdays(year: int, month: int) -> list[str]:
    return [f"{year:04d}-{month:02d}-{d:02d}" for d in range(1, monthrange(year, month)[1] + 1)
            if Date(year, month, d).weekday() == 5]


def _month_after(year: int, month: int) -> tuple[int, int]:
    return (year + 1, 1) if month == 12 else (year, month + 1)


def _pending(day: str, today: str, done_today: bool) -> bool:
    """A Saturday still to come (today's counts until it has been handled)."""
    return day > today or (day == today and not done_today)


def _pick(conn, templates: list[dict], plan: dict[str, dict], today: str) -> Optional[int]:
    """The next template for a Saturday: the first unused one no coming Saturday has (none left = a new round)."""
    taken = {r["template_id"] for d, r in plan.items() if d >= today and not r["skipped"] and r["template_id"]}
    free = [t for t in templates if t["id"] not in taken]
    unused = [t for t in free if not t.get("used_at")]
    if unused:
        return random.choice(unused)["id"]  # random among the templates not used yet
    if free:  # every free template has been used: they become active again
        ids = [t["id"] for t in free]
        conn.execute(update(ad_popup_templates).where(ad_popup_templates.c.id.in_(ids)).values(used_at=""))
        for t in free:
            t["used_at"] = ""
        return free[0]["id"]
    return templates[0]["id"] if templates else None


def ensure_plan() -> None:
    """Give every coming Saturday of this month a template; next month's once this month's are done."""
    _ready()
    now = _now()
    today = now.strftime("%Y-%m-%d")
    done_today = _setting(WEEKEND_LAST_KEY) == today
    this_month = [d for d in saturdays(now.year, now.month) if _pending(d, today, done_today)]
    days = this_month or [d for d in saturdays(*_month_after(now.year, now.month))]
    with engine.begin() as conn:
        templates = [dict(r) for r in conn.execute(select(ad_popup_templates).order_by(ad_popup_templates.c.id)).mappings()]
        ids = {t["id"] for t in templates}
        plan = {r["date"]: dict(r) for r in conn.execute(select(ad_weekend_plan).where(ad_weekend_plan.c.date >= today)).mappings()}
        for d in days:
            row = plan.get(d)
            if row and (row["skipped"] or row["template_id"] in ids or row.get("title")):
                continue  # planned already (or own text, or taken off)
            tid = _pick(conn, templates, plan, today)
            if tid is None:
                return
            values = {"template_id": tid, "title": "", "message": "", "skipped": 0, "updated_at": _stamp()}
            if row:
                conn.execute(update(ad_weekend_plan).where(ad_weekend_plan.c.date == d).values(**values))
            else:
                conn.execute(insert(ad_weekend_plan).values(date=d, **values))
            plan[d] = {"date": d, **values}


def _text_for(row: dict, templates: dict[int, dict]) -> tuple[str, str, Optional[dict]]:
    tpl = templates.get(row.get("template_id") or 0)
    if row.get("title"):
        return row["title"], row.get("message") or "", tpl
    return (tpl["title"], tpl["message"] or "", tpl) if tpl else ("", "", None)


def run_weekend_popups() -> None:
    """Worker step: on Saturday from 09:00 India time, send that Saturday's text to every customer of the cities on."""
    from . import popups

    if not weekend_on():
        return
    now = popups._now_ist()
    today, hhmm = now.strftime("%Y-%m-%d"), now.strftime("%H:%M")
    if now.weekday() != 5 or hhmm < SEND_AT or _setting(WEEKEND_LAST_KEY) == today:
        return
    info: dict = {"date": today, "sent_cities": [], "failed_cities": [], "users": 0}

    def finish(note: str = "") -> None:
        info["note"] = note
        _put_setting(WEEKEND_LAST_KEY, today)
        _put_setting(WEEKEND_INFO_KEY, json.dumps(info, ensure_ascii=False))
        ensure_plan()  # the last Saturday of the month done: next month's get their templates

    if hhmm >= LATEST:
        return finish("Skipped: the worker was not running at 09:00.")
    ensure_plan()
    with engine.begin() as conn:
        row = conn.execute(select(ad_weekend_plan).where(ad_weekend_plan.c.date == today)).mappings().first()
        templates = {t["id"]: dict(t) for t in conn.execute(select(ad_popup_templates)).mappings()}
    if row and row["skipped"]:
        return finish("Taken off in the calendar: nothing sent this Saturday.")
    title, message, tpl = _text_for(dict(row), templates) if row else ("", "", None)
    if not title:
        return finish("No template planned. Add one on the Pop-up Templates page.")
    try:
        cities = top_cities()
    except Exception as exc:  # noqa: BLE001  (ExtraHand not reachable: try again on the next tick)
        log.warning("[Weekend popups] cities not readable: %s", exc)
        return
    if cities is None:
        return  # regions still loading: next tick
    if not cities:
        return finish("No city has pop-ups on.")
    info.update(template_id=tpl["id"] if tpl else None, template_name=(tpl["name"] or tpl["title"]) if tpl else "Own text")
    _put_setting(WEEKEND_LAST_KEY, today)  # claim the day before sending, so it never goes twice

    for c in cities:
        payload = popups.PopupPayload(city=c["city"], state=c["state"], audience="customer", target="city",
                                      title=title[:120], message=message[:1000])
        popup_id = popups._create(payload, date=today, send_time=SEND_AT)
        with engine.begin() as conn:
            conn.execute(update(ad_popups).where(ad_popups.c.id == popup_id).values(kind=WEEKEND_KIND))
        try:
            done = popups.send_popup(popup_id)
            ok, error = done["status"] == "sent", done.get("error") or ""
            info["users"] += int(done.get("recipient_count") or 0) if ok else 0
        except HTTPException as e:
            ok, error = False, str(e.detail)
            with engine.begin() as conn:
                conn.execute(update(ad_popups).where(ad_popups.c.id == popup_id, ad_popups.c.status == "scheduled")
                             .values(status="failed", error=error, updated_at=popups._stamp()))
        if ok:
            info["sent_cities"].append(c["city"])
        else:
            info["failed_cities"].append({"city": c["city"], "error": error})
    if info["sent_cities"] and tpl:
        with engine.begin() as conn:
            conn.execute(update(ad_popup_templates).where(ad_popup_templates.c.id == tpl["id"]).values(used_at=today))
    log.info("[Weekend popups] %s: %s to %d cities (%d failed)", today, info["template_name"],
             len(info["sent_cities"]), len(info["failed_cities"]))
    finish("" if info["sent_cities"] else "Nothing was sent, so the template stays active.")


def _next_run(now: datetime) -> datetime:
    """The coming Saturday 09:00 (today if it is Saturday and today's has not been handled yet)."""
    days = (5 - now.weekday()) % 7
    at = (now + timedelta(days=days)).replace(hour=9, minute=0, second=0, microsecond=0)
    done_today = _setting(WEEKEND_LAST_KEY) == now.strftime("%Y-%m-%d")
    if days == 0 and (done_today or now.strftime("%H:%M") >= LATEST):
        at += timedelta(days=7)
    return at


def _plan_rows(days: list[str]) -> list[dict]:
    """Each Saturday as the calendar shows it: template, text, taken off, and what was sent."""
    now = _now()
    today = now.strftime("%Y-%m-%d")
    done_today = _setting(WEEKEND_LAST_KEY) == today
    with engine.begin() as conn:
        templates = {t["id"]: dict(t) for t in conn.execute(select(ad_popup_templates)).mappings()}
        plan = {r["date"]: dict(r) for r in conn.execute(select(ad_weekend_plan).where(ad_weekend_plan.c.date.in_(days))).mappings()}
        sent = conn.execute(select(ad_popups.c.date, ad_popups.c.status, ad_popups.c.recipient_count)
                            .where(ad_popups.c.kind == WEEKEND_KIND, ad_popups.c.date.in_(days))).all()
    out = []
    for d in days:
        row = plan.get(d)
        title, message, tpl = _text_for(row, templates) if row else ("", "", None)
        mine = [s for s in sent if s[0] == d]
        out.append({
            "date": d, "planned": bool(row), "skipped": bool(row and row["skipped"]),
            "template_id": tpl["id"] if tpl else None, "template_name": (tpl["name"] or tpl["title"]) if tpl else "",
            "title": title, "message": message, "custom": bool(row and row.get("title")),
            "editable": _pending(d, today, done_today),
            "sent_cities": sum(1 for s in mine if s[1] == "sent"),
            "failed_cities": sum(1 for s in mine if s[1] in ("failed", "missed")),
            "users": sum(int(s[2] or 0) for s in mine if s[1] == "sent"),
        })
    return out


def _weekend_out() -> dict:
    from . import notify_client, popups

    ensure_plan()
    now = popups._now_ist()
    next_run = _next_run(now)
    nxt = _plan_rows([next_run.strftime("%Y-%m-%d")])[0]
    with engine.begin() as conn:
        used = conn.execute(select(func.count()).select_from(ad_popup_templates)
                            .where(ad_popup_templates.c.used_at != "")).scalar() or 0
        upcoming = conn.execute(select(ad_weekend_plan.c.date, ad_weekend_plan.c.template_id)
                                .where(ad_weekend_plan.c.date >= now.strftime("%Y-%m-%d"), ad_weekend_plan.c.skipped == 0,
                                       ad_weekend_plan.c.title == "")
                                .order_by(ad_weekend_plan.c.date)).all()
    try:
        cities = top_cities()
    except Exception:  # noqa: BLE001
        cities = None
    try:
        last = json.loads(_setting(WEEKEND_INFO_KEY) or "null")
    except ValueError:
        last = None
    return {
        "active": weekend_on(), "connected": notify_client.connected(), "mode": popups.get_mode(),
        "send_at": SEND_AT, "next_run": next_run.strftime("%Y-%m-%d %H:%M"),
        "next_template": None if nxt["skipped"] or not nxt["title"] else
        {"id": nxt["template_id"], "name": nxt["template_name"] or "Own text", "title": nxt["title"]},
        "next_skipped": nxt["skipped"],
        "planned": [{"date": d, "template_id": t} for d, t in upcoming],
        "cities": [c["city"] for c in cities] if cities is not None else None,
        "used": used, "last": last,
    }


@router.get("/weekend")
def weekend_status():
    return _weekend_out()


@router.put("/weekend")
def weekend_switch(payload: WeekendPayload):
    _put_setting(WEEKEND_ACTIVE_KEY, "1" if payload.active else "0")
    log.info("[Weekend popups] switched %s", "on" if payload.active else "off")
    return _weekend_out()


@router.get("/plan")
def weekend_plan(year: int, month: int):
    """The Saturdays of a month for the Regions calendar (this month's and, once they are done, next month's are
    filled on their own; later months show as 'picked later')."""
    if not 1 <= month <= 12:
        raise HTTPException(400, "Month must be 1-12")
    ensure_plan()
    return {"active": weekend_on(), "send_at": SEND_AT, "saturdays": _plan_rows(saturdays(year, month))}


@router.put("/plan/{day}")
def edit_plan(day: str, payload: PlanPayload):
    """Change one coming Saturday: another template, its own text ("" title = the template's text), or take it off."""
    try:
        when = datetime.strptime(day, "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(400, "Date must be YYYY-MM-DD")
    if when.weekday() != 5:
        raise HTTPException(400, "Only Saturdays have the Good Morning pop-up.")
    today = _now().strftime("%Y-%m-%d")
    if not _pending(day, today, _setting(WEEKEND_LAST_KEY) == today):
        raise HTTPException(400, "This Saturday is over.")
    _ready()
    with engine.begin() as conn:
        row = conn.execute(select(ad_weekend_plan).where(ad_weekend_plan.c.date == day)).mappings().first()
        values: dict = {"updated_at": _stamp()}
        if payload.template_id is not None:
            tpl = _one(conn, payload.template_id)
            current = row["template_id"] if row else None
            if payload.template_id != current:  # never the same template twice
                other = _planned_on(conn, skip_day=day).get(payload.template_id)
                if other:
                    raise HTTPException(409, f"That template is already planned for {other[0]}. Pick one that is not used.")
                if tpl.get("used_at"):
                    raise HTTPException(409, "That template was already sent. Make it active again on the Templates page first.")
            values.update(template_id=payload.template_id, title="", message="")
        if payload.title is not None:
            values.update(title=payload.title.strip(), message=(payload.message or "").strip() if payload.title.strip() else "")
        if payload.skipped is not None:
            values["skipped"] = 1 if payload.skipped else 0
        if row:
            conn.execute(update(ad_weekend_plan).where(ad_weekend_plan.c.date == day).values(**values))
        else:
            conn.execute(insert(ad_weekend_plan).values(date=day, **{"template_id": None, "title": "", "message": "",
                                                                       "skipped": 0, **values}))
    log.info("[Weekend popups] plan %s changed: %s", day, payload.model_dump(exclude_none=True))
    ensure_plan()  # a template given up here can go to another Saturday
    return _plan_rows([day])[0]
