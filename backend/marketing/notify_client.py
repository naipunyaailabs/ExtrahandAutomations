"""ExtraHand notification APIs (Doc/Missing Api Endpoints related the push notifications.docx).

  POST /notifications/broadcasts              send a push to an app's users: all, selected userIds, or a location
  GET  /notifications/recipients/search       find customers / partners by phone, city + area, or work area

Both use the fixed token EXTRAHAND_NOTIFY_TOKEN. Nothing is sent while EXTRAHAND_MODE is not "live" or the token is
empty: send() then raises NotConnected.
"""

from __future__ import annotations

import logging
from typing import Any

import httpx

from app.config import get_settings

log = logging.getLogger("marketing.notify")

APPS = {"helper": "helper_app", "customer": "customer_app"}


class NotifyError(Exception):
    pass


class NotConnected(NotifyError):
    pass


def connected() -> bool:
    s = get_settings()
    return s.extrahand_mode == "live" and bool(s.extrahand_notify_token.strip())


def _call(method: str, path: str, **kw) -> dict:
    s = get_settings()
    if not connected():
        raise NotConnected("ExtraHand notifications are not connected (EXTRAHAND_MODE=live and EXTRAHAND_NOTIFY_TOKEN needed)")
    url = f"{s.extrahand_main_base_url.rstrip('/')}{path}"
    headers = {"Authorization": f"Bearer {s.extrahand_notify_token.strip()}", "Content-Type": "application/json"}
    try:
        r = httpx.request(method, url, headers=headers, timeout=30, **kw)
    except httpx.HTTPError as e:
        raise NotifyError(f"ExtraHand could not be reached: {e}") from e
    try:
        body = r.json()
    except ValueError:
        body = {}
    if r.status_code >= 400 or body.get("success") is False:
        msg = body.get("message") or body.get("error") or r.text[:200]
        raise NotifyError(f"ExtraHand answered {r.status_code}: {msg}")
    return body


def search(audience: str, *, search: str = "", city: str = "", area: str = "", work_area: str = "",
           page: int = 1, limit: int = 20) -> dict[str, Any]:
    """Customers or partners matching a phone / name, a city (+ area) or a work area."""
    params: dict[str, Any] = {"app": APPS[audience], "page": page, "limit": limit}
    for key, value in (("search", search), ("city", city), ("area", area), ("workArea", work_area)):
        if value.strip():
            params[key] = value.strip()
    body = _call("GET", "/notifications/recipients/search", params=params)
    users = [{"uid": u.get("uid") or u.get("userId") or "", "name": u.get("name") or "", "phone": u.get("phone") or "",
              "role": u.get("role") or ""} for u in body.get("data") or []]
    pg = body.get("pagination") or {}
    return {"users": [u for u in users if u["uid"]], "total": int(pg.get("total") or len(users)),
            "page": int(pg.get("page") or page), "pages": int(pg.get("pages") or 1)}


def send(audience: str, target: str, title: str, message: str, *, user_ids: list[str] | None = None,
         city: str = "", area: str = "", work_area: str = "") -> dict[str, Any]:
    """Send one broadcast. target: all | selected | city | area | work_area."""
    body: dict[str, Any] = {"app": APPS[audience], "title": title, "message": message}
    if target == "selected":
        if not user_ids:
            raise NotifyError("Pick at least one user")
        body.update(recipientType="selected", userIds=user_ids)
    elif target in ("city", "area"):
        if not city.strip():
            raise NotifyError("City is required")
        body.update(recipientType="location", city=city.strip())
        if target == "area":
            if not area.strip():
                raise NotifyError("Area is required")
            body["area"] = area.strip()
    elif target == "work_area":
        if not work_area.strip():
            raise NotifyError("Work area is required")
        body.update(recipientType="location", workArea=work_area.strip())
    elif target != "all":
        raise NotifyError(f"Unknown target {target}")
    log.info("[Notify] sending %s → %s (%s)", APPS[audience], target, city or area or work_area or len(user_ids or []))
    data = _call("POST", "/notifications/broadcasts", json=body).get("data") or {}
    return {"campaign_id": str(data.get("id") or ""), "recipient_count": int(data.get("recipientCount") or 0),
            "status": data.get("status") or ""}


def campaigns(limit: int = 100) -> dict[str, dict[str, Any]]:
    """Delivery results of the latest campaigns, by campaign id (GET /notifications/broadcasts).

    That list needs the Main Admin login (the notify token gets 401), so it goes through the shared ExtraHand client.
    """
    if not connected():
        return {}
    from app.integrations.extrahand import get_source

    src = get_source()
    live = getattr(src, "live", src)
    if not hasattr(live, "_main"):
        return {}
    try:
        body = live._main("GET", "/notifications/broadcasts", params={"limit": limit})
    except Exception as e:  # noqa: BLE001
        raise NotifyError(f"Could not read delivery results: {e}") from e
    out: dict[str, dict[str, Any]] = {}
    for c in (body or {}).get("data") or []:
        if c.get("id"):
            out[str(c["id"])] = {"delivered": int(c.get("deliveredCount") or 0), "failed": int(c.get("failedCount") or 0),
                                 "recipients": int(c.get("recipientCount") or 0), "status": c.get("status") or "",
                                 "reason": c.get("failureReason") or ""}
    return out
