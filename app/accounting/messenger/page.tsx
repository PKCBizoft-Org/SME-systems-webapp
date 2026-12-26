"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "../../../lib/supabaseClient";
import { formatDate } from "@/lib/format";
import { adminDelete } from "@/lib/adminDelete";
import { StaffHeader } from "../../components/StaffHeader";
import { PkcLoader } from "../../components/PkcLoader";
import styles from "../verification/verification.module.css";
import { friendlyError } from "@/lib/friendlyError";

type Msg = { direction: "in" | "out" | "staff"; body: string | null; intent: string | null; created_at: string };
type Chat = {
  psid: string;
  last_customer_at: string | null;
  client: { id: string; customer_name: string | null; area: string | null; mobile_number: string | null } | null;
  messages: Msg[];
};
type LeadStatus = "new" | "contacted" | "survey" | "can_install" | "not_covered" | "installed" | "closed";
type Lead = {
  id: string;
  tenant_id: string;
  full_name: string | null;
  address: string | null;
  mobile: string | null;
  status: LeadStatus;
  staff_note: string | null;
  survey_date: string | null;
  survey_note: string | null;
  outside_coverage: boolean;
  technician_user_id: string | null;
  technician_name: string | null;
  customer_notified: string | null;
  created_at: string;
};
type Tech = { userId: string; tenantId: string; name: string };
type Insights = {
  messages: number;
  people: number;
  fallback: number;
  intents: Record<string, number>;
  leads: number;
  leadsByStatus: Record<string, number>;
  outsideCoverage: number;
  topMissed: { text: string; count: number; messageId: number }[];
};
type Unknown = { id: number; psid: string; body: string | null; created_at: string };
type Taught = { id: string; phrase: string; intent: string | null; answer_ceb: string | null; answer_en: string | null };
type Tab = "needs" | "leads" | "teach" | "insights";

// Plain words for the bot's built-in answers, for the Teach dropdown.
const INTENT_LABELS: Record<string, string> = {
  bill: "Their bill / balance",
  pay: "How to pay",
  verify: "Payment status",
  repair: "Internet problem (creates a repair)",
  status: "Repair status",
  plans: "Plans and prices",
  apply: "New connection (collects contact number and installation address)",
  coverage: "Coverage areas",
  contact: "Contact numbers and office hours",
  human: "Pass to staff",
  greet: "Greeting",
  thanks: "Thank you",
  numchange: "Changed mobile number",
};
const LEAD_LABELS: Record<LeadStatus, string> = {
  new: "New",
  contacted: "Contacted",
  survey: "Survey scheduled",
  can_install: "Can install",
  not_covered: "Not covered",
  installed: "Installed",
  closed: "Closed",
};
const NOTIFIED: Record<string, string> = { messenger: "told on Messenger", sms: "told by SMS", failed: "could not be reached, please call" };
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
const OPEN_STEPS: LeadStatus[] = ["new", "contacted", "survey"];
const INBOX_URL = "https://business.facebook.com/latest/inbox/all";
const SURVEYS = "/api/messenger/surveys";

const supabase = createClient();

async function api(path: string, init?: RequestInit) {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error("Your session expired. Please sign in again.");
  const response = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error || "The request failed.");
  return body;
}

