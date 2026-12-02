"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "../../../lib/supabaseClient";
import { formatDate } from "@/lib/format";
import { StaffHeader } from "../../components/StaffHeader";
import { PkcLoader } from "../../components/PkcLoader";
import styles from "../verification/verification.module.css";

type Msg = { direction: "in" | "out" | "staff"; body: string | null; intent: string | null; created_at: string };
type Chat = {
  psid: string;
  last_customer_at: string | null;
  client: { id: string; customer_name: string | null; area: string | null; mobile_number: string | null } | null;
  messages: Msg[];
};
type Lead = {
  id: string;
  full_name: string | null;
  address: string | null;
  plan: string | null;
  mobile: string | null;
  status: "new" | "contacted" | "installed" | "closed";
  staff_note: string | null;
  created_at: string;
};
type Unknown = { id: number; psid: string; body: string | null; created_at: string };
type Taught = { id: string; phrase: string; intent: string | null; answer_ceb: string | null; answer_en: string | null };
type Tab = "needs" | "leads" | "teach";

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
const LEAD_LABELS: Record<Lead["status"], string> = { new: "New", contacted: "Contacted", installed: "Installed", closed: "Closed" };
const INBOX_URL = "https://business.facebook.com/latest/inbox/all";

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
      const body = await api(`/api/messenger/staff?view=${which}`);
      if (which === "needs") setChats(body.chats || []);
      if (which === "leads") setLeads(body.leads || []);
      if (which === "teach") {
        setUnknown(body.unknown || []);
        setTaught(body.taught || []);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load.");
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

  async function act(key: string, payload: Record<string, unknown>, done: string) {
    setBusy(key);
    setNotice(null);
    setError(null);
    try {
      await api("/api/messenger/staff", { method: "POST", body: JSON.stringify(payload) });
      setNotice(done);
      await load(tab);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "The request failed.");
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
  ];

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
              The bot answers the Facebook Page by itself. Here you see the chats it handed to you, people who want a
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
          leads.length === 0 ? (
            <div className={styles.empty}>No new connection requests yet.</div>
          ) : (
            <div className={styles.list}>
              {leads.map((l) => (
                <article key={l.id} className={styles.card}>
                  <header>
                    <div>
                      <strong>{l.full_name || "No name given"}</strong>
                      <small>{l.address || "No address given"}</small>
                    </div>
                    <span className={`${styles.badge} ${l.status === "installed" ? styles.verified : l.status === "closed" ? styles.rejected : styles.pending}`}>
                      {LEAD_LABELS[l.status]}
                    </span>
                  </header>
                  <dl>
                    <div>
                      <dt>Mobile</dt>
                      <dd>{l.mobile ? <a href={`tel:${l.mobile}`}><strong>{l.mobile}</strong></a> : "—"}</dd>
                    </div>
                    <div>
                      <dt>Plan</dt>
                      <dd>{l.plan || "—"}</dd>
                    </div>
                    <div>
                      <dt>Asked</dt>
                      <dd>{formatDate(l.created_at)}</dd>
                    </div>
                  </dl>
                  <div className={styles.actions}>
                    {(["contacted", "installed", "closed"] as Lead["status"][])
                      .filter((s) => s !== l.status)
                      .map((s) => (
                        <button
                          key={s}
                          className={s === "closed" ? styles.reject : styles.verify}
                          disabled={busy === l.id}
                          onClick={() => void act(l.id, { action: "lead", id: l.id, status: s }, `Lead marked ${LEAD_LABELS[s].toLowerCase()}.`)}
                        >
                          {LEAD_LABELS[s]}
                        </button>
                      ))}
                  </div>
                </article>
              ))}
            </div>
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
                        onClick={() => void act(t.id, { action: "forget", phraseId: t.id }, `Forgot "${t.phrase}".`)}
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
