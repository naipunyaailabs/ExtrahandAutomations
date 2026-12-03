import { motion } from "framer-motion";
import {
  ArrowLeft, BellRing, Copy, FileText, RotateCcw, CalendarClock, CheckCircle2, ChevronLeft, ChevronRight, Clock, FlaskConical, History, Info, Loader2, MapPin, MapPinOff, Pencil, Plus, Power,
  Radio, RefreshCw, Search, Send, Trash2, UserRound, Users, Wrench, X, XCircle, Zap,
} from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { useToast } from "../components/ui";
import { usePoll } from "../hooks";
import type {
  AdDelivery, AdPopup, AdPopupAudience, AdPopupCities, AdPopupBody, AdPopupHistory, AdPopupSettings, AdPopupTarget, AdPopupTemplate, AdRecipient, AdWeekendDay, AdWeekendPlan, AdWeekendPlanBody, AdWeekendPopups, AdRecipientPage, AdTaskAlertSettings, EngagementRegions,
} from "../types";
import "./popup-notifications.css";

/*
 * In-App Pop-up Notifications (its own In-App Popup module, /popups).
 *  - Regions: top 10 cities by helpers + customers → a city → Helpers / Customers calendar. Click a date to plan a
 *    notification for the whole city, one area (customers) or a work area (helpers), at a time. The worker sends it then.
 *  - Send to Users: find customers / helpers by phone number, or a whole city / area / work area, and send now.
 *  - Pop-up Templates: ready-made title + message texts, picked in the forms above (backend marketing/popup_templates.py).
 *  - History: every notification with its status and how many users it reached.
 * Sending goes through ExtraHand's notification API (backend/marketing/popups.py). Test mode (default) only lets
 * sends to a few specific users go out, so a test never reaches a whole city.
 */

const TOP = 10;
const NO_CITY = "City not set";
const NOT_PLACED = "Location not set";
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const AUDIENCE: Record<AdPopupAudience, { label: string; one: string; icon: typeof Wrench }> = {
  helper: { label: "Helpers", one: "helper", icon: Wrench },
  customer: { label: "Customers", one: "customer", icon: UserRound },
};
const STATUS: Record<AdPopup["status"], string> = {
  scheduled: "Planned", sending: "Sending…", sent: "Sent", failed: "Failed", missed: "Missed", stopped: "Stopped",
};

const num = (v: number) => v.toLocaleString("en-IN");
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The pages live under /popups (their own In-App Popup module). */
export function usePopupBase() {
  return "/popups";
}

/** Old links (/advertisement/popups/..., /engagement/popups/...) go to the same page under /popups. */
export function OldPopupRedirect() {
  const { pathname, search } = useLocation();
  return <Navigate to={pathname.replace(/^\/(advertisement|engagement)\/popups/, "/popups") + search} replace />;
}

/** Who a notification goes to, in words. */
export function targetText(p: Pick<AdPopup, "target" | "city" | "area" | "work_area" | "recipients" | "audience">) {
  const who = AUDIENCE[p.audience].label.toLowerCase();
  switch (p.target) {
    case "city": return `All ${who} in ${p.city}`;
    case "area": return `${AUDIENCE[p.audience].label} in ${p.area}, ${p.city}`;
    case "work_area": return `${AUDIENCE[p.audience].label} in work area ${p.work_area}`;
    case "selected": {
      const r = p.recipients ?? [];
      const first = r.slice(0, 2).map((x) => x.name || x.phone || x.uid).join(", ");
      return r.length > 2 ? `${first} +${r.length - 2} more` : first || "Selected users";
    }
    default: return `Every ${AUDIENCE[p.audience].one}`;
  }
}

interface City { name: string; state: string; helpers: number; customers: number }

function useCities() {
  const data = usePoll<EngagementRegions>(api.engagement.regions, 60000);
  const r = data.data;
  const ready = !!(r && !r.loading && r.states);
  const cities = useMemo<City[]>(() => (r?.states ?? []).filter((s) => s.name !== NOT_PLACED).flatMap((s) => s.cities
    .filter((c) => c.name !== NO_CITY)
    .map((c) => ({ name: c.name, state: s.name, helpers: c.helpers, customers: c.customers }))), [r]);
  // Users with no city saved (state "Location not set", or city "City not set")
  const unplaced = useMemo(() => {
    let helpers = 0, customers = 0;
    for (const st of r?.states ?? []) for (const c of st.cities) {
      if (st.name === NOT_PLACED || c.name === NO_CITY) { helpers += c.helpers; customers += c.customers; }
    }
    return { helpers, customers };
  }, [r]);
  return { cities, unplaced, ready, error: data.error };
}

// ------------------------------------------------------------------ sending mode bar (shared)
function SendingBar() {
  const toast = useToast();
  const s = usePoll<AdPopupSettings>(api.marketing.popups.settings, 30000);
  const [busy, setBusy] = useState(false);
  const cfg = s.data;
  const change = async (mode: "test" | "live") => {
    if (mode === "live" && !window.confirm("Switch to LIVE sending?\n\nCity, area and work-area notifications will then reach every matching user in the app.")) return;
    setBusy(true);
    try {
      await api.marketing.popups.saveSettings(mode);
      toast.success(mode === "live" ? "Live sending is on" : "Test mode is on");
      s.refresh();
    } catch (e) {
      toast.error("Could not change the sending mode", errText(e));
    } finally {
      setBusy(false);
    }
  };
  if (!cfg) return <div className="pn-bar-mode"><Loader2 size={14} className="spin" /> Checking the ExtraHand connection…</div>;
  return (
    <div className={`pn-bar-mode ${!cfg.connected ? "off" : cfg.mode}`}>
      {!cfg.connected ? (
        <><XCircle size={16} /><span><b>Not connected to ExtraHand notifications.</b> Nothing is sent. Set EXTRAHAND_MODE=live and EXTRAHAND_NOTIFY_TOKEN in backend/.env.</span></>
      ) : cfg.mode === "test" ? (
        <><FlaskConical size={16} /><span><b>Test mode:</b> only sends to specific users go out (at most {cfg.test_max_users}). City / area sends are held back, so test with your own number first.</span></>
      ) : (
        <><Radio size={16} /><span><b>Live sending:</b> notifications go to every matching user in the app.</span></>
      )}
      {cfg.connected && (
        <div className="pn-mode-switch" role="tablist" aria-label="Sending mode">
          <button role="tab" aria-selected={cfg.mode === "test"} className={cfg.mode === "test" ? "on" : ""} disabled={busy} onClick={() => change("test")}>Test</button>
          <button role="tab" aria-selected={cfg.mode === "live"} className={cfg.mode === "live" ? "on live" : ""} disabled={busy} onClick={() => change("live")}>Live</button>
        </div>
      )}
    </div>
  );
}