export default function MessengerStaffPage() {
  const router = useRouter();
  const [checkingAccess, setCheckingAccess] = useState(true);
  const [authorized, setAuthorized] = useState(false);
  const [staffRoles, setStaffRoles] = useState<string[]>([]);

  const [tab, setTab] = useState<Tab>("needs");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [chats, setChats] = useState<Chat[]>([]);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [unknown, setUnknown] = useState<Unknown[]>([]);
  const [taught, setTaught] = useState<Taught[]>([]);
  const [techs, setTechs] = useState<Tech[]>([]);
  const [insights, setInsights] = useState<Insights | null>(null);
  const [leadFilter, setLeadFilter] = useState<"open" | "done">("open");

  // assign-survey and survey-result forms
  const [assignFor, setAssignFor] = useState<Lead | null>(null);
  const [assignTech, setAssignTech] = useState("");
  const [assignDate, setAssignDate] = useState(today());
  const [resultFor, setResultFor] = useState<{ lead: Lead; result: "can_install" | "not_covered" } | null>(null);
  const [resultNote, setResultNote] = useState("");

  // teach form
  const [teachOpen, setTeachOpen] = useState(false);
  const [teachFor, setTeachFor] = useState<Unknown | null>(null);
  const [phrase, setPhrase] = useState("");
  const [intent, setIntent] = useState("");
  const [answerCeb, setAnswerCeb] = useState("");
  const [answerEn, setAnswerEn] = useState("");

  const load = useCallback(async (which: Tab) => {
    setLoading(true);
    setError(null);
    try {
      if (which === "leads") {
        const body = await api("/api/messenger/surveys");
        setLeads(body.leads || []);
        setTechs(body.technicians || []);
        return;
      }
      const body = await api(`/api/messenger/staff?view=${which}`);
      if (which === "needs") setChats(body.chats || []);
      if (which === "insights") setInsights(body);
      if (which === "teach") {
        setUnknown(body.unknown || []);
        setTaught(body.taught || []);
      }
    } catch (err) {
      setError(err instanceof Error ? friendlyError(err) : "Could not load.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function checkAccess() {
      const { data, error: sessionError } = await supabase.auth.getSession();
      if (cancelled) return;
      if (sessionError || !data.session) {
        router.replace("/login");
        return;
      }
      const { data: memberships, error: membershipError } = await supabase
        .from("tenant_users")
        .select("role")
        .eq("user_id", data.session.user.id);
      if (cancelled) return;
      const roles = (memberships || []).map((item) => item.role);
      if (membershipError || (!roles.includes("admin") && !roles.includes("accounting"))) {
        router.replace("/clients");
        return;
      }
      setStaffRoles(roles.filter((role): role is string => Boolean(role)));
      setAuthorized(true);
      setCheckingAccess(false);
    }
    void checkAccess();
    return () => {
      cancelled = true;
    };
  }, [router]);

  useEffect(() => {
    // Loading data once access is confirmed (and when the tab changes) is a genuine external sync.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (authorized) void load(tab);
  }, [authorized, tab, load]);

  async function act(key: string, payload: Record<string, unknown>, done: string, path = "/api/messenger/staff") {
    setBusy(key);
    setNotice(null);
    setError(null);
    try {
      const result = await api(path, { method: "POST", body: JSON.stringify(payload) });
      setNotice(result?.notified ? `${done} Customer ${NOTIFIED[result.notified] || result.notified}.` : done);
      await load(tab);
      return true;
    } catch (err) {
      setError(err instanceof Error ? friendlyError(err) : "The request failed.");
      return false;
    } finally {
      setBusy(null);
    }
  }

  function openTeach(row: Unknown | null) {
    setTeachOpen(true);
    setTeachFor(row);
    setPhrase((row?.body || "").toLowerCase().slice(0, 120));
    setIntent("");
    setAnswerCeb("");
    setAnswerEn("");
  }

  async function saveTeach() {
    const ok = await act(
      "teach",
      { action: "teach", messageId: teachFor?.id, phrase, intent, answerCeb: intent ? "" : answerCeb, answerEn: intent ? "" : answerEn },
      `Learned "${phrase}". The bot uses it from the next message.`,
    );
    if (ok) setTeachOpen(false);
  }

  if (checkingAccess) return <PkcLoader />;
  if (!authorized) return null;

  const tabs: { key: Tab; label: string }[] = [
    { key: "needs", label: "Needs reply" },
    { key: "leads", label: "New connection leads" },
    { key: "teach", label: "Teach the bot" },
    { key: "insights", label: "Insights (30 days)" },
  ];
  const isDone = (l: Lead) => l.status === "installed" || l.status === "closed";
  const openLeads = leads.filter((l) => !isDone(l));
  const shownLeads = leadFilter === "open" ? openLeads : leads.filter(isDone);

  return (
    <main className={styles.page}>
      <StaffHeader current="accounting" roles={staffRoles} />
      <div className={styles.shell}>
        <section className={styles.hero}>
          <div>
            <Link href="/accounting" className={styles.back}>
              ← Accounting
            </Link>
            <h1>Messenger</h1>
            <p>
              Once your Facebook Page is connected, the bot answers it by itself. Here you see the chats it handed to you, people who want a
              new connection, and questions it did not understand, so you can teach it. Reply to customers in the{" "}
              <a href={INBOX_URL} target="_blank" rel="noreferrer">
                Page inbox
              </a>
              ; the bot stays quiet in that chat for 12 hours after you reply. Changed numbers are on{" "}
              <Link href="/accounting/number-updates">Number updates</Link>.
            </p>
          </div>
          <button className={styles.refresh} onClick={() => void load(tab)} disabled={loading}>
            {loading ? "Loading…" : "↻ Refresh"}
          </button>
        </section>

        {error && (
          <div className={`${styles.notice} ${styles.error}`} role="alert">
            {error}
          </div>
        )}
        {notice && (
          <div className={`${styles.notice} ${styles.ok}`} role="status">
            {notice}
          </div>
        )}

        <div className={styles.tabs} role="tablist">
          {tabs.map((t) => (
            <button
              key={t.key}
              role="tab"
              aria-selected={tab === t.key}
              className={tab === t.key ? styles.tabActive : styles.tab}
              onClick={() => setTab(t.key)}
            >
              {t.label}
              {t.key === "needs" && chats.length > 0 && <span>{chats.length}</span>}
            </button>
          ))}
        </div>

        {loading ? (
          <div className={styles.empty}>Loading…</div>
        ) : tab === "needs" ? (
          chats.length === 0 ? (
            <div className={styles.empty}>No chats are waiting for staff.</div>
          ) : (
            <div className={styles.list}>
              {chats.map((c) => (
                <article key={c.psid} className={styles.card}>
                  <header>
                    <div>
                      <strong>{c.client?.customer_name || "Not linked to an account"}</strong>
                      <small>
                        {c.client ? `${c.client.area || "No area"}${c.client.mobile_number ? ` · ${c.client.mobile_number}` : ""}` : "Messenger user"}
                        {c.last_customer_at ? ` · last message ${formatDate(c.last_customer_at)}` : ""}
                      </small>
                    </div>
                    <span className={`${styles.badge} ${styles.pending}`}>Needs reply</span>
                  </header>
                  {c.messages.map((m, i) => (
                    <p key={i} className={styles.reason}>
                      <strong>{m.direction === "in" ? "Customer:" : m.direction === "staff" ? "Staff:" : "Bot:"}</strong> {m.body || "—"}
                    </p>
                  ))}
                  <div className={styles.actions}>
                    <a className={styles.reject} href={INBOX_URL} target="_blank" rel="noreferrer">
                      Open Page inbox
                    </a>
                    <button
                      className={styles.verify}
                      disabled={busy === c.psid}
                      onClick={() => void act(c.psid, { action: "handled", psid: c.psid }, "Marked as handled.")}
                    >
                      {busy === c.psid ? "Working…" : "Mark handled"}
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )
        ) : tab === "leads" ? (
          <>
            <p className={styles.modalLead}>
              People who asked the bot for a new connection. Assign a technician to survey the area: the technician gets
              a push and sees it in the app. The customer is told on Messenger (or by SMS) at each step.
            </p>
            <div className={styles.actions} style={{ justifyContent: "flex-start", marginBottom: 12 }}>
              <button className={leadFilter === "open" ? styles.verify : styles.ghost} onClick={() => setLeadFilter("open")}>
                Open ({openLeads.length})
              </button>
              <button className={leadFilter === "done" ? styles.verify : styles.ghost} onClick={() => setLeadFilter("done")}>
                Installed / closed
              </button>
            </div>
            {shownLeads.length === 0 ? (
              <div className={styles.empty}>{leadFilter === "open" ? "No open connection requests." : "Nothing finished yet."}</div>
            ) : (
              <div className={styles.list}>
                {shownLeads.map((l) => {
                  const [step, via] = (l.customer_notified || "").split(":");
                  const good = l.status === "installed" || l.status === "can_install";
                  const bad = l.status === "closed" || l.status === "not_covered";
                  return (
                    <article key={l.id} className={styles.card}>
                      <header>
                        <div>
                          <strong>{l.full_name || "No name given"}</strong>
                          <small>
                            {l.address || "No address given"}
                            {l.outside_coverage ? " · ⚠ may be outside coverage" : ""}
                          </small>
                        </div>
                        <span className={`${styles.badge} ${good ? styles.verified : bad ? styles.rejected : styles.pending}`}>
                          {LEAD_LABELS[l.status] || l.status}
                        </span>
                      </header>
                      <dl>
                        <div>
                          <dt>Mobile</dt>
                          <dd>
                            {l.mobile ? (
                              <a href={`tel:+${l.mobile}`}>
                                <strong>0{l.mobile.slice(-10)}</strong>
                              </a>
                            ) : (
                              "—"
                            )}
                          </dd>
                        </div>
                        <div>
                          <dt>Survey</dt>
                          <dd>
                            {l.technician_name
                              ? `${l.technician_name}${l.survey_date ? ` · ${formatDate(l.survey_date)}` : ""}`
                              : "Not assigned"}
                          </dd>
                        </div>
                        <div>
                          <dt>Asked</dt>
                          <dd>{formatDate(l.created_at)}</dd>
                        </div>
                      </dl>
                      {l.survey_note && (
                        <p className={styles.reason}>
                          <strong>Survey note:</strong> {l.survey_note}
                        </p>
                      )}
                      {step && (
                        <p className={styles.reason}>
                          <strong>Customer update:</strong> {LEAD_LABELS[step as LeadStatus] || step}, {NOTIFIED[via] || via}
                        </p>
                      )}
                      <div className={styles.actions}>
                        {l.address && (
                          <a
                            className={styles.ghost}
                            href={`https://www.google.com/maps/search/${encodeURIComponent(l.address)}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            Map
                          </a>
                        )}
                        {OPEN_STEPS.includes(l.status) && (
                          <>
                            <button
                              className={styles.verify}
                              disabled={busy === l.id}
                              onClick={() => {
                                setAssignFor(l);
                                setAssignTech(l.technician_user_id || techs.find((t) => t.tenantId === l.tenant_id)?.userId || "");
                                setAssignDate(l.survey_date || today());
                              }}
                            >
                              {l.status === "survey" ? "Change survey" : "Assign survey"}
                            </button>
                            <button
                              className={styles.verify}
                              disabled={busy === l.id}
                              onClick={() => {
                                setResultFor({ lead: l, result: "can_install" });
                                setResultNote("");
                              }}
                            >
                              Can install
                            </button>
                            <button
                              className={styles.reject}
                              disabled={busy === l.id}
                              onClick={() => {
                                setResultFor({ lead: l, result: "not_covered" });
                                setResultNote("");
                              }}
                            >
                              Not covered
                            </button>
                          </>
                        )}
                        {l.status === "can_install" && (
                          <button
                            className={styles.verify}
                            disabled={busy === l.id}
                            onClick={() => void act(l.id, { action: "status", id: l.id, status: "installed" }, "Marked installed.", SURVEYS)}
                          >
                            Installed
                          </button>
                        )}
                        {isDone(l) ? (
                          <button
                            className={styles.ghost}
                            disabled={busy === l.id}
                            onClick={() => void act(l.id, { action: "status", id: l.id, status: "new" }, "Lead reopened.", SURVEYS)}
                          >
                            Reopen
                          </button>
                        ) : (
                          <button
                            className={styles.reject}
                            disabled={busy === l.id}
                            onClick={() => void act(l.id, { action: "status", id: l.id, status: "closed" }, "Lead closed.", SURVEYS)}
                          >
                            Close
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </>
        ) : tab === "insights" ? (
          !insights ? (
            <div className={styles.empty}>No data yet.</div>
          ) : (
            <>
              <div className={styles.list}>
                <article className={styles.card}>
                  <header>
                    <div>
                      <strong>Last 30 days</strong>
                      <small>Messages customers sent to the Page</small>
                    </div>
                  </header>
                  <dl>
                    <div>
                      <dt>People</dt>
                      <dd>{insights.people}</dd>
                    </div>
                    <div>
                      <dt>Messages</dt>
                      <dd>{insights.messages}</dd>
                    </div>
                    <div>
                      <dt>Bot understood</dt>
                      <dd>
                        {insights.messages
                          ? `${Math.round(((insights.messages - insights.fallback) / insights.messages) * 100)}%`
                          : "—"}
                      </dd>
                    </div>
                    <div>
                      <dt>Connection requests</dt>
                      <dd>
                        {insights.leads}
                        {insights.outsideCoverage ? ` (${insights.outsideCoverage} maybe outside coverage)` : ""}
                      </dd>
                    </div>
                  </dl>
                </article>
                <article className={styles.card}>
                  <header>
                    <div>
                      <strong>What people message about</strong>
                    </div>
                  </header>
                  <dl>
                    {Object.entries(insights.intents)
                      .sort((a, b) => b[1] - a[1])
                      .map(([k, v]) => (
                        <div key={k}>
                          <dt>{k}</dt>
                          <dd>{v}</dd>
                        </div>
                      ))}
                  </dl>
                </article>
                {insights.leads > 0 && (
                  <article className={styles.card}>
                    <header>
                      <div>
                        <strong>Connection requests by step</strong>
                      </div>
                    </header>
                    <dl>
                      {Object.entries(insights.leadsByStatus).map(([k, v]) => (
                        <div key={k}>
                          <dt>{LEAD_LABELS[k as LeadStatus] || k}</dt>
                          <dd>{v}</dd>
                        </div>
                      ))}
                    </dl>
                  </article>
                )}
              </div>
              <h2 style={{ marginTop: 24 }}>Most-missed questions</h2>
              {insights.topMissed.length === 0 ? (
                <div className={styles.empty}>The bot understood everything in the last 30 days.</div>
              ) : (
                <div className={styles.list}>
                  {insights.topMissed.map((m) => (
                    <article key={m.messageId} className={styles.card}>
                      <header>
                        <div>
                          <strong>“{m.text}”</strong>
                          <small>
                            asked {m.count} time{m.count === 1 ? "" : "s"}
                          </small>
                        </div>
                      </header>
                      <div className={styles.actions}>
                        <button className={styles.verify} onClick={() => openTeach({ id: m.messageId, psid: "", body: m.text, created_at: "" })}>
                          Teach the bot
                        </button>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </>
          )
        ) : (
          <>
            <div className={styles.actions} style={{ justifyContent: "flex-start", marginBottom: 12 }}>
              <button className={styles.verify} onClick={() => openTeach(null)}>
                + Teach a new phrase
              </button>
            </div>
            <h2>Questions the bot did not understand</h2>
            {unknown.length === 0 ? (
              <div className={styles.empty}>Nothing new. The bot understood every message.</div>
            ) : (
              <div className={styles.list}>
                {unknown.map((u) => (
                  <article key={u.id} className={styles.card}>
                    <header>
                      <div>
                        <strong>“{u.body}”</strong>
                        <small>{formatDate(u.created_at)}</small>
                      </div>
                    </header>
                    <div className={styles.actions}>
                      <button
                        className={styles.reject}
                        disabled={busy === String(u.id)}
                        onClick={() => void act(String(u.id), { action: "ignore", messageId: u.id }, "Removed from the list.")}
                      >
                        Ignore
                      </button>
                      <button className={styles.verify} onClick={() => openTeach(u)}>
                        Teach the bot
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            )}
            <h2 style={{ marginTop: 24 }}>What the bot learned</h2>
            {taught.length === 0 ? (
              <div className={styles.empty}>Nothing taught yet.</div>
            ) : (
              <div className={styles.list}>
                {taught.map((t) => (
                  <article key={t.id} className={styles.card}>
                    <header>
                      <div>
                        <strong>“{t.phrase}”</strong>
                        <small>{t.intent ? `→ ${INTENT_LABELS[t.intent] || t.intent}` : "→ its own answer"}</small>
                      </div>
                    </header>
                    {!t.intent && (
                      <p className={styles.reason}>
                        {t.answer_ceb && <>Bisaya: {t.answer_ceb}<br /></>}
                        {t.answer_en && <>English: {t.answer_en}</>}
                      </p>
                    )}
                    <div className={styles.actions}>
                      <button
                        className={styles.reject}
                        disabled={busy === t.id}
                        onClick={async () => {
                          const done = await adminDelete({
                            kind: "phrase",
                            id: t.id,
                            title: `Forget "${t.phrase}"?`,
                            message: "The bot stops recognising this phrase. An admin password is needed.",
                            confirmLabel: "Forget",
                          });
                          if (done) {
                            setNotice(`Forgot "${t.phrase}".`);
                            await load(tab);
                          }
                        }}
                      >
                        Forget
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      {assignFor && (
        <div className={styles.modalBackdrop} role="presentation" onClick={() => !busy && setAssignFor(null)}>
          <div className={styles.modal} role="dialog" aria-modal="true" aria-label="Assign survey" onClick={(e) => e.stopPropagation()}>
            <h2>Survey for {assignFor.full_name || "this customer"}</h2>
            <p className={styles.modalLead}>{assignFor.address || "No address given"}</p>
            <select className={styles.noteBox} value={assignTech} onChange={(e) => setAssignTech(e.target.value)}>
              <option value="">Pick a technician…</option>
              {techs
                .filter((t) => t.tenantId === assignFor.tenant_id)
                .map((t) => (
                  <option key={t.userId} value={t.userId}>
                    {t.name}
                  </option>
                ))}
            </select>
            <input className={styles.noteBox} type="date" value={assignDate} min={today()} onChange={(e) => setAssignDate(e.target.value)} />
            <div className={styles.modalActions}>
              <button className={styles.ghost} disabled={Boolean(busy)} onClick={() => setAssignFor(null)}>
                Cancel
              </button>
              <button
                className={styles.verify}
                disabled={Boolean(busy) || !assignTech || !assignDate}
                onClick={async () => {
                  const ok = await act(
                    assignFor.id,
                    { action: "assign", id: assignFor.id, technicianUserId: assignTech, date: assignDate },
                    "Survey assigned; the technician got a push.",
                    SURVEYS,
                  );
                  if (ok) setAssignFor(null);
                }}
              >
                {busy === assignFor.id ? "Saving…" : "Assign"}
              </button>
            </div>
          </div>
        </div>
      )}

      {resultFor && (
        <div className={styles.modalBackdrop} role="presentation" onClick={() => !busy && setResultFor(null)}>
          <div className={styles.modal} role="dialog" aria-modal="true" aria-label="Survey result" onClick={(e) => e.stopPropagation()}>
            <h2>
              {resultFor.result === "can_install" ? "Can install" : "Not covered"}: {resultFor.lead.full_name || "customer"}
            </h2>
            <p className={styles.modalLead}>
              {resultFor.result === "can_install"
                ? "The customer is told the good news and that staff will call to schedule the installation."
                : "The customer is told we can't reach their area yet. The reason (optional) is included in the message."}
            </p>
            <textarea
              className={styles.noteBox}
              rows={3}
              maxLength={300}
              value={resultNote}
              onChange={(e) => setResultNote(e.target.value)}
              placeholder={resultFor.result === "can_install" ? "Note for staff (optional), e.g. needs 3 poles" : "Reason (optional), e.g. too far from the nearest box"}
            />
            <div className={styles.modalActions}>
              <button className={styles.ghost} disabled={Boolean(busy)} onClick={() => setResultFor(null)}>
                Cancel
              </button>
              <button
                className={resultFor.result === "can_install" ? styles.verify : styles.reject}
                disabled={Boolean(busy)}
                onClick={async () => {
                  const ok = await act(
                    resultFor.lead.id,
                    { action: "result", id: resultFor.lead.id, result: resultFor.result, note: resultNote },
                    "Survey result saved.",
                    SURVEYS,
                  );
                  if (ok) setResultFor(null);
                }}
              >
                {busy === resultFor.lead.id ? "Saving…" : "Save and tell the customer"}
              </button>
            </div>
          </div>
        </div>
      )}

      {teachOpen && (
        <div className={styles.modalBackdrop} role="presentation" onClick={() => !busy && setTeachOpen(false)}>
          <div className={styles.modal} role="dialog" aria-modal="true" aria-label="Teach the bot" onClick={(e) => e.stopPropagation()}>
            <h2>Teach the bot</h2>
            <p className={styles.modalLead}>
              When a message has these words, the bot gives the answer you pick. Keep it short: the key words only (for
              example “pila installation fee”).
            </p>
            <input
              className={styles.noteBox}
              value={phrase}
              maxLength={120}
              onChange={(e) => setPhrase(e.target.value)}
              placeholder="Words customers use"
              autoFocus
            />
            <select className={styles.noteBox} value={intent} onChange={(e) => setIntent(e.target.value)}>
              <option value="">Write a new answer…</option>
              {Object.entries(INTENT_LABELS).map(([key, label]) => (
                <option key={key} value={key}>
                  Use the answer for: {label}
                </option>
              ))}
            </select>
            {!intent && (
              <>
                <textarea
                  className={styles.noteBox}
                  rows={3}
                  maxLength={1000}
                  value={answerCeb}
                  onChange={(e) => setAnswerCeb(e.target.value)}
                  placeholder="Answer in Bisaya"
                />
                <textarea
                  className={styles.noteBox}
                  rows={3}
                  maxLength={1000}
                  value={answerEn}
                  onChange={(e) => setAnswerEn(e.target.value)}
                  placeholder="Answer in English (optional if Bisaya is filled)"
                />
              </>
            )}
            <div className={styles.modalActions}>
              <button className={styles.ghost} disabled={Boolean(busy)} onClick={() => setTeachOpen(false)}>
                Cancel
              </button>
              <button
                className={styles.verify}
                disabled={Boolean(busy) || phrase.trim().length < 2 || (!intent && !answerCeb.trim() && !answerEn.trim())}
                onClick={() => void saveTeach()}
              >
                {busy === "teach" ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
