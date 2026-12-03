import { BellRing, Check, FileText, Loader2, MessageSquareText, PhoneCall, RotateCcw, Save, UserCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api";
import { TaskAlertTemplate } from "../components/TaskAlertTemplate";
import { useToast } from "../components/ui";
import { usePoll } from "../hooks";
import type { AdAssignPopup, AdTaskAlertSettings, AdTaskAlertTemplate, CallingAgentStatus, VoiceScript, WhatsAppStatus } from "../types";
import "./task-templates.css";

/*
 * Calling Agent → Templates: what a helper gets when a customer posts a task, on each channel.
 *  - the order (Aadhaar-verified helpers at once, the others 10 minutes later, stop once someone takes it)
 *    and which channels are on;
 *  - the pop-up text (edited here; backend marketing/task_popups.py);
 *  - the call script (Telugu IVR, backend app/services/ivr.py; listen to it on Voice & IVR);
 *  - the WhatsApp task-alert template (approved by Meta).
 * And what the customer gets once a helper is assigned: the "helper assigned" pop-up (backend marketing/assign_popups.py).
 */

type Tab = "popup" | "call" | "whatsapp" | "assigned";
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function TaskTemplatesPage() {
  const [tab, setTab] = useState<Tab>("popup");
  const alerts = usePoll<AdTaskAlertSettings>(api.marketing.popups.taskAlerts, 30000);
  const calls = usePoll<CallingAgentStatus>(api.callingAgentStatus, 30000);
  const wa = usePoll<WhatsAppStatus>(api.whatsapp.status, 30000);
  const wait = alerts.data?.wave2_minutes ?? 10;
  const channels = [
    { key: "popup" as const, label: "Pop-up", icon: BellRing, on: !!alerts.data?.active, where: "/popups/task-alerts" },
    { key: "call" as const, label: "Calls", icon: PhoneCall, on: !!calls.data?.active, where: "/calling" },
    { key: "whatsapp" as const, label: "WhatsApp", icon: MessageSquareText, on: !!wa.data?.automation_active, where: "/whatsapp" },
  ];

  return (
    <div className="tt-page">
      <header className="tt-head">
        <h1><span className="tt-head-icon"><FileText size={18} /></span> Templates</h1>
        <p>What a helper gets when a customer posts a task (the pop-up, the call and the WhatsApp message), and the pop-up the customer gets once a helper is assigned.</p>
      </header>

      <section className="tt-flow">
        <h2>Who gets it, in this order</h2>
        <ol className="tt-steps">
          <li><b>1</b><span><strong>Aadhaar-verified helpers</strong> first, at once: the area's preferred partners, then the nearest who do that service</span></li>
          <li><b>2</b><span><strong>Not verified yet?</strong> They wait {wait} minutes</span></li>
          <li><b>3</b><span><strong>The other helpers</strong> after {wait} minutes: preferred partners, then the nearest</span></li>
          <li className="stop"><b>✓</b><span>Stops as soon as <strong>someone takes the task</strong></span></li>
        </ol>
        <div className="tt-channels">
          {channels.map((c) => (
            <Link key={c.key} to={c.where} className={`tt-channel ${c.on ? "on" : ""}`} title={`Open ${c.label}`}>
              <c.icon size={14} /> {c.label} <em>{c.on ? "On" : "Off (idle)"}</em>
            </Link>
          ))}
        </div>
      </section>

      <div className="tt-tabs" role="tablist">
        <button role="tab" aria-selected={tab === "popup"} className={tab === "popup" ? "on" : ""} onClick={() => setTab("popup")}><BellRing size={14} /> Pop-up</button>
        <button role="tab" aria-selected={tab === "call"} className={tab === "call" ? "on" : ""} onClick={() => setTab("call")}><PhoneCall size={14} /> Call</button>
        <button role="tab" aria-selected={tab === "whatsapp"} className={tab === "whatsapp" ? "on" : ""} onClick={() => setTab("whatsapp")}><MessageSquareText size={14} /> WhatsApp</button>
        <button role="tab" aria-selected={tab === "assigned"} className={tab === "assigned" ? "on" : ""} onClick={() => setTab("assigned")}><UserCheck size={14} /> Helper assigned (customer)</button>
      </div>

      {tab === "popup" && <PopupTemplate />}
      {tab === "call" && <CallTemplate />}
      {tab === "whatsapp" && <TaskAlertTemplate />}
      {tab === "assigned" && <AssignedTemplate />}
    </div>
  );
}

function PopupTemplate() {
  const t = usePoll<AdTaskAlertTemplate>(api.marketing.popups.taskAlertTemplate, 600000);
  return (
    <PopupTextEditor saved={t.data} refresh={t.refresh} app="ExtraHand Partner" who="helper"
      note={'An empty value (for example no price) is left out with its "·". The same text goes to both waves.'}
      save={api.marketing.popups.saveTaskAlertTemplate} reset={api.marketing.popups.resetTaskAlertTemplate} />
  );
}

function AssignedTemplate() {
  const toast = useToast();
  const t = usePoll<AdAssignPopup>(api.marketing.popups.helperAssigned, 30000);
  const [busy, setBusy] = useState(false);
  const d = t.data;
  const toggle = async () => {
    if (!d) return;
    setBusy(true);
    try {
      await api.marketing.popups.saveHelperAssigned(!d.active);
      t.refresh();
      toast.success(d.active ? "Helper-assigned pop-up turned off" : "Helper-assigned pop-up turned on");
    } catch (e) {
      toast.error("Could not save", errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <section className="tt-card tt-switch-row">
        <div>
          <h3><UserCheck size={15} /> Tell the customer who is coming</h3>
          <p className="tt-note">
            As soon as a helper is assigned to a task (on ExtraHand, by a call or on WhatsApp), the customer gets this pop-up.
            A new helper on the same task sends it again. Only helpers assigned after it is turned on are told.
            Each task page shows whether it was sent and delivered.
          </p>
          {d && !d.connected && <p className="tt-note warn">ExtraHand notifications are not connected: nothing is sent until they are.</p>}
          {d && <p className="tt-note">Sent so far: {d.counts.sent} · not sent: {d.counts.failed}</p>}
        </div>
        <button type="button" className={`tt-btn ${d?.active ? "" : "ghost"}`} disabled={!d || busy} onClick={toggle}>
          {busy ? <Loader2 size={13} className="spin" /> : <BellRing size={13} />} {d?.active ? "On · turn off" : "Off · turn on"}
        </button>
      </section>
      <PopupTextEditor saved={d} refresh={t.refresh} app="ExtraHand" who="customer"
        note={'An empty value (for example no time) is left out with its "·".'}
        save={api.marketing.popups.saveHelperAssignedTemplate} reset={api.marketing.popups.resetHelperAssignedTemplate} />
    </>
  );
}

interface PopupText {
  title: string; message: string; default_title: string; default_message: string;
  placeholders: { key: string; label: string; example: string }[];
  preview: { title: string; message: string };
}

function PopupTextEditor({ saved, refresh, save, reset, app, who, note }: {
  saved: PopupText | null | undefined; refresh: () => void;
  save: (body: { title: string; message: string }) => Promise<PopupText>; reset: () => Promise<PopupText>;
  app: string; who: "helper" | "customer"; note: string;
}) {
  const toast = useToast();
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const savedTitle = saved?.title;
  const savedMessage = saved?.message;
  useEffect(() => {
    if (savedTitle !== undefined && savedMessage !== undefined) { setTitle(savedTitle); setMessage(savedMessage); }
  }, [savedTitle, savedMessage]);
  if (!saved) return <p className="tt-wait"><Loader2 size={14} className="spin" /> Loading the pop-up template…</p>;

  const ex = Object.fromEntries(saved.placeholders.map((p) => [p.key, p.example]));
  const fill = (s: string) => s.replace(/\{(\w+)\}/g, (m, k) => (k in ex ? ex[k] : m));
  const changed = title !== saved.title || message !== saved.message;
  const run = async (fn: () => Promise<PopupText>, ok: string) => {
    setBusy(true);
    try {
      const next = await fn();
      setTitle(next.title);
      setMessage(next.message);
      refresh();
      toast.success(ok);
    } catch (e) {
      toast.error("Could not save", errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="tt-card tt-grid">
      <div className="tt-edit">
        <h3><BellRing size={15} /> Pop-up text</h3>
        <label>Title <small>{title.length}/120</small>
          <input value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label>Message <small>{message.length}/1000</small>
          <textarea rows={4} value={message} maxLength={1000} onChange={(e) => setMessage(e.target.value)} />
        </label>
        <div className="tt-ph">
          <span>Click to add:</span>
          {saved.placeholders.map((p) => (
            <button key={p.key} type="button" title={`${p.label} (e.g. ${p.example})`} onClick={() => setMessage((m) => `${m}${m.endsWith(" ") || !m ? "" : " "}{${p.key}}`)}>
              {`{${p.key}}`} <small>{p.label}</small>
            </button>
          ))}
        </div>
        <p className="tt-note">{note}</p>
        <div className="tt-actions">
          <button type="button" className="tt-btn" disabled={busy || !changed || !title.trim() || !message.trim()}
            onClick={() => run(() => save({ title, message }), "Pop-up text saved")}>
            {busy ? <Loader2 size={13} className="spin" /> : <Save size={13} />} Save
          </button>
          <button type="button" className="tt-btn ghost" disabled={busy || (saved.title === saved.default_title && saved.message === saved.default_message)}
            onClick={() => run(reset, "Back to the default text")}>
            <RotateCcw size={13} /> Default
          </button>
          {!changed && <span className="tt-saved"><Check size={13} /> Saved</span>}
        </div>
      </div>
      <div className="tt-preview">
        <span className="tt-preview-label">Preview on the {who}'s phone (example task)</span>
        <div className="tt-phone-note">
          <span className="tt-app"><BellRing size={12} /> {app} · now</span>
          <b>{fill(title) || "—"}</b>
          <p>{fill(message) || "—"}</p>
        </div>
        <span className="tt-preview-label small">Exact text after the save: "{saved.preview.title}"</span>
      </div>
    </section>
  );
}

function CallTemplate() {
  const script = usePoll<VoiceScript>(() => api.voiceScript("dispatch"), 600000);
  const s = script.data;
  if (script.error) return <div className="tt-card tt-error">{script.error}</div>;
  if (!s) return <p className="tt-wait"><Loader2 size={14} className="spin" /> Loading the call script…</p>;
  return (
    <section className="tt-card">
      <h3><PhoneCall size={15} /> What the helper hears on the call {s.sample && <small>(example task)</small>}</h3>
      <ol className="tt-script">
        {s.steps.map((st) => (
          <li key={st.key}>
            <div className="tt-script-head"><b>{st.title}</b><small>{st.when}</small></div>
            <p>{st.parts.map((p, i) => <span key={i} className={p.personal ? "personal" : ""}>{p.text} </span>)}</p>
            {st.note && <small className="tt-note">{st.note}</small>}
          </li>
        ))}
      </ol>
      <div className="tt-keys">
        {s.keys.map((k) => <span key={k.digit}><kbd>{k.digit}</kbd> {k.label}</span>)}
      </div>
      <p className="tt-note">Highlighted words change for each task (name, service, area, price, time). Listen to every step on <Link to="/calling/voice">Voice &amp; IVR</Link>.</p>
    </section>
  );
}
