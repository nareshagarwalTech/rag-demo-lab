"use client";
import { useCallback, useEffect, useState } from "react";
import ControlRoom from "@/components/control/ControlRoom";
import ArchitectureTab from "@/components/architecture/ArchitectureTab";
import OverviewTab from "@/components/overview/OverviewTab";
import BuildTab from "@/components/build/BuildTab";
import InspectTab from "@/components/inspect/InspectTab";
import DocumentsTab from "@/components/DocumentsTab";
import ExperimentTab from "@/components/experiment/ExperimentTab";
import { api, ADMINER, PHOENIX } from "@/lib/api";
import { AccountsPanel, SignIn } from "@/components/SignIn";
import type { Doc, LabUser, Options } from "@/lib/types";

type Tab = "overview" | "build" | "inspect" | "control" | "architecture" | "experiment" | "documents";

const TABS: { id: Tab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "build", label: "Build" },
  { id: "inspect", label: "Under the hood" },
  { id: "architecture", label: "Architecture" },
  { id: "control", label: "Control room" },
  { id: "experiment", label: "Measure" },
  { id: "documents", label: "Data" },
];

/** Signs the visitor in first when the API requires it (AUTH_MODE=on, as on AWS); otherwise opens the lab. */
export default function Home() {
  const [state, setState] = useState<"checking" | "signin" | "ready">("checking");
  const [user, setUser] = useState<LabUser | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api.me()
      .then((r) => { setUser(r.user); setState("ready"); })
      .catch((e) => {
        if (/sign in/i.test((e as Error).message)) setState("signin");
        else { setErr((e as Error).message); setState("ready"); }
      });
    const onExpired = () => { setUser(null); setState("signin"); };  // any call answered 401
    window.addEventListener("lab:signin", onExpired);
    return () => window.removeEventListener("lab:signin", onExpired);
  }, []);

  if (state === "checking")
    return <div style={{ padding: 40 }} className="row muted"><span className="spinner" /> Loading the lab…</div>;
  if (state === "signin") return <SignIn onSignedIn={(u) => { setUser(u); setState("ready"); }} />;
  if (err && !user)
    return (
      <div style={{ padding: 40, maxWidth: 640 }}>
        <h2>Can&apos;t start the lab</h2>
        <p className="error" style={{ marginTop: 12 }}>{err}</p>
      </div>
    );
  return <Lab key={user?.username || "local"} user={user}
    onSignOut={async () => { await api.logout().catch(() => {}); setUser(null); setState("signin"); }} />;
}

function Lab({ user, onSignOut }: { user: LabUser | null; onSignOut: () => void }) {
  const [showAccounts, setShowAccounts] = useState(false);
  const [personaName, setPersonaName] = useState<string | null>(null);
  const admin = !user || user.is_admin;  // signed out of nothing locally: the lab owner
  useEffect(() => {
    if (user) api.personas().then((p) => setPersonaName(p.personas.find((x) => x.id === user.persona)?.name || user.persona)).catch(() => {});
  }, [user]);
  const [tab, setTab] = useState<Tab>("overview");
  const [openCard, setOpenCard] = useState<{ id: string; n: number } | undefined>(undefined);
  const [theme, setTheme] = useState("light");
  const [options, setOptions] = useState<Options | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [docs, setDocs] = useState<Doc[]>([]);

  useEffect(() => {
    setTheme(document.documentElement.dataset.theme || "light");
    api.options().then(setOptions).catch((e) => setFatal((e as Error).message));
  }, []);

  const reloadDocs = useCallback(
    () => api.documents().then((d) => { setDocs(d); return d; }).catch(() => [] as Doc[]),
    [],
  );
  useEffect(() => { reloadDocs(); }, [reloadDocs]);

  const toggleTheme = () => {
    const t = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = t;
    localStorage.setItem("rag-lab-theme", t);
    setTheme(t);
  };
  const openInControlRoom = (id: string) => { setOpenCard((o) => ({ id, n: (o?.n || 0) + 1 })); setTab("control"); };

  if (fatal)
    return (
      <div style={{ padding: 40, maxWidth: 640 }}>
        <h2>Can&apos;t start the lab</h2>
        <p className="error" style={{ marginTop: 12 }}>{fatal}</p>
        <p className="muted">Start the stack with <code>docker compose up -d</code>, then reload.</p>
      </div>
    );
  if (!options)
    return <div style={{ padding: 40 }} className="row muted"><span className="spinner" /> Loading the lab…</div>;

  return (
    <div className={`shell no-side ${tab === "control" ? "full" : ""}`}>
      <header className="topbar">
        <div className="brand"><span className="dot" /> RAG Lab</div>
        <nav className="tabs">
          {TABS.map((t) => (
            <button key={t.id} className={`tab ${tab === t.id ? "active" : ""}`} onClick={() => setTab(t.id)}>{t.label}</button>
          ))}
        </nav>
        <span className="spacer" />
        {admin && <>
          <a className="small" href={ADMINER} target="_blank" rel="noreferrer"
            title="Browse the database tables as stored: documents, chunks (text, vector, access labels), audit log and more. Read-only login lab_viewer; its password is VIEWER_DB_PASSWORD in .env">Raw data ↗</a>
          <a className="small" href={PHOENIX} target="_blank" rel="noreferrer">Phoenix traces ↗</a>
        </>}
        {user && (
          <span className="user-badge" title={user.is_admin
            ? "Admin: you may switch personas, change documents and accounts, and open Phoenix and the raw data."
            : `Every question you ask runs as ${personaName || user.persona}: the server pins your account to that persona, so you see only what that role may read.`}>
            <b>{user.username}</b> · {user.is_admin ? "admin, any persona" : `asks as ${personaName || user.persona}`}
          </span>
        )}
        {user?.is_admin && <button className="btn small" onClick={() => setShowAccounts(true)}>Accounts</button>}
        {user && <button className="btn small" onClick={onSignOut}>Sign out</button>}
        <button className="icon-btn" onClick={toggleTheme} title={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}>
          {theme === "dark" ? "☀" : "☾"}
        </button>
      </header>

      {showAccounts && user && <AccountsPanel me={user} onClose={() => setShowAccounts(false)} />}
      <main className="main">
        <div hidden={tab !== "control"} className="cr-host"><ControlRoom openCard={openCard} /></div>
        <div hidden={tab !== "overview"}><OverviewTab onGo={(t) => setTab(t)} onOpenCard={openInControlRoom} /></div>
        <div hidden={tab !== "architecture"}><ArchitectureTab onOpenCard={openInControlRoom} /></div>
        <div hidden={tab !== "build"}><BuildTab docs={docs} reloadDocs={reloadDocs} /></div>
        <div hidden={tab !== "inspect"}><InspectTab /></div>
        {tab === "experiment" && <ExperimentTab options={options} docs={docs} reloadDocs={reloadDocs} theme={theme} />}
        {tab === "documents" && <DocumentsTab docs={docs} reloadDocs={reloadDocs} options={options} theme={theme} />}
      </main>
    </div>
  );
}