/** Task Alerts on / off and how many helpers each alert goes to. */
function TaskAlertSwitch() {
  const toast = useToast();
  const s = usePoll<AdTaskAlertSettings>(api.marketing.popups.taskAlerts, 20000);
  const [busy, setBusy] = useState(false);
  const [max, setMax] = useState("");
  const cfg = s.data;
  const savedMax = cfg?.max_helpers;
  useEffect(() => { if (savedMax) setMax(String(savedMax)); }, [savedMax]);
  const save = async (body: { active?: boolean; max_helpers?: number }, ok: string) => {
    setBusy(true);
    try {
      await api.marketing.popups.saveTaskAlerts(body);
      toast.success(ok);
      s.refresh();
    } catch (e) {
      toast.error("Could not save", errText(e));
    } finally {
      setBusy(false);
    }
  };
  if (!cfg) return <div className="pn-task-switch"><Loader2 size={14} className="spin" /> Loading Task Alerts…</div>;
  const perAlert = cfg.mode === "test" ? Math.min(cfg.max_helpers, cfg.test_max_users) : cfg.max_helpers;
  return (
    <div className={`pn-task-switch ${cfg.active ? "on" : ""}`}>
      <div className="pn-task-main">
        <span className="pn-task-state">{cfg.active ? <><Radio size={15} /> On</> : "Off"}</span>
        <div>
          <b>Pop-up to the nearest helpers when a customer posts a task</b>
          <small>
            Wave 1 at once: Aadhaar-verified helpers only (the area's preferred partners first, then the nearest who do that service).
            Wave 2, {cfg.wave2_minutes} minutes later: the other helpers, only if nobody has taken the task by then.
            {cfg.active && cfg.since && <> Tasks posted since {new Date(cfg.since).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" })}.</>}
            {" "}Calls and WhatsApp messages are separate (Calling Agent / WhatsApp Agent switches).
          </small>
        </div>
        <button type="button" className={`pn-task-btn ${cfg.active ? "stop" : ""}`} disabled={busy || (!cfg.active && !cfg.connected)}
          onClick={() => save({ active: !cfg.active }, cfg.active ? "Task alerts are off" : "Task alerts are on")}>
          {busy && <Loader2 size={13} className="spin" />}{cfg.active ? "Turn off" : "Turn on"}
        </button>
      </div>
      <div className="pn-task-meta">
        <label>
          Helpers per task
          <input type="number" min={1} max={100} value={max} onChange={(e) => setMax(e.target.value)} />
          {Number(max) !== cfg.max_helpers && Number(max) >= 1 && Number(max) <= 100 && (
            <button type="button" disabled={busy} onClick={() => save({ max_helpers: Number(max) }, "Saved")}>Save</button>
          )}
        </label>
        {cfg.mode === "test" && <span className="pn-task-note"><FlaskConical size={12} /> Test mode: {perAlert} nearest helpers per task</span>}
        <span>{num(cfg.counts.tasks)} tasks · {num(cfg.counts.sent)} pop-ups sent · {num(cfg.counts.helpers)} helpers reached{cfg.counts.stopped ? ` · ${cfg.counts.stopped} stopped (task taken)` : ""}{cfg.counts.failed ? ` · ${cfg.counts.failed} failed` : ""}</span>
        <Link to="/calling/templates" className="pn-task-link">Edit pop-up text</Link>
        {cfg.checked_at && <span>Last check {cfg.checked_at.slice(11, 16)}</span>}
        {cfg.error && <span className="pn-err-line">{cfg.error}</span>}
      </div>
    </div>
  );
}

function StatusChip({ p }: { p: AdPopup }) {
  return (
    <span className={`pn-status ${p.status}`} title={p.error || undefined}>
      {p.status === "sent" ? <CheckCircle2 size={11} /> : p.status === "failed" || p.status === "missed" || p.status === "stopped" ? <XCircle size={11} /> : <Clock size={11} />}
      {STATUS[p.status]}{p.status === "sent" && p.recipient_count ? ` · ${num(p.recipient_count)} users` : ""}
    </span>
  );
}

// ------------------------------------------------------------------ Regions: top 10 cities
const cityKey = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
const shortDay = (stamp: string) => {
  const d = stamp ? new Date(stamp.replace(" ", "T") + "+05:30") : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString("en-IN", { day: "numeric", month: "short" }) : "";
};

/** On / off switch of one city's pop-ups. */
function CitySwitch({ city, on, busy, onChange }: { city: string; on: boolean; busy: boolean; onChange: (on: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} disabled={busy}
      className={`pn-switch ${on ? "on" : ""}`} onClick={() => onChange(!on)}
      title={on ? `Pop-ups are on for ${city}. Click to turn them off.` : `Pop-ups are off for ${city}. Click to turn them on.`}>
      <span className="pn-switch-track"><span className="pn-switch-knob">{busy && <Loader2 size={10} className="spin" />}</span></span>
      <span className="pn-switch-label">{on ? "Pop-ups on" : "Pop-ups off"}</span>
    </button>
  );
}

type CityFilter = "all" | "on" | "off";

export function PopupRegionsPage() {
  const base = usePopupBase();
  const toast = useToast();
  const { cities, unplaced, ready, error } = useCities();
  const states = usePoll<AdPopupCities>(api.marketing.popups.cities, 30000);
  const [local, setLocal] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [filter, setFilter] = useState<CityFilter>("all");
  const unplacedTotal = unplaced.helpers + unplaced.customers;
  const top = [...cities].sort((a, b) => b.helpers + b.customers - (a.helpers + a.customers)).slice(0, TOP)
    .filter((c) => c.helpers + c.customers > 0);
  const sum = top.reduce((a, c) => ({ h: a.h + c.helpers, c: a.c + c.customers }), { h: 0, c: 0 });
  const stateOf = (name: string) => states.data?.cities[cityKey(name)];
  const isOn = (name: string) => local[cityKey(name)] ?? stateOf(name)?.on ?? true;
  const onCount = top.filter((c) => isOn(c.name)).length;
  const shown = top.filter((c) => filter === "all" || (filter === "on") === isOn(c.name));

  const toggle = async (city: string, on: boolean) => {
    if (!on && !window.confirm(`Turn off pop-ups for ${city}?\n\nNothing will be sent there until you turn it back on: planned city notifications, new-task alerts to helpers and "helper assigned" pop-ups to customers.`)) return;
    const key = cityKey(city);
    setLocal((m) => ({ ...m, [key]: on }));
    setBusy(key);
    try {
      await api.marketing.popups.switchCity(city, on);
      await states.refresh();
      toast.success(on ? `Pop-ups on for ${city}` : `Pop-ups off for ${city}`);
    } catch (e) {
      toast.error("Could not change the city", errText(e));
    } finally {
      setLocal((m) => { const n = { ...m }; delete n[key]; return n; });
      setBusy(null);
    }
  };

  return (
    <div className="pn-page">
      <header className="pn-head">
        <div>
          <h1><span className="pn-head-icon"><BellRing size={18} /></span> In-App Pop-up Notification</h1>
          <p>Top {TOP} cities by helpers + customers. Switch a city's pop-ups on or off, or open it to plan notifications for its helpers or customers.</p>
        </div>
        {ready && top.length > 0 && (
          <div className="pn-kpis">
            <span className="pn-kpi on"><small><Power size={12} /> Pop-ups on</small><b className="tabular">{onCount}<em>/{top.length}</em></b></span>
            <span className="pn-kpi h"><small><Wrench size={12} /> Helpers</small><b className="tabular">{num(sum.h)}</b></span>
            <span className="pn-kpi c"><small><UserRound size={12} /> Customers</small><b className="tabular">{num(sum.c)}</b></span>
            {unplacedTotal > 0 && <span className="pn-kpi"><small><MapPinOff size={12} /> No location</small><b className="tabular">{num(unplacedTotal)}</b></span>}
          </div>
        )}
      </header>
      <SendingBar />

      {error && <div className="pn-error">{error}</div>}
      {!ready && !error && (
        <p className="pn-wait"><Loader2 size={14} className="spin" /> Reading every customer and helper from ExtraHand… the first read takes about half a minute.</p>
      )}
      {ready && top.length === 0 && <p className="pn-empty">No cities with helpers or customers yet.</p>}

      {ready && top.length > 0 && (
        <div className="pn-filter" role="tablist" aria-label="Show cities">
          {([["all", `All ${top.length}`], ["on", `On ${onCount}`], ["off", `Off ${top.length - onCount}`]] as const).map(([k, label]) => (
            <button key={k} role="tab" aria-selected={filter === k} className={filter === k ? "on" : ""} onClick={() => setFilter(k)}>{label}</button>
          ))}
        </div>
      )}
      {ready && top.length > 0 && shown.length === 0 && <p className="pn-empty">No city is {filter} right now.</p>}

      {ready && (shown.length > 0 || (unplacedTotal > 0 && filter === "all")) && (
        <ol className="pn-cities">
          {shown.map((c, i) => {
            const rank = top.indexOf(c);
            const total = c.helpers + c.customers;
            const hp = total ? (c.helpers / total) * 100 : 0;
            const on = isOn(c.name);
            const st = stateOf(c.name);
            const to = `${base}/city/${encodeURIComponent(c.name)}?state=${encodeURIComponent(c.state)}`;
            return (
              <motion.li key={`${c.state}|${c.name}`} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.035 }}>
                <div className={`pn-city ${on ? "" : "is-off"}`}>
                  <Link to={to} className="pn-city-body" title={`Plan notifications for ${c.name}`}>
                    <div className="pn-city-top">
                      <span className={`pn-rank ${rank < 3 ? `top r${rank + 1}` : ""}`}>{rank + 1}</span>
                      <span className="pn-city-name">
                        <b>{c.name}{!on && <span className="pn-off-badge">Off</span>}</b>
                        <small><MapPin size={11} /> {c.state}</small>
                      </span>
                      <span className="pn-city-total"><b className="tabular">{num(total)}</b><small>users</small></span>
                    </div>
                    <div className="pn-split" title={`${Math.round(hp)}% helpers · ${Math.round(100 - hp)}% customers`}>
                      <motion.i className="h" initial={{ width: 0 }} animate={{ width: `${hp}%` }} transition={{ duration: 0.6, delay: i * 0.035 }} />
                      <motion.i className="c" initial={{ width: 0 }} animate={{ width: `${100 - hp}%` }} transition={{ duration: 0.6, delay: i * 0.035 }} />
                    </div>
                    <div className="pn-city-stats">
                      <span className="pn-stat h"><Wrench size={13} /><b className="tabular">{num(c.helpers)}</b> helpers</span>
                      <span className="pn-stat c"><UserRound size={13} /><b className="tabular">{num(c.customers)}</b> customers</span>
                    </div>
                    <div className="pn-city-activity">
                      <span title="Notifications planned from today"><CalendarClock size={12} /> {st?.planned ? <><b>{st.planned}</b> planned</> : "Nothing planned"}</span>
                      <span title="Pop-ups sent in the last 30 days"><CheckCircle2 size={12} /> <b>{st?.sent ?? 0}</b> sent · 30 days</span>
                      {st?.last_sent && <span title="Last pop-up sent"><Clock size={12} /> {shortDay(st.last_sent)}</span>}
                    </div>
                  </Link>
                  <div className="pn-city-foot">
                    <CitySwitch city={c.name} on={on} busy={busy === cityKey(c.name)} onChange={(v) => toggle(c.name, v)} />
                    <Link to={to} className="pn-open">Plan notifications <ChevronRight size={13} /></Link>
                  </div>
                </div>
              </motion.li>
            );
          })}
          {unplacedTotal > 0 && filter === "all" && (
            <motion.li initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: shown.length * 0.035 }}>
              <div className="pn-city pn-city-none">
                <Link to={`${base}/send`} className="pn-city-body"
                  title="These users have no city saved, so a city notification does not reach them. Find them by phone number in Send to Users.">
                  <div className="pn-city-top">
                    <span className="pn-rank"><MapPinOff size={14} /></span>
                    <span className="pn-city-name"><b>No location</b><small><MapPin size={11} /> No city saved</small></span>
                    <span className="pn-city-total"><b className="tabular">{num(unplacedTotal)}</b><small>users</small></span>
                  </div>
                  <div className="pn-split" title={`${Math.round((unplaced.helpers / unplacedTotal) * 100)}% helpers`}>
                    <motion.i className="h" initial={{ width: 0 }} animate={{ width: `${(unplaced.helpers / unplacedTotal) * 100}%` }} transition={{ duration: 0.6 }} />
                    <motion.i className="c" initial={{ width: 0 }} animate={{ width: `${(unplaced.customers / unplacedTotal) * 100}%` }} transition={{ duration: 0.6 }} />
                  </div>
                  <div className="pn-city-stats">
                    <span className="pn-stat h"><Wrench size={13} /><b className="tabular">{num(unplaced.helpers)}</b> helpers</span>
                    <span className="pn-stat c"><UserRound size={13} /><b className="tabular">{num(unplaced.customers)}</b> customers</span>
                  </div>
                  <div className="pn-city-activity"><span><Info size={12} /> Reached only by phone number</span></div>
                </Link>
                <div className="pn-city-foot">
                  <span className="pn-foot-note">No city switch</span>
                  <Link to={`${base}/send`} className="pn-open">Send by phone <ChevronRight size={13} /></Link>
                </div>
              </div>
            </motion.li>
          )}
        </ol>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ City: Helpers / Customers calendar
export function PopupCityPage() {
  const base = usePopupBase();
  const city = decodeURIComponent(useParams().city ?? "");
  const [params] = useSearchParams();
  const state = params.get("state") ?? "";
  const navigate = useNavigate();
  const toast = useToast();
  const { cities } = useCities();
  const info = cities.find((c) => c.name === city && (!state || c.state === state));

  const today = iso(new Date());
  const [audience, setAudience] = useState<AdPopupAudience>("customer");
  const [cursor, setCursor] = useState(() => { const d = new Date(); return { y: d.getFullYear(), m: d.getMonth() + 1 }; });
  const [picked, setPicked] = useState<string | null>(null);
  const popups = usePoll<AdPopup[]>(() => api.marketing.popups.list(city, cursor.y, cursor.m), 15000, [city, cursor.y, cursor.m]);
  // Saturday Good Morning: every Saturday 9 AM, one template to all customers of the cities on
  const plan = usePoll<AdWeekendPlan>(() => api.marketing.popups.weekendPlan(cursor.y, cursor.m), 60000, [cursor.y, cursor.m]);
  const satOf = (d: string) => plan.data?.saturdays.find((x) => x.date === d);

  const mine = (popups.data ?? []).filter((p) => p.audience === audience);
  const byDate = useMemo(() => {
    const m = new Map<string, AdPopup[]>();
    for (const p of mine) m.set(p.date, [...(m.get(p.date) ?? []), p]);
    return m;
  }, [mine]);
  const countOf = (a: AdPopupAudience) => (popups.data ?? []).filter((p) => p.audience === a).length;

  const first = new Date(cursor.y, cursor.m - 1, 1);
  const daysIn = new Date(cursor.y, cursor.m, 0).getDate();
  const cells: (string | null)[] = [...Array(first.getDay()).fill(null),
    ...Array.from({ length: daysIn }, (_, i) => iso(new Date(cursor.y, cursor.m - 1, i + 1)))];
  const move = (step: number) => {
    const d = new Date(cursor.y, cursor.m - 1 + step, 1);
    setCursor({ y: d.getFullYear(), m: d.getMonth() + 1 });
    setPicked(null);
  };

  const save = async (body: Omit<AdPopupBody, "audience" | "city" | "state" | "date">, editing?: AdPopup) => {
    try {
      if (editing) await api.marketing.popups.update(editing.id, body);
      else await api.marketing.popups.create({ ...body, city, state, audience, date: picked! });
      toast.success(editing ? "Notification updated" : "Notification planned", `${picked} at ${body.send_time}`);
      popups.refresh();
      return true;
    } catch (e) {
      toast.error("Could not save the notification", errText(e));
      return false;
    }
  };
  const remove = async (p: AdPopup) => {
    if (!window.confirm(`Delete "${p.title}"?${p.status === "sent" ? "\n\nIt was already sent; this only removes it from the list." : ""}`)) return;
    try {
      await api.marketing.popups.remove(p.id);
      toast.success("Notification deleted");
      popups.refresh();
    } catch (e) {
      toast.error("Could not delete it", errText(e));
    }
  };
  const sendNow = async (p: AdPopup) => {
    if (!window.confirm(`Send "${p.title}" now to: ${targetText(p)}?`)) return;
    try {
      const done = await api.marketing.popups.send(p.id);
      if (done.status === "sent") toast.success("Sent", `${num(done.recipient_count)} users`);
      else toast.error("Not sent", done.error);
    } catch (e) {
      toast.error("Not sent", errText(e));
    }
    popups.refresh();
  };

  return (
    <div className={`pn-page aud-${audience === "helper" ? "h" : "c"}`}>
      <header className="pn-head">
        <div>
          <button type="button" className="pn-back" onClick={() => navigate(base)}><ArrowLeft size={14} /> Top cities</button>
          <h1><MapPin size={20} /> {city}</h1>
          <p>{state || info?.state || ""}{info ? ` · ${num(info.helpers)} helpers · ${num(info.customers)} customers` : ""}</p>
        </div>
      </header>
      <SendingBar />

      <div className="pn-tabs" role="tablist" aria-label="Who gets the notification">
        {(["customer", "helper"] as AdPopupAudience[]).map((a) => {
          const A = AUDIENCE[a];
          const users = info ? (a === "helper" ? info.helpers : info.customers) : null;
          return (
            <button key={a} role="tab" aria-selected={audience === a} className={`${a === "helper" ? "h" : "c"} ${audience === a ? "on" : ""}`}
              onClick={() => setAudience(a)}>
              <A.icon size={15} />
              <span><b>{A.label}</b><small>{users !== null ? `${num(users)} in ${city}` : "…"} · {countOf(a)} this month</small></span>
            </button>
          );
        })}
      </div>

      <div className="pn-body">
        <section className="pn-cal">
          <div className="pn-cal-head">
            <button type="button" onClick={() => move(-1)} aria-label="Previous month"><ChevronLeft size={16} /></button>
            <b>{MONTHS[cursor.m - 1]} {cursor.y}</b>
            <button type="button" onClick={() => move(1)} aria-label="Next month"><ChevronRight size={16} /></button>
          </div>
          <div className="pn-grid">
            {WEEKDAYS.map((w) => <span key={w} className="pn-wd">{w}</span>)}
            {cells.map((d, i) => {
              if (!d) return <span key={`x${i}`} />;
              const list = byDate.get(d) ?? [];
              const sent = list.filter((p) => p.status === "sent").length;
              const bad = list.some((p) => p.status === "failed" || p.status === "missed");
              const sat = satOf(d);
              const satClass = sat ? (sat.skipped ? "sat off" : "sat") : "";
              return (
                <button key={d} type="button" className={`pn-day ${satClass} ${d === picked ? "on" : ""} ${d === today ? "today" : ""} ${d < today ? "past" : ""}`}
                  onClick={() => setPicked(d)} title={sat ? (sat.skipped ? "Saturday pop-up taken off" : `Saturday 9 AM: ${sat.template_name || sat.title || "template picked later"}`) : undefined}>
                  <span>{Number(d.slice(8))}</span>
                  {sat && <i className="pn-sat-tag">{sat.skipped ? "Off" : sat.sent_cities ? "Sent" : "9 AM"}</i>}
                  {list.length > 0 && <em className={bad ? "bad" : sent === list.length ? "done" : ""}>{list.length}</em>}
                </button>
              );
            })}
          </div>
          {popups.error && <div className="pn-error">{popups.error}</div>}
        </section>

        <aside className="pn-side">
          {!picked ? (
            <div className="pn-empty">Click a date to plan a notification for {city}'s {AUDIENCE[audience].label.toLowerCase()}.</div>
          ) : (
            <DayPanel key={`${picked}|${audience}`} sat={satOf(picked)} planActive={plan.data?.active ?? true} onSatChange={plan.refresh} date={picked} past={picked < today} audience={audience} city={city}
              list={byDate.get(picked) ?? []} onSave={save} onDelete={remove} onSend={sendNow} onClose={() => setPicked(null)} />
          )}
        </aside>
      </div>
    </div>
  );
}

/** A Saturday in the calendar: the Good Morning pop-up planned for it, which can be changed, edited or taken off. */
function SaturdayCard({ sat, active, onChange }: { sat: AdWeekendDay; active: boolean; onChange: () => void }) {
  const toast = useToast();
  const templates = usePoll<AdPopupTemplate[]>(api.marketing.popups.templates, 120000);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(sat.title);
  const [message, setMessage] = useState(sat.message);
  const [busy, setBusy] = useState(false);
  const save = async (body: AdWeekendPlanBody, ok: string) => {
    setBusy(true);
    try {
      await api.marketing.popups.saveWeekendDay(sat.date, body);
      toast.success(ok);
      setEditing(false);
      onChange();
    } catch (e) {
      toast.error("Could not change this Saturday", errText(e));
    } finally {
      setBusy(false);
    }
  };
  const sentText = sat.sent_cities
    ? `Sent to ${sat.sent_cities} cities · ${num(sat.users)} users${sat.failed_cities ? ` · ${sat.failed_cities} failed` : ""}`
    : sat.failed_cities ? `${sat.failed_cities} cities failed` : "";
  const state = sat.skipped ? "Deselected" : !active ? "Switched off" : sat.sent_cities ? "Sent" : sat.editable ? "Planned" : "Over";
  return (
    <div className={`pn-sat-card ${sat.skipped ? "off" : ""}`}>
      <div className="pn-sat-h">
        <span><CalendarClock size={13} /> Saturday Good Morning · 9:00 AM</span>
        <small>{state}</small>
      </div>
      <small className="pn-sat-who">Goes to all customers of every city with pop-ups on (the same for every city).</small>
      {!sat.title ? (
        <p className="pn-sat-later">{sat.editable ? "A template is picked automatically when this month's Saturdays are done. You can pick one now." : "Nothing was planned."}</p>
      ) : !editing && (
        <div className="pn-sat-msg">
          <span className="pn-tpl-name">{sat.custom ? "Own text" : sat.template_name}</span>
          <b>{sat.title}</b>
          {sat.message && <p>{sat.message}</p>}
        </div>
      )}
      {sentText && <span className="pn-meta">{sentText}</span>}
      {sat.editable && !editing && (
        <div className="pn-sat-btns">
          <select value="" disabled={busy} onChange={(e) => e.target.value && save({ template_id: Number(e.target.value), skipped: false }, "Template changed")}>
            <option value="">{sat.title ? "Change template…" : "Pick a template…"}</option>
            {(templates.data ?? []).map((x) => {
              const taken = x.id !== sat.template_id && (!!x.used_at || x.planned_on.some((d) => d !== sat.date));
              const why = x.used_at ? "used" : x.planned_on.filter((d) => d !== sat.date).map((d) => d.slice(8) + "/" + d.slice(5, 7)).join(", ");
              return <option key={x.id} value={x.id} disabled={taken}>{x.name || x.title}{taken ? ` (${why})` : x.id === sat.template_id ? " (this Saturday)" : ""}</option>;
            })}
          </select>
          {sat.title && <button type="button" disabled={busy} onClick={() => { setTitle(sat.title); setMessage(sat.message); setEditing(true); }}><Pencil size={12} /> Edit</button>}
          {sat.skipped
            ? <button type="button" disabled={busy} onClick={() => save({ skipped: false }, "Saturday is back on")}><RotateCcw size={12} /> Select again</button>
            : <button type="button" className="danger" disabled={busy} onClick={() => window.confirm("Deselect this Saturday? Nothing is sent that morning.") && save({ skipped: true }, "Saturday deselected")}><X size={12} /> Deselect</button>}
        </div>
      )}
      {editing && (
        <div className="pn-form pn-sat-edit">
          <label>Title<input value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} /></label>
          <label>Message<textarea value={message} maxLength={1000} rows={5} onChange={(e) => setMessage(e.target.value)} /></label>
          <Preview title={title} message={message} />
          <div className="pn-form-btns">
            {sat.custom && sat.template_id && (
              <button type="button" className="ghost" disabled={busy} onClick={() => save({ template_id: sat.template_id! }, "Back to the template text")}>Use template text</button>
            )}
            <button type="button" className="ghost" onClick={() => setEditing(false)}>Cancel</button>
            <button type="button" disabled={busy || !title.trim()} onClick={() => save({ title: title.trim(), message: message.trim() }, "Saturday text saved")}>
              {busy && <Loader2 size={13} className="spin" />}Save
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** How many users a city / area / work-area notification would reach (ExtraHand search), after typing stops. */
function useReach(audience: AdPopupAudience, target: AdPopupTarget, city: string, area: string, workArea: string) {
  const [reach, setReach] = useState<{ total: number | null; loading: boolean }>({ total: null, loading: false });
  useEffect(() => {
    if ((target === "area" && !area.trim()) || (target === "work_area" && !workArea.trim()) || target === "selected" || target === "all") {
      setReach({ total: null, loading: false });
      return;
    }
    let live = true;
    setReach((r) => ({ ...r, loading: true }));
    const t = setTimeout(() => {
      api.marketing.popups.reach({ audience, target, city, area, work_area: workArea })
        .then((r) => live && setReach({ total: r.total, loading: false }))
        .catch(() => live && setReach({ total: null, loading: false }));
    }, 450);
    return () => { live = false; clearTimeout(t); };
  }, [audience, target, city, area, workArea]);
  return reach;
}

function DayPanel({ sat, planActive, onSatChange, date, past, audience, city, list, onSave, onDelete, onSend, onClose }: {
  sat?: AdWeekendDay; planActive: boolean; onSatChange: () => void;
  date: string; past: boolean; audience: AdPopupAudience; city: string; list: AdPopup[];
  onSave: (body: Omit<AdPopupBody, "audience" | "city" | "state" | "date">, editing?: AdPopup) => Promise<boolean>;
  onDelete: (p: AdPopup) => void; onSend: (p: AdPopup) => void; onClose: () => void;
}) {
  const defaultTarget: AdPopupTarget = audience === "helper" ? "work_area" : "city";
  const [editing, setEditing] = useState<AdPopup | null>(null);
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [target, setTarget] = useState<AdPopupTarget>(defaultTarget);
  const [area, setArea] = useState("");
  const [workArea, setWorkArea] = useState(city);
  const [time, setTime] = useState("10:00");
  const [busy, setBusy] = useState(false);
  const reach = useReach(audience, target, city, area, workArea);
  const label = new Date(`${date}T00:00:00`).toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const showForm = !past || editing;

  const startEdit = (p: AdPopup) => {
    setEditing(p); setTitle(p.title); setMessage(p.message); setTarget(p.target); setArea(p.area); setWorkArea(p.work_area || city); setTime(p.send_time || "10:00");
  };
  const reset = () => { setEditing(null); setTitle(""); setMessage(""); setTarget(defaultTarget); setArea(""); setWorkArea(city); setTime("10:00"); };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    const ok = await onSave({ title: title.trim(), message: message.trim(), target, area, work_area: workArea, send_time: time }, editing ?? undefined);
    setBusy(false);
    if (ok) reset();
  };

  return (
    <div className="pn-day-panel">
      <div className="pn-day-head">
        <div><b>{label}</b><small>{city} · {AUDIENCE[audience].label}</small></div>
        <button type="button" onClick={onClose} aria-label="Close"><X size={15} /></button>
      </div>
      {sat && <SaturdayCard key={`${sat.date}|${sat.template_id}|${sat.title}|${sat.skipped}`} sat={sat} active={planActive} onChange={onSatChange} />}

      {list.length > 0 && (
        <ul className="pn-list">
          {list.map((p) => (
            <li key={p.id} className={editing?.id === p.id ? "on" : ""}>
              <div>
                <b>{p.title}</b>
                {p.message && <p>{p.message}</p>}
                <span className="pn-meta"><Clock size={11} /> {p.send_time} · {targetText(p)}</span>
                <StatusChip p={p} />
                {p.error && p.status !== "sent" && <span className="pn-err-line">{p.error}</span>}
              </div>
              <span className="pn-actions">
                {p.status !== "sent" && p.status !== "sending" && (
                  <>
                    <button type="button" onClick={() => onSend(p)} title="Send now"><Send size={13} /></button>
                    <button type="button" onClick={() => startEdit(p)} title="Edit"><Pencil size={13} /></button>
                  </>
                )}
                <button type="button" onClick={() => onDelete(p)} title="Delete"><Trash2 size={13} /></button>
              </span>
            </li>
          ))}
        </ul>
      )}

      {showForm ? (
        <form className="pn-form" onSubmit={submit}>
          <span className="pn-form-h">{editing ? "Edit notification" : <><Plus size={13} /> New notification for {AUDIENCE[audience].label.toLowerCase()}</>}</span>
          <label>Send to
            {audience === "customer" ? (
              <select value={target} onChange={(e) => setTarget(e.target.value as AdPopupTarget)}>
                <option value="city">All customers in {city}</option>
                <option value="area">Customers in one area of {city}</option>
              </select>
            ) : (
              <input value="Helpers in a work area" disabled />
            )}
          </label>
          {target === "area" && <label>Area<input value={area} onChange={(e) => setArea(e.target.value)} placeholder="e.g. Kukatpally" required /></label>}
          {target === "work_area" && <label>Work area<input value={workArea} onChange={(e) => setWorkArea(e.target.value)} placeholder="e.g. Siddipet" required /></label>}
          <div className={`pn-reach ${reach.total === 0 ? "zero" : ""}`}>
            <Users size={13} />
            {reach.loading ? "Counting users…" : reach.total === null ? "Reach unknown" : <>Reaches about <b>{num(reach.total)}</b> {AUDIENCE[audience].label.toLowerCase()} with the app</>}
          </div>
          <label>Time (India)<input type="time" value={time} onChange={(e) => setTime(e.target.value)} required /></label>
          <TemplatePicker onPick={(x) => { setTitle(x.title.slice(0, 120)); setMessage(x.message.slice(0, 1000)); }} />
          <label>Title<input value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} placeholder={audience === "helper" ? "New jobs near you" : "20% off on cleaning today"} required /></label>
          <label>Message<textarea value={message} maxLength={1000} rows={3} onChange={(e) => setMessage(e.target.value)} placeholder="What the notification says" /></label>
          {(title || message) && <Preview title={title} message={message} />}
          <div className="pn-form-btns">
            {editing && <button type="button" className="ghost" onClick={reset}>Cancel</button>}
            <button type="submit" disabled={busy || !title.trim()}>{busy ? <Loader2 size={13} className="spin" /> : null}{editing ? "Save changes" : `Plan for ${time}`}</button>
          </div>
        </form>
      ) : (
        list.length === 0 && <div className="pn-empty">This date has passed.</div>
      )}
    </div>
  );
}

/** "Use a template" dropdown: fills the title and message of a pop-up form. */
function TemplatePicker({ onPick }: { onPick: (t: AdPopupTemplate) => void }) {
  const t = usePoll<AdPopupTemplate[]>(api.marketing.popups.templates, 120000);
  const list = t.data ?? [];
  if (!list.length) return null;
  return (
    <label>Use a template
      <select value="" onChange={(e) => { const x = list.find((i) => String(i.id) === e.target.value); if (x) onPick(x); }}>
        <option value="">Pick a template to fill the title and message…</option>
        {list.map((x) => {
          const taken = !!x.used_at || x.planned_on.length > 0;
          return <option key={x.id} value={x.id} disabled={taken}>{x.name || x.title}{x.used_at ? " (used)" : x.planned_on.length ? " (planned for a Saturday)" : ""}</option>;
        })}
      </select>
    </label>
  );
}

function Preview({ title, message }: { title: string; message: string }) {
  return (
    <div className="pn-preview" aria-label="Preview">
      <small>Preview</small>
      <div><BellRing size={14} /><span><b>{title || "Title"}</b>{message && <p>{message}</p>}</span></div>
    </div>
  );
}

// ------------------------------------------------------------------ Send to Users
type SendMode = "users" | "place";

export function PopupSendPage() {
  const toast = useToast();
  const base = usePopupBase();
  const navigate = useNavigate();
  const [audience, setAudience] = useState<AdPopupAudience>("customer");
  const [mode, setMode] = useState<SendMode>("users");
  // find users
  const [q, setQ] = useState("");
  const [fCity, setFCity] = useState("");
  const [fArea, setFArea] = useState("");
  const [result, setResult] = useState<AdRecipientPage | null>(null);
  const [searching, setSearching] = useState(false);
  const [picked, setPicked] = useState<AdRecipient[]>([]);
  // whole place
  const [city, setCity] = useState("");
  const [area, setArea] = useState("");
  const [workArea, setWorkArea] = useState("");
  // message
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  // Opened from Pop-up Templates → "Use": fill the title and message from that template
  const [params, setParams] = useSearchParams();
  const fromTemplate = params.get("template");
  useEffect(() => {
    if (!fromTemplate) return;
    api.marketing.popups.templates().then((list) => {
      const x = list.find((i) => String(i.id) === fromTemplate);
      if (x) { setTitle(x.title.slice(0, 120)); setMessage(x.message.slice(0, 1000)); }
    }).catch(() => undefined).finally(() => setParams({}, { replace: true }));
  }, [fromTemplate, setParams]);

  const placeTarget: AdPopupTarget = audience === "helper" ? "work_area" : area.trim() ? "area" : "city";
  const reach = useReach(audience, mode === "place" ? placeTarget : "selected", city, area, workArea);

  const switchAudience = (a: AdPopupAudience) => { setAudience(a); setResult(null); setPicked([]); };
  const find = async (page = 1, e?: FormEvent) => {
    e?.preventDefault();
    if (!q.trim() && !fCity.trim() && !fArea.trim()) return;
    setSearching(true);
    try {
      const params = audience === "helper" && !q.trim()
        ? { audience, work_area: fCity, page, limit: 20 }
        : { audience, search: q, city: q.trim() ? "" : fCity, area: q.trim() ? "" : fArea, page, limit: 20 };
      setResult(await api.marketing.popups.search(params));
    } catch (err) {
      toast.error("Search failed", errText(err));
    } finally {
      setSearching(false);
    }
  };
  const toggle = (u: AdRecipient) => setPicked((p) => (p.some((x) => x.uid === u.uid) ? p.filter((x) => x.uid !== u.uid) : [...p, u]));

  const ready = title.trim() && (mode === "users" ? picked.length > 0 : audience === "helper" ? workArea.trim() : city.trim());
  const send = async () => {
    const body: AdPopupBody = mode === "users"
      ? { audience, target: "selected", recipients: picked, title, message }
      : { audience, target: placeTarget, city, area, work_area: workArea, title, message };
    const who = mode === "users" ? `${picked.length} ${AUDIENCE[audience].label.toLowerCase()}` : targetText({ audience, target: placeTarget, city, area, work_area: workArea, recipients: [] });
    if (!window.confirm(`Send "${title}" now to ${who}?${reach.total ? `\n\nAbout ${num(reach.total)} users.` : ""}`)) return;
    setSending(true);
    try {
      const done = await api.marketing.popups.sendNow(body);
      if (done.status === "sent") {
        toast.success("Sent", `${num(done.recipient_count)} users · campaign ${done.campaign_id}`);
        setTitle(""); setMessage(""); setPicked([]);
      } else {
        toast.error("Not sent", done.error);
      }
    } catch (err) {
      toast.error("Not sent", errText(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className={`pn-page aud-${audience === "helper" ? "h" : "c"}`}>
      <header className="pn-head">
        <div>
          <h1><span className="pn-head-icon"><Send size={17} /></span> Send to Users</h1>
          <p>Find customers or helpers by phone number, or pick a whole city / area, and send a notification now.</p>
        </div>
        <button type="button" className="pn-link-btn" onClick={() => navigate(`${base}/history`)}><History size={14} /> History</button>
      </header>
      <SendingBar />

      <div className="pn-tabs" role="tablist" aria-label="Who gets the notification">
        {(["customer", "helper"] as AdPopupAudience[]).map((a) => {
          const A = AUDIENCE[a];
          return (
            <button key={a} role="tab" aria-selected={audience === a} className={`${a === "helper" ? "h" : "c"} ${audience === a ? "on" : ""}`} onClick={() => switchAudience(a)}>
              <A.icon size={15} /><span><b>{A.label}</b><small>{a === "helper" ? "Partner app" : "Customer app"}</small></span>
            </button>
          );
        })}
      </div>

      <div className="pn-body">
        <section className="pn-cal">
          <div className="pn-seg" role="tablist" aria-label="Send to">
            <button role="tab" aria-selected={mode === "users"} className={mode === "users" ? "on" : ""} onClick={() => setMode("users")}><Search size={13} /> Specific {AUDIENCE[audience].label.toLowerCase()}</button>
            <button role="tab" aria-selected={mode === "place"} className={mode === "place" ? "on" : ""} onClick={() => setMode("place")}><MapPin size={13} /> {audience === "helper" ? "Whole work area" : "Whole city / area"}</button>
          </div>

          {mode === "users" ? (
            <>
              <form className="pn-find" onSubmit={(e) => find(1, e)}>
                <label>Phone number or name<input value={q} onChange={(e) => setQ(e.target.value)} placeholder="e.g. 9848012345" /></label>
                <span className="pn-or">or list</span>
                <label>{audience === "helper" ? "Work area" : "City"}<input value={fCity} onChange={(e) => setFCity(e.target.value)} placeholder={audience === "helper" ? "Siddipet" : "Hyderabad"} /></label>
                {audience === "customer" && <label>Area<input value={fArea} onChange={(e) => setFArea(e.target.value)} placeholder="optional" /></label>}
                <button type="submit" disabled={searching}>{searching ? <Loader2 size={13} className="spin" /> : <Search size={13} />} Find</button>
              </form>

              {result && (
                <div className="pn-results">
                  <div className="pn-results-head">
                    <span>{num(result.total)} found</span>
                    {result.users.length > 0 && (
                      <button type="button" onClick={() => setPicked((p) => [...p, ...result.users.filter((u) => !p.some((x) => x.uid === u.uid))])}>Select all on this page</button>
                    )}
                  </div>
                  {result.users.length === 0 ? <p className="pn-empty">Nobody found{audience === "helper" ? ". Only helpers with notifications on in the partner app can be found." : "."}</p> : (
                    <ul>
                      {result.users.map((u) => {
                        const on = picked.some((x) => x.uid === u.uid);
                        return (
                          <li key={u.uid}>
                            <label className={on ? "on" : ""}>
                              <input type="checkbox" checked={on} onChange={() => toggle(u)} />
                              <span><b>{u.name || "No name"}</b><small>{u.phone || "No phone"}</small></span>
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {result.pages > 1 && (
                    <div className="pn-pager">
                      <button type="button" disabled={result.page <= 1 || searching} onClick={() => find(result.page - 1)}><ChevronLeft size={14} /></button>
                      <span>Page {result.page} of {num(result.pages)}</span>
                      <button type="button" disabled={result.page >= result.pages || searching} onClick={() => find(result.page + 1)}><ChevronRight size={14} /></button>
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="pn-form pn-place">
              {audience === "customer" ? (
                <>
                  <label>City<input value={city} onChange={(e) => setCity(e.target.value)} placeholder="e.g. Hyderabad" /></label>
                  <label>Area (optional)<input value={area} onChange={(e) => setArea(e.target.value)} placeholder="Empty = the whole city" /></label>
                </>
              ) : (
                <label>Work area<input value={workArea} onChange={(e) => setWorkArea(e.target.value)} placeholder="e.g. Siddipet" /></label>
              )}
              <div className={`pn-reach ${reach.total === 0 ? "zero" : ""}`}>
                <Users size={13} />
                {reach.loading ? "Counting users…" : reach.total === null ? "Type a place to see how many users it reaches" : <>Reaches about <b>{num(reach.total)}</b> {AUDIENCE[audience].label.toLowerCase()} with the app</>}
              </div>
            </div>
          )}
        </section>

        <aside className="pn-side">
          <div className="pn-form">
            <span className="pn-form-h"><BellRing size={13} /> Notification</span>
            {mode === "users" && (
              <div className="pn-picked">
                {picked.length === 0 ? <small>No one picked yet: find users on the left.</small> : picked.map((u) => (
                  <span key={u.uid} className="pn-chip">{u.name || u.phone || u.uid}<button type="button" onClick={() => toggle(u)} aria-label="Remove"><X size={11} /></button></span>
                ))}
              </div>
            )}
            <TemplatePicker onPick={(x) => { setTitle(x.title.slice(0, 120)); setMessage(x.message.slice(0, 1000)); }} />
            <label>Title<input value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} placeholder="Short title" /></label>
            <label>Message<textarea value={message} maxLength={1000} rows={4} onChange={(e) => setMessage(e.target.value)} placeholder="What the notification says" /></label>
            {(title || message) && <Preview title={title} message={message} />}
            <div className="pn-form-btns">
              <button type="button" disabled={!ready || sending} onClick={send}>{sending ? <Loader2 size={13} className="spin" /> : <Send size={13} />}
                Send now{mode === "users" && picked.length ? ` to ${picked.length}` : ""}</button>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ History
export function PopupHistoryPage({ taskAlerts = false }: { taskAlerts?: boolean }) {
  const toast = useToast();
  const h = usePoll<AdPopupHistory>(api.marketing.popups.history, 15000);
  const [filter, setFilter] = useState<"all" | AdPopup["status"]>("all");
  const all = (h.data?.items ?? []).filter((p) => !taskAlerts || !!p.task_id);
  const delivery = h.data?.delivery ?? {};
  const rows = all.filter((p) => filter === "all" || p.status === filter);
  const count = (s: AdPopup["status"]) => all.filter((p) => p.status === s).length;
  const reached = all.reduce((a, p) => a + (p.status === "sent" ? p.recipient_count : 0), 0);
  const delivered = all.reduce((a, p) => a + (delivery[p.campaign_id]?.delivered ?? 0), 0);

  const sendNow = async (p: AdPopup) => {
    if (!window.confirm(`Send "${p.title}" now to: ${targetText(p)}?`)) return;
    try {
      const done = await api.marketing.popups.send(p.id);
      if (done.status === "sent") toast.success("Sent", `${num(done.recipient_count)} users`);
      else toast.error("Not sent", done.error);
    } catch (e) {
      toast.error("Not sent", errText(e));
    }
    h.refresh();
  };
  const remove = async (p: AdPopup) => {
    if (!window.confirm(`Delete "${p.title}" from the list?`)) return;
    try { await api.marketing.popups.remove(p.id); h.refresh(); } catch (e) { toast.error("Could not delete it", errText(e)); }
  };

  return (
    <div className="pn-page">
      <header className="pn-head">
        <div>
          {taskAlerts ? (
            <>
              <h1><span className="pn-head-icon"><Zap size={17} /></span> Task Alerts</h1>
              <p>When a customer posts a task, a pop-up goes to the nearest matching helpers in the ExtraHand app.</p>
            </>
          ) : (
            <>
              <h1><span className="pn-head-icon"><History size={17} /></span> Notification History</h1>
              <p>Every notification planned or sent, newest first.</p>
            </>
          )}
        </div>
        <div className="pn-kpis">
          <span className="pn-kpi"><small>Sent</small><b className="tabular">{count("sent")}</b></span>
          <span className="pn-kpi c"><small>Users targeted</small><b className="tabular">{num(reached)}</b></span>
          <span className="pn-kpi h"><small>Delivered</small><b className="tabular">{num(delivered)}</b></span>
          <span className="pn-kpi"><small>Planned</small><b className="tabular">{count("scheduled")}</b></span>
          <span className="pn-kpi"><small>Failed</small><b className="tabular">{count("failed") + count("missed")}</b></span>
        </div>
      </header>
      <SendingBar />
      {taskAlerts && <TaskAlertSwitch />}

      <div className="pn-seg" role="tablist" aria-label="Status">
        {(["all", "scheduled", "sent", "failed", "missed", "stopped"] as const).map((s) => (
          <button key={s} role="tab" aria-selected={filter === s} className={filter === s ? "on" : ""} onClick={() => setFilter(s)}>
            {s === "all" ? "All" : STATUS[s]}
          </button>
        ))}
        <button type="button" onClick={() => h.refresh()} title="Refresh"><RefreshCw size={13} /></button>
      </div>

      {h.error && <div className="pn-error">{h.error}</div>}
      {!h.data && !h.error && <p className="pn-wait"><Loader2 size={14} className="spin" /> Loading…</p>}
      {h.data && rows.length === 0 && <p className="pn-empty">{taskAlerts ? "No task alerts yet. They appear here when a customer posts a new task." : "No notifications here yet."}</p>}
      {rows.length > 0 && (
        <div className="pn-table-wrap">
          <table className="pn-table">
            <thead><tr><th>When</th><th>To</th><th>Notification</th><th>Status</th><th>Delivery</th><th /></tr></thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id}>
                  <td className="tabular">{p.sent_at ? p.sent_at.slice(0, 16) : `${p.date} ${p.send_time}`}</td>
                  <td>
                    <span className={`pn-aud ${p.audience === "helper" ? "h" : "c"}`}>{AUDIENCE[p.audience].label}</span>
                    <small>{targetText(p)}</small>
                  </td>
                  <td>{p.kind === "weekend" && <span className="pn-task-tag"><CalendarClock size={10} /> Saturday 9 AM · template</span>}{p.task_id && <span className="pn-task-tag"><Zap size={10} /> Task #{p.task_id.slice(-6)} · {(p.wave ?? 1) === 2 ? "Wave 2 · others" : "Wave 1 · verified"}</span>}<b>{p.title}</b>{p.message && <small>{p.message}</small>}</td>
                  <td>
                    <StatusChip p={p} />
                    {p.error && p.status !== "sent" && <small className="pn-err-line">{p.error}</small>}
                    {p.campaign_id && <small>Campaign {p.campaign_id}</small>}
                  </td>
                  <td><DeliveryCell p={p} d={delivery[p.campaign_id]} /></td>
                  <td className="pn-actions">
                    {(p.status === "scheduled" || p.status === "failed" || p.status === "missed") && (
                      <button type="button" onClick={() => sendNow(p)} title="Send now"><Send size={13} /></button>
                    )}
                    <button type="button" onClick={() => remove(p)} title="Delete"><Trash2 size={13} /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {h.data?.delivery_error && <p className="pn-foot err"><Info size={12} /> Delivery results could not be read: {h.data.delivery_error}</p>}
      <p className="pn-foot"><Info size={12} /> Delivered = reached the phone (from ExtraHand, refreshed every 30 s). Opened / clicked counts are not available yet.</p>
    </div>
  );
}

function DeliveryCell({ p, d }: { p: AdPopup; d?: AdDelivery }) {
  if (p.status !== "sent") return <small className="pn-muted">—</small>;
  if (!d) return <small className="pn-muted">Checking…</small>;
  const pending = Math.max(0, d.recipients - d.delivered - d.failed);
  return (
    <div className="pn-deliv">
      <span className="ok"><CheckCircle2 size={12} /> {num(d.delivered)} delivered</span>
      {d.failed > 0 && <span className="bad"><XCircle size={12} /> {num(d.failed)} failed</span>}
      {pending > 0 && <span className="wait"><Clock size={12} /> {num(pending)} pending</span>}
      {d.reason && <small className="pn-err-line">{d.reason}</small>}
    </div>
  );
}

// ------------------------------------------------------------------ Pop-up Templates
const dayText = (d: string) => {
  const x = new Date(`${d.slice(0, 10)}T00:00:00`);
  return Number.isNaN(x.getTime()) ? d : x.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" });
};

type TplStatus = "unused" | "process" | "used";
const TPL_ORDER: Record<TplStatus, number> = { unused: 0, process: 1, used: 2 };
const TPL_FILTERS: [("all" | TplStatus), string][] = [["all", "All"], ["unused", "Not used"], ["process", "In process"], ["used", "Used"]];

export function PopupTemplatesPage() {
  const toast = useToast();
  const base = usePopupBase();
  const navigate = useNavigate();
  const t = usePoll<AdPopupTemplate[]>(api.marketing.popups.templates, 60000);
  const w = usePoll<AdWeekendPopups>(api.marketing.popups.weekend, 60000);
  const nextId = w.data?.next_template?.id;
  const plannedOn = (id: number) => t.data?.find((x) => x.id === id)?.planned_on ?? [];
  const [editing, setEditing] = useState<AdPopupTemplate | null>(null);
  const [name, setName] = useState("");
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<"all" | TplStatus>("all");
  const statusOf = (x: AdPopupTemplate): TplStatus => (x.used_at ? "used" : plannedOn(x.id).length ? "process" : "unused");
  const all = t.data ?? [];
  const countOf = (st: TplStatus) => all.filter((x) => statusOf(x) === st).length;
  const list = all
    .filter((x) => filter === "all" || statusOf(x) === filter)
    .filter((x) => !q.trim() || `${x.name} ${x.title} ${x.message}`.toLowerCase().includes(q.trim().toLowerCase()))
    .sort((a, b) => TPL_ORDER[statusOf(a)] - TPL_ORDER[statusOf(b)]
      || (plannedOn(a.id)[0] ?? a.used_at ?? "").localeCompare(plannedOn(b.id)[0] ?? b.used_at ?? "") || a.id - b.id);

  const reset = () => { setEditing(null); setName(""); setTitle(""); setMessage(""); };
  const startEdit = (x: AdPopupTemplate) => { setEditing(x); setName(x.name); setTitle(x.title); setMessage(x.message); };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    try {
      const body = { name: name.trim(), title: title.trim(), message: message.trim() };
      if (editing) await api.marketing.popups.updateTemplate(editing.id, body);
      else await api.marketing.popups.createTemplate(body);
      toast.success(editing ? "Template saved" : "Template added");
      reset();
      refreshAll();
    } catch (err) {
      toast.error("Could not save the template", errText(err));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (x: AdPopupTemplate) => {
    if (!window.confirm(`Delete the template "${x.name || x.title}"?`)) return;
    try {
      await api.marketing.popups.removeTemplate(x.id);
      if (editing?.id === x.id) reset();
      toast.success("Template deleted");
      refreshAll();
    } catch (err) {
      toast.error("Could not delete it", errText(err));
    }
  };
  const reactivate = async (x: AdPopupTemplate) => {
    try {
      await api.marketing.popups.reactivateTemplate(x.id);
      toast.success("Template is active again");
      t.refresh(); w.refresh();
    } catch (err) {
      toast.error("Could not change it", errText(err));
    }
  };
  const refreshAll = () => { t.refresh(); w.refresh(); };
  const copy = async (x: AdPopupTemplate) => {
    try { await navigator.clipboard.writeText(`${x.title}\n\n${x.message}`); toast.success("Copied"); } catch { toast.error("Could not copy"); }
  };

  return (
    <div className="pn-page">
      <header className="pn-head">
        <div>
          <h1><span className="pn-head-icon"><FileText size={17} /></span> Pop-up Templates</h1>
          <p>Ready-made pop-up texts. Pick one with "Use a template" when planning a city notification or in Send to Users.</p>
        </div>
        <div className="pn-kpis">
          <span className="pn-kpi"><small>Templates</small><b className="tabular">{t.data?.length ?? "…"}</b></span>
          <span className="pn-kpi c"><small>Not used</small><b className="tabular">{t.data ? countOf("unused") : "…"}</b></span>
          <span className="pn-kpi h"><small>In process</small><b className="tabular">{t.data ? countOf("process") : "…"}</b></span>
          <span className="pn-kpi"><small>Used</small><b className="tabular">{t.data ? countOf("used") : "…"}</b></span>
        </div>
      </header>

      <div className="pn-body">
        <section className="pn-cal">
          <div className="pn-tpl-head">
            <b>Saved templates</b>
            <div className="pn-filter" role="tablist" aria-label="Show templates">
              {TPL_FILTERS.map(([k, label]) => (
                <button key={k} role="tab" aria-selected={filter === k} className={filter === k ? "on" : ""} onClick={() => setFilter(k)}>
                  {label} {t.data ? (k === "all" ? all.length : countOf(k)) : ""}
                </button>
              ))}
            </div>
            <label className="pn-tpl-search"><Search size={13} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search templates" /></label>
          </div>
          {t.error && <div className="pn-error">{t.error}</div>}
          {!t.data && !t.error && <p className="pn-wait"><Loader2 size={14} className="spin" /> Loading…</p>}
          {t.data && list.length === 0 && <p className="pn-empty">{q.trim() || filter !== "all" ? "No template here." : "No templates yet. Add one on the right."}</p>}
          {list.length > 0 && (
            <ul className="pn-tpls">
              {list.map((x) => (
                <li key={x.id} className={`${editing?.id === x.id ? "on" : ""} ${statusOf(x)} ${x.id === nextId && w.data?.active ? "next" : ""}`}>
                  <div className="pn-tpl-top">
                    {x.name && <span className="pn-tpl-name">{x.name}</span>}
                    {x.used_at ? <span className="pn-tpl-state used">Used · {dayText(x.used_at)}</span>
                      : x.id === nextId && w.data?.active ? <span className="pn-tpl-state next"><CalendarClock size={11} /> Next Saturday</span>
                      : plannedOn(x.id).length ? <span className="pn-tpl-state planned"><CalendarClock size={11} /> In process · {plannedOn(x.id).map(dayText).join(", ")}</span>
                      : <span className="pn-tpl-state">Not used</span>}
                  </div>
                  <b>{x.title}</b>
                  {x.message && <p>{x.message}</p>}
                  <div className="pn-tpl-foot">
                    <button type="button" className="pn-tpl-use" disabled={statusOf(x) !== "unused"}
                      title={statusOf(x) === "used" ? "Already sent. Make it active again to use it." : statusOf(x) === "process" ? "Already planned for a Saturday" : undefined}
                      onClick={() => navigate(`${base}/send?template=${x.id}`)}><Send size={12} /> Use</button>
                    <span className="pn-actions">
                      {x.used_at && <button type="button" onClick={() => reactivate(x)} title="Make active again"><RotateCcw size={13} /></button>}
                      <button type="button" onClick={() => copy(x)} title="Copy text"><Copy size={13} /></button>
                      <button type="button" onClick={() => startEdit(x)} title="Edit"><Pencil size={13} /></button>
                      <button type="button" onClick={() => remove(x)} title="Delete"><Trash2 size={13} /></button>
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <aside className="pn-side">
          <form className="pn-form pn-tpl-form" onSubmit={submit}>
            <span className="pn-form-h">{editing ? <><Pencil size={13} /> Edit template</> : <><Plus size={13} /> New template</>}</span>
            <label>Template name<input value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="e.g. 😂 Funny & Humorous" /></label>
            <label>Title<input value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. శుభోదయం! ☀️" required /></label>
            <label>Message<textarea value={message} maxLength={1000} rows={6} onChange={(e) => setMessage(e.target.value)} placeholder="What the pop-up says" /></label>
            {(title || message) && <Preview title={title} message={message} />}
            <div className="pn-form-btns">
              {editing && <button type="button" className="ghost" onClick={reset}>Cancel</button>}
              <button type="submit" disabled={busy || !title.trim()}>{busy && <Loader2 size={13} className="spin" />}{editing ? "Save changes" : "Add template"}</button>
            </div>
          </form>
        </aside>
      </div>
    </div>
  );
}
