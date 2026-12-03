import { motion } from "framer-motion";
import {
  ArrowLeft, BellRing, CheckCircle2, ChevronLeft, ChevronRight, Clock, FlaskConical, History, Info, Loader2, MapPin, MapPinOff, Pencil, Plus,
  Radio, RefreshCw, Search, Send, Trash2, UserRound, Users, Wrench, X, XCircle, Zap,
} from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { useToast } from "../components/ui";
import { usePoll } from "../hooks";
import type {
  AdDelivery, AdPopup, AdPopupAudience, AdPopupBody, AdPopupHistory, AdPopupSettings, AdPopupTarget, AdRecipient, AdRecipientPage, AdTaskAlertSettings, EngagementRegions,
} from "../types";
import "./popup-notifications.css";

/*
 * In-App Pop-up Notifications (its own In-App Popup module, /popups).
 *  - Regions: top 10 cities by helpers + customers → a city → Helpers / Customers calendar. Click a date to plan a
 *    notification for the whole city, one area (customers) or a work area (helpers), at a time. The worker sends it then.
 *  - Send to Users: find customers / helpers by phone number, or a whole city / area / work area, and send now.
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
export function PopupRegionsPage() {
  const base = usePopupBase();
  const { cities, unplaced, ready, error } = useCities();
  const unplacedTotal = unplaced.helpers + unplaced.customers;
  const top = [...cities].sort((a, b) => b.helpers + b.customers - (a.helpers + a.customers)).slice(0, TOP)
    .filter((c) => c.helpers + c.customers > 0);
  const sum = top.reduce((a, c) => ({ h: a.h + c.helpers, c: a.c + c.customers }), { h: 0, c: 0 });

  return (
    <div className="pn-page">
      <header className="pn-head">
        <div>
          <h1><span className="pn-head-icon"><BellRing size={18} /></span> In-App Pop-up Notification</h1>
          <p>Top {TOP} cities by helpers + customers. Pick a city to plan notifications for its helpers or customers.</p>
        </div>
        {ready && top.length > 0 && (
          <div className="pn-kpis">
            <span className="pn-kpi"><small>Cities</small><b className="tabular">{top.length}</b></span>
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
        <ol className="pn-cities">
          {top.map((c, i) => {
            const total = c.helpers + c.customers;
            const hp = total ? (c.helpers / total) * 100 : 0;
            return (
              <motion.li key={`${c.state}|${c.name}`} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.035 }}>
                <Link to={`${base}/city/${encodeURIComponent(c.name)}?state=${encodeURIComponent(c.state)}`} className="pn-city">
                  <div className="pn-city-top">
                    <span className={`pn-rank ${i < 3 ? `top r${i + 1}` : ""}`}>{i + 1}</span>
                    <span className="pn-city-name"><b>{c.name}</b><small><MapPin size={11} /> {c.state}</small></span>
                    <span className="pn-city-total"><b className="tabular">{num(total)}</b><small>users</small></span>
                  </div>
                  <div className="pn-split" title={`${Math.round(hp)}% helpers · ${Math.round(100 - hp)}% customers`}>
                    <motion.i className="h" initial={{ width: 0 }} animate={{ width: `${hp}%` }} transition={{ duration: 0.6, delay: i * 0.035 }} />
                    <motion.i className="c" initial={{ width: 0 }} animate={{ width: `${100 - hp}%` }} transition={{ duration: 0.6, delay: i * 0.035 }} />
                  </div>
                  <div className="pn-city-stats">
                    <span className="pn-stat h"><Wrench size={13} /><b className="tabular">{num(c.helpers)}</b> helpers</span>
                    <span className="pn-stat c"><UserRound size={13} /><b className="tabular">{num(c.customers)}</b> customers</span>
                    <span className="pn-open">Plan notifications <ChevronRight size={13} /></span>
                  </div>
                </Link>
              </motion.li>
            );
          })}
          {unplacedTotal > 0 && (
            <motion.li initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: top.length * 0.035 }}>
              <Link to={`${base}/send`} className="pn-city pn-city-none"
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
                  <span className="pn-open">Send by phone <ChevronRight size={13} /></span>
                </div>
              </Link>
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
              return (
                <button key={d} type="button" className={`pn-day ${d === picked ? "on" : ""} ${d === today ? "today" : ""} ${d < today ? "past" : ""}`}
                  onClick={() => setPicked(d)}>
                  <span>{Number(d.slice(8))}</span>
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
            <DayPanel key={`${picked}|${audience}`} date={picked} past={picked < today} audience={audience} city={city}
              list={byDate.get(picked) ?? []} onSave={save} onDelete={remove} onSend={sendNow} onClose={() => setPicked(null)} />
          )}
        </aside>
      </div>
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

function DayPanel({ date, past, audience, city, list, onSave, onDelete, onSend, onClose }: {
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
                  <td>{p.task_id && <span className="pn-task-tag"><Zap size={10} /> Task #{p.task_id.slice(-6)} · {(p.wave ?? 1) === 2 ? "Wave 2 · others" : "Wave 1 · verified"}</span>}<b>{p.title}</b>{p.message && <small>{p.message}</small>}</td>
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
