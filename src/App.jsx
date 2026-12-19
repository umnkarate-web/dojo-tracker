import { useState, useEffect, useLayoutEffect, useRef, useCallback, Component } from "react";
import { initializeApp } from "firebase/app";
import {
  getAuth, signInWithEmailAndPassword, signOut, onAuthStateChanged,
  updatePassword, updateEmail, EmailAuthProvider, reauthenticateWithCredential,
  sendPasswordResetEmail, createUserWithEmailAndPassword,
} from "firebase/auth";
import {
  getFirestore, doc, getDoc, setDoc, updateDoc, deleteDoc,
  collection, getDocs, addDoc, query, where, serverTimestamp, runTransaction,
  arrayUnion, arrayRemove, increment, deleteField,
} from "firebase/firestore";

// ─── Firebase ─────────────────────────────────────────────────────────────────
const firebaseApp = initializeApp({
  apiKey: "AIzaSyDuxhxICq6_5Jd8I3m4fQD7Mwg2X_pHxtI",
  authDomain: "dojo-tracker-d4331.firebaseapp.com",
  projectId: "dojo-tracker-d4331",
  storageBucket: "dojo-tracker-d4331.firebasestorage.app",
  messagingSenderId: "603515048412",
  appId: "1:603515048412:web:5d78bd44434e20d7b3ff19",
});
// Secondary app for creating students without affecting instructor session
const secondaryApp = initializeApp({
  apiKey: "AIzaSyDuxhxICq6_5Jd8I3m4fQD7Mwg2X_pHxtI",
  authDomain: "dojo-tracker-d4331.firebaseapp.com",
  projectId: "dojo-tracker-d4331",
  storageBucket: "dojo-tracker-d4331.firebasestorage.app",
  messagingSenderId: "603515048412",
  appId: "1:603515048412:web:5d78bd44434e20d7b3ff19",
}, "secondary");
const auth = getAuth(firebaseApp);
const secondaryAuth = getAuth(secondaryApp);
const db = getFirestore(firebaseApp);

// ─── Private member data ──────────────────────────────────────────────────────
// email, phone and date of birth live in userPrivate/{uid}, which only instructors,
// managers and the member themselves can read (see firestore.rules). The public member
// record (users/{uid}) holds everything else. In the app a member is one merged object.
const PRIVATE_FIELDS = ["email", "phone", "dob"];

function splitPrivate(data) {
  const pub = {}, priv = {};
  Object.entries(data || {}).forEach(([k, v]) => {
    if (v === undefined) return;                                   // Firestore rejects undefined
    (PRIVATE_FIELDS.includes(k) ? priv : pub)[k] = v;
  });
  return { pub, priv };
}

// Save a member: private fields to userPrivate, the rest to users. Any private field is also
// removed from the public record, so nothing lingers where everyone can read it.
// ─── Audit log ────────────────────────────────────────────────────────────────
// Every change a manager or instructor makes to a member record or an event is written to the
// `auditLog` collection (who, when, what). A person editing their OWN record is never logged.
// Private values (email, phone, date of birth) are not copied into the log — only "Phone changed".
// The rules let staff add entries (stamped with their own uid and the server's clock) and nobody edit or delete them.
let auditActor = null, auditSeq = 0;   // auditSeq keeps entries made in the same millisecond in order
const setAuditActor = p => { auditActor = p && (p.role === "instructor" || p.role === "manager") ? { id: p.id, name: p.name || "", role: p.role } : null; };
const auditBus = typeof EventTarget !== "undefined" ? new EventTarget() : null;
const fmtFee = f => f?.paid ? `Paid${f.method ? ` (${f.method})` : ""}` : "Unpaid";
const AUDIT_FIELDS = {
  name: { label: "Name", fmt: v => v || "" },
  role: { label: "Role", fmt: v => v || "student" },
  beltIndex: { label: "Rank", fmt: v => BELT_LEVELS[Number(v) || 0]?.name || String(v) },
  beltAchievedDate: { label: "Rank date", fmt: v => v || "" },
  joinDate: { label: "Join date", fmt: v => v || "" },
  memberStatus: { label: "Member status", fmt: v => v || "" },
  membershipFeeType: { label: "Dues type", fmt: v => v || "" },
  membershipFee: { label: "Dues", fmt: fmtFee },
  aakfType: { label: "AAKF type", fmt: v => v || "" },
  aakfFee: { label: "AAKF fee", fmt: fmtFee },
  membershipFeeWaived: { label: "Dues waived", fmt: v => v ? "Yes" : "No" },
  isActive: { label: "Status", fmt: v => v === false ? "Inactive" : "Active" },
  email: { label: "Email", priv: true }, phone: { label: "Phone", priv: true }, dob: { label: "Date of birth", priv: true },
};
// What changed between a member record and the values about to be saved (only the fields being saved are compared)
function auditDiff(before, after) {
  const out = [];
  for (const k of Object.keys(after || {})) {
    const f = AUDIT_FIELDS[k]; if (!f) continue;
    if (f.priv) { if (String(before?.[k] ?? "").trim() !== String(after[k] ?? "").trim()) out.push({ label: `${f.label} changed` }); continue; }
    const a = f.fmt(before?.[k]), b = f.fmt(after[k]);
    if (a !== b) out.push({ label: f.label, from: a, to: b });
  }
  return out;
}
async function logAudit(db, target, changes) {
  const a = auditActor;
  if (!a || !changes?.length) return;
  if (target.type === "member" && target.id === a.id) return;     // people editing their own record are not logged
  const cut = (v, n) => String(v).slice(0, n);
  const list = changes.slice(0, 30).map(c => ({ label: cut(c.label, 60), ...(c.from != null ? { from: cut(c.from, 80) } : {}), ...(c.to != null ? { to: cut(c.to, 120) } : {}), ...(c.note ? { note: cut(c.note, 120) } : {}) }));
  try {
    await setDoc(doc(db, "auditLog", `${Date.now()}_${String(++auditSeq % 1e6).padStart(6, "0")}_${Math.random().toString(36).slice(2, 6)}`), {
      targetType: target.type, targetId: target.id, targetName: cut(target.name || "", 80),
      actorId: a.id, actorName: cut(a.name, 80), actorRole: a.role, at: serverTimestamp(), changes: list,
    });
    auditBus?.dispatchEvent(new Event("audit"));
  } catch (e) { console.warn("Audit log entry not saved:", e); }   // never block the change itself
}

async function saveMember(db, uid, data, { create = false, before = null } = {}) {
  const { pub, priv } = splitPrivate(data);
  const hasPriv = Object.keys(priv).length > 0;
  if (create) {
    await setDoc(doc(db, "users", uid), pub);                      // first: the rules look up the new member's role
    if (hasPriv) await setDoc(doc(db, "userPrivate", uid), priv, { merge: true });
    await logAudit(db, { type: "member", id: uid, name: data.name }, [{ label: "Record created" }]);
    return;
  }
  if (hasPriv) await setDoc(doc(db, "userPrivate", uid), priv, { merge: true });   // first: never lose data
  const upd = { ...pub };
  Object.keys(priv).forEach(k => { upd[k] = deleteField(); });
  if (Object.keys(upd).length) await updateDoc(doc(db, "users", uid), upd);
  if (before) await logAudit(db, { type: "member", id: uid, name: before.name }, auditDiff(before, data));
}

// The signed-in member's own record: public fields + their private fields
async function fetchProfile(db, uid) {
  const s = await getDoc(doc(db, "users", uid));
  if (!s.exists()) return null;
  let priv = {};
  try { const p = await getDoc(doc(db, "userPrivate", uid)); if (p.exists()) priv = p.data(); } catch (e) { /* not readable: keep public fields */ }
  return { id: uid, ...s.data(), ...priv };
}

// Members list. Instructors/managers get everyone's private fields; a member gets only their own.
async function mergePrivate(db, users, myUid) {
  const me = users.find(u => u.id === myUid);
  const staff = me && (me.role === "instructor" || me.role === "manager");
  const priv = {};
  try {
    if (staff) (await getDocs(collection(db, "userPrivate"))).docs.forEach(d => { priv[d.id] = d.data(); });
    else if (myUid) { const s = await getDoc(doc(db, "userPrivate", myUid)); if (s.exists()) priv[myUid] = s.data(); }
  } catch (e) { /* private data unavailable: continue with public fields only */ }
  return users.map(u => ({ ...u, ...(priv[u.id] || {}) }));
}

// One-time move of existing phone / DOB / email out of the public records. Safe to run again.
async function migratePrivateFields(db) {
  const snap = await getDocs(collection(db, "users"));
  let moved = 0, already = 0; const failed = [];
  for (const d of snap.docs) {
    const data = d.data(); const legacy = {};
    PRIVATE_FIELDS.forEach(k => { if (data[k] !== undefined && data[k] !== null) legacy[k] = data[k]; });
    if (!Object.keys(legacy).length) { already++; continue; }
    try {
      const ps = await getDoc(doc(db, "userPrivate", d.id));
      await setDoc(doc(db, "userPrivate", d.id), { ...legacy, ...(ps.exists() ? ps.data() : {}) }, { merge: true });   // a value already saved privately wins
      const del = {}; Object.keys(legacy).forEach(k => { del[k] = deleteField(); });
      await updateDoc(doc(db, "users", d.id), del);
      moved++;
    } catch (e) { failed.push(`${data.name || d.id}: ${e.message}`); }
  }
  return { moved, already, failed };
}

// Phone / date-of-birth checks. Returns an error message or "" when fine (blank is fine).
function validateContact({ phone, dob }, today) {
  const p = String(phone || "").trim();
  if (p) {
    const digits = p.replace(/\D/g, "");
    if (!/^[0-9+()\-.\s]+$/.test(p) || digits.length < 7 || digits.length > 15) return "Phone number looks wrong — use digits, e.g. (612) 555-0100";
  }
  const d = String(dob || "").trim();
  if (d) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || isNaN(new Date(d).getTime())) return "Enter the date of birth as a full date";
    if (d < "1900-01-01" || d > (today || getLocalToday())) return "Date of birth must be between 1900 and today";
  }
  return "";
}

// ─── Local Date Helper (fixes UTC timezone bug) ───────────────────────────────
function getLocalToday() {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// ─── Error Boundaries ────────────────────────────────────────────────────────
// Top-level boundary: catches anything the whole app throws.
class AppErrorBoundary extends Component {
  constructor(props) { super(props); this.state = { error: null, info: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error, info) { this.setState({ error, info }); console.error("AppErrorBoundary:", error, info); }
  render() {
    if (!this.state.error) return this.props.children;
    const msg = this.state.error?.message || String(this.state.error);
    return (
      <div style={{minHeight:"100vh",background:"#0a0a1a",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",padding:24,fontFamily:"'Segoe UI',system-ui,sans-serif",color:"#fff"}}>
        <div style={{fontSize:48,marginBottom:16}}>⚠️</div>
        <h2 style={{color:"#f87171",margin:"0 0 8px",fontSize:20}}>Something went wrong</h2>
        <p style={{color:"#ccc",fontSize:13,margin:"0 0 20px",textAlign:"center",maxWidth:360}}>The app encountered an unexpected error. Your data in Firebase is safe.</p>
        <div style={{background:"rgba(220,38,38,0.1)",border:"1px solid rgba(220,38,38,0.3)",borderRadius:10,padding:"12px 16px",marginBottom:20,width:"100%",maxWidth:400,fontFamily:"monospace",fontSize:12,color:"#fca5a5",wordBreak:"break-word"}}>
          {msg}
        </div>
        <button onClick={()=>window.location.reload()} style={{background:"linear-gradient(135deg,#C8A04A,#E8C86A)",color:"#0a0a1a",border:"none",borderRadius:10,padding:"10px 28px",fontWeight:700,fontSize:14,cursor:"pointer",fontFamily:"inherit"}}>
          Reload App
        </button>
        <p style={{color:"#ddd",fontSize:11,marginTop:16}}>v{APP_VERSION} · If this keeps happening, contact your instructor.</p>
      </div>
    );
  }
}

// Per-tab boundary: catches errors in individual tab views so one bad
// tab never kills the whole app. Shows the error inline with a way out.
class TabErrorBoundary extends Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error, info) {
    console.error("TabErrorBoundary [" + (this.props.tab||"?") + "]:", error, info);
    this.setState({ error });
  }
  // Reset when the user switches to a different tab
  componentDidUpdate(prev) { if (prev.tab !== this.props.tab) this.setState({ error: null }); }
  render() {
    if (!this.state.error) return this.props.children;
    const msg = this.state.error?.message || String(this.state.error);
    return (
      <div style={{padding:"32px 16px",display:"flex",flexDirection:"column",alignItems:"center",fontFamily:"'Segoe UI',system-ui,sans-serif"}}>
        <div style={{fontSize:40,marginBottom:12}}>⚠️</div>
        <h3 style={{color:"#f87171",margin:"0 0 6px",fontSize:17}}>This tab encountered an error</h3>
        <p style={{color:"#ccc",fontSize:12,margin:"0 0 16px",textAlign:"center"}}>Other tabs are unaffected. Switch tabs or reload.</p>
        <div style={{background:"rgba(220,38,38,0.1)",border:"1px solid rgba(220,38,38,0.3)",borderRadius:10,padding:"10px 14px",marginBottom:16,width:"100%",maxWidth:400,fontFamily:"monospace",fontSize:11,color:"#fca5a5",wordBreak:"break-word"}}>
          {msg}
        </div>
        <div style={{display:"flex",gap:10}}>
          <button onClick={()=>{ this.setState({error:null}); if(this.props.onReset) this.props.onReset(); }} style={{background:"rgba(200,160,74,0.2)",border:"1px solid rgba(200,160,74,0.4)",borderRadius:8,color:"#C8A04A",padding:"8px 18px",fontWeight:700,fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
            ← Dashboard
          </button>
          <button onClick={()=>window.location.reload()} style={{background:"rgba(255,255,255,0.07)",border:"1px solid rgba(255,255,255,0.15)",borderRadius:8,color:"#ddd",padding:"8px 18px",fontWeight:700,fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
            Reload
          </button>
        </div>
      </div>
    );
  }
}

// ─── Fee Schedule ────────────────────────────────────────────────────────────
// Defaults used when Firebase has no custom values saved yet
const DEFAULT_FEE_SCHEDULE = [
  { label: "Student",                    academicYear: "45", semester: "35" },
  { label: "Student (Special Discount)", academicYear: "35", semester: "25" },
  { label: "Alumni / Community",         academicYear: "70", semester: "45" },
];
const DEFAULT_AAKF_FEES = [
  { label: "New Member",      amount: "35" },
  { label: "Returning Member", amount: "25" },
];
// Resolve live fee schedule from dojoSettings, falling back to defaults
function getFeeSchedule(dojoSettings) {
  return dojoSettings?.feeSchedule || DEFAULT_FEE_SCHEDULE;
}
function getAakfFees(dojoSettings) {
  return dojoSettings?.aakfFees || DEFAULT_AAKF_FEES;
}
// Rank-exam fee, by the belt level being tested (index 1 = 8th Kyu … 8 = 1st Kyu).
const DEFAULT_EXAM_FEES = { 1:"10", 2:"20", 3:"20", 4:"20", 5:"20", 6:"20", 7:"20", 8:"20", 9:"100", 10:"200" };   // 9 = Shodan, 10 = Nidan
function getExamFees(dojoSettings) {
  return { ...DEFAULT_EXAM_FEES, ...(dojoSettings?.examFees || {}) };
}
function getExamFee(dojoSettings, testedIdx) {
  const v = parseFloat(getExamFees(dojoSettings)[testedIdx]);
  return isNaN(v) ? null : v;
}
// Return the fee schedule row for this member (legacy fallback)
function getMemberFeeRow(member, dojoSettings) {
  const schedule = getFeeSchedule(dojoSettings);
  const status  = member?.memberStatus  || "student";
  const feeType = member?.membershipFeeType || "student";
  if (status === "alumni" || status === "community") return schedule[2];
  if (feeType === "other") return schedule[1];
  return schedule[0];
}
// Return the AAKF fee row for this member
function getMemberAakfRow(member, dojoSettings) {
  const aakf = getAakfFees(dojoSettings);
  return member?.aakfType === "returning" ? aakf[1] : aakf[0];
}

// ─── Membership Fee Type System ───────────────────────────────────────────────
const MEMBERSHIP_FEE_TYPES = [
  { value: "student_year",          label: "Student — Academic Year"            },
  { value: "student_sem",           label: "Student — Semester"                 },
  { value: "student_year_discount", label: "Student — Academic Year (Discount)" },
  { value: "student_sem_discount",  label: "Student — Semester (Discount)"      },
  { value: "alumni_year",           label: "Alumni & Community — Academic Year"  },
  { value: "alumni_sem",            label: "Alumni & Community — Semester"       },
];

function getMembershipFeeLabel(feeType) {
  return MEMBERSHIP_FEE_TYPES.find(t => t.value === feeType)?.label || feeType || "—";
}

// ── Sort by member status (used by Reports, Students and Members lists) ──────────
// Order: student, alumni, community; a missing status counts as student; an unknown value sorts last.
const MEMBER_STATUSES = ["student", "alumni", "community"];
const statusRank = m => { const i = MEMBER_STATUSES.indexOf(m?.memberStatus || "student"); return i < 0 ? MEMBER_STATUSES.length : i; };
const nameCmp = (a, b) => {   // last name, then first name (people in the same status group stay A–Z)
  const L = n => n?.trim().split(" ").slice(-1)[0] || "", F = n => n?.trim().split(" ")[0] || "";
  return L(a.name).localeCompare(L(b.name)) || F(a.name).localeCompare(F(b.name));
};
const statusCmp = (a, b, dir = 1) => dir * (statusRank(a) - statusRank(b)) || nameCmp(a, b);
// While sorted by status the list is split into labelled groups with a count, e.g. "Students (8)".
// `list` is already sorted by status; render(member, indexInWholeList) draws one row.
const STATUS_GROUP_LABEL = { student: "Students", alumni: "Alumni", community: "Community", other: "Other" };
const renderStatusGroups = (list, render) => {
  const groups = [];
  list.forEach(m => {
    const raw = m.memberStatus || "student", k = MEMBER_STATUSES.includes(raw) ? raw : "other", g = groups[groups.length - 1];
    if (g && g.k === k) g.items.push(m); else groups.push({ k, items: [m] });
  });
  let start = 0; groups.forEach(g => { g.start = start; start += g.items.length; });
  return groups.map(g => (
    <div key={g.k}>
      <div style={{fontSize:11,color:"#C8A04A",fontWeight:700,letterSpacing:"0.08em",textTransform:"uppercase",margin:"4px 0 8px"}}>{STATUS_GROUP_LABEL[g.k]} ({g.items.length})</div>
      {g.items.map((m, j) => render(m, g.start + j))}
    </div>
  ));
};

// Remember where the member list was scrolled while one member's page is open, and jump back there.
// The browser window is what scrolls. The member page itself always opens at the top.
function useListScroll(showingList) {
  const pos = useRef(0), live = useRef(showingList);
  useEffect(() => {
    const on = () => { if (live.current) pos.current = window.scrollY; };
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, []);
  useLayoutEffect(() => {
    live.current = showingList;   // runs right after the page changes and before the browser reports any scroll, so the list shrinking is not recorded
    try { window.scrollTo(0, showingList ? pos.current : 0); } catch { /* no DOM */ }
  }, [showingList]);
}

function getMembershipFeeAmount(feeType, dojoSettings) {
  const s = getFeeSchedule(dojoSettings);
  switch (feeType) {
    case "student_year":          return s[0]?.academicYear;
    case "student_sem":           return s[0]?.semester;
    case "student_year_discount": return s[1]?.academicYear;
    case "student_sem_discount":  return s[1]?.semester;
    case "alumni_year":           return s[2]?.academicYear;
    case "alumni_sem":            return s[2]?.semester;
    // Legacy fallbacks for old "student"/"other" values
    case "student": return s[0]?.academicYear;
    case "other":   return s[1]?.academicYear;
    default: return null;
  }
}

// ─── Active / Inactive ───────────────────────────────────────────────────────
// 9 months = 274 days
const INACTIVE_DAYS = 274;

function getLastActivity(userId, trainingDays, events) {
  const trainingDates = trainingDays
    .filter(td => td.attendees?.includes(userId))
    .map(td => td.date);
  const eventDates = events
    .filter(ev => ev.participants?.[userId]?.attended)
    .map(ev => ev.date);
  const all = [...trainingDates, ...eventDates].filter(Boolean).sort();
  return all.length ? all[all.length - 1] : null;
}

function isAutoInactive(userId, trainingDays, events) {
  const last = getLastActivity(userId, trainingDays, events);
  if (!last) return true; // no activity ever = inactive
  const daysSince = (Date.now() - new Date(last)) / (1000 * 60 * 60 * 24);
  return daysSince > INACTIVE_DAYS;
}

// ─── Date Formatter ───────────────────────────────────────────────────────────
function formatDateWithDay(dateStr) {
  if (!dateStr) return dateStr;
  const days = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
  // Append T00:00:00 to parse as local time, avoiding UTC offset day-shift
  const d = new Date(dateStr + "T00:00:00");
  return `${dateStr} (${days[d.getDay()]})`;
}

// ─── Belt System ──────────────────────────────────────────────────────────────
const BELT_LEVELS = [
  { kyu: "10th Kyu", name: "White Belt",           color: "#e8e8e8", textColor: "#333",    hoursRequired: 0,  yearsRequired: null },
  { kyu: "8th Kyu",  name: "Orange Belt",          color: "#FF8C00", textColor: "#fff",    hoursRequired: 18, yearsRequired: null },
  { kyu: "7th Kyu",  name: "Red Belt",             color: "#CC0000", textColor: "#fff",    hoursRequired: 18, yearsRequired: null },
  { kyu: "6th Kyu",  name: "Green Belt",           color: "#228B22", textColor: "#fff",    hoursRequired: 20, yearsRequired: null },
  { kyu: "5th Kyu",  name: "Purple Belt",          color: "#6B21A8", textColor: "#fff",    hoursRequired: 22, yearsRequired: null },
  { kyu: "4th Kyu",  name: "Purple Belt II",       color: "#7C3AED", textColor: "#fff",    hoursRequired: 24, yearsRequired: null },
  { kyu: "3rd Kyu",  name: "Brown Belt",           color: "#92400E", textColor: "#fff",    hoursRequired: 28, yearsRequired: null },
  { kyu: "2nd Kyu",  name: "Brown Belt II",        color: "#78350F", textColor: "#fff",    hoursRequired: 36, yearsRequired: null },
  { kyu: "1st Kyu",  name: "Brown Belt III",       color: "#6B3A2A", textColor: "#fff",    hoursRequired: 40, yearsRequired: null },
  { kyu: "Shodan",   name: "Black Belt 1st Dan",   color: "#111111", textColor: "#FFD700", hoursRequired: 50, yearsRequired: null },
  { kyu: "Nidan",    name: "Black Belt 2nd Dan",   color: "#111111", textColor: "#FFD700", hoursRequired: null, yearsRequired: 3  },
  { kyu: "Sandan",   name: "Black Belt 3rd Dan",   color: "#111111", textColor: "#FFD700", hoursRequired: null, yearsRequired: 4  },
  { kyu: "Yondan",   name: "Black Belt 4th Dan",   color: "#111111", textColor: "#FFD700", hoursRequired: null, yearsRequired: 5  },
  { kyu: "Godan",    name: "Black Belt 5th Dan",   color: "#111111", textColor: "#FFD700", hoursRequired: null, yearsRequired: 6  },
  { kyu: "Rokudan",  name: "Black Belt 6th Dan",   color: "#111111", textColor: "#FFD700", hoursRequired: null, yearsRequired: 7  },
  { kyu: "Shichidan",name: "Black Belt 7th Dan",   color: "#111111", textColor: "#FFD700", hoursRequired: null, yearsRequired: 8  },
  { kyu: "Hachidan", name: "Black Belt 8th Dan",   color: "#111111", textColor: "#FFD700", hoursRequired: null, yearsRequired: 9  },
  { kyu: "Kudan",    name: "Black Belt 9th Dan",   color: "#111111", textColor: "#FFD700", hoursRequired: null, yearsRequired: 10 },
];

const PLACEMENT_PTS = [8, 6, 4, 2]; // 1st, 2nd, 3rd, 4th
const PLACEMENT_LABELS = ["1st (+8 pts)", "2nd (+6 pts)", "3rd (+4 pts)", "4th (+2 pts)"];

// Backward-compatible placements accessor
// New format: p.placements = [{placement, category}]
// Old format: p.placement (number) + p.category (string)
function getParticipantPlacements(p) {
  if (!p) return [];
  if (Array.isArray(p.placements) && p.placements.length) return p.placements;
  if (p.placement >= 1) return [{ placement: p.placement, category: p.category||null }];
  return [];
}
// Sum competition point bonuses across all placements
function getParticipantPtBonus(p, isCompetition) {
  if (!isCompetition) return 0;
  return getParticipantPlacements(p).reduce((sum, pl) => {
    if (pl.placement >= 1 && pl.placement <= 4) return sum + PLACEMENT_PTS[pl.placement - 1];
    return sum;
  }, 0);
}
const DOJO_NAME = "Traditional Karatedo Academy at UMN";
const APP_VERSION = "2.27.00";

// ─── Rank Code System ─────────────────────────────────────────────────────────
// Each belt level has a short code used in rank exams
const BELT_CODES = [
  "10","8","7","6","5","4","3","2","1",
  "Shodan","Nidan","Sandan","Yondan","Godan","Rokudan","Shichidan","Hachidan","Kudan"
];
// S = Satisfactory, E = Excellent. The NUMBER in the code is the rank level held after the exam:
// testing 8th Kyu → 7th Kyu: pass = S7 / E7, not passing = S8 / E8 (still 8th Kyu).
// S/E modifiers only apply to Kyu ranks (beltIndex 0–8)
// Black belt ranks (beltIndex 9+) use rank name only

function isKyuRank(beltIndex) {
  return beltIndex <= 8;
}

// Levels a rank exam can test: 8th Kyu … 1st Kyu, plus Shodan (9) and Nidan (10).
// Dan exams have no S/E grade: a result is just Pass or Not passed.
function isExamLevel(i) { return i >= 1 && (i <= 8 || i === 9 || i === 10); }
// Who may test: Shodan ← 2nd and 1st Kyu only; Nidan ← Shodan. A pass always earns the rank tested.
function danExamEligible(from, tested) { return tested === 9 ? from === 7 || from === 8 : tested === 10 ? from === 9 : false; }
// A 2nd Kyu who does not pass the Shodan exam can still be awarded 1st Kyu (code S1) — recorded as awarded: 8.
function danAward(from, tested, awarded) { return tested === 9 && from === 7 && Number(awarded) === 8 ? 8 : null; }
function examTarget(from, tested) { return tested; }

function getRankCode(beltIndex, result) {
  if (!isKyuRank(beltIndex)) return BELT_LEVELS[beltIndex]?.kyu || "";
  return `${result}${BELT_CODES[beltIndex] || beltIndex}`;
}

// Full dropdown label:
// Kyu:  "3rd Kyu — Brown Belt (S3 / E3)"
// Dan:  "Shodan — Black Belt 1st Dan"
function beltDropdownLabel(i) {
  const b = BELT_LEVELS[i];
  if (!isKyuRank(i)) return `${b.kyu} — ${b.name}`;
  const s = getRankCode(i, "S");
  const e = getRankCode(i, "E");
  return `${b.kyu} — ${b.name} (${s} / ${e})`;
}

// Parse a belt reference from a CSV string → beltIndex or null
// Accepts: rank code ("S6","E3"), kyu label ("6th Kyu", "6 kyu"), belt name ("Green Belt"),
// or a whole-number belt index ("3" = Green Belt). Specific formats are tried first —
// parseInt("6th Kyu") is 6, which would wrongly pick index 6 (Brown Belt).
function parseBeltFromString(str) {
  const s = String(str || "").trim();
  if (!s) return null;
  // 1. Rank code: letter S/E + kyu number, e.g. "S6" → 6th Kyu
  const code = s.match(/^[SE](\d+)$/i);
  if (code) { const i = BELT_CODES.indexOf(code[1]); return i >= 0 ? i : null; }
  // 2. Kyu label in any common spelling: "6th Kyu", "6 kyu", "6Kyu"
  const kyu = s.match(/^(\d+)\s*(?:st|nd|rd|th)?\s*kyu$/i);
  if (kyu) { const i = BELT_CODES.indexOf(kyu[1]); return i >= 0 && isKyuRank(i) ? i : null; }
  // 3. Belt name or rank label, case-insensitive: "Green Belt", "Brown Belt II", "Shodan"
  const lower = s.toLowerCase();
  const byName = BELT_LEVELS.findIndex(b => b.name.toLowerCase() === lower || b.kyu.toLowerCase() === lower);
  if (byName >= 0) return byName;
  // 4. Whole number only = belt index (0 = White Belt … 17)
  if (/^\d+$/.test(s)) { const n = parseInt(s, 10); if (n < BELT_LEVELS.length) return n; }
  return null;
}

function parseRankCode(code) {
  // Returns { result: "S"|"E", beltIndex: number } or null
  if (!code) return null;
  const result = code[0];
  if (result !== "S" && result !== "E") return null;
  const levelStr = code.slice(1);
  const idx = BELT_CODES.indexOf(levelStr);
  if (idx === -1) return null;
  return { result, beltIndex: idx };
}

function calcPromotion(currentBeltIndex, examBeltIndex, result) {
  if (!isKyuRank(examBeltIndex)) {   // Shodan / Nidan exam: pass is recorded as "S"
    const t = examTarget(currentBeltIndex, examBeltIndex);
    if (result !== "S" || !danExamEligible(currentBeltIndex, examBeltIndex) || t <= currentBeltIndex) return { promoted: false, newBeltIndex: currentBeltIndex, levelsAdvanced: 0 };
    return { promoted: true, newBeltIndex: t, levelsAdvanced: t - currentBeltIndex };
  }
  if (result !== "S" && result !== "E") return { promoted: false, newBeltIndex: currentBeltIndex, levelsAdvanced: 0 };
  // Student must be testing at a higher level (higher index = higher kyu rank number)
  const levelsAdvanced = examBeltIndex - currentBeltIndex;
  if (levelsAdvanced <= 0) return { promoted: false, newBeltIndex: currentBeltIndex, levelsAdvanced: 0 };
  // S and E may pass any number of levels — whatever level the student is allowed to test
  return { promoted: true, newBeltIndex: examBeltIndex, levelsAdvanced };
}

// A passing result is valid when it promotes, or when a member re-tests the rank they already hold
// and earns E (an upgrade from S to E at the same level). S is never valid on a same-rank re-test.
function canPassExam(from, tested, letter) {
  if (!isKyuRank(tested)) return calcPromotion(from, tested, letter).promoted;
  if (calcPromotion(from, tested, letter).promoted) return true;
  return tested === from && letter === "E";
}

// "5 registered" until every student's result has been recorded (new rank applied, or same rank /
// not passing logged), then "5 tested". Rank-exam participants are registrations until then.
function examCountLabel(participants) {
  const list = Object.values(participants || {}).filter(p => p.attended);
  const n = list.filter(p => p.processed).length;
  if (list.length > 0 && n === list.length) return `${list.length} tested`;
  return n > 0 ? `${list.length} registered · ${n} recorded` : `${list.length} registered`;
}

// ─── Rank-exam results ────────────────────────────────────────────────────────
// A participant is { attended, examBeltIndex (level tested), result "S"|"E"|null,
//   passed true|false|null, examFee, examFeePaid, processed, fromBeltIndex }.
// The number in a code is the rank held AFTER the exam: testing 8th→7th Kyu,
// pass = S7/E7, not passing = S8/E8. "passed" is set by which code the instructor taps.

// Belt index found in free text: "5th kyu Purple belt", "$20/Purple 4th kyu", "White belt", "S6"
function findBeltInText(str) {
  const s = String(str || "").trim();
  if (!s) return null;
  const direct = parseBeltFromString(s);
  if (direct != null) return direct;
  const k = s.match(/(\d+)\s*(?:st|nd|rd|th)?\s*kyu/i);
  if (k) { const i = BELT_CODES.indexOf(k[1]); return i >= 0 && isKyuRank(i) ? i : null; }
  if (/\bshodan\b|\b1st\s*dan\b/i.test(s)) return 9;
  if (/\bnidan\b|\b2nd\s*dan\b/i.test(s)) return 10;
  return /white/i.test(s) ? 0 : null;
}

// The rank the student held when the exam started. Before processing that is simply their
// current belt; afterwards it is the snapshot stored at processing (legacy events: rebuilt from rankHistory).
function resolveExamFromIdx(p, student, examDate) {
  if (!p?.processed) return student?.beltIndex || 0;
  if (p.fromBeltIndex != null) return Number(p.fromBeltIndex);
  const e = (student?.rankHistory || []).find(r => r.date === examDate && r.beltTested === Number(p.examBeltIndex));
  if (e?.promoted) return Number(p.examBeltIndex) - (e.levelsAdvanced || 1);
  return student?.beltIndex || 0;
}

// Exam code a student holds at a rank level (latest matching rankHistory code before the exam, else "S"+level)
function currentExamCode(student, fromIdx, beforeDate) {
  if (!isKyuRank(fromIdx)) return BELT_LEVELS[fromIdx]?.kyu || "";
  const num = BELT_CODES[fromIdx];
  const hit = [...(student?.rankHistory || [])]
    .filter(r => !beforeDate || (r.date || "") < beforeDate)
    .sort((a, b) => (b.date || "").localeCompare(a.date || ""))
    .find(r => /^[SE]\d+$/.test(r.code || "") && r.code.slice(1) === num);
  return hit ? hit.code : `S${num}`;
}

function examOutcome(p, student, examDate) {
  const fromIdx = resolveExamFromIdx(p, student, examDate);
  const tested = p?.examBeltIndex == null ? null : Number(p.examBeltIndex);
  const hasResult = !!p?.result && tested != null;
  const passed = hasResult && p.passed !== false && canPassExam(fromIdx, tested, p.result);
  const dan = tested != null && !isKyuRank(tested);
  const award = dan && hasResult && !passed ? danAward(fromIdx, tested, p.awarded) : null;
  const resultIdx = passed ? tested : award ?? fromIdx;
  const currentCode = currentExamCode(student, fromIdx, examDate);
  return { fromIdx, tested, hasResult, passed, resultIdx, currentCode, dan,
           resultCode: !hasResult ? currentCode : dan ? (passed || award != null ? getRankCode(resultIdx, "S") : currentCode) : getRankCode(resultIdx, p.result) };
}

// Date text from a form/CSV → "YYYY-MM-DD" ("2025-09-14", "9/14/2025", "9/14/25"); null when blank or not a real date
function normDateText(v) {
  const t = String(v ?? "").trim(); if (!t) return null;
  let y, m, d, x;
  if ((x = t.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/))) { y = +x[1]; m = +x[2]; d = +x[3]; }
  else if ((x = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/))) { m = +x[1]; d = +x[2]; y = +x[3] < 100 ? 2000 + +x[3] : +x[3]; }
  else return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2,"0")}-${String(d).padStart(2,"0")}`;
}
// Date the member reached the rank they held going into the exam. After the exam is processed the
// member's own date has moved on, so the value saved with the row is used (blank on older exams).
function examLastRankDate(p, student) {
  return p?.lastRankDate || (p?.processed ? "" : student?.beltAchievedDate || "");
}

// "S" | "E" | code such as "S7" → { letter, num } (num null for a bare letter)
function parseExamResult(raw) {
  const m = String(raw || "").trim().toUpperCase().match(/^([SE])(\d+)?$/);
  return m ? { letter: m[1], num: m[2] || null } : null;
}
// "$20/Purple 4th kyu" → { fee: 20, level: "Purple 4th kyu" }
function parseExamCost(str) {
  const s = String(str || "").trim();
  if (!s) return { fee: null, level: "" };
  const m = s.match(/^\$?\s*(\d+(?:\.\d+)?)\s*(?:\/\s*(.*))?$/);
  return m ? { fee: parseFloat(m[1]), level: (m[2] || "").trim() } : { fee: null, level: s };
}
// Paid column: an amount above 0, or yes/y/true/paid/x/✓. 0 and blank = unpaid.
function parseExamPaid(v) {
  const s = String(v ?? "").trim().toLowerCase();
  if (!s) return false;
  const n = parseFloat(s.replace(/[^0-9.]/g, ""));
  if (!isNaN(n) && /\d/.test(s)) return n > 0;
  return ["y", "yes", "true", "paid", "x", "✓", "✔"].includes(s);
}

// Rank-exam CSV → participants. Understands the Google-Forms response sheet
// (First Name, Last Name, Your Current Rank, Email, Cost "$20/Purple 4th kyu", Paid) and the
// older student, current_rank (level tested), result, total_fee layout. Never guesses between duplicates.
function importRankExamRows(rows, members, existing, dojoSettings) {
  const participants = { ...existing };
  const rep = { added: 0, updated: 0, notFound: [], ambiguous: [], errors: [], notes: [], skippedProcessed: [] };
  rows.forEach(row => {
    const first = (row.firstname || "").trim(), last = (row.lastname || "").trim();
    const nameVal = (first || last) ? `${first} ${last}`.trim() : (row.name || row.student || "").trim();
    const emailVal = (row.email || row.student || "").toLowerCase().trim();
    if (!nameVal && !emailVal) return;
    let student = emailVal.includes("@") ? members.find(s => s.email?.toLowerCase() === emailVal) : null;
    if (!student && nameVal && !nameVal.includes("@")) {
      const hit = findMemberByCsvName(nameVal, members);
      if (hit?.ambiguous) { rep.ambiguous.push(nameVal); return; }
      student = hit?.member;
    }
    if (!student) { rep.notFound.push(nameVal || emailVal); return; }

    const from = student.beltIndex || 0;
    if (from > 9) { rep.errors.push(`${student.name}: only Kyu ranks and Shodan holders can be added to a rank exam`); return; }
    const prev = participants[student.id];
    if (prev?.processed) { rep.skippedProcessed.push(student.name); return; }

    // Level tested: Cost text > current_rank column (older format) > the level in the result code > next belt
    const cost = parseExamCost(row.cost);
    const res = (row.result || row.resultrank || "").trim() ? parseExamResult(row.result || row.resultrank) : null;
    let tested = findBeltInText(cost.level);
    if (tested == null) tested = findBeltInText(row.current_rank || row.currentrank || row.rank);
    if (tested == null && res?.num) { const i = BELT_CODES.indexOf(res.num); if (i > from && isKyuRank(i)) tested = i; }
    let defaulted = false;
    if (tested == null) {
      tested = from + 1; defaulted = true;   // 1st Kyu → Shodan, Shodan → Nidan
    }
    if (!isExamLevel(tested)) { rep.errors.push(`${student.name}: rank exams cover 8th Kyu through Nidan`); return; }
    if (!isKyuRank(tested) && !danExamEligible(from, tested)) { rep.errors.push(`${student.name}: ${BELT_LEVELS[tested].kyu} exam is for ${tested === 9 ? "2nd Kyu and 1st Kyu" : "Shodan"} members (this member is ${BELT_LEVELS[from].kyu})`); return; }
    if (defaulted) rep.notes.push(`${student.name}: no level on the form — set to ${BELT_LEVELS[tested].kyu}`);

    if (isKyuRank(tested) && (row.result || row.resultrank || "").trim() && !res) { rep.errors.push(`${student.name}: result must be S, E or a code like S7 — got "${row.result || row.resultrank}"`); return; }
    let passed = null;
    let danRes = null, danAwarded = null;
    if (!isKyuRank(tested)) {   // Shodan / Nidan: Pass or Not passed (also accepts the new rank name, or S1 from below 1st Kyu)
      const txt = String(row.result || row.resultrank || "").trim().toLowerCase();
      if (txt) {
        if (tested === 9 && from === 7 && txt === "s1") { danRes = false; danAwarded = 8; }   // 2nd Kyu not passing Shodan but awarded 1st Kyu
        else if (/^(not\s*pass(ed)?|fail(ed)?|no|n)$/.test(txt) || txt === (BELT_CODES[from] || "").toLowerCase() || (res && res.num && BELT_CODES.indexOf(res.num) === from)) danRes = false;
        else if (/^(pass(ed)?|p|yes|y)$/.test(txt) || txt === BELT_LEVELS[tested].kyu.toLowerCase()) danRes = true;
        else { rep.errors.push(`${student.name}: result for a ${BELT_LEVELS[tested].kyu} exam must be Pass or Not passed — got "${row.result || row.resultrank}"`); return; }
      }
    } else if (res?.num) {
      const i = BELT_CODES.indexOf(res.num);
      if (i === tested) passed = true;
      else if (i === from) passed = false;
      else { rep.errors.push(`${student.name}: ${res.letter}${res.num} fits neither the current rank nor the level tested`); return; }
      if (passed && !canPassExam(from, tested, res.letter)) {
        rep.errors.push(`${student.name}: ${res.letter}${res.num} is not a valid pass from ${BELT_LEVELS[from].kyu} (S is not valid when re-testing the same rank)`); return;
      }
    }
    const stated = findBeltInText(row.yourcurrentrank);
    if (stated != null && stated !== from) rep.notes.push(`${student.name}: form says ${BELT_LEVELS[stated].name}, member record says ${BELT_LEVELS[from].name}`);

    const lrdRaw = row.lastrankachieved ?? row.last_rank_achieved ?? row.lastrankachieveddate ?? row.lastrankdate ?? row.rankdate;
    const lrd = normDateText(lrdRaw);
    if (String(lrdRaw ?? "").trim() && !lrd) rep.notes.push(`${student.name}: last rank achieved date "${lrdRaw}" not understood — ignored (use YYYY-MM-DD or M/D/YYYY)`);
    const legacyFee = parseFloat(row.total_fee || row.totalfee || row.fee) || null;
    const fee = cost.fee ?? legacyFee ?? getExamFee(dojoSettings, tested);
    const paidCol = row.paid !== undefined ? row.paid : row.examfeepaid;
    const paid = paidCol !== undefined ? parseExamPaid(paidCol) : !!legacyFee;   // total_fee = "fee collected"
    participants[student.id] = {
      ...(prev || {}), attended: true, examBeltIndex: tested, examFee: fee,
      examFeePaid: paid || !!prev?.examFeePaid,
      lastRankDate: lrd || prev?.lastRankDate || null,
      result: !isKyuRank(tested) ? (danRes == null ? (prev?.result ?? null) : "S") : res ? res.letter : (prev?.result ?? null),
      passed: !isKyuRank(tested) ? (danRes == null ? (prev?.passed ?? null) : danRes) : res ? passed : (prev?.passed ?? null),
      awarded: !isKyuRank(tested) && danRes != null ? danAwarded : (isKyuRank(tested) ? null : (prev?.awarded ?? null)),
    };
    prev ? rep.updated++ : rep.added++;
  });
  return { participants, ...rep };
}

// "Name,Current Rank,Last Rank Achieved,Result Rank" — codes such as S8 → S7; no result yet = unchanged code
function rankExamCSVText(ev, students, sort = { by: "first", dir: "asc" }) {
  const esc = v => { const s = String(v ?? ""); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const rows = Object.entries(ev?.participants || {})
    .filter(([, p]) => p.attended)
    .map(([uid, p]) => {
      const s = students.find(st => st.id === uid);
      if (!s) return null;
      const o = examOutcome(p, s, ev.date);
      return [s.name.replace(/\s+/g, " ").trim(), o.currentCode, examLastRankDate(p, s), o.resultCode, s.beltIndex || 0];
    })
    .filter(Boolean)
    // Same order as the on-screen sort: first name, last name, or rank (lowest belt first when ascending)
    .sort((a, b) => {
      const last = n => n.split(" ").slice(-1)[0];
      const d = sort.dir === "desc" ? -1 : 1;
      if (sort.by === "rank") return d * (a[4] - b[4]) || last(a[0]).localeCompare(last(b[0])) || a[0].localeCompare(b[0]);
      return d * (sort.by === "last" ? last(a[0]).localeCompare(last(b[0])) || a[0].localeCompare(b[0]) : a[0].localeCompare(b[0]));
    })
    .map(r => r.slice(0, 4));
  return ["Name,Current Rank,Last Rank Achieved,Result Rank", ...rows.map(r => r.map(esc).join(","))].join("\n");
}
function downloadRankExamCSV(ev, students, showToast, sort) {
  const csv = rankExamCSVText(ev, students, sort);
  if (csv.split("\n").length < 2) { showToast?.("No students in this exam to export", "error"); return; }
  const slug = String(ev.name || "rank-exam").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = `${slug || "rank-exam"}-${ev.date || ""}.csv`; a.click();
  URL.revokeObjectURL(url);
}

// ─── Geo helpers ──────────────────────────────────────────────────────────────
function getDistance(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 + Math.cos(lat1*Math.PI/180)*Math.cos(lat2*Math.PI/180)*Math.sin(dLon/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
}

// ─── Stats ────────────────────────────────────────────────────────────────────
function calcStats(userId, trainingDays, events, trainingResetDate) {
  const myTd = (trainingDays || []).filter(td => td.attendees?.includes(userId));
  const trainingHours = myTd.reduce((s, td) => s + (td.durationHours || 1.5), 0);
  const trainingPoints = myTd.length;
  // Hours since last promotion (for belt progress)
  const trainingHoursSinceReset = trainingResetDate
    ? myTd.filter(td => td.date >= trainingResetDate).reduce((s, td) => s + (td.durationHours || 1.5), 0)
    : trainingHours;
  let eventPoints = 0, eventHours = 0;
  (events || []).forEach(ev => {
    const p = ev.participants?.[userId];
    if (!p?.attended) return;
    const h = parseFloat(p.hoursAttended || ev.hours || 0);
    eventPoints += h;
    eventHours += h;
    eventPoints += getParticipantPtBonus(p, ev.isCompetition);
  });
  return { trainingHours, trainingHoursSinceReset, trainingPoints, eventPoints, eventHours, totalPoints: trainingPoints + eventPoints };
}

// ─── Rank Exam Processor ─────────────────────────────────────────────────────
// opts.passed === false records a NOT-passing result (rank unchanged, extra hours added,
// code = current rank level, e.g. S8/E8). opts.eventId makes the write idempotent: if the
// student's rankHistory already holds an entry for that event, nothing is written again.
async function processRankExam(db, student, examBeltIndex, result, examDate, setStudents, showToast, opts = {}) {
  const studentRef = doc(db, "users", student.id);
  // Atomic: re-reads the student doc at commit time so a double-submit or a
  // concurrent write from elsewhere can never clobber rankHistory or the
  // extraHoursRequired counter. arrayUnion/increment are atomic server-side ops.
  const { skipped, promoted, newBeltIndex, levelsAdvanced, mergedStudent } = await runTransaction(db, async (tx) => {
    const snap = await tx.get(studentRef);
    const current = snap.exists() ? { id: student.id, ...snap.data() } : student;
    if (opts.eventId && (current.rankHistory || []).some(r => r.eventId === opts.eventId)) {
      return { skipped: true, mergedStudent: current };            // already recorded for this event
    }
    const calc = calcPromotion(current.beltIndex||0, examBeltIndex, result);
    const award = !isKyuRank(examBeltIndex) && opts.passed === false ? danAward(current.beltIndex||0, examBeltIndex, opts.awarded) : null;   // 2nd Kyu not passing Shodan but earning 1st Kyu
    const gradeUp = opts.passed !== false && !calc.promoted && examBeltIndex === (current.beltIndex||0) && result === "E";
    const promoted = award != null ? true : opts.passed === false ? false : calc.promoted;
    const newBeltIndex = award != null ? award : promoted ? calc.newBeltIndex : (current.beltIndex||0);
    const levelsAdvanced = award != null ? award - (current.beltIndex||0) : promoted ? calc.levelsAdvanced : 0;
    const code = !isKyuRank(examBeltIndex)
      ? (promoted ? getRankCode(newBeltIndex, "S") : currentExamCode(current, current.beltIndex||0, examDate))   // Dan exam: Shodan / Nidan, S1 from below 1st Kyu, or unchanged
      : opts.passed === false ? getRankCode(current.beltIndex||0, result) : getRankCode(examBeltIndex, result);
    const examEntry = {
      date: examDate,
      code,
      result,
      beltTested: examBeltIndex,
      beltTestedName: BELT_LEVELS[examBeltIndex]?.name || "",
      promoted,
      levelsAdvanced,
      ...(opts.eventId ? { eventId: opts.eventId } : {}),
    };

    const updates = { rankHistory: arrayUnion(examEntry) };
    let mergedStudent;

    if (promoted) {
      updates.beltIndex = newBeltIndex;
      updates.beltAchievedDate = examDate;
      updates.trainingResetDate = examDate; // training hours count from here
      mergedStudent = { ...current, beltIndex: newBeltIndex, beltAchievedDate: examDate, trainingResetDate: examDate, rankHistory: [...(current.rankHistory||[]), examEntry] };
    } else if (gradeUp) {
      mergedStudent = { ...current, rankHistory: [...(current.rankHistory||[]), examEntry] };   // S → E at the same rank: no belt change, no extra hours
    } else {
      const extraHours = BELT_LEVELS[examTarget(current.beltIndex||0, examBeltIndex)]?.hoursRequired || 0;
      updates.extraHoursRequired = increment(extraHours);
      mergedStudent = { ...current, extraHoursRequired: (current.extraHoursRequired||0) + extraHours, rankHistory: [...(current.rankHistory||[]), examEntry] };
    }

    tx.update(studentRef, updates);
    return { promoted, newBeltIndex, levelsAdvanced, mergedStudent };
  });

  if (skipped) return mergedStudent;                                // nothing was written
  if (promoted) await logAudit(db, { type: "member", id: student.id, name: student.name }, [{ label: "Rank", from: BELT_LEVELS[student.beltIndex||0]?.name, to: BELT_LEVELS[newBeltIndex]?.name, note: "rank exam" }]);
  if (showToast) {
    showToast(promoted
      ? `🎉 ${student.name} promoted to ${BELT_LEVELS[newBeltIndex]?.name}!`
      : `📋 ${student.name} — exam recorded, not promoted.`);
  }
  if (setStudents) setStudents(prev=>prev.map(s=>s.id===student.id?mergedStudent:s));
  return mergedStudent;
}

// ─── Date Range Helpers ───────────────────────────────────────────────────────
function getYearlyRange(dojoSettings) {
  if (!dojoSettings?.yearlyStart) return null;
  const start = dojoSettings.yearlyStart; // e.g. "2024-09-01"
  const startDate = new Date(start);
  const endDate = new Date(startDate);
  endDate.setFullYear(endDate.getFullYear() + 1);
  endDate.setDate(endDate.getDate() - 1);
  return { name: dojoSettings.yearlyName || "Current Year", start, end: endDate.toISOString().split("T")[0] };
}

function filterByRange(trainingDays, events, start, end) {
  const filteredTd = start && end
    ? trainingDays.filter(td => td.date >= start && td.date <= end)
    : trainingDays;
  const filteredEv = start && end
    ? events.filter(ev => ev.date >= start && ev.date <= end)
    : events;
  return { filteredTd, filteredEv };
}

function calcStatsForRange(userId, trainingDays, events, start, end, trainingResetDate) {
  const { filteredTd, filteredEv } = filterByRange(trainingDays, events, start, end);
  return calcStats(userId, filteredTd, filteredEv, trainingResetDate);
}

function getBeltProgress(beltIndex, joinDate, beltAchievedDate, stats, student) {
  const next = BELT_LEVELS[beltIndex + 1];
  if (!next) return { next: null, progress: 100 };

  // Hours trained since last promotion (from trainingResetDate)
  const hoursSincePromotion = stats.trainingHoursSinceReset !== undefined
    ? stats.trainingHoursSinceReset
    : stats.trainingHours;

  if (next.yearsRequired) {
    const from = new Date(beltAchievedDate || joinDate);
    const years = (Date.now() - from) / (1000*60*60*24*365.25);
    return { next, isYearBased: true, years, yearsRequired: next.yearsRequired, progress: Math.min(100, (years/next.yearsRequired)*100) };
  }

  const baseHours = next.hoursRequired;
  const extraHours = student?.extraHoursRequired || 0;
  const totalRequired = baseHours + extraHours;
  return {
    next,
    isYearBased: false,
    hoursNeeded: totalRequired,
    baseHours,
    extraHours,
    progress: Math.min(100, (hoursSincePromotion/totalRequired)*100)
  };
}

// ─── UI Primitives ────────────────────────────────────────────────────────────
function BeltBadge({ beltIndex, size="sm" }) {
  const b = BELT_LEVELS[Math.min(beltIndex||0, BELT_LEVELS.length-1)];
  const sz = size==="lg" ? {padding:"6px 16px",fontSize:14,borderRadius:20} : {padding:"2px 10px",fontSize:11,borderRadius:12};
  return <span style={{background:b.color,color:b.textColor,fontWeight:700,letterSpacing:"0.04em",border:b.color==="#e8e8e8"?"1px solid #ccc":"none",...sz}}>{b.name}</span>;
}

function ProgressBar({ percent }) {
  return (
    <div style={{background:"rgba(255,255,255,0.1)",borderRadius:8,height:12,overflow:"hidden"}}>
      <div style={{width:`${Math.max(0,Math.min(100,percent))}%`,background:"linear-gradient(90deg,#C8A04A,#fff8dc)",height:"100%",borderRadius:8,transition:"width 0.6s"}} />
    </div>
  );
}

function Card({ children, style, onClick }) {
  return <div onClick={onClick} style={{background:"rgba(255,255,255,0.05)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:16,padding:20,cursor:onClick?"pointer":"default",...style}}>{children}</div>;
}

function FInput({ label, ...p }) {
  return (
    <div style={{marginBottom:14}}>
      {label && <label style={{display:"block",fontSize:12,color:"#C8A04A",marginBottom:4,fontWeight:600,letterSpacing:"0.08em",textTransform:"uppercase"}}>{label}</label>}
      <input {...p} style={{width:"100%",background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.15)",borderRadius:8,padding:"10px 14px",color:"#fff",fontSize:14,fontFamily:"inherit",outline:"none",boxSizing:"border-box",...p.style}} />
    </div>
  );
}

function FSelect({ label, children, ...p }) {
  return (
    <div style={{marginBottom:14}}>
      {label && <label style={{display:"block",fontSize:12,color:"#C8A04A",marginBottom:4,fontWeight:600,letterSpacing:"0.08em",textTransform:"uppercase"}}>{label}</label>}
      <select {...p} style={{width:"100%",background:"#1a1a2e",border:"1px solid rgba(255,255,255,0.15)",borderRadius:8,padding:"10px 14px",color:"#fff",fontSize:14,fontFamily:"inherit",outline:"none",boxSizing:"border-box",...p.style}}>{children}</select>
    </div>
  );
}

function Btn({ children, variant="primary", onClick, style, disabled }) {
  const v = {
    primary:{background:"linear-gradient(135deg,#C8A04A,#E8C86A)",color:"#0a0a1a"},
    danger:{background:"rgba(220,38,38,0.8)",color:"#fff"},
    ghost:{background:"rgba(255,255,255,0.08)",color:"#fff",border:"1px solid rgba(255,255,255,0.15)"},
    green:{background:"rgba(34,197,94,0.8)",color:"#fff"},
  };
  return <button onClick={onClick} disabled={disabled} style={{border:"none",borderRadius:10,padding:"10px 20px",fontFamily:"inherit",fontWeight:700,cursor:disabled?"not-allowed":"pointer",fontSize:14,opacity:disabled?0.5:1,...v[variant],...style}}>{children}</button>;
}

function Modal({ title, onClose, required, children }) {
  return (
    <div style={{position:"fixed",inset:0,background:required?"#0a0a1a":"rgba(0,0,0,0.75)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,padding:16}}>
      <div style={{background:"#12122a",border:"1px solid rgba(200,160,74,0.3)",borderRadius:20,padding:24,width:"100%",maxWidth:480,maxHeight:"85vh",overflowY:"auto"}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:20}}>
          <h3 style={{margin:0,color:"#C8A04A",fontSize:18}}>{title}</h3>
          {!required && <button onClick={onClose} style={{background:"none",border:"none",color:"#ccc",fontSize:22,cursor:"pointer"}}>✕</button>}
        </div>
        {children}
      </div>
    </div>
  );
}

// A member's name that opens their info view (staff only — openMember is null for students, so it renders as plain text)
function NameLink({ id, openMember, children, style }) {
  if (!openMember || !id) return <>{children}</>;
  const go = e => { e.stopPropagation(); openMember(id); };
  return <span role="link" tabIndex={0} onClick={go} onKeyDown={e=>{ if (e.key==="Enter"||e.key===" ") { e.preventDefault(); go(e); } }}
    style={{cursor:"pointer",textDecoration:"underline dotted",textUnderlineOffset:3,...style}}>{children}</span>;
}

function Spinner() {
  return <div style={{display:"flex",justifyContent:"center",padding:40}}><div style={{width:36,height:36,border:"3px solid rgba(200,160,74,0.2)",borderTop:"3px solid #C8A04A",borderRadius:"50%",animation:"spin 0.8s linear infinite"}} /><style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style></div>;
}

function InfoBox({ children, type="info" }) {
  const colors = { info:{bg:"rgba(59,130,246,0.15)",border:"rgba(59,130,246,0.4)",text:"#93c5fd"}, warn:{bg:"rgba(234,179,8,0.15)",border:"rgba(234,179,8,0.4)",text:"#fde047"}, error:{bg:"rgba(220,38,38,0.15)",border:"rgba(220,38,38,0.4)",text:"#fca5a5"}, success:{bg:"rgba(34,197,94,0.15)",border:"rgba(34,197,94,0.4)",text:"#86efac"} };
  const c = colors[type];
  return <div style={{background:c.bg,border:`1px solid ${c.border}`,borderRadius:10,padding:"10px 14px",marginBottom:14,fontSize:13,color:c.text}}>{children}</div>;
}

// ─── Fee Payment Field ────────────────────────────────────────────────────────
// value = { paid: bool, method: string }
// waived / onWaive — optional, only passed by staff (instructor/manager).
// When waived=true the Paid/Unpaid buttons and method grid are hidden.
function FeeField({ label, value, onChange, waived, onWaive }) {
  const paid   = value?.paid   || false;
  const method = value?.method || "";
  const METHODS = ["Cash","Venmo","CashApp","Other"];
  return (
    <div style={{marginBottom:14}}>
      <label style={{display:"block",fontSize:12,color:"#C8A04A",marginBottom:6,fontWeight:600,letterSpacing:"0.08em",textTransform:"uppercase"}}>{label}</label>
      <div style={{display:"flex",gap:6,marginBottom:paid&&!waived?8:0}}>
        {onWaive && (
          <button type="button" onClick={()=>onWaive(!waived)} style={{flex:1,background:waived?"rgba(167,139,250,0.2)":"rgba(255,255,255,0.05)",border:waived?"1px solid rgba(167,139,250,0.6)":"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:waived?"#a78bfa":"#bbb",padding:"8px",cursor:"pointer",fontSize:12,fontWeight:700,fontFamily:"inherit"}}>🎟 Waive</button>
        )}
        {waived
          ? <div style={{flex:2,background:"rgba(167,139,250,0.15)",border:"1px solid rgba(167,139,250,0.4)",borderRadius:8,padding:"8px",textAlign:"center",fontSize:12,fontWeight:700,color:"#a78bfa"}}>🎟 Fee Waived</div>
          : [true,false].map(v=>(
              <button key={String(v)} type="button" onClick={()=>onChange({paid:v,method:v?method:""})} style={{flex:1,background:paid===v?"rgba(200,160,74,0.2)":"rgba(255,255,255,0.05)",border:paid===v?"1px solid rgba(200,160,74,0.6)":"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:paid===v?"#C8A04A":"#bbb",padding:"8px",cursor:"pointer",fontSize:12,fontWeight:700,fontFamily:"inherit"}}>
                {v?"✅ Paid":"❌ Unpaid"}
              </button>
            ))
        }
      </div>
      {paid && !waived && (
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:6}}>
          {METHODS.map(m=>(
            <button key={m} type="button" onClick={()=>onChange({paid:true,method:m.toLowerCase()})} style={{background:method===m.toLowerCase()?"rgba(200,160,74,0.2)":"rgba(255,255,255,0.04)",border:method===m.toLowerCase()?"1px solid rgba(200,160,74,0.6)":"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:method===m.toLowerCase()?"#C8A04A":"#ccc",padding:"6px 8px",cursor:"pointer",fontSize:12,fontWeight:600,fontFamily:"inherit"}}>{m}</button>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Fee Status Display (read-only) ──────────────────────────────────────────
// Simplified one-row display: "Student — Academic Year · $45  ✅ Paid  [Cash]"
function FeeStatusDisplay({ label, amount, fee, waived, border }) {
  const cap = s => s ? s.charAt(0).toUpperCase()+s.slice(1) : "";
  return (
    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"8px 0",borderBottom:border?"1px solid rgba(255,255,255,0.06)":"none"}}>
      <div>
        <span style={{fontSize:13,fontWeight:600,color:"#fff"}}>{label}</span>
        {amount && <span style={{fontSize:13,color:"#4ade80",fontWeight:700}}> · ${amount}</span>}
      </div>
      <div style={{display:"flex",alignItems:"center",gap:6}}>
        {waived
          ? <span style={{fontSize:12,fontWeight:700,color:"#a78bfa"}}>🎟 Waived</span>
          : <>
              <span style={{fontSize:12,fontWeight:700,color:fee?.paid?"#4ade80":"#f87171"}}>{fee?.paid?"✅ Paid":"❌ Unpaid"}</span>
              {fee?.paid && fee?.method && <span style={{fontSize:11,background:"rgba(200,160,74,0.15)",color:"#C8A04A",padding:"1px 7px",borderRadius:6}}>{cap(fee.method)}</span>}
            </>
        }
      </div>
    </div>
  );
}

// ─── CSV Parser ───────────────────────────────────────────────────────────────
// Quote-aware: values like "Deutsch, Daniel" or "(3rd,2nd,1st Kyu)" stay in ONE column.
// Also handles escaped quotes (""), CRLF/LF line endings and a leading BOM.
// Returns an array of objects keyed by lower-cased, space-stripped header names.
function parseCSV(text) {
  const src = String(text || "").replace(/^\uFEFF/, "");
  const table = [];
  let row = [], cur = "", inQ = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQ) {
      if (ch === '"') { if (src[i + 1] === '"') { cur += '"'; i++; } else inQ = false; }
      else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ",") { row.push(cur); cur = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cur); cur = ""; table.push(row); row = [];
    } else cur += ch;
  }
  row.push(cur); table.push(row);
  const rows = table.filter(r => r.some(v => v.trim()));          // drop blank lines
  if (rows.length < 2) return [];
  const headers = rows[0].map(h => h.trim().toLowerCase().replace(/\s+/g, ""));
  return rows.slice(1).map(vals => {
    const obj = {};
    headers.forEach((h, i) => { obj[h] = (vals[i] || "").trim(); });
    return obj;
  });
}

// ─── Tournament Results Import ────────────────────────────────────────────────
// CSV columns: division, place, name, dojo — only "name" is required.
// name is "Last, First"; plain "First Last" is accepted too. Blank columns are ignored.
const normName = s => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();

// "Deutsch, Daniel" → "Daniel Deutsch"; a name without a comma is returned unchanged
function flipLastFirst(raw) {
  const s = String(raw || "").replace(/\s+/g, " ").trim();
  const i = s.indexOf(",");
  if (i === -1) return s;
  const last = s.slice(0, i).trim(), first = s.slice(i + 1).trim();
  return first ? `${first} ${last}` : last;
}

// Find exactly ONE member for a CSV name. Order: exact full name, then
// first word of first name + last word of last name. Returns
// { member } | { ambiguous: true } | null — never guesses between several people.
function findMemberByCsvName(raw, members) {
  const full = normName(flipLastFirst(raw));
  if (!full) return null;
  const exact = members.filter(m => normName(m.name) === full);
  if (exact.length === 1) return { member: exact[0] };
  if (exact.length > 1)  return { ambiguous: true };
  const p = full.split(" ");
  const loose = members.filter(m => {
    const q = normName(m.name).split(" ");
    return q.length > 1 && p.length > 1 && q[0] === p[0] && q[q.length - 1] === p[p.length - 1];
  });
  if (loose.length === 1) return { member: loose[0] };
  if (loose.length > 1)  return { ambiguous: true };
  return null;
}

// Turn CSV rows into event participants. A student on several rows gets several
// placements. Safe to re-run on the same file: identical (place, division) pairs are
// not added twice. Only places 1–4 carry points; any other place value is ignored.
function importTournamentRows(rows, members, existing, defaultHours) {
  const participants = { ...existing };
  const touched = new Set(), isNew = new Set();
  const notFound = [], ambiguous = [];
  let placementsAdded = 0, ignoredPlaces = 0;

  rows.forEach(row => {
    const rawName = (row.name || row.student || "").trim();
    if (!rawName) return;                                    // name is the only required column
    const hit = findMemberByCsvName(rawName, members);
    const dojo = (row.dojo || "").trim();
    if (!hit)           { notFound.push(dojo ? `${rawName} (${dojo})` : rawName); return; }
    if (hit.ambiguous)  { ambiguous.push(rawName); return; }

    const uid  = hit.member.id;
    const base = participants[uid] || { attended: true, hoursAttended: defaultHours };
    if (!participants[uid]) isNew.add(uid);
    const placements = [...getParticipantPlacements(base)];

    const place    = parseInt(row.place || row.placement, 10);   // "1" and "1.0" both work
    const category = (row.division || row.category || "").trim() || null;
    if (!isNaN(place)) {
      if (place >= 1 && place <= 4) {
        if (!placements.some(p => p.placement === place && (p.category || null) === category)) {
          placements.push({ placement: place, category });
          placementsAdded++;
        }
      } else ignoredPlaces++;
    }
    participants[uid] = {
      ...base, attended: true, placements,
      placement: placements[0]?.placement || null,           // flat copy for older readers
      category:  placements[0]?.category  || null,
    };
    touched.add(uid);
  });

  return {
    participants, notFound, ambiguous, placementsAdded, ignoredPlaces,
    newCount: isNew.size, updatedCount: touched.size - isNew.size,
  };
}

// ─── Main App ─────────────────────────────────────────────────────────────────
function KarateAppInner() {
  const [authUser, setAuthUser] = useState(null);
  const [profile, setProfile] = useState(null);
  useEffect(() => { setAuditActor(profile); }, [profile]);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState("dashboard");
  const [toast, setToast] = useState(null);
  const [trainingDays, setTrainingDays] = useState([]);
  const [events, setEvents] = useState([]);
  const [students, setStudents] = useState([]);
  const [dojoSettings, setDojoSettings] = useState(null);
  useEffect(() => { try { window.scrollTo(0, 0); document.documentElement.scrollTop = 0; document.body.scrollTop = 0; } catch { /* no DOM */ } }, [view]);   // every tab opens at the top
  const [focusId, setFocusId] = useState(null);   // member to open in the Students / Members tab
  const [dataLoaded, setDataLoaded] = useState(false);
  const [hasFinance, setHasFinance] = useState(false);   // Finance role: an instructor granted this member a financeAccess record
  useEffect(() => { let on = true; setHasFinance(false); if (profile?.id) getDoc(doc(db, "financeAccess", profile.id)).then(s => { if (on) setHasFinance(s.exists()); }).catch(() => {}); return () => { on = false; }; }, [profile?.id]);

  const showToast = (msg, type="success") => { setToast({msg,type}); setTimeout(()=>setToast(null),3500); };

  const loadData = useCallback(async () => {
    try {
      const [tdSnap, evSnap, usSnap, settSnap] = await Promise.all([
        getDocs(collection(db,"trainingDays")),
        getDocs(collection(db,"events")),
        getDocs(collection(db,"users")),
        getDoc(doc(db,"settings","dojo")),
      ]);
      setTrainingDays(tdSnap.docs.map(d=>({id:d.id,...d.data()})).sort((a,b)=>b.date?.localeCompare(a.date)));
      setEvents(evSnap.docs.map(d=>({id:d.id,...d.data()})).sort((a,b)=>b.date?.localeCompare(a.date)));
      // Keep all non-system users so instructors/managers appear in dropdowns
      const users = usSnap.docs.map(d=>({id:d.id,...d.data()})).filter(u=>u.role==="student"||u.role==="instructor"||u.role==="manager");
      setStudents(await mergePrivate(db, users, auth.currentUser?.uid));
      if (settSnap.exists()) setDojoSettings(settSnap.data());
      else setDojoSettings({});
      setDataLoaded(true);
    } catch(e) { showToast("Error loading data: "+e.message,"error"); }
  }, []);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async user => {
      if (user) {
        setAuthUser(user);
        const me = await fetchProfile(db, user.uid);
        if (me) { setProfile(me); await loadData(); }
        else { await signOut(auth); }
      } else { setAuthUser(null); setProfile(null); setDataLoaded(false); }
      setLoading(false);
    });
    return unsub;
  }, [loadData]);

  if (loading) return <div style={{minHeight:"100vh",background:"#0a0a1a",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center"}}><div style={{fontSize:60,marginBottom:20}}>⛩️</div><Spinner /></div>;
  if (!authUser || !profile) return <LoginScreen auth={auth} onLogin={async uid=>{ const me=await fetchProfile(db,uid); if(me){setProfile(me);await loadData();} }} showToast={showToast} toast={toast} />;

  const isInstructor = profile.role === "instructor";
  const isManager    = profile.role === "manager";
  const isStaff      = isInstructor || isManager; // staff can see member list
  const openMember   = isStaff ? (id => { setFocusId(id); setView(isInstructor ? "students" : "members"); }) : null;

  const navItems = isInstructor
    ? [{id:"dashboard",label:"Dashboard",icon:"⛩️"},{id:"training",label:"Training",icon:"📅"},{id:"events",label:"Events",icon:"🏆"},{id:"students",label:"Students",icon:"👥"},{id:"report",label:"Reports",icon:"📊"},{id:"settings",label:"Settings",icon:"⚙️"}]
    : isManager
      ? [{id:"dashboard",label:"Dashboard",icon:"⛩️"},{id:"training",label:"Training",icon:"📅"},{id:"events",label:"Events",icon:"🏆"},{id:"members",label:"Members",icon:"👥"},{id:"myrecord",label:"My Record",icon:"📋"},{id:"settings",label:"Settings",icon:"⚙️"}]
      : [{id:"dashboard",label:"Dashboard",icon:"⛩️"},{id:"training",label:"Training",icon:"📅"},{id:"events",label:"Events",icon:"🏆"},{id:"myrecord",label:"My Record",icon:"📋"},{id:"settings",label:"Settings",icon:"⚙️"}];

  const needsContact = dataLoaded && (!String(profile.phone||"").trim() || !String(profile.dob||"").trim());
  const shared = { goCheckIn: ()=>setView("training"), openMember, focusId, clearFocus: ()=>setFocusId(null), profile, trainingDays, setTrainingDays, events, setEvents, students, setStudents, showToast, db, auth, secondaryAuth, isInstructor, isManager, isStaff, loadData, dojoSettings, setDojoSettings };

  return (
    <div style={{minHeight:"100vh",background:"linear-gradient(160deg,#0a0a1a 0%,#12122a 50%,#0d0d20 100%)",color:"#fff",fontFamily:"'Segoe UI',system-ui,sans-serif",display:"flex",flexDirection:"column",maxWidth:480,margin:"0 auto"}}>
      {!needsContact && dataLoaded && profile && <DanReminder key={profile.id} profile={profile} db={db} showToast={showToast} />}
      {needsContact && <ContactPrompt profile={profile} db={db} setProfile={setProfile} setStudents={setStudents} showToast={showToast} onLogout={()=>{ signOut(auth); setView("dashboard"); }} />}
      <div style={{background:"rgba(0,0,0,0.4)",borderBottom:"1px solid rgba(200,160,74,0.3)",padding:"14px 20px",display:"flex",justifyContent:"space-between",alignItems:"center",position:"sticky",top:0,zIndex:100,backdropFilter:"blur(10px)"}}>
        <div>
          <div style={{fontSize:10,color:"#C8A04A",letterSpacing:"0.15em",textTransform:"uppercase"}}>{DOJO_NAME}</div>
          <div style={{fontSize:17,fontWeight:800}}>⛩️ {profile.name}</div>
          <div style={{fontSize:11,color:"#ccc",letterSpacing:"0.08em",fontWeight:500}}>v{APP_VERSION}</div>
        </div>
        <div style={{display:"flex",alignItems:"center",gap:8}}>
          <BeltBadge beltIndex={profile.beltIndex||0} />
          <button onClick={()=>{ signOut(auth); setView("dashboard"); }} style={{background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:"#ddd",padding:"5px 10px",cursor:"pointer",fontSize:11}}>Logout</button>
        </div>
      </div>

      <div style={{flex:1,padding:"16px 16px 100px",overflowY:"auto"}}>
        {!dataLoaded ? <Spinner /> : (
          <TabErrorBoundary tab={view} onReset={()=>setView("dashboard")}>
            {view==="dashboard" && <DashboardView {...shared} />}
            {view==="training" && <><CheckInView {...shared} /><TrainingDaysView {...shared} /></>}
            {view==="events"   && <EventsView {...shared} />}
            {view==="students" && isInstructor && <StudentsView {...shared} />}
            {view==="members"  && isManager    && <MembersView {...shared} />}
            {view==="report"   && isInstructor && <ReportView {...shared} dojoSettings={dojoSettings} setStudents={setStudents} />}
            {view==="finance"  && hasFinance   && <FinanceView {...shared} />}
            {view==="myrecord" && <MyRecordView {...shared} />}
            {view==="settings" && <SettingsView {...shared} authUser={authUser} setProfile={setProfile} students={students} setStudents={setStudents} trainingDays={trainingDays} events={events} />}
          </TabErrorBoundary>
        )}
      </div>

      <div style={{position:"fixed",bottom:0,left:"50%",transform:"translateX(-50%)",width:"100%",maxWidth:480,background:"rgba(10,10,26,0.95)",borderTop:"1px solid rgba(200,160,74,0.2)",display:"flex",justifyContent:"space-around",padding:"8px 0 14px",backdropFilter:"blur(10px)",zIndex:100}}>
        {(hasFinance ? [...navItems.slice(0,-1),{id:"finance",label:"Finance",icon:"💵"},navItems[navItems.length-1]] : navItems).map(n=>(
          <button key={n.id} onClick={async()=>{ setView(n.id); if(n.id==="dashboard"||n.id==="training"){ try{ const snap=await getDocs(collection(db,"trainingDays")); setTrainingDays(snap.docs.map(d=>({id:d.id,...d.data()})).sort((a,b)=>b.date?.localeCompare(a.date))); }catch(e){} } }} style={{background:"none",border:"none",color:view===n.id?"#C8A04A":"#555",display:"flex",flexDirection:"column",alignItems:"center",gap:2,cursor:"pointer",padding:"4px 6px"}}>
            <span style={{fontSize:18}}>{n.icon}</span>
            <span style={{fontSize:9,fontWeight:view===n.id?700:400}}>{n.label}</span>
          </button>
        ))}
      </div>

      {toast && <div style={{position:"fixed",top:76,left:"50%",transform:"translateX(-50%)",background:toast.type==="success"?"#166534":"#7f1d1d",color:"#fff",padding:"10px 20px",borderRadius:12,fontSize:14,fontWeight:600,zIndex:200,whiteSpace:"nowrap",boxShadow:"0 4px 20px rgba(0,0,0,0.4)"}}>{toast.msg}</div>}
    </div>
  );
}

// Top-level export wraps with AppErrorBoundary so any uncaught crash
// shows a readable screen instead of a blank white page.
export default function KarateApp() {
  // Black page behind the app (the app column is centred and max 480px wide) on every screen size
  useEffect(() => {
    try {
      for (const el of [document.documentElement, document.body]) { el.style.background = "#000"; el.style.margin = "0"; }
      let m = document.querySelector('meta[name="theme-color"]');
      if (!m) { m = document.createElement("meta"); m.name = "theme-color"; document.head.appendChild(m); }
      m.content = "#000000";
    } catch { /* non-browser environment */ }
  }, []);
  return (
    <AppErrorBoundary>
      <KarateAppInner />
    </AppErrorBoundary>
  );
}

// ─── Login ────────────────────────────────────────────────────────────────────
function LoginScreen({ auth, onLogin, showToast, toast }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [forgotMode, setForgotMode] = useState(false);
  const [resetEmail, setResetEmail] = useState("");

  const handleLogin = async () => {
    setError(""); setBusy(true);
    try {
      const c = await signInWithEmailAndPassword(auth, email.trim(), password);
      await onLogin(c.user.uid);
    } catch(e) { setError(e.code==="auth/invalid-credential"?"Invalid email or password.":e.message); }
    setBusy(false);
  };

  const handleReset = async () => {
    if (!resetEmail.trim()) { setError("Enter your email address."); return; }
    setBusy(true);
    try {
      await sendPasswordResetEmail(auth, resetEmail.trim());
      setForgotMode(false);
      showToast("Password reset email sent! Check your inbox.");
    } catch(e) { setError("Could not send reset email. Check the address."); }
    setBusy(false);
  };

  return (
    <div style={{minHeight:"100vh",background:"linear-gradient(160deg,#0a0a1a,#12122a)",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",padding:24,fontFamily:"'Segoe UI',system-ui,sans-serif"}}>
      <div style={{textAlign:"center",marginBottom:28}}>
        <div style={{fontSize:64,marginBottom:10}}>⛩️</div>
        <h1 style={{margin:0,fontSize:24,fontWeight:900,color:"#C8A04A"}}>Dojo Tracker</h1>
        <p style={{color:"#bbb",margin:"4px 0 0",fontSize:11,letterSpacing:"0.1em",textTransform:"uppercase"}}>{DOJO_NAME}</p>
      </div>
      <div style={{width:"100%",maxWidth:360,background:"rgba(255,255,255,0.04)",border:"1px solid rgba(200,160,74,0.2)",borderRadius:20,padding:28}}>
        {!forgotMode ? (
          <>
            <div style={{fontWeight:800,fontSize:18,marginBottom:20,color:"#fff"}}>Sign In</div>
            {error && <InfoBox type="error">{error}</InfoBox>}
            <FInput label="Email" type="email" value={email} onChange={e=>setEmail(e.target.value)} placeholder="your@email.com" />
            <FInput label="Password" type="password" value={password} onChange={e=>setPassword(e.target.value)} placeholder="••••••••" />
            <Btn onClick={handleLogin} disabled={busy} style={{width:"100%",marginBottom:12}}>{busy?"Signing in…":"Sign In"}</Btn>
            <button onClick={()=>{setForgotMode(true);setError("");}} style={{background:"none",border:"none",color:"#C8A04A",cursor:"pointer",fontSize:13,width:"100%",textAlign:"center"}}>Forgot password?</button>
          </>
        ) : (
          <>
            <div style={{fontWeight:800,fontSize:18,marginBottom:12,color:"#fff"}}>Reset Password</div>
            <p style={{color:"#ddd",fontSize:13,marginBottom:16}}>Enter your email and we'll send a reset link.</p>
            {error && <InfoBox type="error">{error}</InfoBox>}
            <FInput label="Email" type="email" value={resetEmail} onChange={e=>setResetEmail(e.target.value)} placeholder="your@email.com" />
            <Btn onClick={handleReset} disabled={busy} style={{width:"100%",marginBottom:12}}>{busy?"Sending…":"Send Reset Email"}</Btn>
            <button onClick={()=>{setForgotMode(false);setError("");}} style={{background:"none",border:"none",color:"#ccc",cursor:"pointer",fontSize:13,width:"100%",textAlign:"center"}}>← Back to Sign In</button>
          </>
        )}
      </div>
      {toast && <div style={{marginTop:20,background:"#166534",color:"#fff",padding:"10px 20px",borderRadius:12,fontSize:14}}>{toast.msg}</div>}
    </div>
  );
}

// ─── Period Selector ──────────────────────────────────────────────────────────
function PeriodSelector({ dojoSettings, mode, setMode, selectedSemester, setSelectedSemester }) {
  const semesters = dojoSettings?.semesters || [];
  const yearlyRange = getYearlyRange(dojoSettings);
  return (
    <div style={{marginBottom:14}}>
      <div style={{display:"flex",gap:6,marginBottom:8}}>
        {[["alltime","All Time"],["yearly","Yearly"],["semester","Semester"]].map(([m,l])=>(
          <button key={m} onClick={()=>setMode(m)} style={{flex:1,background:mode===m?"rgba(200,160,74,0.25)":"rgba(255,255,255,0.05)",border:mode===m?"1px solid rgba(200,160,74,0.6)":"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:mode===m?"#C8A04A":"#666",padding:"7px 4px",cursor:"pointer",fontSize:11,fontWeight:700,fontFamily:"inherit"}}>{l}</button>
        ))}
      </div>
      {mode==="semester" && semesters.length>0 && (
        <select value={selectedSemester} onChange={e=>setSelectedSemester(e.target.value)} style={{width:"100%",background:"#1a1a2e",border:"1px solid rgba(255,255,255,0.15)",borderRadius:8,padding:"8px 12px",color:"#fff",fontSize:13,fontFamily:"inherit",outline:"none"}}>
          {semesters.map((s,i)=><option key={i} value={i}>{s.name} ({s.start} → {s.end})</option>)}
        </select>
      )}
      {mode==="semester" && semesters.length===0 && <InfoBox type="warn">No semesters configured yet. Ask your instructor to set them up in Settings.</InfoBox>}
      {mode==="yearly" && !yearlyRange && <InfoBox type="warn">No yearly period configured yet. Ask your instructor to set it up in Settings.</InfoBox>}
      {mode==="yearly" && yearlyRange && (
        <div style={{fontSize:12,color:"#ccc",textAlign:"center"}}>{yearlyRange.name}: {yearlyRange.start} → {yearlyRange.end}</div>
      )}
    </div>
  );
}

function getActiveRange(mode, dojoSettings, selectedSemester) {
  if (mode==="alltime") return { start: null, end: null, label: "All Time" };
  if (mode==="yearly") {
    const r = getYearlyRange(dojoSettings);
    if (!r) return { start: null, end: null, label: "All Time" };
    return { start: r.start, end: r.end, label: r.name };
  }
  if (mode==="semester") {
    const semesters = dojoSettings?.semesters || [];
    const s = semesters[selectedSemester];
    if (!s) return { start: null, end: null, label: "All Time" };
    return { start: s.start, end: s.end, label: s.name };
  }
  return { start: null, end: null, label: "All Time" };
}

// ─── Dashboard link cards (Documents + Club Links) ───────────────────────────────
// Stored in settings/dojo as { documents: [{label,url}], clubLinks: [{label,url}] }. Instructors edit; everyone reads.
const LINK_ICONS = [  // first match on label + host wins; anything else gets 🔗
  [/venmo/i,"💸"], [/cash\s*app|cash\.app/i,"💵"], [/paypal|zelle/i,"💳"],
  [/instagram|insta\b/i,"📷"], [/facebook|fb\.com|fb\b/i,"👥"], [/youtube|youtu\.be/i,"▶️"],
  [/tiktok/i,"🎵"], [/twitter|x\.com|\bx\b/i,"🐦"], [/discord|slack|whatsapp|groupme|signal/i,"💬"],
  [/mail|email/i,"✉️"], [/web\s*site|website|www\.|homepage|\bhome\b|club site/i,"🌐"],
];
function iconForLink(label, url) {
  let host = ""; try { host = new URL(url).hostname; } catch { /* not a URL */ }
  const text = `${label} ${host}`;
  return (LINK_ICONS.find(([re]) => re.test(text)) || [null,"🔗"])[1];
}
function cleanLinkList(list) {   // https only, trimmed labels, max 20
  return (Array.isArray(list) ? list : []).map(x => ({ label: String(x?.label||"").trim().slice(0,60), url: String(x?.url||"").trim() }))
    .filter(x => { if (!x.label) return false; try { return new URL(x.url).protocol === "https:"; } catch { return false; } })
    .slice(0, 20);
}
// Event registration link: https only (blocks javascript:/data: URLs); returns "" when empty/invalid
function cleanRegUrl(u) {
  try { const x = new URL(String(u||"").trim()); return x.protocol === "https:" ? x.href : ""; } catch { return ""; }
}
function LinkListCard({ title, field, kind, items, isInstructor, db, dojoSettings, setDojoSettings, showToast }) {
  const [editing, setEditing] = useState(false);
  const [list, setList] = useState([]);
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [editIdx, setEditIdx] = useState(null);   // entry being changed (null = adding a new one)
  const shown = cleanLinkList(items);
  if (!isInstructor && shown.length === 0) return null;
  const open = () => { setList(shown); setLabel(""); setUrl(""); setEditIdx(null); setEditing(true); };
  const move = (i, d) => { setEditIdx(null); setLabel(""); setUrl(""); setList(l => { const n=[...l], j=i+d; if (j<0||j>=n.length) return l; [n[i],n[j]]=[n[j],n[i]]; return n; }); };
  const add = () => {
    const item = cleanLinkList([{ label, url }])[0];
    if (!item) { showToast("Enter a label and a link that starts with https://", "error"); return; }
    if (editIdx !== null) setList(l => l.map((x, k) => k === editIdx ? item : x));
    else { if (list.length >= 20) { showToast("Up to 20 entries", "error"); return; } setList(l => [...l, item]); }
    setLabel(""); setUrl(""); setEditIdx(null);
  };
  const pick = i => { if (editIdx === i) { setEditIdx(null); setLabel(""); setUrl(""); } else { setEditIdx(i); setLabel(list[i].label); setUrl(list[i].url); } };
  const remove = i => { setList(l => l.filter((_, k) => k !== i)); if (editIdx !== null) { setEditIdx(null); setLabel(""); setUrl(""); } };
  const done = async () => {
    setBusy(true);
    try {
      const clean = cleanLinkList(list);
      await setDoc(doc(db, "settings", "dojo"), { [field]: clean }, { merge: true });
      setDojoSettings(d => ({ ...d, [field]: clean }));
      setEditing(false);
    } catch (e) { showToast("Error: " + e.message, "error"); }
    setBusy(false);
  };
  if (editing) return (
    <Card style={{marginTop:12}}>
      <div style={{fontWeight:700,color:"#C8A04A",marginBottom:8}}>{kind==="doc"?"📄":"🔗"} Edit {title}</div>
      {list.length===0 && <div style={{fontSize:12,color:"#bbb",padding:"6px 0"}}>Nothing here yet.</div>}
      {list.map((x,i)=>(
        <div key={i} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"7px 0",borderBottom:"1px solid rgba(255,255,255,0.06)",fontSize:13,gap:8}}>
          <span role="button" tabIndex={0} aria-label={"Edit "+x.label} onClick={()=>pick(i)} onKeyDown={e=>{ if (e.key==="Enter"||e.key===" ") { e.preventDefault(); pick(i); } }} style={{minWidth:0,flex:1,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",cursor:"pointer",color:editIdx===i?"#C8A04A":"#fff",fontWeight:editIdx===i?800:400}}>{kind==="doc"?"📄":iconForLink(x.label,x.url)} {x.label} <span style={{color:"#bbb",fontSize:11}}>✎</span></span>
          <span style={{display:"flex",gap:6,flexShrink:0}}>
            <button aria-label="Move up" onClick={()=>move(i,-1)} disabled={i===0} style={{background:"rgba(255,255,255,0.08)",border:"none",borderRadius:6,color:"#ddd",padding:"3px 8px",cursor:i===0?"not-allowed":"pointer",opacity:i===0?0.35:1}}>▲</button>
            <button aria-label="Move down" onClick={()=>move(i,1)} disabled={i===list.length-1} style={{background:"rgba(255,255,255,0.08)",border:"none",borderRadius:6,color:"#ddd",padding:"3px 8px",cursor:i===list.length-1?"not-allowed":"pointer",opacity:i===list.length-1?0.35:1}}>▼</button>
            <button aria-label="Delete" onClick={()=>remove(i)} style={{background:"rgba(220,38,38,0.3)",border:"none",borderRadius:6,color:"#fca5a5",padding:"3px 9px",cursor:"pointer"}}>✕</button>
          </span>
        </div>
      ))}
      <div style={{marginTop:12}}>
        <div style={{fontSize:12,color:"#C8A04A",fontWeight:700,marginBottom:6}}>{editIdx!==null?"Changing “"+list[editIdx]?.label+"” — edit below, then Save change":"Tap an entry above to change it, or add a new one"}</div>
        <FInput label={kind==="doc"?"Label":"Label (e.g. Instagram, Venmo, YouTube)"} value={label} maxLength={60} onChange={e=>setLabel(e.target.value)} />
        <FInput label="Link (https://…)" type="url" value={url} onChange={e=>setUrl(e.target.value)} placeholder="https://" />
        <div style={{fontSize:11,color:"#bbb",marginBottom:8}}>Only https links · label up to 60 characters · up to 20 entries{kind!=="doc"?" · the icon is chosen from the label":""}</div>
        <div style={{display:"flex",gap:8}}>
          <Btn onClick={add} style={{flex:2}}>{editIdx!==null?"Save change":"+ Add"}</Btn>
          {editIdx!==null && <Btn variant="ghost" onClick={()=>pick(editIdx)} style={{flex:1}}>Cancel</Btn>}
          <Btn variant="ghost" onClick={done} disabled={busy} style={{flex:1}}>{busy?"Saving…":"Done"}</Btn>
        </div>
      </div>
    </Card>
  );
  const anchor = { color:"#fff", textDecoration:"none" };
  return (
    <Card style={{marginTop:12}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:shown.length?6:0}}>
        <div style={{fontWeight:700,color:"#C8A04A"}}>{kind==="doc"?"📄":"🔗"} {title}</div>
        {isInstructor && <Btn variant="ghost" onClick={open} style={{fontSize:11,padding:"3px 10px"}}>✏️ Edit</Btn>}
      </div>
      {shown.length===0 && <div style={{fontSize:12,color:"#bbb",marginTop:6}}>Nothing added yet — tap Edit.</div>}
      {kind==="doc" ? shown.map((x,i)=>(
        <a key={i} href={x.url} target="_blank" rel="noopener noreferrer" style={{...anchor,display:"flex",alignItems:"center",gap:10,padding:"11px 4px",borderBottom:i<shown.length-1?"1px solid rgba(255,255,255,0.07)":"none",fontSize:14}}>
          <span>📄</span><span style={{flex:1,textDecoration:"underline dotted",textUnderlineOffset:3}}>{x.label}</span><span style={{color:"#bbb",fontSize:11}}>↗</span>
        </a>
      )) : (
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,marginTop:4}}>
          {shown.map((x,i)=>{
            const icon = iconForLink(x.label, x.url);
            return (
              <a key={i} href={x.url} target="_blank" rel="noopener noreferrer" style={{...anchor,gridColumn:icon==="🌐"?"span 2":"auto",background:"rgba(255,255,255,0.07)",border:"1px solid rgba(200,160,74,0.35)",borderRadius:10,padding:"10px 6px",textAlign:"center",fontSize:13,fontWeight:700}}>{icon} {x.label}</a>
            );
          })}
        </div>
      )}
    </Card>
  );
}

// ─── Club calendar (embedded Google Calendar). The link lives in settings/dojo.calendarUrl; instructors can change it. ───
const DEFAULT_CALENDAR_URL = "https://calendar.google.com/calendar/u/0/embed?color=%239fe1e7&src=tka-umn@umn.edu";
// Only Google Calendar embed links are accepted. "/u/0" (account picker) is dropped so everyone sees the same calendar,
// and a compact agenda view is used on phones unless the link says otherwise (add &mode=MONTH to change).
function cleanCalendarUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    if (u.protocol !== "https:" || u.hostname !== "calendar.google.com") return null;
    u.pathname = u.pathname.replace(/^\/calendar\/u\/\d+\//, "/calendar/");
    if (!u.pathname.startsWith("/calendar/embed")) return null;
    if (!u.searchParams.has("src")) return null;
    if (!u.searchParams.has("mode")) u.searchParams.set("mode", "AGENDA");
    return u.toString();
  } catch { return null; }
}
function CalendarCard({ dojoSettings, setDojoSettings, isInstructor, db, showToast }) {
  const saved = dojoSettings?.calendarUrl;
  const url = cleanCalendarUrl(saved) || cleanCalendarUrl(DEFAULT_CALENDAR_URL);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async (value) => {
    const clean = value === "" ? "" : cleanCalendarUrl(value);
    if (clean === null) { showToast("Use a Google Calendar embed link (https://calendar.google.com/calendar/embed?src=…)", "error"); return; }
    setBusy(true);
    try {
      await setDoc(doc(db, "settings", "dojo"), { calendarUrl: clean }, { merge: true });
      setDojoSettings(d => ({ ...d, calendarUrl: clean }));
      setEditing(false); showToast(clean ? "Calendar link updated" : "Calendar reset to the default");
    } catch (e) { showToast("Error: " + e.message, "error"); }
    setBusy(false);
  };
  return (
    <Card style={{marginBottom:14}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8}}>
        <div style={{fontWeight:700,color:"#C8A04A"}}>🗓️ Club Calendar</div>
        {isInstructor && !editing && <Btn variant="ghost" onClick={()=>{ setDraft(saved || DEFAULT_CALENDAR_URL); setEditing(true); }} style={{fontSize:11,padding:"3px 10px"}}>✏️ Edit</Btn>}
      </div>
      {editing ? (
        <div>
          <FInput label="Google Calendar embed link" type="url" value={draft} onChange={e=>setDraft(e.target.value)} placeholder="https://calendar.google.com/calendar/embed?src=…" />
          <div style={{fontSize:11,color:"#bbb",marginBottom:8}}>In Google Calendar: Settings → the calendar → Integrate calendar → “Embed code”, copy the address inside src="…". The calendar must be shared publicly (or with everyone who will view it) to show up here. Add &amp;mode=MONTH for a month grid; the default is a compact agenda.</div>
          <div style={{display:"flex",gap:8}}>
            <Btn onClick={()=>save(draft)} disabled={busy} style={{flex:2}}>{busy?"Saving…":"Save"}</Btn>
            <Btn variant="ghost" onClick={()=>save("")} disabled={busy} style={{flex:1}}>Reset</Btn>
            <Btn variant="ghost" onClick={()=>setEditing(false)} style={{flex:1}}>Cancel</Btn>
          </div>
        </div>
      ) : (<>
        <iframe title="Club calendar" src={url} loading="lazy" sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
          style={{width:"100%",height:190,border:0,borderRadius:10,background:"#fff",filter:"invert(1) hue-rotate(180deg)"}} />   {/* Google offers no dark theme for embeds: inverting the white page gives black with white text, hue-rotate keeps event colours close to the originals */}
        <a href={url} target="_blank" rel="noopener noreferrer" style={{display:"block",marginTop:8,fontSize:12,color:"#C8A04A",textAlign:"right",textDecoration:"none"}}>Open in Google Calendar ↗</a>
      </>)}
    </Card>
  );
}

// ─── Dashboard ────────────────────────────────────────────────────────────────
function DashboardView({ profile, trainingDays, events, students, isInstructor, dojoSettings, openMember, db, showToast, setDojoSettings, goCheckIn }) {
  const stats = calcStats(profile.id, trainingDays, events, profile.trainingResetDate);
  const beltInfo = getBeltProgress(profile.beltIndex||0, profile.joinDate, profile.beltAchievedDate, stats, profile);
  const today = getLocalToday();
  const todaySession = trainingDays.find(td=>td.date===today);
  // Default: semester if configured, yearly if configured, otherwise alltime
  const defaultMode = (dojoSettings?.semesters?.length > 0) ? "semester"
    : dojoSettings?.yearlyStart ? "yearly" : "alltime";
  const [mode, setMode] = useState(defaultMode);
  const [selectedSemester, setSelectedSemester] = useState(0);

  const range = getActiveRange(mode, dojoSettings, selectedSemester);

  const ranked = [...students]
    .filter(s => s.role !== "instructor")   // instructors excluded from leaderboard
    .map(s => {
      const st = calcStatsForRange(s.id, trainingDays, events, range.start, range.end);
      return { ...s, pts: st.totalPoints, trainingPts: st.trainingPoints, eventPts: st.eventPoints };
    })
    .sort((a,b) => b.pts - a.pts)
    .slice(0, 10);

  const myRankedStats = calcStatsForRange(profile.id, trainingDays, events, range.start, range.end);
  const myRank = ranked.findIndex(s=>s.id===profile.id) + 1;

  return (
    <div>
      <h2 style={{margin:"0 0 18px",fontSize:22,fontWeight:800}}>{isInstructor?"Dojo Overview":"My Dashboard"}</h2>

      {/* Belt progress */}
      <Card style={{marginBottom:14,background:"linear-gradient(135deg,rgba(200,160,74,0.15),rgba(200,160,74,0.05))",border:"1px solid rgba(200,160,74,0.3)"}}>
        <div style={{display:"flex",justifyContent:"space-between",marginBottom:12}}>
          <div><div style={{fontSize:11,color:"#C8A04A",letterSpacing:"0.1em",textTransform:"uppercase",marginBottom:4}}>Current Belt</div><BeltBadge beltIndex={profile.beltIndex||0} size="lg" /></div>
          {beltInfo.next && <div style={{textAlign:"right"}}><div style={{fontSize:11,color:"#ccc",marginBottom:4}}>Next Goal</div><BeltBadge beltIndex={(profile.beltIndex||0)+1} size="lg" /></div>}
        </div>
        {beltInfo.next ? (<>
          <ProgressBar percent={beltInfo.progress} />
          <div style={{display:"flex",justifyContent:"space-between",marginTop:6,fontSize:12,color:"#ddd"}}>
            <span>{beltInfo.isYearBased?`${beltInfo.years?.toFixed(1)} yrs since promotion`:`${stats.trainingHours.toFixed(1)} hrs trained`}</span>
            <span>{beltInfo.isYearBased?`Goal: ${beltInfo.yearsRequired} yrs`:`Goal: ${beltInfo.hoursNeeded} hrs`}</span>
          </div>
        </>) : <div style={{color:"#C8A04A",fontWeight:700,marginTop:8}}>🏆 Highest Rank Achieved!</div>}
      </Card>

      {/* My stats for selected range */}
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:10,marginBottom:14}}>
        {[
          ["Sessions", filterByRange(trainingDays,events,range.start,range.end).filteredTd.filter(td=>td.attendees?.includes(profile.id)).length],
          ["Hours", myRankedStats.trainingHours.toFixed(1)],
          ["Points", myRankedStats.totalPoints.toFixed(0)]
        ].map(([l,v])=>(
          <Card key={l} style={{textAlign:"center",padding:14}}><div style={{fontSize:20,fontWeight:900,color:"#C8A04A"}}>{v}</div><div style={{fontSize:10,color:"#ccc",marginTop:2}}>{l}</div></Card>
        ))}
      </div>

      {/* Today — tap to open Check-In */}
      <div role="button" tabIndex={0} aria-label="Open Check-In" onClick={goCheckIn} onKeyDown={e=>{ if (e.key==="Enter"||e.key===" ") { e.preventDefault(); goCheckIn(); } }} style={{cursor:"pointer",marginBottom:14}}>
      <Card style={{marginBottom:0}}>
        <div style={{display:"flex",alignItems:"center",gap:14}}>
          <div style={{flex:1,minWidth:0}}>
            <div style={{fontSize:12,color:"#ccc",marginBottom:6}}>📅 Today — {today}</div>
            {todaySession
              ?<div><span style={{color:"#4ade80",fontWeight:700}}>Session active</span><span style={{fontSize:12,color:"#ddd",marginLeft:8}}>{todaySession.attendees?.length||0} checked in</span></div>
              :<div style={{color:"#bbb",fontSize:13}}>No session recorded yet.</div>}
            <div style={{color:"#C8A04A",fontSize:12,marginTop:4}}>Tap to check in ›</div>
          </div>
          {/* Big green check-in icon (the whole card is the tap target) */}
          <div aria-hidden="true" data-testid="checkin-icon" style={{width:56,height:56,borderRadius:"50%",background:"#16a34a",boxShadow:"0 0 0 4px rgba(74,222,128,0.25)",display:"flex",alignItems:"center",justifyContent:"center",color:"#fff",fontSize:32,fontWeight:800,flexShrink:0}}>✓</div>
        </div>
      </Card>
      </div>

      {/* Club calendar */}
      <CalendarCard dojoSettings={dojoSettings} setDojoSettings={setDojoSettings} isInstructor={isInstructor} db={db} showToast={showToast} />

      {/* Leaderboard */}
      <Card>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12}}>
          <div style={{fontWeight:700,color:"#C8A04A"}}>🏅 Top 10</div>
          <div style={{fontSize:11,color:"#ccc"}}>{range.label}</div>
        </div>

        <PeriodSelector dojoSettings={dojoSettings} mode={mode} setMode={setMode} selectedSemester={selectedSemester} setSelectedSemester={setSelectedSemester} />

        {ranked.length===0 && <div style={{color:"#bbb",fontSize:13,textAlign:"center",padding:"20px 0"}}>No data for this period yet.</div>}
        {ranked.map((s,i) => {
          const isMe = s.id===profile.id;
          const medal = i===0?"🥇":i===1?"🥈":i===2?"🥉":null;
          return (
            <div key={s.id} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"9px 6px",borderBottom:i<ranked.length-1?"1px solid rgba(255,255,255,0.06)":"none",background:isMe?"rgba(200,160,74,0.08)":"none",borderRadius:isMe?8:0,marginBottom:isMe?2:0}}>
              <div style={{display:"flex",alignItems:"center",gap:10}}>
                <span style={{fontSize:medal?18:13,width:26,textAlign:"center",color:["#FFD700","#C0C0C0","#CD7F32","#888","#888","#888","#888","#888","#888","#888"][i],fontWeight:700}}>
                  {medal||`#${i+1}`}
                </span>
                <div>
                  <div style={{fontSize:13,fontWeight:isMe?800:600,color:isMe?"#C8A04A":"#fff"}}><NameLink id={s.id} openMember={openMember}>{s.name}</NameLink>{isMe?" (You)":""}</div>
                  <BeltBadge beltIndex={s.beltIndex||0} />
                </div>
              </div>
              <div style={{textAlign:"right"}}>
                <div style={{color:"#C8A04A",fontWeight:800,fontSize:15}}>{s.pts.toFixed(0)}</div>
                <div style={{fontSize:10,color:"#bbb"}}>{s.trainingPts}t + {s.eventPts.toFixed(0)}e pts</div>
              </div>
            </div>
          );
        })}
        {!isInstructor && myRank===0 && ranked.length>0 && (
          <div style={{marginTop:8,paddingTop:8,borderTop:"1px solid rgba(255,255,255,0.06)",fontSize:12,color:"#ccc",textAlign:"center"}}>
            You are not yet ranked for this period.
          </div>
        )}
      </Card>
      <LinkListCard title="Documents" field="documents" kind="doc" items={dojoSettings?.documents} isInstructor={isInstructor} db={db} dojoSettings={dojoSettings} setDojoSettings={setDojoSettings} showToast={showToast} />
      <LinkListCard title="Club Links" field="clubLinks" kind="link" items={dojoSettings?.clubLinks} isInstructor={isInstructor} db={db} dojoSettings={dojoSettings} setDojoSettings={setDojoSettings} showToast={showToast} />
    </div>
  );
}

// ─── Check-In ─────────────────────────────────────────────────────────────────
function CheckInView({ profile, trainingDays, setTrainingDays, students, showToast, db, isInstructor, dojoSettings, openMember }) {
  const today = getLocalToday();
  const [geoStatus, setGeoStatus] = useState("idle");
  const [selectedId, setSelectedId] = useState(profile.id);
  const [duration, setDuration] = useState("1.5");
  const [busy, setBusy] = useState(false);
  const [checkedGeo, setCheckedGeo] = useState(false);
  const [geoAccuracy, setGeoAccuracy] = useState(null);

  const session = trainingDays.find(td=>td.date===today);
  // students array already includes instructors/managers — no need to add profile separately
  const checkedIn = (session?.attendees||[]).map(id=>students.find(u=>u.id===id)).filter(Boolean);
  const alreadyIn = session?.attendees?.includes(selectedId);

  const verifyLocation = () => {
    if (!dojoSettings?.lat || !dojoSettings?.lng) { setGeoStatus("noGeo"); setCheckedGeo(true); return; }
    if (!navigator.geolocation) { setGeoStatus("unsupported"); setCheckedGeo(true); return; }
    setGeoStatus("checking");
    navigator.geolocation.getCurrentPosition(
      pos => {
        const dist = getDistance(pos.coords.latitude, pos.coords.longitude, dojoSettings.lat, dojoSettings.lng);
        const accuracy = pos.coords.accuracy || 0;
        // Browser geolocation returns a radius of uncertainty (pos.coords.accuracy),
        // not a pinpoint — especially indoors, and especially on devices with no GPS
        // chip (e.g. Wi-Fi-only iPads), that radius can be hundreds of meters. Give
        // the geofence that much benefit of the doubt, capped so a wildly inaccurate
        // reading can't trivially defeat the check.
        const tolerance = Math.min(accuracy, 300);
        setGeoAccuracy(Math.round(accuracy));
        setGeoStatus(dist <= 100 + tolerance ? "ok" : "blocked");
        setCheckedGeo(true);
      },
      err => {
        // Distinguish real causes instead of collapsing everything into "too far away".
        const status = err.code === 1 ? "denied" : err.code === 3 ? "timeout" : "unavailable";
        setGeoStatus(status);
        setCheckedGeo(true);
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 }
    );
  };

  const canCheckIn = isInstructor || geoStatus === "ok" || geoStatus === "noGeo";

  const handleCheckIn = async () => {
    if (!canCheckIn) { showToast("Location verification required","error"); return; }
    if (alreadyIn) { showToast("Already checked in!","error"); return; }
    setBusy(true);
    try {
      const sessionId = `td_${today}`;
      const sessionRef = doc(db,"trainingDays",sessionId);
      // Atomic read-modify-write: runTransaction re-reads server-side at commit
      // time and retries on conflict, so two simultaneous check-ins can never
      // overwrite each other. arrayUnion is itself an atomic add.
      const outcome = await runTransaction(db, async (tx) => {
        const snap = await tx.get(sessionRef);
        if (snap.exists()) {
          const data = snap.data();
          if ((data.attendees||[]).includes(selectedId)) {
            return { skipped: true, doc: { id: sessionId, ...data } };
          }
          tx.update(sessionRef, { attendees: arrayUnion(selectedId) });
          return { skipped: false, doc: { id: sessionId, ...data, attendees: [...(data.attendees||[]), selectedId] } };
        }
        const nd = { date: today, attendees: [selectedId], durationHours: parseFloat(duration)||1.5, createdAt: serverTimestamp() };
        tx.set(sessionRef, nd);
        return { skipped: false, doc: { id: sessionId, ...nd } };
      });

      if (outcome.skipped) {
        showToast("Already checked in!","error");
      } else {
        setTrainingDays(prev => {
          const exists = prev.some(td=>td.id===sessionId);
          return exists ? prev.map(td=>td.id===sessionId?outcome.doc:td) : [outcome.doc,...prev];
        });
        showToast("✅ Checked in successfully!");
      }
    } catch(e) { showToast("Error: "+e.message,"error"); }
    setBusy(false);
  };

  return (
    <div>
      <Card style={{marginBottom:14}}>
        <div style={{fontWeight:700,fontSize:15,marginBottom:4}}>✅ Check-In · Today: {today}</div>
        <div style={{fontSize:12,color:"#ccc",marginBottom:14}}>Check-in is only available for today's session.</div>

        {isInstructor && (
          <>
            <FSelect label="Check in member" value={selectedId} onChange={e=>setSelectedId(e.target.value)}>
              <option value={profile.id}>{profile.name} (You)</option>
              {students.filter(s=>s.id!==profile.id && s.isActive!==false).sort((a,b)=>a.name.localeCompare(b.name)).map(s=>(
                <option key={s.id} value={s.id}>
                  {s.role==="instructor"?"** ":s.role==="manager"?"* ":""}{s.name}
                </option>
              ))}
            </FSelect>
            <FInput label="Session Duration (hours)" type="number" value={duration} onChange={e=>setDuration(e.target.value)} step="0.5" min="0.5" />
          </>
        )}

        {!isInstructor && (
          <>
            {!checkedGeo && (
              <div style={{textAlign:"center",marginBottom:14}}>
                <div style={{fontSize:13,color:"#ddd",marginBottom:12}}>You must verify your location before checking in.</div>
                <Btn onClick={verifyLocation} disabled={geoStatus==="checking"} style={{width:"100%"}}>
                  {geoStatus==="checking"?"📡 Checking location…":"📍 Verify My Location"}
                </Btn>
              </div>
            )}
            {geoStatus==="ok" && <InfoBox type="success">✅ Location verified — you are at the dojo!{geoAccuracy?` (±${geoAccuracy}m accuracy)`:""}</InfoBox>}
            {geoStatus==="blocked" && <InfoBox type="error">❌ You are not within range of the dojo{geoAccuracy?` (±${geoAccuracy}m accuracy)`:""}. Check-in is only allowed on premises.</InfoBox>}
            {geoStatus==="denied" && <InfoBox type="error">❌ Location permission was denied for this site. Check your browser's site settings and allow location access, then try again.</InfoBox>}
            {geoStatus==="timeout" && <InfoBox type="warn">⚠️ Location request timed out — your signal may be weak indoors. Try again, ideally near a window or door.</InfoBox>}
            {geoStatus==="unavailable" && <InfoBox type="warn">⚠️ Could not determine your location right now. Try again in a moment.</InfoBox>}
            {geoStatus==="unsupported" && <InfoBox type="error">❌ This browser doesn't support location services. Try a different browser.</InfoBox>}
            {geoStatus==="noGeo" && <InfoBox type="warn">⚠️ Dojo location not configured yet. Contact your instructor.</InfoBox>}
            {checkedGeo && !["ok","noGeo"].includes(geoStatus) && (
              <Btn variant="ghost" onClick={verifyLocation} disabled={geoStatus==="checking"} style={{width:"100%",marginTop:4}}>
                {geoStatus==="checking"?"📡 Checking location…":"🔄 Try Again"}
              </Btn>
            )}
          </>
        )}

        {alreadyIn && <InfoBox type="success">✅ Already checked in for today!</InfoBox>}

        <Btn onClick={handleCheckIn} disabled={busy||alreadyIn||!canCheckIn} style={{width:"100%"}}>
          {busy?"Checking in…":"Check In"}
        </Btn>
      </Card>

      <Card>
        <div style={{fontWeight:700,marginBottom:10,color:"#C8A04A"}}>Today's Attendance ({checkedIn.length})</div>
        {checkedIn.length===0
          ?<div style={{color:"#bbb",fontSize:13}}>No one checked in yet.</div>
          :checkedIn.map(u=>(
            <div key={u.id} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"7px 0",borderBottom:"1px solid rgba(255,255,255,0.06)"}}>
              <span style={{fontSize:13}}><NameLink id={u.id} openMember={openMember}>{u.name}</NameLink></span>
              <BeltBadge beltIndex={u.beltIndex||0} />
            </div>
          ))}
      </Card>
    </div>
  );
}

// ─── Training Days ────────────────────────────────────────────────────────────
function TrainingDaysView({ trainingDays, setTrainingDays, students, profile, isInstructor, showToast, db, openMember }) {
  const [filterMonth, setFilterMonth] = useState("");
  const [editId, setEditId] = useState(null);
  const [expandedIds, setExpandedIds] = useState({});
  const [addingToId, setAddingToId] = useState(null); // which session is open for adding
  const [addStudentId, setAddStudentId] = useState("");
  const allUsers = students; // already includes instructors and managers
  const filtered = filterMonth ? trainingDays.filter(td=>td.date?.startsWith(filterMonth)) : trainingDays;

  const toggleExpand = id => setExpandedIds(prev => ({ ...prev, [id]: !prev[id] }));

  const removeAttendee = async (tdId, userId) => {
    await updateDoc(doc(db,"trainingDays",tdId),{attendees:arrayRemove(userId)});
    setTrainingDays(prev=>prev.map(t=>t.id===tdId?{...t,attendees:(t.attendees||[]).filter(a=>a!==userId)}:t));
    showToast("Removed attendee");
  };

  const addAttendee = async (tdId) => {
    if (!addStudentId) { showToast("Select a student","error"); return; }
    const td = trainingDays.find(t=>t.id===tdId);
    if (td.attendees?.includes(addStudentId)) { showToast("Already in this session","error"); return; }
    await updateDoc(doc(db,"trainingDays",tdId),{attendees:arrayUnion(addStudentId)});
    setTrainingDays(prev=>prev.map(t=>t.id===tdId?{...t,attendees:[...(t.attendees||[]),addStudentId]}:t));
    setAddStudentId("");
    setAddingToId(null);
    showToast("✅ Student added to session");
  };

  const deleteSession = async id => {
    if (!window.confirm("Delete this session?")) return;
    await deleteDoc(doc(db,"trainingDays",id));
    setTrainingDays(prev=>prev.filter(t=>t.id!==id));
    showToast("Session deleted");
  };

  return (
    <div>
      <h2 style={{margin:"22px 0 14px",fontSize:22,fontWeight:800}}>Training Days</h2>
      <FInput label="Filter by Month" type="month" value={filterMonth} onChange={e=>setFilterMonth(e.target.value)} />

      {filtered.map(td => {
        const attendees = (td.attendees||[]).map(id=>allUsers.find(u=>u.id===id)).filter(Boolean);
        const iAttended = td.attendees?.includes(profile.id);
        const isExpanded = isInstructor ? (editId===td.id || expandedIds[td.id]) : !!expandedIds[td.id];
        const isAddingHere = addingToId===td.id;

        // Students not yet in this session (for add dropdown)
        const notAttending = allUsers.filter(u=>!(td.attendees||[]).includes(u.id));

        return (
          <Card key={td.id} style={{marginBottom:10}}>
            {/* Header */}
            <div onClick={()=>toggleExpand(td.id)} style={{display:"flex",justifyContent:"space-between",alignItems:"center",cursor:"pointer"}}>
              <div>
                <div style={{fontWeight:800,fontSize:15}}>{formatDateWithDay(td.date)}</div>
                <div style={{fontSize:12,color:"#ccc",marginTop:2}}>
                  {attendees.length} attendees · {td.durationHours}h
                  {iAttended && <span style={{color:"#4ade80",marginLeft:8}}>✅ You attended</span>}
                </div>
              </div>
              <div style={{display:"flex",alignItems:"center",gap:8}}>
                {isInstructor && (
                  <div style={{display:"flex",gap:4}} onClick={e=>e.stopPropagation()}>
                    <Btn variant="ghost" style={{padding:"4px 10px",fontSize:11}} onClick={()=>{ setEditId(editId===td.id?null:td.id); setAddingToId(null); }}>Edit</Btn>
                    <Btn variant="danger" style={{padding:"4px 10px",fontSize:11}} onClick={()=>deleteSession(td.id)}>Del</Btn>
                  </div>
                )}
                <span style={{color:"#bbb",fontSize:16,display:"inline-block",transform:isExpanded?"rotate(180deg)":"rotate(0deg)"}}>⌄</span>
              </div>
            </div>

            {/* Collapsible attendee list */}
            {isExpanded && (
              <div style={{marginTop:10,borderTop:"1px solid rgba(255,255,255,0.07)",paddingTop:8}}>
                {attendees.length===0
                  ?<div style={{fontSize:12,color:"#bbb",marginBottom:8}}>No attendees recorded.</div>
                  :attendees.map(u=>(
                    <div key={u.id} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"6px 0",borderBottom:"1px solid rgba(255,255,255,0.05)"}}>
                      <span style={{fontSize:13,color:u.id===profile.id?"#C8A04A":"#fff",fontWeight:u.id===profile.id?700:400}}><NameLink id={u.id} openMember={openMember}>{u.name}</NameLink>{u.id===profile.id?" (You)":""}</span>
                      <div style={{display:"flex",gap:8,alignItems:"center"}}>
                        <BeltBadge beltIndex={u.beltIndex||0} />
                        {isInstructor && editId===td.id && (
                          <button onClick={()=>removeAttendee(td.id,u.id)} style={{background:"rgba(220,38,38,0.3)",border:"none",borderRadius:6,color:"#fca5a5",padding:"2px 8px",cursor:"pointer",fontSize:11}}>✕</button>
                        )}
                      </div>
                    </div>
                  ))
                }

                {/* Add student section — instructor only */}
                {isInstructor && editId===td.id && (
                  <div style={{marginTop:10,paddingTop:10,borderTop:"1px solid rgba(255,255,255,0.07)"}}>
                    {!isAddingHere ? (
                      <Btn variant="green" style={{width:"100%",fontSize:12,padding:"7px"}} onClick={e=>{ e.stopPropagation(); setAddingToId(td.id); setAddStudentId(""); }}>
                        + Add Student to This Session
                      </Btn>
                    ) : (
                      <div onClick={e=>e.stopPropagation()}>
                        <FSelect label="Select Student to Add" value={addStudentId} onChange={e=>setAddStudentId(e.target.value)} style={{marginBottom:8}}>
                          <option value="">-- Choose student --</option>
                          {notAttending.filter(u=>u.isActive!==false).sort((a,b)=>(a.name.split(' ')[0]||'').localeCompare(b.name.split(' ')[0]||'')).map(u=><option key={u.id} value={u.id}>{u.name}</option>)}
                        </FSelect>
                        <div style={{display:"flex",gap:8}}>
                          <Btn onClick={()=>addAttendee(td.id)} disabled={!addStudentId} style={{flex:1,fontSize:12,padding:"7px"}}>Add</Btn>
                          <Btn variant="ghost" onClick={()=>{ setAddingToId(null); setAddStudentId(""); }} style={{flex:1,fontSize:12,padding:"7px"}}>Cancel</Btn>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </Card>
        );
      })}
      {filtered.length===0 && <div style={{color:"#bbb",textAlign:"center",marginTop:40}}>No sessions found.</div>}
    </div>
  );
}

// ─── Events ───────────────────────────────────────────────────────────────────
function EventsView({ events, setEvents, students, setStudents, profile, isInstructor, isManager, showToast, db, dojoSettings, openMember }) {
  const [subview,   setSubview]   = useState("list"); // list | add
  const [editingEv, setEditingEv] = useState(null);
  const [sortBy,    setSortBy]    = useState("first"); // first | last | rank
  const [sortDir,   setSortDir]   = useState("asc");   // asc | desc
  // Per-event expand/collapse. Holds only events the user has tapped; every other event
  // follows the default: the most recent event is open, all others are closed.
  const [toggled,   setToggled]   = useState({});      // { [eventId]: true | false }

  // Sort a uid list by member name
  const sortParticipants = (entries, ev) => {
    const firstName = n => n?.trim().split(" ")[0] || "";
    const lastName  = n => n?.trim().split(" ").slice(-1)[0] || "";
    // Rank exams sort by the RESULT rank (pending = lowest, so nobody's previous rank is revealed); others by current belt
    const rankOf = uid => {
      const st = students.find(x => x.id === uid);
      if (ev?.type !== "rankExam") return st?.beltIndex || 0;
      const o = examOutcome(ev.participants?.[uid], st, ev.date);
      return o.hasResult ? o.resultIdx : -1;
    };
    const dir = sortDir === "asc" ? 1 : -1;
    return [...entries].sort(([ua,, a], [ub,, b]) => {
      if (sortBy === "rank") return dir * (rankOf(ua) - rankOf(ub)) || lastName(a).localeCompare(lastName(b)) || firstName(a).localeCompare(firstName(b));
      const aName = sortBy === "last" ? lastName(a) : firstName(a);
      const bName = sortBy === "last" ? lastName(b) : firstName(b);
      return dir * aName.localeCompare(bName);
    });
  };

  // ── List
  const today = getLocalToday();

  // Newest event BY DATE (list order isn't reliable: a newly added event is placed first
  // even if its date is older). Ties keep the first one found.
  // Grouped by date, not list order: upcoming (today onward) soonest first, then past, most recent first
  const byDate = dir => (a, b) => dir * String(a.date || "").localeCompare(String(b.date || ""));
  const upcoming = events.filter(e => (e.date || "") >= today).sort(byDate(1));
  const past = events.filter(e => (e.date || "") < today).sort(byDate(-1));
  const latestId = (upcoming[0] || past[0])?.id;   // opens by default: the next event, else the most recent one
  const isOpen = id => (id in toggled ? toggled[id] : id === latestId);
  const toggleEvent = id => setToggled(t => ({ ...t, [id]: !(id in t ? t[id] : id === latestId) }));

  // Send event participation email to all active members + instructors
  const sendEventNotification = ev => {
    const recipients = students.filter(s => s.email && (s.isActive !== false || s.role === 'instructor'));
    if (!recipients.length) { showToast('No email addresses found.', 'error'); return; }
    const bcc     = recipients.map(s => s.email).join(',');
    const subject = encodeURIComponent(`Upcoming: ${ev.name} — Traditional Karatedo Academy at UMN`);
    const body    = encodeURIComponent(
`Dear Karateka,

We have an upcoming event and hope you will join us!

📅 ${ev.name}
📆 Date: ${ev.date}
⏱ Duration: ${ev.hours} hour${ev.hours !== 1 ? 's' : ''}${ev.isCompetition ? '\n🏆 This is a COMPETITION — placement points will be awarded!' : ''}

Please mark your calendar and confirm your participation with your instructor.

We look forward to seeing everyone there!

Osu!

Traditional Karatedo Academy at UMN`);
    window.open(`mailto:?bcc=${encodeURIComponent(bcc)}&subject=${subject}&body=${body}`);
  };

  if (subview === "list") return (
    <div>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10}}>
        <h2 style={{margin:0,fontSize:22,fontWeight:800}}>Events</h2>
        {(isInstructor || isManager) && <Btn onClick={()=>setSubview("add")}>+ Add Event</Btn>}
      </div>
      {/* Participant sort controls */}
      <div style={{display:"flex",gap:6,marginBottom:14}}>
        {[["first","First Name"],["last","Last Name"],["rank","Rank"]].map(([k,l])=>(
          <button key={k} onClick={()=>{ if(sortBy===k){setSortDir(d=>d==="asc"?"desc":"asc");}else{setSortBy(k);setSortDir("asc");} }} style={{flex:1,background:sortBy===k?"rgba(200,160,74,0.2)":"rgba(255,255,255,0.05)",border:sortBy===k?"1px solid rgba(200,160,74,0.5)":"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:sortBy===k?"#C8A04A":"#bbb",padding:"6px 4px",cursor:"pointer",fontSize:11,fontWeight:700,fontFamily:"inherit"}}>
            {l}{sortBy===k?(sortDir==="asc"?" ↑":" ↓"):""}
          </button>
        ))}
      </div>
      {[...(upcoming.length ? [{ hdr: "Upcoming", n: upcoming.length }] : []), ...upcoming, ...(past.length ? [{ hdr: "Past", n: past.length }] : []), ...past].map(ev => {
        if (ev.hdr) return <div key={"h-"+ev.hdr} style={{fontSize:12,fontWeight:700,color:"#C8A04A",letterSpacing:"0.08em",textTransform:"uppercase",margin:"14px 2px 8px"}}>{ev.hdr} ({ev.n})</div>;
        const count = Object.values(ev.participants||{}).filter(p=>p.attended).length;
        const myStatus = ev.participants?.[profile.id];
        const myPts = myStatus?.attended ? (parseFloat(myStatus.hoursAttended||ev.hours||0) + getParticipantPtBonus(myStatus, ev.isCompetition)) : 0;
        const isFuture = ev.date >= today;
        const isPast = d => d < today;
        // Nothing to collapse for an instructor on an event with no attendees
        const hasDetail = isInstructor ? count > 0 : true;
        const open = isOpen(ev.id);
        return (
          <Card key={ev.id} style={{marginBottom:12}}>
            <div style={{display:"flex",justifyContent:"space-between",marginBottom:hasDetail && !open ? 0 : 6}}>
              <div
                style={{flex:1,minWidth:0,cursor:hasDetail?"pointer":"default",userSelect:"none"}}
                onClick={hasDetail ? ()=>toggleEvent(ev.id) : undefined}
                role={hasDetail ? "button" : undefined}
                aria-expanded={hasDetail ? open : undefined}
              >
                <div style={{display:"flex",alignItems:"center",gap:6}}>
                  <span style={{fontWeight:800,fontSize:15}}>{ev.name}</span>
                  {hasDetail && <span style={{color:"#ccc",fontSize:14,display:"inline-block",transition:"transform 0.2s",transform:open?"rotate(0deg)":"rotate(-90deg)"}}>⌄</span>}
                </div>
                {ev.type==="rankExam" ? (
                  <div style={{fontSize:12,color:"#ccc"}}>{ev.date} · 🥋 Rank Examination</div>
                ) : (<>
                  <div style={{fontSize:12,color:"#ccc"}}>{ev.date} · {ev.hours}h{ev.isCompetition?" 🏆 Competition":""}</div>
                  <div style={{fontSize:12,color:"#4ade80",marginTop:2}}>{ev.hours} attendance pts{ev.isCompetition?" + placement bonus":""}</div>
                </>)}
                {/* Students/managers: show the result even when the card is collapsed.
                    Hidden when open (the detail panel says the same) and for events not attended. */}
                {!isInstructor && !open && myStatus?.attended && (
                  <div style={{display:"inline-block",marginTop:5,background:"rgba(74,222,128,0.12)",border:"1px solid rgba(74,222,128,0.3)",borderRadius:10,padding:"1px 9px",fontSize:11,fontWeight:700,color:"#4ade80"}}>
                    ✅ Attended{myPts > 0 ? ` · +${myPts.toFixed(0)} pts` : ""}
                  </div>
                )}
              </div>
              <div style={{textAlign:"right"}}>
                <div style={{fontSize:12,color:"#ddd"}}>{ev.type==="rankExam" ? examCountLabel(ev.participants) : `${count} attended`}</div>
                {/* Instructors manage every event; managers only non-exam events (rank exams stay instructor-only) */}
                {(isInstructor || (isManager && ev.type!=="rankExam")) && (
                  <div style={{display:"flex",gap:4,marginTop:6,justifyContent:"flex-end"}}>
                    {isFuture && (
                      <Btn variant="ghost" style={{padding:"2px 8px",fontSize:10}} onClick={()=>sendEventNotification(ev)}>📧 Notify</Btn>
                    )}
                    {isInstructor && ev.type==="rankExam" && count>0 && (
                      <Btn variant="ghost" style={{padding:"2px 8px",fontSize:10}} onClick={()=>downloadRankExamCSV(ev, students, showToast, { by: sortBy, dir: sortDir })}>⬇ CSV</Btn>
                    )}
                    <Btn variant="ghost" style={{padding:"2px 8px",fontSize:10}} onClick={()=>{ setEditingEv(ev); setSubview("add"); }}>Edit</Btn>
                    <Btn variant="danger" style={{padding:"2px 8px",fontSize:10}} onClick={async()=>{ if(!window.confirm("Delete event?"))return; await deleteDoc(doc(db,"events",ev.id)); await logAudit(db,{type:"event",id:ev.id,name:ev.name},[{label:"Event deleted"}]); setEvents(prev=>prev.filter(e=>e.id!==ev.id)); showToast("Event deleted"); }}>Del</Btn>
                  </div>
                )}
              </div>
            </div>
            {cleanRegUrl(ev.registrationUrl) && !isPast(ev.date) && (
              <a href={cleanRegUrl(ev.registrationUrl)} target="_blank" rel="noopener noreferrer"
                 style={{display:"block",textAlign:"center",marginTop:10,background:"rgba(200,160,74,0.18)",border:"1px solid rgba(200,160,74,0.6)",borderRadius:10,color:"#C8A04A",padding:"9px 12px",fontSize:13,fontWeight:800,textDecoration:"none"}}>
                📝 {String(ev.registrationLabel||"Register").slice(0,40)} ↗
              </a>
            )}
            {open && (<>
            {!isInstructor && myStatus?.attended && (
              <div style={{background:"rgba(200,160,74,0.1)",border:"1px solid rgba(200,160,74,0.2)",borderRadius:8,padding:"8px 12px",marginTop:8}}>
                <div style={{fontSize:13,color:"#4ade80",fontWeight:600}}>✅ You attended · {myStatus.hoursAttended||ev.hours}h</div>
                {getParticipantPlacements(myStatus).map((pl,i)=>(
                  <div key={i} style={{fontSize:12,color:"#C8A04A"}}>🏅 {pl.placement}{["st","nd","rd","th"][pl.placement-1]||"th"} place{pl.category?` — ${pl.category}`:""}</div>
                ))}
                <div style={{fontSize:12,color:"#4ade80"}}>+{myPts.toFixed(0)} total pts earned</div>
              </div>
            )}
            {!isInstructor && !myStatus?.attended && <div style={{fontSize:12,color:"#bbb",marginTop:4}}>You did not attend this event.</div>}
            {count > 0 && (
              <div style={{marginTop:10,borderTop:"1px solid rgba(255,255,255,0.07)",paddingTop:10}}>
                {sortParticipants(
                  Object.entries(ev.participants||{})
                    .filter(([,p])=>p.attended)
                    .map(([uid,p])=>{
                      const s = students.find(st=>st.id===uid);
                      return [uid, p, s?.name||""];
                    }),
                  ev
                ).map(([uid,p])=>{
                  const s = students.find(st=>st.id===uid);
                  if (!s) return null;
                  if (ev.type==="rankExam") {
                    const o = examOutcome(p, s, ev.date);
                    return (
                      <div key={uid} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"4px 0",fontSize:12}}>
                        <span><NameLink id={uid} openMember={openMember}>{s.name}</NameLink></span>
                        <div style={{textAlign:"right"}}>
                          {isInstructor && <span style={{color:"#ccc",marginRight:8}}>{o.currentCode} →</span>}
                          <span style={{fontWeight:800,color:!isInstructor?"#fff":!o.hasResult?"#bbb":o.passed?"#4ade80":"#f87171",marginRight:8}}>{o.hasResult?o.resultCode:"pending"}</span>
                          {isInstructor && <span style={{color:p.examFeePaid?"#4ade80":"#fde047"}}>{p.examFeePaid?"✓ paid":"unpaid"}</span>}
                        </div>
                      </div>
                    );
                  }
                  const pts = parseFloat(p.hoursAttended||ev.hours||0) + getParticipantPtBonus(p, ev.isCompetition);
                  return (
                    <div key={uid} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"4px 0",fontSize:12}}>
                      <span><NameLink id={uid} openMember={openMember}>{s.name}</NameLink></span>
                      <div style={{textAlign:"right"}}>
                        {getParticipantPlacements(p).map((pl,i)=><span key={i} style={{color:"#C8A04A",marginRight:8}}>🏅 {pl.placement}{["st","nd","rd","th"][pl.placement-1]}{pl.category?" "+pl.category:""}</span>)}
                        {isInstructor && <span style={{color:"#4ade80"}}>+{pts.toFixed(0)} pts</span>}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            {(isInstructor || isManager) && <AuditLogPanel db={db} type="event" id={ev.id} />}
            </>)}
          </Card>
        );
      })}
      {events.length===0 && <div style={{color:"#bbb",textAlign:"center",marginTop:40}}>No events yet.</div>}
    </div>
  );

  // ── Add / Edit Event
  return (
    <AddEventView
      existingEvent={editingEv}
      students={students}
      setStudents={setStudents}
      db={db}
      showToast={showToast}
      dojoSettings={dojoSettings}
      canExam={!!isInstructor}
      onSave={ev => {
        if (editingEv) { setEvents(prev=>prev.map(e=>e.id===ev.id?ev:e)); }
        else { setEvents(prev=>[ev,...prev]); }
        setEditingEv(null); setSubview("list");
      }}
      onCancel={()=>{ setEditingEv(null); setSubview("list"); }}
    />
  );
}

// ─── Rank exam results roster ─────────────────────────────────────────────────
// One row per student: tick the fee as paid, set the level tested, tap the result code.
// Pass = S7/E7 (rank becomes the level tested), not passing = S8/E8 (rank unchanged).
function RankExamRoster({ participants, setParticipants, students, examDate, dojoSettings, onRemove, onExport }) {
  const [sortBy, setSortBy] = useState("first");
  const [sortDir, setSortDir] = useState("asc"); // asc | desc — tap the active sort again to flip
  const rows = Object.entries(participants).filter(([,p])=>p.attended).map(([uid,p])=>{
    const s = students.find(st=>st.id===uid);
    return { uid, p, s, o: examOutcome(p, s, examDate) };
  });
  const part = n => { const w=(n||"").trim().split(/\s+/); return sortBy==="last" ? (w[w.length-1]||"") : (w[0]||""); };
  const dm = sortDir==="desc" ? -1 : 1;
  rows.sort((a,b)=> dm * ((sortBy==="rank" ? (a.o.fromIdx-b.o.fromIdx) : 0) || part(a.s?.name).localeCompare(part(b.s?.name)) || (a.s?.name||"").localeCompare(b.s?.name||"")));

  const upd = (uid, patch) => setParticipants(prev => ({ ...prev, [uid]: { ...prev[uid], ...patch } }));
  const feeOf = p => p.examFee != null ? Number(p.examFee) : getExamFee(dojoSettings, p.examBeltIndex);
  const nPaid = rows.filter(r=>r.p.examFeePaid).length;
  const nDone = rows.filter(r=>r.p.result).length;
  const due = rows.reduce((t,r)=>t+(feeOf(r.p)||0),0);
  const collected = rows.reduce((t,r)=>t+(r.p.examFeePaid?(feeOf(r.p)||0):0),0);
  const markAllPaid = () => setParticipants(prev => Object.fromEntries(Object.entries(prev).map(([uid,p])=>[uid, p.attended?{...p,examFeePaid:true}:p])));

  const pick = (uid, p, letter, pass) => {
    const same = p.result===letter && (p.passed===false) === !pass;
    upd(uid, same ? { result:null, passed:null } : { result:letter, passed:pass });
  };
  const pickDan = (uid, p, kind) => {   // Dan exam: pass / not passed & stay / not passed but awarded 1st Kyu (from 2nd Kyu)
    const patch = kind === "pass" ? { result:"S", passed:true, awarded:null } : kind === "stay" ? { result:"S", passed:false, awarded:null } : { result:"S", passed:false, awarded:8 };
    const same = p.result === "S" && (!!p.passed) === !!patch.passed && (p.awarded ?? null) === patch.awarded;
    upd(uid, same ? { result:null, passed:null, awarded:null } : patch);
  };
  const chip = (on, ok, tone, label, onClick) => (
    <button key={label} disabled={!ok} onClick={onClick}
      style={{background:on?(tone==="pass"?"rgba(74,222,128,0.25)":"rgba(248,113,113,0.25)"):"rgba(255,255,255,0.05)",
        border:on?`2px solid ${tone==="pass"?"#4ade80":"#f87171"}`:"1px solid rgba(255,255,255,0.15)",borderRadius:8,
        color:on?"#fff":"#ddd",padding:"9px 0",fontSize:15,fontWeight:800,fontFamily:"inherit",
        cursor:ok?"pointer":"not-allowed",opacity:ok?1:0.35}}>{label}</button>
  );

  return (
    <Card style={{marginBottom:14}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:8,marginBottom:8}}>
        <div>
          <div style={{fontWeight:700,color:"#C8A04A"}}>🥋 Results ({rows.length} students)</div>
          <div style={{fontSize:12,color:"#ddd",marginTop:2}}>
            Results {nDone}/{rows.length} · Paid {nPaid}/{rows.length} · <span style={{color:"#4ade80"}}>${collected}</span> of ${due} collected
          </div>
        </div>
        <Btn variant="ghost" onClick={()=>onExport({ by: sortBy, dir: sortDir })} style={{fontSize:11,padding:"6px 10px",flexShrink:0}}>⬇ Export CSV</Btn>
      </div>
      <div style={{display:"flex",gap:6,marginBottom:6}}>
        {[["first","First name"],["last","Last name"],["rank","Rank"]].map(([k,l])=>(
          <button key={k} onClick={()=>{ if(sortBy===k) setSortDir(d=>d==="asc"?"desc":"asc"); else { setSortBy(k); setSortDir("asc"); } }} style={{flex:1,background:sortBy===k?"rgba(200,160,74,0.2)":"rgba(255,255,255,0.05)",border:sortBy===k?"1px solid rgba(200,160,74,0.5)":"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:sortBy===k?"#C8A04A":"#ccc",padding:"5px",cursor:"pointer",fontSize:11,fontWeight:700,fontFamily:"inherit"}}>{l}{sortBy===k?(sortDir==="asc"?" ↑":" ↓"):""}</button>
        ))}
        <button onClick={markAllPaid} disabled={nPaid===rows.length} style={{flex:1,background:"rgba(255,255,255,0.05)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:"#ccc",padding:"5px",cursor:nPaid===rows.length?"not-allowed":"pointer",opacity:nPaid===rows.length?0.5:1,fontSize:11,fontWeight:700,fontFamily:"inherit"}}>✓ All paid</button>
      </div>

      {rows.map(({uid,p,s,o})=>{
        const fee = feeOf(p);
        const locked = !!p.processed;
        const T = o.tested, F = o.fromIdx;
        const canS = canPassExam(F,T,"S"), canE = canPassExam(F,T,"E");
        const sel = (letter,pass) => p.result===letter && (pass ? o.passed : !o.passed);
        return (
          <div key={uid} style={{padding:"12px 0",borderTop:"1px solid rgba(255,255,255,0.08)"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:8}}>
              <div style={{minWidth:0}}>
                <div style={{fontSize:14,fontWeight:700}}>{s?.name||uid}</div>
                <div style={{fontSize:12,color:"#ccc"}}>{locked?"Was":"Now"} <strong style={{color:"#C8A04A"}}>{o.currentCode}</strong> · {BELT_LEVELS[F]?.name}</div>
                <div style={{fontSize:11,color:"#aaa"}}>Last rank achieved: {examLastRankDate(p,s) || "—"}</div>
              </div>
              <div style={{display:"flex",alignItems:"center",gap:10,flexShrink:0}}>
                <label style={{display:"flex",alignItems:"center",gap:6,fontSize:13,fontWeight:700,color:p.examFeePaid?"#4ade80":"#ddd",cursor:"pointer"}}>
                  <input type="checkbox" checked={!!p.examFeePaid} onChange={e=>upd(uid,{examFeePaid:e.target.checked})} aria-label={`Fee paid: ${s?.name||uid}`} style={{width:22,height:22,accentColor:"#4ade80"}} />
                  {fee!=null?`$${fee}`:"Paid"}
                </label>
                {!locked && <button onClick={()=>onRemove(uid)} aria-label="Remove from exam" style={{background:"rgba(220,38,38,0.3)",border:"none",borderRadius:6,color:"#fca5a5",padding:"3px 9px",cursor:"pointer",fontSize:12}}>✕</button>}
              </div>
            </div>

            <select value={T ?? ""} disabled={locked} aria-label="Level being tested"
              onChange={e=>{ const i=Number(e.target.value); upd(uid,{examBeltIndex:i,result:null,passed:null,awarded:null,examFee:getExamFee(dojoSettings,i)}); }}
              style={{width:"100%",background:"#1a1a2e",border:"1px solid rgba(255,255,255,0.15)",borderRadius:8,padding:"8px 10px",color:"#fff",fontSize:13,fontFamily:"inherit",margin:"8px 0",boxSizing:"border-box",opacity:locked?0.6:1}}>
              {BELT_LEVELS.map((b,i)=> isExamLevel(i) ? <option key={i} value={i}>Testing {b.kyu} — {b.name}</option> : null)}
            </select>

            {o.dan ? (
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,opacity:locked?0.75:1,pointerEvents:locked?"none":"auto"}}>
              <div>
                <div style={{fontSize:11,color:"#4ade80",fontWeight:700,marginBottom:4}}>{danExamEligible(F,T) ? `Pass → ${BELT_LEVELS[T]?.name}` : "Not eligible for this exam"}</div>
                {chip(sel("S",true),canS,"pass","✓ Pass",()=>pickDan(uid,p,"pass"))}
              </div>
              <div>
                <div style={{fontSize:11,color:"#f87171",fontWeight:700,marginBottom:4}}>Not passed</div>
                <div style={{display:"grid",gridTemplateColumns:danAward(F,T,8)?"1fr 1fr":"1fr",gap:6}}>
                  {chip(p.result==="S"&&!o.passed&&o.resultIdx===F,true,"fail",`Stay ${o.currentCode}`,()=>pickDan(uid,p,"stay"))}
                  {danAward(F,T,8)!=null && chip(p.result==="S"&&!o.passed&&o.resultIdx===8,true,"fail","S1 → 1st Kyu",()=>pickDan(uid,p,"s1"))}
                </div>
              </div>
            </div>
            ) : (
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,opacity:locked?0.75:1,pointerEvents:locked?"none":"auto"}}>
              <div>
                <div style={{fontSize:11,color:"#4ade80",fontWeight:700,marginBottom:4}}>Pass → {BELT_LEVELS[T]?.name}</div>
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:6}}>
                  {chip(sel("S",true),canS,"pass",getRankCode(T,"S"),()=>pick(uid,p,"S",true))}
                  {chip(sel("E",true),canE,"pass",getRankCode(T,"E"),()=>pick(uid,p,"E",true))}
                </div>
              </div>
              <div>
                <div style={{fontSize:11,color:"#f87171",fontWeight:700,marginBottom:4}}>Not passing</div>
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:6}}>
                  {chip(sel("S",false),true,"fail",getRankCode(F,"S"),()=>pick(uid,p,"S",false))}
                  {chip(sel("E",false),true,"fail",getRankCode(F,"E"),()=>pick(uid,p,"E",false))}
                </div>
              </div>
            </div>
            )}
            <div style={{fontSize:12,marginTop:6,color:!p.result?"#bbb":o.passed?"#4ade80":"#f87171"}}>
              {!p.result ? "No result yet" : o.passed
                ? (T===F ? `${locked?"✅ Applied":"Will record"}: ${o.resultCode} — stays ${BELT_LEVELS[T]?.name}, no extra hours` : `${locked?"✅ Applied":"Will promote"}: ${o.resultCode} → ${BELT_LEVELS[o.resultIdx]?.name}${o.resultIdx-F>1?` (+${o.resultIdx-F} levels)`:""}`)
                : o.resultIdx !== F ? `${locked?"✅ Applied":"Will promote"}: ${o.resultCode} → ${BELT_LEVELS[o.resultIdx]?.name} (not passing ${BELT_LEVELS[T]?.kyu})`
                : `${locked?"Recorded":"Will record"}: ${o.resultCode} — stays ${BELT_LEVELS[F]?.name}, +${BELT_LEVELS[T]?.hoursRequired||0}h before next test`}
              {locked && " 🔒"}
            </div>
          </div>
        );
      })}
    </Card>
  );
}

function AddEventView({ existingEvent, students, setStudents, db, showToast, onSave, onCancel, dojoSettings, canExam = true }) {
  const isEdit = !!existingEvent;
  // One id for the whole editing session, so a retried save can never create or re-process a second copy
  const [evId] = useState(() => existingEvent?.id || `ev_${Date.now()}`);
  const [examReport, setExamReport] = useState(null);
  const [step, setStep] = useState(1); // 1=event details, 2=participants
  const [form, setForm] = useState({
    name: existingEvent?.name || "",
    date: existingEvent?.date || getLocalToday(),
    hours: existingEvent?.hours || "",
    isCompetition: existingEvent?.isCompetition || false,
    type: existingEvent?.type || "regular", // regular | rankExam
    regLabel: existingEvent?.registrationLabel || "",
    examiners: existingEvent?.examiners || "",
    regUrl: existingEvent?.registrationUrl || "",
  });
  // Rank exams saved before v2.11 were promoted when saved, so their results count as processed.
  const [participants, setParticipants] = useState(() => {
    const src = existingEvent?.participants || {};
    if (existingEvent?.type !== "rankExam") return src;
    return Object.fromEntries(Object.entries(src).map(([uid, p]) =>
      [uid, p?.attended && p.examBeltIndex != null && p.processed === undefined && p.result ? { ...p, processed: true } : p]));
  });
  const [addMode, setAddMode] = useState("individual"); // individual | csv
  const [indivId, setIndivId] = useState("");
  const [indivPlacements, setIndivPlacements] = useState([]); // [{placement,category}]
  const [newPlacement, setNewPlacement] = useState("");
  const [newCategory, setNewCategory] = useState("");
  const [editingUid, setEditingUid] = useState(null);   // uid being edited in participant list
  const [editPlacements, setEditPlacements] = useState([]);
  const [csvText, setCsvText] = useState("");
  const [csvReport, setCsvReport] = useState(null);   // result summary shown after a bulk import
  const [busy, setBusy] = useState(false);

  const addPlacementToList = () => {
    if (!newPlacement) return;
    setIndivPlacements(prev => [...prev, { placement: parseInt(newPlacement), category: newCategory.trim()||null }]);
    setNewPlacement(""); setNewCategory("");
  };

  const addIndividual = () => {
    if (!indivId) { showToast("Select a student","error"); return; }
    if (form.type==="rankExam") {
      // Results are entered afterwards on the roster; start with the next belt up and the scheduled fee
      const s = students.find(st=>st.id===indivId);
      const rec = newExamParticipant(s);
      if (!rec) { showToast("Only Kyu ranks and Shodan holders can be added to a rank exam","error"); return; }
      setParticipants(prev => ({ ...prev, [indivId]: rec }));
    } else {
      // Store placements array; also keep first placement flat for backward compat
      const pls = indivPlacements.length ? indivPlacements : [];
      setParticipants(prev => ({
        ...prev,
        [indivId]: {
          attended: true,
          hoursAttended: parseFloat(form.hours)||0,
          placements: pls,
          placement: pls[0]?.placement || null,   // backward compat
          category:  pls[0]?.category  || null,
        }
      }));
    }
    setIndivId(""); setIndivPlacements([]); setNewPlacement(""); setNewCategory("");
    showToast("Student added to event");
  };

  // New rank-exam participant: tests the next belt up, fee from the schedule, no result yet
  const newExamParticipant = s => {
    if (!s || (s.beltIndex||0) > 9) return null;          // Kyu, plus Shodan (tests Nidan); other black belts are not tested here
    const tested = (s.beltIndex||0) + 1;                   // 1st Kyu → Shodan, Shodan → Nidan
    return { attended: true, examBeltIndex: tested, result: null, passed: null, examFee: getExamFee(dojoSettings, tested), examFeePaid: false };
  };
  const addAllExamStudents = () => {
    const todo = students.filter(s => s.isActive!==false && (s.beltIndex||0) < 8 && !participants[s.id]?.attended && newExamParticipant(s));
    if (!todo.length) { showToast("No more active Kyu students to add","error"); return; }
    if (!window.confirm(`Add ${todo.length} active Kyu student${todo.length!==1?"s":""} to this exam? You can remove anyone afterwards.`)) return;
    setParticipants(prev => { const n={...prev}; todo.forEach(s=>{ n[s.id]=newExamParticipant(s); }); return n; });
    showToast(`Added ${todo.length} students`);
  };

  const removeParticipant = uid => {
    setParticipants(prev => { const n={...prev}; delete n[uid]; return n; });
  };

  const handleCSV = () => {
    const rows = parseCSV(csvText);
    setCsvReport(null);
    if (!rows.length) { showToast("No data rows found in this CSV","error"); return; }

    // ── Regular event / tournament results — columns: division, place, name, dojo
    if (form.type !== "rankExam") {
      const r = importTournamentRows(rows, students, participants, parseFloat(form.hours)||0);
      setParticipants(r.participants);
      setCsvReport({
        newCount: r.newCount, updatedCount: r.updatedCount, placements: r.placementsAdded,
        notFound: r.notFound, ambiguous: r.ambiguous, ignoredPlaces: r.ignoredPlaces,
        noPoints: r.placementsAdded > 0 && !form.isCompetition,
      });
      const total = r.newCount + r.updatedCount;
      showToast(total
        ? `✅ ${total} member${total!==1?"s":""} imported · ${r.placementsAdded} placement${r.placementsAdded!==1?"s":""}`
        : "No members matched — see the list below", total ? "success" : "error");
      setCsvText("");
      return;
    }

    // ── Rank exam — Google-Forms response sheet or student, current_rank, result, total_fee
    const r = importRankExamRows(rows, students, participants, dojoSettings);
    setParticipants(r.participants);
    setExamReport(r);
    const total = r.added + r.updated;
    showToast(total
      ? `✅ ${total} student${total!==1?"s":""} imported — enter results on the roster below`
      : "No students imported — see the list below", total ? "success" : "error");
    setCsvText("");
  };

  const handleSave = async () => {
    if (!form.name.trim()||!form.date) { showToast("Name and date required","error"); return; }
    if (form.type==="regular"&&!form.hours) { showToast("Hours required for regular events","error"); return; }
    if (form.type==="rankExam" && !canExam) { showToast("Only instructors can manage rank examinations","error"); return; }
    const regUrl = form.regUrl.trim() ? cleanRegUrl(form.regUrl) : "";
    if (form.regUrl.trim() && !regUrl) { showToast("Registration link must be a valid https:// address","error"); return; }
    setBusy(true);
    try {
      let toSave = participants;
      let done = 0; const failed = [];
      // Rank exam: promote each student once. Rows already marked processed are skipped, and the
      // eventId check inside processRankExam makes a repeat write impossible even if a save is retried.
      if (form.type==="rankExam" && setStudents) {
        const next = { ...participants };
        for (const [uid, p] of Object.entries(participants)) {
          if (!p.attended || p.processed || !p.result || p.examBeltIndex == null) continue;
          const student = students.find(s=>s.id===uid);
          if (!student) continue;
          try {
            await processRankExam(db, student, Number(p.examBeltIndex), p.result, form.date, setStudents, null,
              { passed: p.passed === false ? false : undefined, awarded: p.awarded ?? undefined, eventId: evId });
            next[uid] = { ...p, processed: true, fromBeltIndex: student.beltIndex||0, lastRankDate: p.lastRankDate || student.beltAchievedDate || null };
            done++;
          } catch(e) { failed.push(student.name); }
        }
        // Always store an explicit flag: a missing one is how pre-v2.11 exams are recognised
        for (const [uid, p] of Object.entries(next)) if (p.attended && p.examBeltIndex != null) next[uid] = { ...p, processed: !!p.processed };
        toSave = next;
        setParticipants(next);
      }
      // Firestore rejects undefined values; JSON round-trip drops them
      const clean = JSON.parse(JSON.stringify(toSave));
      const evData = { name:form.name.trim(), date:form.date, type:form.type, hours:parseFloat(form.hours)||0, isCompetition:form.isCompetition, participants:clean, examiners: form.type==="rankExam" ? form.examiners.trim().slice(0,150) : "", updatedAt:serverTimestamp() };
      if (!existingEvent) evData.createdAt = serverTimestamp();
      // Registration button: stored only when a valid link is given; cleared (field removed) when emptied
      const regFields = regUrl ? { registrationUrl: regUrl, registrationLabel: form.regLabel.trim().slice(0,40) || "Register" } : {};
      await setDoc(doc(db,"events",evId), regUrl ? { ...evData, ...regFields } : { ...evData, registrationUrl: deleteField(), registrationLabel: deleteField() }, {merge:true});
      Object.assign(evData, regFields);
      // Dan results: every member who passed a Dan exam gets a registration (examiners and date kept in step)
      if (form.type === "rankExam") {
        for (const [uid, p] of Object.entries(clean)) {
          const st = students.find(x => x.id === uid); if (!st || !p.processed) continue;
          const o = examOutcome(p, st, evData.date);
          if (o.hasResult && o.passed && o.dan && o.resultIdx >= 9) {
            try { await ensureDanReg(db, st, o.resultIdx, { examDate: evData.date, eventId: evId, examiners: evData.examiners, fromIdx: o.fromIdx, fromDate: p.lastRankDate }); }
            catch (e) { console.warn("Dan registration not created:", e); }
          }
        }
      }
      // Audit log: what changed on this event, plus per-member entries for exam fees marked paid/unpaid
      const ex = existingEvent, oldP = ex?.participants || {}, ch = [];
      if (!ex) ch.push({ label: "Event created" });
      else {
        if (ex.name !== evData.name) ch.push({ label: "Name", from: ex.name, to: evData.name });
        if (ex.date !== evData.date) ch.push({ label: "Date", from: ex.date, to: evData.date });
        if ((ex.hours || 0) !== evData.hours) ch.push({ label: "Hours", from: String(ex.hours || 0), to: String(evData.hours) });
        if (!!ex.isCompetition !== !!evData.isCompetition) ch.push({ label: "Competition", from: ex.isCompetition ? "Yes" : "No", to: evData.isCompetition ? "Yes" : "No" });
        if ((ex.registrationUrl || "") !== (regFields.registrationUrl || "")) ch.push({ label: !regUrl ? "Registration link removed" : ex.registrationUrl ? "Registration link changed" : "Registration link added" });
      }
      const ids = Object.keys(clean), added = ids.filter(u => !(u in oldP)).length, removed = Object.keys(oldP).filter(u => !(u in clean)).length;
      if (added || removed) ch.push({ label: "Participants", to: [added && `+${added} added`, removed && `${removed} removed`].filter(Boolean).join(", ") });
      const edited = ids.filter(u => u in oldP && JSON.stringify(oldP[u]) !== JSON.stringify(clean[u])).length;
      if (edited) ch.push({ label: "Participant details", to: `${edited} updated` });
      const newlyProcessed = ids.filter(u => clean[u]?.processed && !oldP[u]?.processed).length;
      if (newlyProcessed) ch.push({ label: "Rank exam results saved", to: `${newlyProcessed} student${newlyProcessed > 1 ? "s" : ""}` });
      await logAudit(db, { type: "event", id: evId, name: evData.name }, ch);
      for (const u of ids) {
        if (!!clean[u]?.examFeePaid === !!oldP[u]?.examFeePaid || (!oldP[u] && !clean[u]?.examFeePaid)) continue;
        const m = students.find(x => x.id === u);
        await logAudit(db, { type: "member", id: u, name: m?.name }, [{ label: `Exam fee (${evData.name})`, from: oldP[u]?.examFeePaid ? "Paid" : "Unpaid", to: clean[u]?.examFeePaid ? "Paid" : "Unpaid" }]);
      }
      if (form.type==="rankExam") {
        const pending = Object.values(clean).filter(p=>p.attended && !p.result).length;
        showToast(failed.length
          ? `⚠️ Saved, but ${failed.length} result${failed.length!==1?"s":""} could not be applied (${failed.slice(0,2).join(", ")}). Save again to retry.`
          : `🥋 Rank exam saved — ${done} new result${done!==1?"s":""} applied${pending?`, ${pending} still pending`:""}.`, failed.length?"error":"success");
      } else {
        showToast(isEdit?"Event updated!":"Event saved!");
      }
      onSave({id:evId,...evData});
    } catch(e) { showToast("Error: "+e.message,"error"); }
    setBusy(false);
  };

  const participantList = Object.entries(participants).filter(([,p])=>p.attended);

  return (
    <div>
      <button onClick={onCancel} style={{background:"none",border:"none",color:"#C8A04A",cursor:"pointer",marginBottom:16,fontSize:14}}>← Back</button>
      <h2 style={{margin:"0 0 18px",fontSize:22,fontWeight:800}}>{isEdit?"Edit Event":"Add Event"}</h2>

      {/* Step indicators */}
      <div style={{display:"flex",gap:8,marginBottom:20}}>
        {[["1","Event Details"],["2","Participants"]].map(([n,l])=>(
          <div key={n} onClick={()=>{ if(n==="2"&&(!form.name||(form.type==="regular"&&!form.hours)))return; setStep(parseInt(n)); }} style={{flex:1,background:step===parseInt(n)?"rgba(200,160,74,0.2)":"rgba(255,255,255,0.05)",border:step===parseInt(n)?"1px solid rgba(200,160,74,0.5)":"1px solid rgba(255,255,255,0.1)",borderRadius:10,padding:"8px 12px",cursor:"pointer",textAlign:"center"}}>
            <div style={{fontSize:12,fontWeight:700,color:step===parseInt(n)?"#C8A04A":"#555"}}>Step {n}</div>
            <div style={{fontSize:11,color:step===parseInt(n)?"#ddd":"#444"}}>{l}</div>
          </div>
        ))}
      </div>

      {step===1 && (
        <Card>
          {/* Event Type — managers cannot create rank examinations */}
          {canExam && <div style={{marginBottom:14}}>
            <label style={{display:"block",fontSize:12,color:"#C8A04A",marginBottom:6,fontWeight:600,letterSpacing:"0.08em",textTransform:"uppercase"}}>Event Type</label>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
              {[["regular","🏆 Regular Event"],["rankExam","🥋 Rank Examination"]].map(([val,label])=>(
                <div key={val} onClick={()=>setForm(f=>({...f,type:val}))} style={{background:form.type===val?"rgba(200,160,74,0.2)":"rgba(255,255,255,0.04)",border:form.type===val?"2px solid #C8A04A":"1px solid rgba(255,255,255,0.1)",borderRadius:10,padding:"10px",cursor:"pointer",textAlign:"center",fontSize:13,fontWeight:600,color:form.type===val?"#C8A04A":"#888"}}>
                  {label}
                </div>
              ))}
            </div>
          </div>}

          <FInput label="Event Name" value={form.name} onChange={e=>setForm(f=>({...f,name:e.target.value}))} placeholder={form.type==="rankExam"?"e.g. Spring 2025 Rank Examination":"e.g. Fall Shiai Tournament"} />
          {form.type==="rankExam" && <FInput label="Examiner(s) — printed on the Dan registration forms" value={form.examiners} onChange={e=>setForm(f=>({...f,examiners:e.target.value}))} placeholder="e.g. Sensei Lee; Sensei Park" maxLength={150} />}
          <FInput label="Event Date" type="date" value={form.date} onChange={e=>setForm(f=>({...f,date:e.target.value}))} />

          {form.type==="regular" && (<>
            <FInput label="Event Hours (creditable points)" type="number" value={form.hours} onChange={e=>setForm(f=>({...f,hours:e.target.value}))} placeholder="e.g. 4" min="0.5" step="0.5" />
            <div style={{background:"rgba(200,160,74,0.08)",border:"1px solid rgba(200,160,74,0.2)",borderRadius:8,padding:"8px 12px",marginBottom:14,fontSize:12,color:"#C8A04A"}}>
              Each attendee earns <strong>{form.hours||"0"} points</strong> for attending.
            </div>
            <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:20}}>
              <input type="checkbox" checked={form.isCompetition} onChange={e=>setForm(f=>({...f,isCompetition:e.target.checked}))} id="isComp" style={{width:18,height:18,accentColor:"#C8A04A"}} />
              <label htmlFor="isComp" style={{color:"#C8A04A",fontSize:14,fontWeight:600}}>🏆 Competition (placement points apply)</label>
            </div>
            {form.isCompetition && (
              <div style={{background:"rgba(255,255,255,0.04)",borderRadius:10,padding:12,marginBottom:14,fontSize:12}}>
                <div style={{color:"#C8A04A",fontWeight:700,marginBottom:6}}>Placement Bonuses:</div>
                {PLACEMENT_LABELS.map(l=>(
                  <div key={l} style={{color:"#ddd",padding:"2px 0"}}>🏅 {l}</div>
                ))}
              </div>
            )}
          </>)}

          {form.type==="rankExam" && (
            <InfoBox type="info">
              In the next step, add the students (one by one, all at once, or import the sign-up CSV), tick who has paid, and tap each student's result. Promotions are applied when you save, once per student — you can save part-way and finish later.
            </InfoBox>
          )}

          <div style={{background:"rgba(255,255,255,0.04)",borderRadius:10,padding:12,marginBottom:14}}>
            <div style={{color:"#C8A04A",fontWeight:700,fontSize:12,marginBottom:8,letterSpacing:"0.08em",textTransform:"uppercase"}}>📝 Registration button (optional)</div>
            <FInput label="Button label" value={form.regLabel} onChange={e=>setForm(f=>({...f,regLabel:e.target.value}))} placeholder="Register (default)" maxLength={40} />
            <FInput label="Registration link (https://…)" value={form.regUrl} onChange={e=>setForm(f=>({...f,regUrl:e.target.value}))} placeholder="https://forms.gle/…" />
          </div>

          <div style={{display:"flex",gap:8}}>
            <Btn variant="ghost" disabled={busy} onClick={handleSave} style={{flex:1}}>{busy?"Saving…":"✓ Done (save)"}</Btn>
            <Btn onClick={()=>{ if(!form.name.trim()||(form.type==="regular"&&!form.hours)){showToast("Name and hours required","error");return;} setStep(2); }} style={{flex:1}}>Next: Add Participants →</Btn>
          </div>
        </Card>
      )}

      {step===2 && (
        <div>
          {/* Summary bar */}
          <Card style={{marginBottom:14,background:"linear-gradient(135deg,rgba(200,160,74,0.1),rgba(200,160,74,0.05))",border:"1px solid rgba(200,160,74,0.25)"}}>
            <div style={{fontWeight:700}}>{form.name}</div>
            <div style={{fontSize:12,color:"#ccc"}}>{form.date}{form.type==="rankExam"?" · Rank Examination":` · ${form.hours}h`} · {form.type==="rankExam"?examCountLabel(participants):`${participantList.length} participants`}{form.isCompetition?" · Competition":""}</div>
          </Card>

          {/* Add mode toggle */}
          <div style={{display:"flex",gap:8,marginBottom:14}}>
            {[["individual","👤 Individual"],["csv","📥 Bulk CSV"]].map(([m,l])=>(
              <button key={m} onClick={()=>setAddMode(m)} style={{flex:1,background:addMode===m?"rgba(200,160,74,0.2)":"rgba(255,255,255,0.05)",border:addMode===m?"1px solid rgba(200,160,74,0.5)":"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:addMode===m?"#C8A04A":"#777",padding:"8px",cursor:"pointer",fontSize:13,fontWeight:700,fontFamily:"inherit"}}>{l}</button>
            ))}
          </div>

          {/* Individual add */}
          {addMode==="individual" && (
            <Card style={{marginBottom:14}}>
              {/* Sorted by first name */}
              <FSelect label="Select Student" value={indivId} onChange={e=>{ setIndivId(e.target.value); setIndivPlacements([]); setNewPlacement(""); setNewCategory(""); }}>
                <option value="">-- Choose student --</option>
                {students.filter(s=>!participants[s.id]?.attended && s.isActive!==false && (form.type!=="rankExam" || newExamParticipant(s)))
                  .sort((a,b)=>(a.name.split(' ')[0]||'').localeCompare(b.name.split(' ')[0]||''))
                  .map(s=><option key={s.id} value={s.id}>{s.name} — {BELT_LEVELS[s.beltIndex||0]?.name}</option>)}
              </FSelect>

              {form.type==="rankExam" && (
                <div style={{display:"flex",gap:8,alignItems:"center",marginBottom:12}}>
                  <div style={{flex:1,fontSize:11,color:"#ccc"}}>Added students start at the next belt up. Set the level and tap the result on the roster below.</div>
                  <Btn variant="ghost" onClick={addAllExamStudents} style={{fontSize:11,padding:"6px 10px"}}>+ All active Kyu</Btn>
                </div>
              )}

              {/* Multiple placements for competition events */}
              {form.type==="regular" && form.isCompetition && indivId && (<>
                {indivPlacements.length > 0 && (
                  <div style={{marginBottom:8}}>
                    {indivPlacements.map((pl,i)=>(
                      <div key={i} style={{display:'flex',justifyContent:'space-between',alignItems:'center',background:'rgba(200,160,74,0.08)',borderRadius:8,padding:'6px 10px',marginBottom:4}}>
                        <span style={{fontSize:12,color:'#C8A04A'}}>🏅 {["1st","2nd","3rd","4th"][pl.placement-1]} place{pl.category?" — "+pl.category:""} <span style={{color:'#4ade80'}}>+{PLACEMENT_PTS[pl.placement-1]} pts</span></span>
                        <button onClick={()=>setIndivPlacements(prev=>prev.filter((_,idx)=>idx!==i))} style={{background:'none',border:'none',color:'#f87171',cursor:'pointer',fontSize:14,padding:'0 4px'}}>✕</button>
                      </div>
                    ))}
                  </div>
                )}
                <div style={{background:'rgba(255,255,255,0.04)',borderRadius:8,padding:'10px',marginBottom:10}}>
                  <div style={{fontSize:11,color:'#C8A04A',fontWeight:600,marginBottom:8,letterSpacing:'0.06em',textTransform:'uppercase'}}>Add Placement</div>
                  <FSelect label="Place" value={newPlacement} onChange={e=>setNewPlacement(e.target.value)} style={{marginBottom:6}}>
                    <option value="">-- Select place --</option>
                    {PLACEMENT_LABELS.map((l,i)=><option key={i} value={i+1}>{l}</option>)}
                  </FSelect>
                  {newPlacement && <FInput label="Category (e.g. Kumite Under 70kg)" value={newCategory} onChange={e=>setNewCategory(e.target.value)} placeholder="e.g. Kata, Kumite Under 70kg" />}
                  <Btn variant="ghost" onClick={addPlacementToList} disabled={!newPlacement} style={{width:'100%',fontSize:12,padding:'6px'}}>+ Add This Placement</Btn>
                </div>
              </>)}
              <Btn onClick={addIndividual} disabled={!indivId} style={{width:"100%"}}>{form.type==="rankExam"?"+ Add to Exam":"+ Add to Event"}</Btn>
            </Card>
          )}

          {/* CSV add */}
          {addMode==="csv" && (
            <Card style={{marginBottom:14}}>
              {form.type==="rankExam" ? (
                <InfoBox type="info">
                  <strong>Sign-up sheet (Google Forms responses → File → Download → CSV):</strong><br/>
                  <code style={{fontSize:11}}>First Name, Last Name, Your Current Rank, Email, Cost, Paid, Last Rank Achieved</code><br/><br/>
                  <strong>Cost:</strong> <code style={{fontSize:11}}>$20/Purple 4th kyu</code> — fee, then the level being tested. Blank = next belt up, fee from Settings<br/>
                  <strong>Paid:</strong> an amount above 0 (or yes) ticks the paid box; 0 or blank = unpaid<br/>
                  <strong>Student:</strong> matched by email, then by name. The member's own record decides their current rank.<br/><br/>
                  <strong>Or the short layout:</strong> <code style={{fontSize:11}}>student, current_rank, result, total_fee</code> — <em>current_rank</em> here is the level being tested; <em>result</em> is <code style={{fontSize:11}}>S</code>, <code style={{fontSize:11}}>E</code> or a code like <code style={{fontSize:11}}>S7</code> (blank = enter later); <em>total_fee</em> counts as paid.
                </InfoBox>
              ) : (
                <InfoBox type="info">
                  <strong>Tournament results CSV columns:</strong><br/>
                  <code style={{fontSize:11}}>division, place, name, dojo</code><br/><br/>
                  <strong>name</strong> (required): <code style={{fontSize:11}}>Last, First</code> — e.g. <code style={{fontSize:11}}>Deutsch, Daniel</code><br/>
                  <strong>place:</strong> 1–4. Blank = attendance only<br/>
                  <strong>division:</strong> saved as the placement category<br/>
                  <strong>dojo:</strong> shown in the results list only<br/><br/>
                  Blank columns are ignored. A student on several rows gets several placements. Re-importing the same file will not duplicate them.<br/>
                  From Numbers: <strong>File → Export To → CSV</strong>.
                </InfoBox>
              )}
              <div style={{marginBottom:10}}>
                <label style={{display:"block",fontSize:12,color:"#C8A04A",marginBottom:4,fontWeight:600,letterSpacing:"0.08em",textTransform:"uppercase"}}>Upload CSV</label>
                <input type="file" accept=".csv" onChange={e=>{ const f=e.target.files[0]; if(!f)return; setCsvReport(null); const r=new FileReader(); r.onload=ev=>setCsvText(ev.target.result); r.readAsText(f); }} style={{color:"#fff",fontSize:13}} />
              </div>
              {csvText && <div style={{background:"rgba(0,0,0,0.3)",borderRadius:8,padding:10,marginBottom:10,fontSize:11,color:"#ccc",maxHeight:100,overflowY:"auto",fontFamily:"monospace"}}>{csvText.slice(0,300)}</div>}
              <Btn onClick={handleCSV} disabled={!csvText} style={{width:"100%"}}>Import from CSV</Btn>

              {/* Rank-exam import report */}
              {form.type==="rankExam" && examReport && (
                <div style={{marginTop:12}}>
                  <InfoBox type={examReport.added+examReport.updated>0?"success":"error"}>
                    ✅ {examReport.added} added · {examReport.updated} updated
                  </InfoBox>
                  {examReport.notFound.length>0 && <InfoBox type="warn"><strong>Not matched ({examReport.notFound.length}) — not in the member list:</strong><br/>{examReport.notFound.join(" · ")}</InfoBox>}
                  {examReport.ambiguous.length>0 && <InfoBox type="error"><strong>Skipped — more than one member fits ({examReport.ambiguous.length}):</strong><br/>{examReport.ambiguous.join(" · ")}</InfoBox>}
                  {examReport.errors.length>0 && <InfoBox type="error"><strong>Skipped ({examReport.errors.length}):</strong><br/>{examReport.errors.join(" · ")}</InfoBox>}
                  {examReport.skippedProcessed.length>0 && <InfoBox type="info">Already processed, left unchanged: {examReport.skippedProcessed.join(", ")}</InfoBox>}
                  {examReport.notes.length>0 && <InfoBox type="warn"><strong>Please check:</strong><br/>{examReport.notes.join(" · ")}</InfoBox>}
                </div>
              )}

              {/* Import results — stays on screen so unmatched names can be fixed */}
              {form.type!=="rankExam" && csvReport && (
                <div style={{marginTop:12}}>
                  <InfoBox type={csvReport.newCount+csvReport.updatedCount>0?"success":"error"}>
                    ✅ {csvReport.newCount} added · {csvReport.updatedCount} updated · {csvReport.placements} placement{csvReport.placements!==1?"s":""} imported
                  </InfoBox>
                  {csvReport.noPoints && (
                    <InfoBox type="warn">This event is not marked <strong>Competition</strong>, so placements will earn no points. Go back to Step 1 and tick Competition.</InfoBox>
                  )}
                  {csvReport.notFound.length>0 && (
                    <InfoBox type="warn">
                      <strong>Not matched ({csvReport.notFound.length}) — not in the member list:</strong><br/>
                      {csvReport.notFound.join(" · ")}
                    </InfoBox>
                  )}
                  {csvReport.ambiguous.length>0 && (
                    <InfoBox type="error">
                      <strong>Skipped — more than one member fits ({csvReport.ambiguous.length}):</strong><br/>
                      {csvReport.ambiguous.join(" · ")}
                    </InfoBox>
                  )}
                  {csvReport.ignoredPlaces>0 && (
                    <InfoBox type="info">{csvReport.ignoredPlaces} row{csvReport.ignoredPlaces!==1?"s":""} had a place outside 1–4; attendance recorded, no placement.</InfoBox>
                  )}
                </div>
              )}
            </Card>
          )}

          {/* Rank exam: results roster */}
          {form.type==="rankExam" && participantList.length > 0 && (
            <RankExamRoster participants={participants} setParticipants={setParticipants} students={students}
              examDate={form.date} dojoSettings={dojoSettings} onRemove={removeParticipant}
              onExport={sort=>downloadRankExamCSV({name:form.name,date:form.date,participants},students,showToast,sort)} />
          )}

          {/* Participant list */}
          {form.type!=="rankExam" && participantList.length > 0 && (
            <Card style={{marginBottom:14}}>
              <div style={{fontWeight:700,color:"#C8A04A",marginBottom:10}}>Participants ({participantList.length})</div>
              {participantList.map(([uid,p])=>{
                const s=students.find(st=>st.id===uid);
                const isEditing = editingUid===uid;

                // Regular event — supports multiple placements
                const pls  = getParticipantPlacements(p);
                const pts  = parseFloat(p.hoursAttended||form.hours||0) + getParticipantPtBonus(p, form.isCompetition);

                return (
                  <div key={uid} style={{padding:"8px 0",borderBottom:"1px solid rgba(255,255,255,0.06)"}}>
                    {/* Name row — tap to toggle edit */}
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",cursor:form.isCompetition?"pointer":"default"}} onClick={()=>{ if(!form.isCompetition)return; if(isEditing){setEditingUid(null);}else{setEditingUid(uid);setEditPlacements(pls.map(pl=>({...pl})));} }}>
                      <div>
                        <span style={{fontSize:13,fontWeight:600}}>{s?.name||uid}</span>
                        {form.isCompetition && <span style={{fontSize:11,color:"#C8A04A",marginLeft:6}}>{isEditing?"▲ close":"✏️ edit placements"}</span>}
                      </div>
                      <div style={{display:"flex",alignItems:"center",gap:8}}>
                        <span style={{color:"#4ade80",fontSize:13,fontWeight:700}}>+{pts.toFixed(0)} pts</span>
                        <button onClick={e=>{e.stopPropagation();removeParticipant(uid);}} style={{background:"rgba(220,38,38,0.3)",border:"none",borderRadius:6,color:"#fca5a5",padding:"2px 8px",cursor:"pointer",fontSize:11}}>✕</button>
                      </div>
                    </div>
                    {/* Placement badges */}
                    {!isEditing && pls.map((pl,i)=>(
                      <div key={i} style={{fontSize:11,color:"#C8A04A",marginTop:3}}>🏅 {["1st","2nd","3rd","4th"][pl.placement-1]||pl.placement+"th"} place{pl.category?" — "+pl.category:""} <span style={{color:"#4ade80"}}>+{PLACEMENT_PTS[pl.placement-1]||0} pts</span></div>
                    ))}
                    {/* Inline edit panel */}
                    {isEditing && (
                      <div style={{background:"rgba(200,160,74,0.06)",border:"1px solid rgba(200,160,74,0.2)",borderRadius:8,padding:"10px",marginTop:8}}>
                        {editPlacements.map((pl,i)=>(
                          <div key={i} style={{display:"flex",gap:6,alignItems:"center",marginBottom:6}}>
                            <select value={pl.placement} onChange={e=>setEditPlacements(prev=>prev.map((x,idx)=>idx===i?{...x,placement:parseInt(e.target.value)}:x))} style={{background:"#1a1a2e",border:"1px solid rgba(255,255,255,0.15)",borderRadius:6,padding:"5px 8px",color:"#fff",fontSize:12,fontFamily:"inherit",outline:"none"}}>
                              {[1,2,3,4].map(n=><option key={n} value={n}>{["1st","2nd","3rd","4th"][n-1]}</option>)}
                            </select>
                            <input value={pl.category||""} onChange={e=>setEditPlacements(prev=>prev.map((x,idx)=>idx===i?{...x,category:e.target.value}:x))} placeholder="Category" style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:6,padding:"5px 8px",color:"#fff",fontSize:12,fontFamily:"inherit",outline:"none"}} />
                            <button onClick={()=>setEditPlacements(prev=>prev.filter((_,idx)=>idx!==i))} style={{background:"none",border:"none",color:"#f87171",cursor:"pointer",fontSize:14,flexShrink:0}}>✕</button>
                          </div>
                        ))}
                        <div style={{display:"flex",gap:6,marginTop:6}}>
                          <button onClick={()=>setEditPlacements(prev=>[...prev,{placement:1,category:""}])} style={{flex:1,background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:6,color:"#ccc",padding:"5px",cursor:"pointer",fontSize:11,fontFamily:"inherit"}}>+ Add Placement</button>
                          <button onClick={()=>{
                            const updated={...p,placements:editPlacements,placement:editPlacements[0]?.placement||null,category:editPlacements[0]?.category||null};
                            setParticipants(prev=>({...prev,[uid]:updated}));
                            setEditingUid(null);
                          }} style={{flex:1,background:"rgba(200,160,74,0.2)",border:"1px solid rgba(200,160,74,0.4)",borderRadius:6,color:"#C8A04A",padding:"5px",cursor:"pointer",fontSize:11,fontWeight:700,fontFamily:"inherit"}}>Save</button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </Card>
          )}

          <div style={{display:"flex",gap:10}}>
            <Btn variant="ghost" onClick={()=>setStep(1)} style={{flex:1}}>← Back</Btn>
            <Btn onClick={handleSave} disabled={busy} style={{flex:2}}>{busy?"Saving…":form.type==="rankExam"?`Save Exam & Apply Results (${participantList.length} students)`:`Save Event (${participantList.length} participants)`}</Btn>
          </div>
        </div>
      )}
    </div>
  );
}

function CSVEventModal({ event, onUpload, onClose }) {
  const [csvText, setCsvText] = useState("");
  const [busy, setBusy] = useState(false);
  const handleFile = e => { const f=e.target.files[0]; if(!f)return; const r=new FileReader(); r.onload=ev=>setCsvText(ev.target.result); r.readAsText(f); };
  const handleSubmit = async () => { if(!csvText.trim())return; setBusy(true); await onUpload(event.id,csvText); setBusy(false); };
  return (
    <Modal title={`CSV Import: ${event.name}`} onClose={onClose}>
      <InfoBox type="info">Columns: <code style={{fontSize:12}}>name, email, placement, category</code></InfoBox>
      <div style={{marginBottom:14}}>
        <label style={{display:"block",fontSize:12,color:"#C8A04A",marginBottom:4,fontWeight:600,letterSpacing:"0.08em",textTransform:"uppercase"}}>Upload CSV File</label>
        <input type="file" accept=".csv" onChange={handleFile} style={{color:"#fff",fontSize:13}} />
      </div>
      {csvText&&<div style={{background:"rgba(0,0,0,0.3)",borderRadius:8,padding:10,marginBottom:14,fontSize:11,color:"#ccc",maxHeight:120,overflowY:"auto",fontFamily:"monospace"}}>{csvText.slice(0,400)}</div>}
      <div style={{display:"flex",gap:10}}>
        <Btn onClick={handleSubmit} disabled={busy||!csvText} style={{flex:1}}>{busy?"Importing…":"Import"}</Btn>
        <Btn variant="ghost" onClick={onClose} style={{flex:1}}>Cancel</Btn>
      </div>
    </Modal>
  );
}

// ─── Students ─────────────────────────────────────────────────────────────────
function StudentsView({ profile, students, setStudents, trainingDays, events, showToast, db, secondaryAuth, dojoSettings, focusId, clearFocus }) {
  const [view, setView] = useState("list"); // list | add | edit | detail | csv
  useListScroll(view === "list");
  const [emailOpen, setEmailOpen] = useState(false);
  const [selected, setSelected] = useState(null);
  useEffect(() => {   // a name tapped elsewhere in the app opens that member's info
    if (!focusId) return;
    const m = students.find(u => u.id === focusId);
    if (m) { setSelected(m); setView("detail"); }
    clearFocus && clearFocus();
  }, [focusId]); // eslint-disable-line react-hooks/exhaustive-deps
  const memberListSort = useState("last"); // ["last"|"first"|"rank", setter]
  const [studentSortDir, setStudentSortDir] = useState("asc"); // asc|desc
  const [search, setSearch] = useState("");
  const [activeCollapsed,   setActiveCollapsed]   = useState(false);
  const [inactiveCollapsed, setInactiveCollapsed] = useState(true);   // inactive members start collapsed
  const emptyForm = {
    name:"", email:"", phone:"", dob:"",
    role:"student",                    // student | manager | instructor
    beltIndex:0, joinDate:getLocalToday(), beltAchievedDate:getLocalToday(),
    memberStatus:"student",            // student | alumni | community
    membershipFeeType:"student_year",  // see MEMBERSHIP_FEE_TYPES
    membershipFee:{paid:false,method:""},
    aakfType:"new",                    // new | returning
    aakfFee:{paid:false,method:""},
    membershipFeeWaived:false,         // instructor/manager can waive the membership fee
    isActive:true,                     // true by default; instructor/manager can set false
  };
  const [form, setForm] = useState(emptyForm);
  const [csvText, setCsvText] = useState("");
  const [busy, setBusy] = useState(false);

  const createStudent = async () => {
    if (!form.name.trim()||!form.email.trim()) { showToast("Name and email required","error"); return; }
    setBusy(true);
    try {
      const tempPass = "Welcome@"+Math.floor(1000+Math.random()*9000);
      // Use secondary auth so instructor stays logged in
      const cred = await createUserWithEmailAndPassword(secondaryAuth, form.email.trim(), tempPass);
      const uid = cred.user.uid;
      const newProfile = {
        name:form.name.trim(), email:form.email.trim(), phone:form.phone.trim(),
        dob:form.dob, role:form.role||"student", beltIndex:Number(form.beltIndex),
        joinDate:form.joinDate, beltAchievedDate:form.beltAchievedDate,
        memberStatus:form.memberStatus, membershipFeeType:form.membershipFeeType,
        membershipFee:form.membershipFee, aakfType:form.aakfType, aakfFee:form.aakfFee,
        membershipFeeWaived: form.membershipFeeWaived || false,
        isActive: form.isActive !== false,
        createdAt:serverTimestamp(),
      };
      await saveMember(db, uid, newProfile, { create: true });
      await sendPasswordResetEmail(secondaryAuth, form.email.trim());
      await signOut(secondaryAuth); // sign out secondary, instructor session untouched
      setStudents(prev=>[...prev,{id:uid,...newProfile}]);
      showToast(`✅ ${form.name} added! Welcome email sent.`);
      setForm(emptyForm);
      setView("list");
    } catch(e) {
      showToast(e.code==="auth/email-already-in-use"?"Email already registered":e.message,"error");
    }
    setBusy(false);
  };

  const saveEdit = async () => {
    setBusy(true);
    try {
      const updates={
        name:selected.name, email:selected.email, phone:selected.phone||"",
        dob:selected.dob||"", role:selected.role||"student", beltIndex:Number(selected.beltIndex),
        joinDate:selected.joinDate, beltAchievedDate:selected.beltAchievedDate,
        memberStatus:selected.memberStatus||"student",
        membershipFeeType:selected.membershipFeeType||"student",
        membershipFee:selected.membershipFee||{paid:false,method:""},
        aakfType:selected.aakfType||"new",
        aakfFee:selected.aakfFee||{paid:false,method:""},
        membershipFeeWaived: selected.membershipFeeWaived||false,
        isActive: selected.isActive !== false,
      };
      await saveMember(db, selected.id, updates, { before: students.find(u=>u.id===selected.id) });
      setStudents(prev=>prev.map(s=>s.id===selected.id?{...s,...updates}:s));
      showToast("✅ Member updated!");
      setView("detail");
    } catch(e) { showToast("Error: "+e.message,"error"); }
    setBusy(false);
  };

  const deleteStudent = async id => {
    if (!window.confirm("Delete this student?")) return;
    const gone = students.find(x=>x.id===id);
    await deleteDoc(doc(db,"users",id));
    await logAudit(db, { type: "member", id, name: gone?.name }, [{ label: "Record deleted" }]);
    setStudents(prev=>prev.filter(s=>s.id!==id));
    setView("list"); setSelected(null);
    showToast("Student removed");
  };

  const promoteStudent = async s => {
    const ni=Math.min((s.beltIndex||0)+1,BELT_LEVELS.length-1);
    const today=getLocalToday();
    await updateDoc(doc(db,"users",s.id),{beltIndex:ni,beltAchievedDate:today});
    await logAudit(db, { type: "member", id: s.id, name: s.name }, [{ label: "Rank", from: BELT_LEVELS[s.beltIndex||0]?.name, to: BELT_LEVELS[ni]?.name, note: "promoted" }]);
    const updated={...s,beltIndex:ni,beltAchievedDate:today};
    setStudents(prev=>prev.map(u=>u.id===s.id?updated:u));
    setSelected(updated);
    showToast(`🎉 Promoted to ${BELT_LEVELS[ni].name}!`);
  };

  const handleCSVImport = async () => {
    if (!csvText.trim()) return;
    setBusy(true);
    const rows = parseCSV(csvText);
    let created=0, updated=0, errors=[];

    for (const row of rows) {
      const email = (row.email||"").toLowerCase().trim();
      if (!email) { errors.push("row missing email"); continue; }

      // ── Parse all fields from the CSV row (normalize header variants)
      const csvFields = {
        name:               (row.name||"").trim() || null,
        phone:              (row.phone||"").trim() || null,
        dob:                (row.dob||row.dateofbirth||"").trim() || null,
        beltIndex:          row.beltindex!==undefined ? parseInt(row.beltindex)||0 : null,
        joinDate:           (row.joindate||"").trim() || null,
        beltAchievedDate:   (row.beltachieveddate||row.beltdate||"").trim() || null,
        memberStatus:       (row.memberstatus||"").toLowerCase().trim() || null,
        membershipFeeType:  (row.membershipfeetype||row.feetype||"").toLowerCase().trim() || null,
        membershipFeePaid:  (row.membershipfeepaid||row.feepaid||"").toLowerCase().trim() || null,
        membershipFeeMethod:(row.membershipfeemethod||row.feemethod||"").toLowerCase().trim() || null,
        aakfType:           (row.aakftype||"").toLowerCase().trim() || null,
        aakfFeePaid:        (row.aakffeepaid||row.aakfpaid||"").toLowerCase().trim() || null,
        aakfFeeMethod:      (row.aakffeemethod||row.aakfmethod||"").toLowerCase().trim() || null,
      };

      // ── Helper: parse paid/method from CSV into fee object
      const parseFee = (paidStr, methodStr) => {
        if (!paidStr) return null; // not in CSV — don't touch
        const paid = ["yes","true","paid","1"].includes(paidStr);
        const method = ["cash","venmo","cashapp","other"].includes(methodStr) ? methodStr : "";
        return { paid, method };
      };

      const membershipFeeFromCSV = parseFee(csvFields.membershipFeePaid, csvFields.membershipFeeMethod);
      const aakfFeeFromCSV = parseFee(csvFields.aakfFeePaid, csvFields.aakfFeeMethod);

      // ── Check if this student already exists
      const existing = students.find(s => s.email?.toLowerCase() === email);

      if (existing) {
        // UPDATE: only fill in fields that are blank/missing on the existing record
        const updates = {};
        if (csvFields.name && !existing.name)                       updates.name = csvFields.name;
        if (csvFields.phone && !existing.phone)                     updates.phone = csvFields.phone;
        if (csvFields.dob && !existing.dob)                         updates.dob = csvFields.dob;
        if (csvFields.beltIndex !== null && existing.beltIndex===0) updates.beltIndex = csvFields.beltIndex;
        if (csvFields.joinDate && !existing.joinDate)               updates.joinDate = csvFields.joinDate;
        if (csvFields.beltAchievedDate && !existing.beltAchievedDate) updates.beltAchievedDate = csvFields.beltAchievedDate;
        if (csvFields.memberStatus && !existing.memberStatus)       updates.memberStatus = csvFields.memberStatus;
        if (csvFields.membershipFeeType && !existing.membershipFeeType) updates.membershipFeeType = csvFields.membershipFeeType;
        if (membershipFeeFromCSV && !existing.membershipFee?.paid)  updates.membershipFee = membershipFeeFromCSV;
        if (csvFields.aakfType && !existing.aakfType)               updates.aakfType = csvFields.aakfType;
        if (aakfFeeFromCSV && !existing.aakfFee?.paid)             updates.aakfFee = aakfFeeFromCSV;

        if (Object.keys(updates).length > 0) {
          try {
            await saveMember(db, existing.id, updates, { before: existing });
            setStudents(prev=>prev.map(s=>s.id===existing.id?{...s,...updates}:s));
            updated++;
          } catch(e) { errors.push(`${email}: update failed — ${e.message}`); }
        }
        // If nothing to update, silently skip (not an error)

      } else {
        // CREATE: new student
        if (!csvFields.name) { errors.push(`${email}: name required for new student`); continue; }
        try {
          const tempPass = "Welcome@"+Math.floor(1000+Math.random()*9000);
          const cred = await createUserWithEmailAndPassword(secondaryAuth, email, tempPass);
          const uid = cred.user.uid;
          const today = getLocalToday();
          const p = {
            name: csvFields.name,
            email,
            phone: csvFields.phone || "",
            dob: csvFields.dob || "",
            role: "student",
            beltIndex: csvFields.beltIndex ?? 0,
            joinDate: csvFields.joinDate || today,
            beltAchievedDate: csvFields.beltAchievedDate || csvFields.joinDate || today,
            memberStatus: csvFields.memberStatus || "student",
            membershipFeeType: csvFields.membershipFeeType || "student",
            membershipFee: membershipFeeFromCSV || { paid:false, method:"" },
            aakfType: csvFields.aakfType || "new",
            aakfFee: aakfFeeFromCSV || { paid:false, method:"" },
            isActive: true, // new members always start Active
            createdAt: serverTimestamp(),
          };
          await saveMember(db, uid, p, { create: true });
          await sendPasswordResetEmail(secondaryAuth, email);
          await signOut(secondaryAuth);
          setStudents(prev=>[...prev,{id:uid,...p}]);
          created++;
        } catch(e) {
          errors.push(`${email}: ${e.code==="auth/email-already-in-use"?"auth account exists but not in roster — check Firebase Auth":e.message}`);
        }
      }
    }

    const summary = [
      created > 0 ? `${created} created` : null,
      updated > 0 ? `${updated} updated` : null,
      errors.length > 0 ? `${errors.length} error(s)` : null,
    ].filter(Boolean).join(", ");
    showToast(`✅ Import done — ${summary || "nothing changed"}`, errors.length>0?"error":"success");
    if (errors.length) console.warn("CSV import errors:", errors);
    setCsvText(""); setView("list");
    setBusy(false);
  };

  // ── List view
  if (view==="list") {
    const [sortBy, setSortBy] = memberListSort;
    // Helper: parse last name (last word) for sorting
    const lastName = name => name?.trim().split(" ").slice(-1)[0]||"";
    const firstName = name => name?.trim().split(" ")[0]||"";
    const sortedMembers = [...students].sort((a,b)=>{
      if (sortBy==="status") return statusCmp(a, b, studentSortDir==="asc" ? 1 : -1);
      let cmp = 0;
      if (sortBy==="rank")       cmp = (a.beltIndex||0) - (b.beltIndex||0);
      else if (sortBy==="first") cmp = firstName(a.name).localeCompare(firstName(b.name));
      else                       cmp = lastName(a.name).localeCompare(lastName(b.name));
      return studentSortDir==="asc" ? cmp : -cmp;
    });
    // Role marker
    const roleMarker = s => s.role==="instructor"?"** ":s.role==="manager"?"* ":"";
    return (
      <div>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12}}>
          <h2 style={{margin:0,fontSize:22,fontWeight:800}}>Members ({students.filter(s=>s.isActive!==false).length} active)</h2>
          <div style={{display:"flex",gap:8}}>
            <Btn variant="ghost" onClick={()=>setEmailOpen(true)} style={{fontSize:12,padding:"7px 12px"}}>✉ Email</Btn>
            <Btn variant="ghost" onClick={()=>setView("csv")} style={{fontSize:12,padding:"7px 12px"}}>📥 CSV</Btn>
            <Btn onClick={()=>setView("add")} style={{fontSize:12,padding:"7px 12px"}}>+ Add</Btn>
          </div>
        </div>
        {emailOpen && <EmailMembersModal members={students} profile={profile} showToast={showToast} onClose={()=>setEmailOpen(false)} />}
        {/* Search box */}
        <div style={{position:"relative",marginBottom:12}}>
          <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="🔍 Search by name…" style={{width:"100%",background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.15)",borderRadius:8,padding:"9px 14px",color:"#fff",fontSize:14,fontFamily:"inherit",outline:"none",boxSizing:"border-box"}} />
          {search && <button onClick={()=>setSearch("")} style={{position:"absolute",right:10,top:"50%",transform:"translateY(-50%)",background:"none",border:"none",color:"#ccc",fontSize:16,cursor:"pointer"}}>✕</button>}
        </div>
        {/* Sort controls — tap active key again to toggle direction */}
        <div style={{display:"flex",gap:6,marginBottom:14}}>
          {[["last","Last Name"],["first","First Name"],["rank","Rank"],["status","Status"]].map(([k,l])=>(
            <button key={k} onClick={()=>{ if(sortBy===k){setStudentSortDir(d=>d==="asc"?"desc":"asc");}else{memberListSort[1](k);setStudentSortDir("asc");} }} style={{flex:1,background:sortBy===k?"rgba(200,160,74,0.25)":"rgba(255,255,255,0.05)",border:sortBy===k?"1px solid rgba(200,160,74,0.6)":"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:sortBy===k?"#C8A04A":"#666",padding:"6px 4px",cursor:"pointer",fontSize:11,fontWeight:700,fontFamily:"inherit"}}>
              {l}{sortBy===k?(studentSortDir==="asc"?" ↑":" ↓"):""}
            </button>
          ))}
        </div>
        <div style={{fontSize:11,color:"#bbb",marginBottom:10}}>** Instructor &nbsp;· &nbsp;* Manager</div>
        {(()=>{
          const q = search.toLowerCase();
          const visible = q ? sortedMembers.filter(s=>s.name?.toLowerCase().includes(q)) : sortedMembers;
          const active   = visible.filter(s => s.isActive !== false);
          const inactive = visible.filter(s => s.isActive === false);
          const renderCard = s => {
            const st=calcStats(s.id,trainingDays,events);
            const bi=getBeltProgress(s.beltIndex||0,s.joinDate,s.beltAchievedDate,st);
            const marker=roleMarker(s);
            return (
              <Card key={s.id} style={{marginBottom:10,opacity:s.isActive===false?0.6:1}} onClick={()=>{setSelected(s);setView("detail");}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:4}}>
                      <span style={{fontWeight:700,fontSize:15}}>{marker&&<span style={{color:"#C8A04A"}}>{marker}</span>}{s.name}</span>
                      {s.isActive===false&&<span style={{fontSize:10,background:"rgba(156,163,175,0.2)",color:"#9ca3af",padding:"1px 7px",borderRadius:10,fontWeight:600}}>Inactive</span>}
                    </div>
                    <BeltBadge beltIndex={s.beltIndex||0} />
                    <div style={{marginTop:8}}><ProgressBar percent={bi.progress} /></div>
                  </div>
                  <div style={{textAlign:"right",marginLeft:14}}><div style={{color:"#C8A04A",fontWeight:800,fontSize:18}}>{st.totalPoints.toFixed(0)}</div><div style={{fontSize:10,color:"#bbb"}}>pts</div></div>
                </div>
              </Card>
            );
          };
          const SectionHeader = ({label, count, color, collapsed, onToggle}) => (
            <div onClick={onToggle} style={{display:"flex",justifyContent:"space-between",alignItems:"center",cursor:"pointer",userSelect:"none",padding:"6px 0",marginBottom:collapsed?0:8}}>
              <div style={{fontSize:11,color,fontWeight:700,letterSpacing:"0.1em",textTransform:"uppercase"}}>{label} ({count})</div>
              <span style={{color,fontSize:14,transition:"transform 0.2s",display:"inline-block",transform:collapsed?"rotate(-90deg)":"rotate(0deg)"}}>⌄</span>
            </div>
          );
          return (<>
            {active.length>0&&<>
              <SectionHeader label="● Active" count={active.length} color="#4ade80" collapsed={activeCollapsed} onToggle={()=>setActiveCollapsed(c=>!c)} />
              {!activeCollapsed && (sortBy==="status" ? renderStatusGroups(active, renderCard) : active.map(renderCard))}
            </>}
            {inactive.length>0&&<>
              <SectionHeader label="○ Inactive" count={inactive.length} color="#9ca3af" collapsed={inactiveCollapsed} onToggle={()=>setInactiveCollapsed(c=>!c)} />
              {!inactiveCollapsed && (sortBy==="status" ? renderStatusGroups(inactive, renderCard) : inactive.map(renderCard))}
            </>}
            {students.length===0&&<div style={{color:"#bbb",textAlign:"center",marginTop:40}}>No members yet.</div>}
          </>);
        })()}
      </div>
    );
  }

  // ── Add student
  if (view==="add") return (
    <div>
      <button onClick={()=>setView("list")} style={{background:"none",border:"none",color:"#C8A04A",cursor:"pointer",marginBottom:16,fontSize:14}}>← Back</button>
      <h2 style={{margin:"0 0 18px",fontSize:22,fontWeight:800}}>Add Student</h2>
      <Card>
        <FInput label="Full Name" value={form.name} onChange={e=>setForm(f=>({...f,name:e.target.value}))} placeholder="Student's full name" />
        <FInput label="Email" type="email" value={form.email} onChange={e=>setForm(f=>({...f,email:e.target.value}))} placeholder="student@email.com" />
        <FInput label="Phone Number" type="tel" value={form.phone} onChange={e=>setForm(f=>({...f,phone:e.target.value}))} placeholder="(612) 555-0100" />
        <FInput label="Date of Birth" type="date" value={form.dob} onChange={e=>setForm(f=>({...f,dob:e.target.value}))} />
        <FSelect label="App Role" value={form.role} onChange={e=>setForm(f=>({...f,role:e.target.value}))}>
          <option value="student">Student</option>
          <option value="manager">Manager (* can update membership info)</option>
          <option value="instructor">Instructor (** full access)</option>
        </FSelect>
        <FSelect label="Member Status" value={form.memberStatus} onChange={e=>setForm(f=>({...f,memberStatus:e.target.value}))}>
          <option value="student">Student</option>
          <option value="alumni">Alumni</option>
          <option value="community">Community</option>
        </FSelect>
        <FSelect label="Current Belt" value={form.beltIndex} onChange={e=>setForm(f=>({...f,beltIndex:e.target.value}))}>
          {BELT_LEVELS.map((_,i)=><option key={i} value={i}>{beltDropdownLabel(i)}</option>)}
        </FSelect>
        <FInput label="Join Date" type="date" value={form.joinDate} onChange={e=>setForm(f=>({...f,joinDate:e.target.value}))} />
        <FInput label="Date Belt Was Achieved" type="date" value={form.beltAchievedDate} onChange={e=>setForm(f=>({...f,beltAchievedDate:e.target.value}))} />
        <div style={{borderTop:"1px solid rgba(255,255,255,0.08)",paddingTop:14,marginTop:4}}>
          <div style={{fontSize:12,color:"#C8A04A",fontWeight:700,marginBottom:10,letterSpacing:"0.08em",textTransform:"uppercase"}}>💰 Fees</div>
          <FSelect label="Membership Fee Type" value={form.membershipFeeType} onChange={e=>setForm(f=>({...f,membershipFeeType:e.target.value}))}>{MEMBERSHIP_FEE_TYPES.map(t=><option key={t.value} value={t.value}>{t.label}</option>)}</FSelect>
          <FeeField label="Membership Fee" value={form.membershipFee} onChange={v=>setForm(f=>({...f,membershipFee:v}))} waived={form.membershipFeeWaived||false} onWaive={w=>setForm(f=>({...f,membershipFeeWaived:w}))} />
          <FSelect label="AAKF Fee Type" value={form.aakfType} onChange={e=>setForm(f=>({...f,aakfType:e.target.value}))}>
            <option value="new">New Member</option>
            <option value="returning">Returning Member</option>
          </FSelect>
          <FeeField label="AAKF Fee" value={form.aakfFee} onChange={v=>setForm(f=>({...f,aakfFee:v}))} />
        </div>
        <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:14,padding:"10px 14px",background:"rgba(255,255,255,0.04)",borderRadius:10,border:"1px solid rgba(255,255,255,0.1)"}}>
          <div style={{flex:1}}>
            <div style={{fontSize:13,fontWeight:600}}>Member Status</div>
            <div style={{fontSize:11,color:"#bbb"}}>New members are Active by default</div>
          </div>
          <div style={{display:"flex",gap:6}}>
            {[true,false].map(v=>(
              <button key={String(v)} type="button" onClick={()=>setForm(f=>({...f,isActive:v}))} style={{background:form.isActive===v?"rgba(200,160,74,0.25)":"rgba(255,255,255,0.05)",border:form.isActive===v?"1px solid rgba(200,160,74,0.6)":"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:form.isActive===v?"#C8A04A":"#666",padding:"6px 12px",cursor:"pointer",fontSize:12,fontWeight:700,fontFamily:"inherit"}}>
                {v?"Active":"Inactive"}
              </button>
            ))}
          </div>
        </div>
        <InfoBox type="info">A password reset email will be automatically sent to the student.</InfoBox>
        <Btn onClick={createStudent} disabled={busy} style={{width:"100%"}}>{busy?"Creating…":"Add Student & Send Email"}</Btn>
      </Card>
    </div>
  );

  // ── CSV Import
  if (view==="csv") return (
    <div>
      <button onClick={()=>setView("list")} style={{background:"none",border:"none",color:"#C8A04A",cursor:"pointer",marginBottom:16,fontSize:14}}>← Back</button>
      <h2 style={{margin:"0 0 18px",fontSize:22,fontWeight:800}}>CSV Import</h2>
      <Card>
        <InfoBox type="info">
          <strong>How it works:</strong><br/>
          • If email matches an existing student → fills in any <em>missing</em> fields only (never overwrites existing data)<br/>
          • If email is not found → creates a new student and sends welcome email<br/><br/>
          <strong>Column headers (first row):</strong><br/>
          <code style={{fontSize:11,lineHeight:1.8}}>
            name, email, phone, dob, beltIndex, joinDate, beltAchievedDate,<br/>
            memberStatus, membershipFeeType, membershipFeePaid, membershipFeeMethod,<br/>
            aakfType, aakfFeePaid, aakfFeeMethod
          </code><br/><br/>
          <strong>Values:</strong><br/>
          <code style={{fontSize:11,lineHeight:1.8}}>
            beltIndex: 0=White 1=Orange 2=Red 3=Green 4=Purple 5=Purple II 6=Brown 7=Brown II 8=Brown III 9=Shodan…<br/>
            memberStatus: student · alumni · community<br/>
            membershipFeeType: student · other<br/>
            membershipFeePaid / aakfFeePaid: yes · no<br/>
            membershipFeeMethod / aakfFeeMethod: cash · venmo · cashapp · other<br/>
            aakfType: new · returning
          </code><br/><br/>
          All columns are optional except <strong>email</strong> (and <strong>name</strong> for new students). Leave any column blank to skip it.
        </InfoBox>
        <div style={{marginBottom:14}}>
          <label style={{display:"block",fontSize:12,color:"#C8A04A",marginBottom:4,fontWeight:600,letterSpacing:"0.08em",textTransform:"uppercase"}}>Upload CSV File</label>
          <input type="file" accept=".csv" onChange={e=>{ const f=e.target.files[0]; if(!f)return; const r=new FileReader(); r.onload=ev=>setCsvText(ev.target.result); r.readAsText(f); }} style={{color:"#fff",fontSize:13}} />
        </div>
        {csvText && (
          <div style={{background:"rgba(0,0,0,0.3)",borderRadius:8,padding:10,marginBottom:14,fontSize:11,color:"#ccc",maxHeight:120,overflowY:"auto",fontFamily:"monospace"}}>
            {csvText.slice(0,500)}{csvText.length>500?"…":""}
          </div>
        )}
        <Btn onClick={handleCSVImport} disabled={busy||!csvText} style={{width:"100%"}}>{busy?"Importing…":"Import / Update Students"}</Btn>
      </Card>
    </div>
  );

  // ── Detail view
  if (view==="detail" && selected) {
    const s = students.find(u=>u.id===selected.id) || selected;
    const stats = calcStats(s.id, trainingDays, events, s.trainingResetDate);
    const bi = getBeltProgress(s.beltIndex||0, s.joinDate, s.beltAchievedDate, stats, s);
    const sessions = trainingDays.filter(td=>td.attendees?.includes(s.id));
    const myEvents = events.filter(ev=>ev.participants?.[s.id]?.attended && ev.type !== "rankExam");
    const rankHistory = [...(s.rankHistory||[])].sort((a,b)=>b.date?.localeCompare(a.date));

    return (
      <div>
        <button onClick={()=>setView("list")} style={{background:"none",border:"none",color:"#C8A04A",cursor:"pointer",marginBottom:16,fontSize:14}}>← All Members</button>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:14}}>
          <div>
            <h2 style={{margin:0,fontSize:20,fontWeight:800}}>{s.name}</h2>
            {s.isActive===false && <span style={{fontSize:11,background:"rgba(156,163,175,0.2)",color:"#9ca3af",padding:"2px 8px",borderRadius:10,fontWeight:600,marginTop:4,display:"inline-block"}}>Inactive</span>}
          </div>
          <div style={{display:"flex",gap:6,flexWrap:"wrap",justifyContent:"flex-end"}}>
            {s.isActive===false && (
              <Btn variant="green" style={{fontSize:11,padding:"5px 10px"}} onClick={async()=>{
                await updateDoc(doc(db,"users",s.id),{isActive:true});
                await logAudit(db, { type: "member", id: s.id, name: s.name }, [{ label: "Status", from: "Inactive", to: "Active" }]);
                const updated={...s,isActive:true};
                setStudents(prev=>prev.map(u=>u.id===s.id?updated:u));
                setSelected(updated);
                showToast(`✅ ${s.name} reactivated!`);
              }}>Reactivate</Btn>
            )}
            <Btn variant="green" onClick={()=>setView("rankexam")} style={{fontSize:11,padding:"5px 10px"}}>🥋 Rank Exam</Btn>
            <Btn variant="ghost" onClick={()=>{setSelected(s);setView("edit");}} style={{fontSize:11,padding:"5px 10px"}}>Edit</Btn>
          </div>
        </div>

        {/* Belt + progress */}
        <Card style={{marginBottom:12,background:"linear-gradient(135deg,rgba(200,160,74,0.15),rgba(200,160,74,0.05))",border:"1px solid rgba(200,160,74,0.3)"}}>
          <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:8}}>
            <BeltBadge beltIndex={s.beltIndex||0} size="lg" />
            <div>
              <div style={{fontSize:12,color:"#C8A04A",fontWeight:700}}>{BELT_LEVELS[s.beltIndex||0]?.kyu}</div>
              {isKyuRank(s.beltIndex||0) && (() => {
                // Show the actual result code from last rank exam if available
                const lastPromotion = [...(s.rankHistory||[])].filter(r=>r.promoted).sort((a,b)=>b.date?.localeCompare(a.date))[0];
                const displayCode = lastPromotion ? lastPromotion.code : getRankCode(s.beltIndex||0,"S");
                return <div style={{fontSize:11,color:"#ccc"}}>Code: {displayCode}</div>;
              })()}
            </div>
          </div>
          {s.beltAchievedDate&&<div style={{fontSize:11,color:"#ccc",marginBottom:8}}>Achieved: {s.beltAchievedDate}</div>}
          {bi.next && (<>
            <ProgressBar percent={bi.progress} />
            <div style={{fontSize:12,color:"#ddd",marginTop:6}}>
              {bi.isYearBased
                ?`${bi.years?.toFixed(1)} of ${bi.yearsRequired} years`
                :`${stats.trainingHoursSinceReset?.toFixed(1)||0} / ${bi.hoursNeeded}h to ${bi.next.name}`}
              {bi.extraHours>0 && <span style={{color:"#f87171",marginLeft:6}}>(+{bi.extraHours}h added from failed exam)</span>}
            </div>
          </>)}
          {!bi.next && <div style={{color:"#C8A04A",fontWeight:700,marginTop:8}}>🏆 Highest Rank!</div>}
        </Card>

        {/* Stats */}
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:10,marginBottom:12}}>
          {[["Sessions",sessions.length],["Hours",stats.trainingHours.toFixed(1)],["Points",stats.totalPoints.toFixed(0)]].map(([l,v])=>(
            <Card key={l} style={{textAlign:"center",padding:12}}><div style={{fontSize:20,fontWeight:900,color:"#C8A04A"}}>{v}</div><div style={{fontSize:10,color:"#ccc"}}>{l}</div></Card>
          ))}
        </div>

        {/* Rank Exam History */}
        <Card style={{marginBottom:12}}>
          <div style={{fontWeight:700,color:"#C8A04A",marginBottom:10}}>🥋 Rank Examination History</div>
          {rankHistory.length===0
            ?<div style={{color:"#bbb",fontSize:13}}>No rank exams recorded yet.</div>
            :rankHistory.map((r,i)=>(
              <div key={i} style={{padding:"8px 0",borderBottom:"1px solid rgba(255,255,255,0.06)"}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                  <div>
                    <span style={{fontSize:15,fontWeight:800,color:r.promoted?"#4ade80":"#f87171",marginRight:8}}>{r.code}</span>
                    <span style={{fontSize:12,color:"#ddd"}}>{r.beltTestedName}</span>
                  </div>
                  <div style={{textAlign:"right"}}>
                    <div style={{fontSize:12,color:"#ccc"}}>{r.date}</div>
                    <div style={{fontSize:11,fontWeight:700,color:r.promoted?"#4ade80":"#f87171"}}>
                      {r.promoted?`✅ Promoted${r.levelsAdvanced>1?` (+${r.levelsAdvanced} levels)`:""}`:"❌ Not promoted"}
                    </div>
                  </div>
                </div>
                <div style={{fontSize:11,color:"#bbb",marginTop:2}}>
                  {r.result==="S"?"Satisfactory":"Excellent"} — tested for {r.beltTestedName}
                </div>
              </div>
            ))
          }
        </Card>

        {/* Member Info */}
        {(()=>{
          const isInstr = s.role === "instructor";
          const feeAmt  = !isInstr ? getMembershipFeeAmount(s.membershipFeeType, dojoSettings) : null;
          const aakfRow = !isInstr ? getMemberAakfRow(s, dojoSettings) : null;
          return (
          <Card style={{marginBottom:12}}>
            <div style={{fontWeight:700,color:"#C8A04A",marginBottom:10}}>👤 Member Info</div>
            {[
              ["Email", s.email||"—"],
              ["Phone", s.phone||"—"],
              ["Date of Birth", s.dob||"—"],
              ["Member Status", s.memberStatus ? s.memberStatus.charAt(0).toUpperCase()+s.memberStatus.slice(1) : "Student"],
            ].map(([l,v])=>(
              <div key={l} style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",padding:"5px 0",borderBottom:"1px solid rgba(255,255,255,0.06)",fontSize:13}}>
                <span style={{color:"#ccc",flexShrink:0}}>{l}</span>
                <span style={{color:"#fff",wordBreak:"break-all",textAlign:"right",paddingLeft:8}}>{v}</span>
              </div>
            ))}
            <div style={{marginTop:10}}>
              {isInstr
              ? <div style={{fontSize:12,color:"#ccc",fontStyle:"italic",padding:"8px 0"}}>Fee not applicable for instructors.</div>
              : (<>
                  <FeeStatusDisplay label={getMembershipFeeLabel(s.membershipFeeType)} amount={feeAmt} fee={s.membershipFee} waived={s.membershipFeeWaived} border />
                  <FeeStatusDisplay label={aakfRow?.label+' (AAKF)'} amount={aakfRow?.amount} fee={s.aakfFee} waived={false} border={false} />
                </>)
            }
            </div>
          </Card>
          );
        })()}

        {/* Training Sessions */}
        <Card style={{marginBottom:12}}>
          <div style={{fontWeight:700,color:"#C8A04A",marginBottom:10}}>Training Sessions ({sessions.length})</div>
          {sessions.slice(0,15).map(td=>(
            <div key={td.id} style={{display:"flex",justifyContent:"space-between",padding:"6px 0",borderBottom:"1px solid rgba(255,255,255,0.06)",fontSize:13}}>
              <span>{td.date}</span><span style={{color:"#C8A04A"}}>{td.durationHours}h</span>
            </div>
          ))}
          {sessions.length===0&&<div style={{color:"#bbb",fontSize:13}}>No sessions yet.</div>}
        </Card>

        {/* Events */}
        <Card>
          <div style={{fontWeight:700,color:"#C8A04A",marginBottom:10}}>Events Attended</div>
          {myEvents.map(ev=>{
            const p=ev.participants[s.id];
            const h=parseFloat(p.hoursAttended||ev.hours||0);
            const pts=h+getParticipantPtBonus(p,ev.isCompetition);
            return (
              <div key={ev.id} style={{padding:"8px 0",borderBottom:"1px solid rgba(255,255,255,0.06)"}}>
                <div style={{fontSize:14,fontWeight:600}}>{ev.name}</div>
                <div style={{fontSize:12,color:"#ccc"}}>{ev.date} · {h}h</div>
                {getParticipantPlacements(p).map((pl,i)=><div key={i} style={{fontSize:12,color:"#C8A04A"}}>🏅 {pl.placement}{["st","nd","rd","th"][pl.placement-1]||"th"} place{pl.category?" — "+pl.category:""}</div>)}
                <div style={{fontSize:12,color:"#4ade80"}}>+{pts.toFixed(0)} pts</div>
              </div>
            );
          })}
          {myEvents.length===0&&<div style={{color:"#bbb",fontSize:13}}>No events yet.</div>}
        </Card>
        <DanRegSection db={db} member={s} staff isInstructor showToast={showToast} />
        <AuditLogPanel db={db} type="member" id={s.id} />
      </div>
    );
  }

  // ── Rank Exam Entry
  if (view==="rankexam" && selected) {
    const s = students.find(u=>u.id===selected.id) || selected;
    return <RankExamEntry student={s} db={db} showToast={showToast} setStudents={setStudents} onBack={()=>{ setSelected(students.find(u=>u.id===selected.id)||selected); setView("detail"); }} />;
  }

  // ── Edit view
  if (view==="edit" && selected) return (
    <div>
      <button onClick={()=>setView("detail")} style={{background:"none",border:"none",color:"#C8A04A",cursor:"pointer",marginBottom:16,fontSize:14}}>← Back</button>
      <h2 style={{margin:"0 0 18px",fontSize:22,fontWeight:800}}>Edit Student</h2>
      <Card>
        <FInput label="Full Name" value={selected.name} onChange={e=>setSelected(s=>({...s,name:e.target.value}))} />
        <FInput label="Email" value={selected.email} onChange={e=>setSelected(s=>({...s,email:e.target.value}))} />
        <FInput label="Phone Number" type="tel" value={selected.phone||""} onChange={e=>setSelected(s=>({...s,phone:e.target.value}))} placeholder="(612) 555-0100" />
        <FInput label="Date of Birth" type="date" value={selected.dob||""} onChange={e=>setSelected(s=>({...s,dob:e.target.value}))} />
        <FSelect label="App Role" value={selected.role||"student"} onChange={e=>setSelected(s=>({...s,role:e.target.value}))}>
          <option value="student">Student</option>
          <option value="manager">Manager (* can update membership info)</option>
          <option value="instructor">Instructor (** full access)</option>
        </FSelect>
        <FSelect label="Member Status" value={selected.memberStatus||"student"} onChange={e=>setSelected(s=>({...s,memberStatus:e.target.value}))}>
          <option value="student">Student</option>
          <option value="alumni">Alumni</option>
          <option value="community">Community</option>
        </FSelect>
        <FSelect label="Belt Level" value={selected.beltIndex} onChange={e=>setSelected(s=>({...s,beltIndex:Number(e.target.value)}))}>
          {BELT_LEVELS.map((_,i)=><option key={i} value={i}>{beltDropdownLabel(i)}</option>)}
        </FSelect>
        <FInput label="Join Date" type="date" value={selected.joinDate} onChange={e=>setSelected(s=>({...s,joinDate:e.target.value}))} />
        <FInput label="Belt Achieved Date" type="date" value={selected.beltAchievedDate||""} onChange={e=>setSelected(s=>({...s,beltAchievedDate:e.target.value}))} />
        <div style={{borderTop:"1px solid rgba(255,255,255,0.08)",paddingTop:14,marginTop:4}}>
          <div style={{fontSize:12,color:"#C8A04A",fontWeight:700,marginBottom:10,letterSpacing:"0.08em",textTransform:"uppercase"}}>💰 Fees</div>
          <FSelect label="Membership Fee Type" value={selected.membershipFeeType||"student_year"} onChange={e=>setSelected(s=>({...s,membershipFeeType:e.target.value}))}>
            {MEMBERSHIP_FEE_TYPES.map(t=><option key={t.value} value={t.value}>{t.label}</option>)}
          </FSelect>
          <FeeField label="Membership Fee" value={selected.membershipFee||{paid:false,method:""}} onChange={v=>setSelected(s=>({...s,membershipFee:v}))} waived={selected.membershipFeeWaived||false} onWaive={w=>setSelected(s=>({...s,membershipFeeWaived:w}))} />
          <FSelect label="AAKF Fee Type" value={selected.aakfType||"new"} onChange={e=>setSelected(s=>({...s,aakfType:e.target.value}))}>
            <option value="new">New Member</option>
            <option value="returning">Returning Member</option>
          </FSelect>
          <FeeField label="AAKF Fee" value={selected.aakfFee||{paid:false,method:""}} onChange={v=>setSelected(s=>({...s,aakfFee:v}))} />
        </div>
        <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:14,padding:"10px 14px",background:"rgba(255,255,255,0.04)",borderRadius:10,border:"1px solid rgba(255,255,255,0.1)"}}>
          <div style={{flex:1}}>
            <div style={{fontSize:13,fontWeight:600}}>Active Status</div>
            <div style={{fontSize:11,color:"#bbb"}}>Only instructor can reactivate</div>
          </div>
          <div style={{display:"flex",gap:6}}>
            {[true,false].map(v=>(
              <button key={String(v)} type="button" onClick={()=>setSelected(s=>({...s,isActive:v}))} style={{background:(selected.isActive!==false)===v?"rgba(200,160,74,0.25)":"rgba(255,255,255,0.05)",border:(selected.isActive!==false)===v?"1px solid rgba(200,160,74,0.6)":"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:(selected.isActive!==false)===v?"#C8A04A":"#666",padding:"6px 12px",cursor:"pointer",fontSize:12,fontWeight:700,fontFamily:"inherit"}}>
              {v?"Active":"Inactive"}
            </button>
            ))}
          </div>
        </div>
        <div style={{display:"flex",gap:10,marginTop:4}}>
          <Btn onClick={saveEdit} disabled={busy} style={{flex:1}}>{busy?"Saving…":"Save"}</Btn>
          <Btn variant="danger" onClick={()=>deleteStudent(selected.id)} style={{flex:1}}>Delete</Btn>
        </div>
      </Card>
    </div>
  );

  return null;
}

// ─── Rank Exam Entry Component ────────────────────────────────────────────────
function RankExamEntry({ student, db, showToast, setStudents, onBack }) {
  const [examDate, setExamDate] = useState(getLocalToday());
  const [examBeltIndex, setExamBeltIndex] = useState(Math.min((student.beltIndex||0)+1, BELT_LEVELS.length-1));
  const [result, setResult] = useState("S");
  const [busy, setBusy] = useState(false);

  const { promoted, levelsAdvanced } = calcPromotion(student.beltIndex||0, examBeltIndex, result);
  const code = getRankCode(examBeltIndex, result);
  const targetBelt = BELT_LEVELS[examBeltIndex];

  const handleSubmit = async () => {
    setBusy(true);
    await processRankExam(db, student, examBeltIndex, result, examDate, setStudents, showToast);
    setBusy(false);
    onBack();
  };

  return (
    <div>
      <button onClick={onBack} style={{background:"none",border:"none",color:"#C8A04A",cursor:"pointer",marginBottom:16,fontSize:14}}>← Back</button>
      <h2 style={{margin:"0 0 4px",fontSize:22,fontWeight:800}}>Rank Examination</h2>
      <div style={{fontSize:13,color:"#ccc",marginBottom:18}}>{student.name}</div>

      <Card style={{marginBottom:14}}>
        <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:14}}>
          <div style={{fontSize:12,color:"#ccc"}}>Current rank:</div>
          <BeltBadge beltIndex={student.beltIndex||0} size="lg" />
          <div style={{fontSize:12,color:"#C8A04A",fontWeight:700}}>{getRankCode(student.beltIndex||0,"S")}</div>
        </div>

        <FInput label="Exam Date" type="date" value={examDate} onChange={e=>setExamDate(e.target.value)} />

        <FSelect label="Belt Level Being Tested" value={examBeltIndex} onChange={e=>setExamBeltIndex(Number(e.target.value))}>
          {BELT_LEVELS.map((b,i)=> isKyuRank(i) ? (
            <option key={i} value={i}>{beltDropdownLabel(i)}</option>
          ) : null)}
        </FSelect>

        <div style={{marginBottom:14}}>
          <label style={{display:"block",fontSize:12,color:"#C8A04A",marginBottom:8,fontWeight:600,letterSpacing:"0.08em",textTransform:"uppercase"}}>Result</label>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
            {[["S","S — Satisfactory","Meets requirements, advances"],["E","E — Excellent","Excellent, advances"]].map(([val,label,desc])=>(
              <div key={val} onClick={()=>setResult(val)} style={{background:result===val?"rgba(200,160,74,0.2)":"rgba(255,255,255,0.04)",border:result===val?"2px solid #C8A04A":"1px solid rgba(255,255,255,0.1)",borderRadius:10,padding:"10px 12px",cursor:"pointer",textAlign:"center"}}>
                <div style={{fontSize:22,fontWeight:900,color:result===val?"#C8A04A":"#666"}}>{val}</div>
                <div style={{fontSize:12,fontWeight:700,color:result===val?"#fff":"#888"}}>{label}</div>
                <div style={{fontSize:10,color:"#bbb",marginTop:2}}>{desc}</div>
              </div>
            ))}
          </div>
        </div>

        {/* Preview */}
        <div style={{background:"rgba(0,0,0,0.3)",borderRadius:10,padding:14,marginBottom:14}}>
          <div style={{fontSize:13,color:"#ccc",marginBottom:6}}>Result code: <span style={{fontSize:16,fontWeight:900,color:"#C8A04A"}}>{code}</span></div>
          <div style={{fontSize:13,color:"#ccc",marginBottom:4}}>Testing for: <span style={{color:"#fff",fontWeight:600}}>{targetBelt?.name} ({targetBelt?.kyu})</span></div>
          {promoted ? (
            <div style={{background:"rgba(74,222,128,0.1)",border:"1px solid rgba(74,222,128,0.3)",borderRadius:8,padding:"8px 12px",marginTop:8}}>
              <div style={{color:"#4ade80",fontWeight:700}}>✅ Will be promoted!</div>
              <div style={{fontSize:12,color:"#ddd",marginTop:2}}>
                {levelsAdvanced>1?`Advancing ${levelsAdvanced} levels`:"Advancing 1 level"} → <strong style={{color:"#fff"}}>{BELT_LEVELS[examBeltIndex]?.name}</strong>
              </div>
              <div style={{fontSize:11,color:"#ccc",marginTop:2}}>Training hours will reset from {examDate}</div>
            </div>
          ) : (
            <div style={{background:"rgba(248,113,113,0.1)",border:"1px solid rgba(248,113,113,0.3)",borderRadius:8,padding:"8px 12px",marginTop:8}}>
              <div style={{color:"#f87171",fontWeight:700}}>❌ Not promoted</div>
              <div style={{fontSize:12,color:"#ddd",marginTop:2}}>
                {examBeltIndex<=( student.beltIndex||0)
                  ?"Testing at current or lower level — must test at a higher level to advance"
                  :`${BELT_LEVELS[examBeltIndex]?.hoursRequired||0} additional hours added to next test requirement`}
              </div>
            </div>
          )}
        </div>

        <Btn onClick={handleSubmit} disabled={busy} style={{width:"100%",fontSize:15}}>
          {busy?"Recording…":`Record ${code} Exam`}
        </Btn>
      </Card>
    </div>
  );
}

// ─── Members View (Manager role) ─────────────────────────────────────────────
// ─── Email members (Members / Students tab, staff only) ──────────────────────
// Nothing is sent from the app: it opens the person's own mail app or Gmail with the addresses in BCC
// (so members never see each other's addresses). Long lists are split into batches that fit in a link.
const CLUB_GMAIL = "umnkarate@gmail.com";
const MAIL_SUBJECTS = ["Club merchandise", "Club meeting", "Club get-together"];
const isMailable = e => /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(String(e || "").trim());
function mailLink(kind, acct, addrs, subject, body) {
  const q = encodeURIComponent;
  const mt = `mailto:?bcc=${q(addrs.join(","))}&subject=${q(subject)}&body=${q(body)}`;
  if (kind === "mailto") return mt;
  // Gmail app on iPhone/iPad: its own URL scheme opens a new message with everything filled in
  if (kind === "gmailapp") return `googlegmail:///co?bcc=${q(addrs.join(","))}&subject=${q(subject)}&body=${q(body)}`;
  return `https://mail.google.com/mail/?view=cm&fs=1${acct ? `&authuser=${q(acct)}` : ""}&bcc=${q(addrs.join(","))}&su=${q(subject)}&body=${q(body)}`;
}
// Greedy split so every link stays under ~1900 characters (browser/mail-app limit)
function mailBatches(kind, acct, addrs, subject, body, limit = 1900) {
  const out = []; let cur = [];
  for (const a of addrs) {
    if (cur.length && mailLink(kind, acct, [...cur, a], subject, body).length > limit) { out.push(cur); cur = []; }
    cur.push(a);
  }
  if (cur.length) out.push(cur);
  return out;
}
function EmailMembersModal({ members, profile, onClose, showToast }) {
  const [mode, setMode] = useState("active");        // active | all | selected
  const [picked, setPicked] = useState({});          // { [id]: true }
  const [q, setQ] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [via, setVia] = useState(() => { try { const v = localStorage.getItem("emailVia"); return ["mailto","gmailapp","gmail","club"].includes(v) ? v : "mailto"; } catch { return "mailto"; } });   // mailto | gmailapp | gmail | club
  const pickVia = v => { setVia(v); try { localStorage.setItem("emailVia", v); } catch { /* private mode */ } };
  const isIOS = typeof navigator !== "undefined" && (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
  const lastOf = n => (n || "").trim().split(" ").slice(-1)[0] || "";
  const list = [...members].sort((a, b) => lastOf(a.name).localeCompare(lastOf(b.name)) || (a.name || "").localeCompare(b.name || ""));
  const base = mode === "active" ? list.filter(m => m.isActive !== false) : mode === "all" ? list : list.filter(m => picked[m.id]);
  const seen = new Set(); const addrs = [];
  base.forEach(m => { const e = String(m.email || "").trim(); if (isMailable(e) && !seen.has(e.toLowerCase())) { seen.add(e.toLowerCase()); addrs.push(e); } });
  const noEmail = base.filter(m => !isMailable(m.email)).length;
  // Android's Gmail app is the usual handler for mailto links, so "Gmail app" uses mailto there
  const kind = via === "mailto" ? "mailto" : via === "gmailapp" ? (isIOS ? "gmailapp" : "mailto") : "gmail";
  const acct = via === "club" ? CLUB_GMAIL : (isMailable(profile?.email) ? profile.email : "");
  const batches = mailBatches(kind, acct, addrs, subject.trim(), body);
  const shown = q.trim() ? list.filter(m => (m.name || "").toLowerCase().includes(q.trim().toLowerCase())) : list;
  const open = batch => {
    if (!subject.trim()) { showToast("Add a subject first", "error"); return; }
    const url = mailLink(kind, acct, batch, subject.trim(), body);
    if (kind === "mailto") window.open(url);
    else if (kind === "gmailapp") window.location.href = url;   // custom app links must be a direct navigation (works from a Home Screen app)
    else window.open(url, "_blank", "noopener,noreferrer");
  };
  const signIn = () => window.open(`https://mail.google.com/mail/${acct ? `?authuser=${encodeURIComponent(acct)}` : ""}`, "_blank", "noopener,noreferrer");
  const copy = () => navigator.clipboard?.writeText(addrs.join(", ")).then(() => showToast(`${addrs.length} addresses copied`)).catch(() => showToast("Copy not supported", "error"));
  const pill = (on) => ({ flex: 1, background: on ? "rgba(200,160,74,0.25)" : "rgba(255,255,255,0.05)", border: on ? "1px solid rgba(200,160,74,0.6)" : "1px solid rgba(255,255,255,0.1)", borderRadius: 8, color: on ? "#C8A04A" : "#ccc", padding: "7px 4px", cursor: "pointer", fontSize: 12, fontWeight: 700, fontFamily: "inherit" });
  const lbl = { display: "block", fontSize: 12, color: "#C8A04A", margin: "12px 0 6px", fontWeight: 600, letterSpacing: "0.08em", textTransform: "uppercase" };
  const nActive = members.filter(m => m.isActive !== false).length;
  return (
    <Modal title="✉ Email members" onClose={onClose}>
      <label style={{ ...lbl, marginTop: 0 }}>To</label>
      <div style={{ display: "flex", gap: 6 }}>
        {[["active", `Active (${nActive})`], ["all", `Everyone (${members.length})`], ["selected", "Selected"]].map(([k, l]) => (
          <button key={k} onClick={() => setMode(k)} style={pill(mode === k)}>{l}</button>
        ))}
      </div>
      {mode === "selected" && (
        <div style={{ marginTop: 8 }}>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search name…" aria-label="Search members" style={{ width: "100%", boxSizing: "border-box", background: "rgba(255,255,255,0.08)", border: "1px solid rgba(255,255,255,0.15)", borderRadius: 8, padding: "8px 12px", color: "#fff", fontSize: 13, fontFamily: "inherit", marginBottom: 6 }} />
          <div style={{ display: "flex", gap: 6, marginBottom: 6 }}>
            <button onClick={() => setPicked(Object.fromEntries(list.filter(m => m.isActive !== false).map(m => [m.id, true])))} style={pill(false)}>All active</button>
            <button onClick={() => setPicked(Object.fromEntries(list.filter(m => m.isActive === false).map(m => [m.id, true])))} style={pill(false)}>All inactive</button>
            <button onClick={() => setPicked({})} style={pill(false)}>Clear</button>
          </div>
          <div style={{ maxHeight: 220, overflowY: "auto", border: "1px solid rgba(255,255,255,0.1)", borderRadius: 8 }}>
            {shown.map(m => {
              const ok = isMailable(m.email);
              return (
                <label key={m.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "7px 10px", borderBottom: "1px solid rgba(255,255,255,0.05)", fontSize: 13, color: ok ? "#fff" : "#777", cursor: ok ? "pointer" : "not-allowed" }}>
                  <input type="checkbox" disabled={!ok} checked={!!picked[m.id] && ok} onChange={e => setPicked(p => ({ ...p, [m.id]: e.target.checked }))} aria-label={`Select ${m.name}`} style={{ width: 18, height: 18, accentColor: "#C8A04A" }} />
                  <span style={{ flex: 1 }}>{m.name}</span>
                  {m.isActive === false && <span style={{ fontSize: 10, color: "#9ca3af" }}>inactive</span>}
                  {!ok && <span style={{ fontSize: 10, color: "#f87171" }}>no email</span>}
                </label>
              );
            })}
          </div>
        </div>
      )}
      <div style={{ fontSize: 12, color: "#ddd", marginTop: 8 }}>
        {addrs.length} recipient{addrs.length !== 1 ? "s" : ""}{noEmail ? ` · ${noEmail} without a valid email skipped` : ""} · sent as BCC, so addresses stay private
      </div>

      <label style={lbl}>Subject</label>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
        {MAIL_SUBJECTS.map(t => <button key={t} onClick={() => setSubject(t)} style={{ ...pill(subject === t), flex: "0 0 auto", padding: "5px 10px", fontSize: 11 }}>{t}</button>)}
      </div>
      <input value={subject} onChange={e => setSubject(e.target.value)} placeholder="Subject" aria-label="Subject" maxLength={150} style={{ width: "100%", boxSizing: "border-box", background: "rgba(255,255,255,0.08)", border: "1px solid rgba(255,255,255,0.15)", borderRadius: 8, padding: "10px 14px", color: "#fff", fontSize: 14, fontFamily: "inherit" }} />
      <label style={lbl}>Message (optional)</label>
      <textarea value={body} onChange={e => setBody(e.target.value)} rows={4} placeholder="You can also write it in your mail app" aria-label="Message" maxLength={1000} style={{ width: "100%", boxSizing: "border-box", background: "rgba(255,255,255,0.08)", border: "1px solid rgba(255,255,255,0.15)", borderRadius: 8, padding: "10px 14px", color: "#fff", fontSize: 14, fontFamily: "inherit", resize: "vertical" }} />

      <label style={lbl}>Send with</label>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
        {[["mailto", "My mail app"], ["gmailapp", "Gmail app"], ["gmail", "Gmail website"], ["club", `Web: ${CLUB_GMAIL}`]].map(([k, l]) => (
          <button key={k} onClick={() => pickVia(k)} style={{ ...pill(via === k), fontSize: 11 }}>{l}</button>
        ))}
      </div>
      {via === "gmailapp" && <div style={{ fontSize: 11, color: "#bbb", marginTop: 6 }}>Opens a new message in the Gmail app. To send from {CLUB_GMAIL}, tap the From line in the message (the account must be added in the Gmail app).</div>}
      {(via === "gmail" || via === "club") && (
        <div style={{ fontSize: 11, color: "#bbb", marginTop: 6 }}>
          Gmail must already be signed in{via === "club" ? ` to ${CLUB_GMAIL}` : ""} in the same browser this app is open in (an installed app/home-screen icon does not share your Google sign-in). If the draft still comes up empty, use <strong>Copy addresses</strong> and paste them into the BCC box of a new Gmail message, or make Gmail your browser's email app and choose <strong>My mail app</strong>.
          <div><button onClick={signIn} style={{ marginTop: 6, background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.15)", borderRadius: 8, color: "#C8A04A", padding: "6px 10px", cursor: "pointer", fontSize: 12, fontWeight: 700, fontFamily: "inherit" }}>Sign in to Gmail first ↗</button></div>
        </div>
      )}

      <div style={{ marginTop: 16 }}>
        {batches.length <= 1
          ? <Btn disabled={!addrs.length} onClick={() => open(addrs)} style={{ width: "100%" }}>✉ Open email{addrs.length ? ` (${addrs.length})` : ""}</Btn>
          : <div>
              <div style={{ fontSize: 12, color: "#fde047", marginBottom: 6 }}>Too many addresses for one email — send {batches.length} batches:</div>
              {batches.map((b, i) => <Btn key={i} onClick={() => open(b)} style={{ width: "100%", marginBottom: 6 }}>✉ Batch {i + 1} of {batches.length} ({b.length})</Btn>)}
            </div>}
        <Btn variant="ghost" disabled={!addrs.length} onClick={copy} style={{ width: "100%", marginTop: 6 }}>📋 Copy addresses</Btn>
      </div>
    </Modal>
  );
}

// ─── Dan registration: AAKF + WTKF forms ──────────────────────────────────────
// One `danRegistrations/{uid}_{rank}` document per member per Dan rank passed. Staff manage the numbers, fees and
// exam details; the member (or staff) fills in the form information. PDFs are drawn onto the federations' own forms.
const DAN_FEES = { aakf: 50, wtkf: 100 };
const DAN_PAY_METHODS = ["check", "cash", "venmo", "cashapp", "zelle", "paypal", "other"];
const DAN_REQUIRED = ["citizenship", "sex", "occupation", "address", "yrs", "mos", "city", "country"];
const ordinal = n => ({ 1: "1st", 2: "2nd", 3: "3rd" }[n] || `${n}th`);
const danRankLabel = idx => `${BELT_LEVELS[idx]?.kyu || "Dan"} (${ordinal(idx - 8)} Dan)`;
const danInfoComplete = info => DAN_REQUIRED.every(k => String(info?.[k] ?? "").trim() !== "");
const newDanFee = amount => ({ paid: false, method: "", ref: "", date: "", amount });
async function ensureDanReg(db, student, rank, base = {}) {
  const ref = doc(db, "danRegistrations", `${student.id}_${rank}`);
  const snap = await getDoc(ref);
  if (snap.exists()) {   // already there: only bring the exam details up to date
    const upd = {};
    if (base.examDate) upd.examDate = base.examDate;
    if (base.eventId) upd.eventId = base.eventId;
    if (base.examiners) upd.examiners = base.examiners;
    if (Object.keys(upd).length) await updateDoc(ref, { ...upd, updatedAt: serverTimestamp() });
    return false;
  }
  const info = { city: "Minneapolis", country: "USA" };
  if (base.fromIdx != null && base.fromIdx < 9) { info.formerKyu = BELT_CODES[base.fromIdx] || ""; }
  if (base.fromDate) info.formerDate = base.fromDate;
  await setDoc(ref, { uid: student.id, name: student.name || "", rank, examDate: base.examDate || "", eventId: base.eventId || "", examiners: base.examiners || "",
    aakfNo: "", wtkfNo: "", aakfFee: newDanFee(DAN_FEES.aakf), wtkfFee: newDanFee(DAN_FEES.wtkf), sentAakf: "", sentWtkf: "", info, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
  await logAudit(db, { type: "member", id: student.id, name: student.name }, [{ label: `Dan registration (${danRankLabel(rank)}) created` }]);
  return true;
}
function useDanRegs(db, uid) {
  const [regs, setRegs] = useState(null);
  const load = useCallback(async () => {
    try {
      const snap = await getDocs(query(collection(db, "danRegistrations"), where("uid", "==", uid)));
      setRegs(snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => a.rank - b.rank));
    } catch (e) { setRegs([]); }
  }, [db, uid]);
  useEffect(() => { load(); }, [load]);
  return [regs, load];
}

// PDF: draw the member's details onto the original form (positions measured from the federations' blank forms)
const pdfSafe = s => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^\x20-\x7E]/g, "?");   // standard PDF fonts: plain Latin only
const dmy = iso => { const d = normDateText(iso); return d ? `${d.slice(8)}.${d.slice(5, 7)}.${d.slice(0, 4)}` : ""; };
const usDate = iso => { const d = normDateText(iso); return d ? `${d.slice(5, 7)}/${d.slice(8)}/${d.slice(0, 4)}` : ""; };
function danFormValues(reg, member) {
  const info = reg.info || {};
  const parts = String(member?.name || reg.name || "").trim().split(/\s+/).filter(Boolean);
  const first = parts[0] || "", last = parts.length > 1 ? parts[parts.length - 1] : "", middle = parts.slice(1, -1).join(" ");
  const ex = normDateText(reg.examDate) || "";
  return { first, middle, last, full: parts.join(" "), rank: danRankLabel(reg.rank), examiners: reg.examiners || "", ex,
    dob: usDate(member?.dob), email: member?.email || "", info };
}
// Blank federation forms live in public/dan-forms/ and are cached on the device after the first load (works offline after that)
async function loadDanTemplate(kind) {
  const url = `/dan-forms/${kind}.pdf`;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error("HTTP " + res.status);
    const buf = await res.clone().arrayBuffer();
    if (new Uint8Array(buf.slice(0, 5)).join() !== "37,80,68,70,45") throw new Error("not a PDF");   // a host fallback page would be HTML
    try { await (await caches.open("dan-forms-v1")).put(url, res); } catch (e) { /* caching is optional */ }
    return new Uint8Array(buf);
  } catch (e) {
    try { const hit = await (await caches.open("dan-forms-v1")).match(url); if (hit) return new Uint8Array(await hit.arrayBuffer()); } catch (e2) { /* fall through */ }
    throw new Error("Blank form not available. Connect to the internet once to download it.");
  }
}
async function buildDanPdf(kind, reg, member) {
  const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
  const bytes = await loadDanTemplate(kind);
  const pdf = await PDFDocument.load(bytes);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.getPage(0), H = page.getHeight();
  const put = (t, x, yTop, size = 10, maxW) => {
    t = pdfSafe(t); if (!t) return;
    let s = size; if (maxW) while (font.widthOfTextAtSize(t, s) > maxW && s > 5) s -= 0.5;
    page.drawText(t, { x, y: H - yTop, size: s, font, color: rgb(0.05, 0.1, 0.45) });
  };
  const v = danFormValues(reg, member), i = v.info;
  if (kind === "aakf") {
    put(v.full, 108, 151, 11, 235); put(v.rank, 172, 173, 11, 170); put(v.examiners, 158, 195, 11, 185);
    if (v.ex) { put(v.ex.slice(5, 7), 176, 217, 11); put(v.ex.slice(8), 211, 217, 11); put(v.ex.slice(0, 4), 243, 217, 11); }
  } else {
    const today = getLocalToday();
    put(dmy(today), 418, 157, 10);
    put([v.last, v.middle, v.first].filter(Boolean).join(", "), 60, 258, 11, 300);
    put(i.citizenship, 385, 258, 10, 115); put(v.rank, 415, 306, 9, 85);
    put(v.dob, 60, 349, 10, 105); put(i.sex, 190, 349, 10, 55); put(i.occupation, 255, 349, 9, 115); put(v.email, 385, 349, 8, 118);
    put(i.address, 60, 395, 10, 470);
    put(i.yrs, 80, 450, 10); put(i.mos, 140, 450, 10);
    put(i.formerKyu, 211, 433, 10); put(i.formerDan, 211, 447, 10);
    put(dmy(i.formerDate), 268, 451, 9, 100); put(i.formerRegNo, 400, 450, 9, 95);
    put(dmy(v.ex), 60, 505, 11); put(i.city, 255, 505, 11, 115); put(i.country, 385, 505, 11, 115);
    put(v.examiners, 75, 592, 10, 170);
  }
  return pdf.save();
}
// Hand the PDF to the device: share sheet where available (phones), else a download; or open it to print
async function savePdf(bytes, filename, { print = false } = {}) {
  const blob = new Blob([bytes], { type: "application/pdf" });
  if (!print && typeof File !== "undefined") {
    const file = new File([blob], filename, { type: "application/pdf" });
    if (navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title: filename }); return "shared"; }
      catch (e) { if (e?.name === "AbortError") return "cancelled"; }   // blocked or unsupported: fall back to a download
    }
  }
  const url = URL.createObjectURL(blob);
  if (print) window.open(url, "_blank");
  else { const a = document.createElement("a"); a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove(); }
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return "done";
}
async function danPdfAction(kind, reg, member, showToast, print) {
  try {
    const bytes = await buildDanPdf(kind, reg, member);
    const v = danFormValues(reg, member);
    const r = await savePdf(bytes, `${(v.last || "member")}-${v.first}-${kind.toUpperCase()}-${BELT_CODES[reg.rank]}.pdf`.replace(/[^\w.-]+/g, "_"), { print });
    if (r === "done" && !print) showToast(`${kind.toUpperCase()} form saved`);
  } catch (e) { showToast("Couldn't create the form: " + e.message, "error"); }
}

function DanRegEditor({ reg, member, staff, db, showToast, onClose, onSaved }) {
  const [f, setF] = useState(() => ({ examDate: reg.examDate || "", examiners: reg.examiners || "", aakfNo: reg.aakfNo || "", wtkfNo: reg.wtkfNo || "",
    aakfFee: { ...newDanFee(DAN_FEES.aakf), ...(reg.aakfFee || {}) }, wtkfFee: { ...newDanFee(DAN_FEES.wtkf), ...(reg.wtkfFee || {}) },
    sentAakf: reg.sentAakf || "", sentWtkf: reg.sentWtkf || "", info: { ...(reg.info || {}) } }));
  const [busy, setBusy] = useState(false);
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  const setInfo = (k, v) => setF(p => ({ ...p, info: { ...p.info, [k]: v } }));
  const setFee = (k, patch) => setF(p => ({ ...p, [k]: { ...p[k], ...patch, ...(patch.paid === true && !p[k].date ? { date: getLocalToday() } : {}) } }));
  const save = async () => {
    const info = Object.fromEntries(Object.entries(f.info).map(([k, v]) => [k, String(v ?? "").trim().slice(0, 150)]));
    setBusy(true);
    try {
      const ref = doc(db, "danRegistrations", reg.id);
      if (!staff) await updateDoc(ref, { info, updatedAt: serverTimestamp() });
      else {
        const upd = { examDate: f.examDate, examiners: f.examiners.trim().slice(0, 150), aakfNo: f.aakfNo.trim().slice(0, 40), wtkfNo: f.wtkfNo.trim().slice(0, 40),
          aakfFee: f.aakfFee, wtkfFee: f.wtkfFee, sentAakf: f.sentAakf, sentWtkf: f.sentWtkf, info, updatedAt: serverTimestamp() };
        await updateDoc(ref, upd);
        const L = `Dan registration (${danRankLabel(reg.rank)})`, ch = [];
        const cmp = (label, a, b) => { if (String(a || "") !== String(b || "")) ch.push({ label: `${L}: ${label}`, from: a || "—", to: b || "—" }); };
        cmp("exam date", reg.examDate, upd.examDate); cmp("examiners", reg.examiners, upd.examiners);
        cmp("AAKF no.", reg.aakfNo, upd.aakfNo); cmp("WTKF no.", reg.wtkfNo, upd.wtkfNo);
        cmp("AAKF fee", fmtFee(reg.aakfFee), fmtFee(upd.aakfFee)); cmp("WTKF fee", fmtFee(reg.wtkfFee), fmtFee(upd.wtkfFee));
        cmp("sent to AAKF", reg.sentAakf, upd.sentAakf); cmp("sent to WTKF", reg.sentWtkf, upd.sentWtkf);
        if (JSON.stringify(reg.info || {}) !== JSON.stringify(info)) ch.push({ label: `${L}: form information updated` });
        await logAudit(db, { type: "member", id: reg.uid, name: member?.name || reg.name }, ch);
      }
      showToast("Dan registration saved"); onSaved?.(); onClose();
    } catch (e) { showToast("Couldn't save: " + e.message, "error"); }
    setBusy(false);
  };
  const feeEditor = (k, label) => (
    <div style={{ background: "rgba(255,255,255,0.04)", borderRadius: 10, padding: 10, marginTop: 8 }}>
      <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
        <input type="checkbox" checked={!!f[k].paid} onChange={e => setFee(k, { paid: e.target.checked })} style={{ width: 18, height: 18, accentColor: "#C8A04A" }} /> {label} ${f[k].amount ?? ""} paid
      </label>
      {f[k].paid && <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
        <select value={f[k].method} onChange={e => setFee(k, { method: e.target.value })} aria-label={`${label} payment method`} style={{ flex: 1, background: "rgba(255,255,255,0.08)", color: "#fff", border: "1px solid rgba(255,255,255,0.15)", borderRadius: 8, padding: 8, fontFamily: "inherit" }}>
          <option value="">Method…</option>{DAN_PAY_METHODS.map(m => <option key={m} value={m} style={{ color: "#000" }}>{m}</option>)}
        </select>
        <input value={f[k].ref} onChange={e => setFee(k, { ref: e.target.value.slice(0, 40) })} placeholder="Check # / ref" aria-label={`${label} reference`} style={{ flex: 1, background: "rgba(255,255,255,0.08)", color: "#fff", border: "1px solid rgba(255,255,255,0.15)", borderRadius: 8, padding: 8, fontFamily: "inherit" }} />
      </div>}
    </div>
  );
  return (
    <Modal title={`Dan registration · ${danRankLabel(reg.rank)}`} onClose={onClose}>
      {staff && <>
        <div style={{ fontSize: 12, color: "#C8A04A", fontWeight: 700 }}>REGISTRATION (instructors and managers)</div>
        <FInput label="Date of examination" type="date" value={f.examDate} onChange={e => set("examDate", e.target.value)} />
        <FInput label="Examiner(s)" value={f.examiners} onChange={e => set("examiners", e.target.value)} placeholder="Sensei Lee; Sensei Park" maxLength={150} />
        <FInput label="AAKF rank registration no." value={f.aakfNo} onChange={e => set("aakfNo", e.target.value)} maxLength={40} />
        <FInput label="WTKF no." value={f.wtkfNo} onChange={e => set("wtkfNo", e.target.value)} maxLength={40} placeholder="Not assigned yet" />
        {feeEditor("aakfFee", "AAKF fee")}
        {feeEditor("wtkfFee", "WTKF fee")}
        <FInput label="Sent to AAKF (date)" type="date" value={f.sentAakf} onChange={e => set("sentAakf", e.target.value)} />
        <FInput label="Sent to WTKF (date)" type="date" value={f.sentWtkf} onChange={e => set("sentWtkf", e.target.value)} />
        <div style={{ borderTop: "1px solid rgba(255,255,255,0.1)", margin: "14px 0 6px" }} />
      </>}
      <div style={{ fontSize: 12, color: "#C8A04A", fontWeight: 700 }}>FORM INFORMATION</div>
      <div style={{ fontSize: 11, color: "#bbb", margin: "4px 0 6px" }}>Name, date of birth, email, rank, exam date and examiners come from the record. Required fields are marked *.</div>
      <FInput label="Citizenship *" value={f.info.citizenship || ""} onChange={e => setInfo("citizenship", e.target.value)} />
      <FSelect label="Sex *" value={f.info.sex || ""} onChange={e => setInfo("sex", e.target.value)}>
        <option value="">Select…</option><option>Male</option><option>Female</option><option>Other</option>
      </FSelect>
      <FInput label="Occupation *" value={f.info.occupation || ""} onChange={e => setInfo("occupation", e.target.value)} />
      <FInput label="Address (street, city, country) *" value={f.info.address || ""} onChange={e => setInfo("address", e.target.value)} />
      <div style={{ display: "flex", gap: 8 }}>
        <div style={{ flex: 1 }}><FInput label="Karate experience: years *" type="number" min="0" max="99" value={f.info.yrs ?? ""} onChange={e => setInfo("yrs", e.target.value)} /></div>
        <div style={{ flex: 1 }}><FInput label="Months *" type="number" min="0" max="11" value={f.info.mos ?? ""} onChange={e => setInfo("mos", e.target.value)} /></div>
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <div style={{ flex: 1 }}><FInput label="Former rank: Kyu" value={f.info.formerKyu || ""} onChange={e => setInfo("formerKyu", e.target.value)} /></div>
        <div style={{ flex: 1 }}><FInput label="or Dan" value={f.info.formerDan || ""} onChange={e => setInfo("formerDan", e.target.value)} /></div>
      </div>
      <FInput label="Date former rank received" type="date" value={f.info.formerDate || ""} onChange={e => setInfo("formerDate", e.target.value)} />
      <FInput label="Former registration no. (Dan rank only)" value={f.info.formerRegNo || ""} onChange={e => setInfo("formerRegNo", e.target.value)} />
      <div style={{ display: "flex", gap: 8 }}>
        <div style={{ flex: 1 }}><FInput label="Exam city *" value={f.info.city || ""} onChange={e => setInfo("city", e.target.value)} /></div>
        <div style={{ flex: 1 }}><FInput label="Exam country *" value={f.info.country || ""} onChange={e => setInfo("country", e.target.value)} /></div>
      </div>
      <Btn disabled={busy} onClick={save} style={{ width: "100%", marginTop: 14 }}>{busy ? "Saving…" : "Save"}</Btn>
    </Modal>
  );
}

function DanRegCard({ reg, member, staff, isInstructor, db, showToast, onChange }) {
  const [edit, setEdit] = useState(false);
  const complete = danInfoComplete(reg.info);
  const pill = (txt, good) => <span style={{ fontSize: 11, padding: "2px 9px", borderRadius: 10, whiteSpace: "nowrap", background: good ? "rgba(74,222,128,0.15)" : "rgba(253,224,71,0.15)", color: good ? "#4ade80" : "#fde047" }}>{txt}</span>;
  const feeTxt = (fee, name) => fee?.paid ? `Paid${fee.date ? " · " + fee.date : ""}${fee.method ? " · " + fee.method : ""}${fee.ref ? " #" + fee.ref : ""}` : "Unpaid";
  const row = (label, right) => <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "7px 0", borderTop: "1px solid rgba(255,255,255,0.07)", fontSize: 13 }}><span>{label}</span><span style={{ textAlign: "right" }}>{right}</span></div>;
  const btn = { flex: 1, background: "rgba(255,255,255,0.06)", border: "1px solid rgba(255,255,255,0.15)", borderRadius: 8, color: "#fff", padding: "8px 4px", cursor: "pointer", fontSize: 12, fontWeight: 700, fontFamily: "inherit" };
  return (
    <Card style={{ marginBottom: 14 }}>
      <div style={{ fontWeight: 700, fontSize: 15 }}>🥋 Dan registration · {danRankLabel(reg.rank)}</div>
      <div style={{ fontSize: 12, color: "#bbb", margin: "2px 0 6px" }}>{reg.examDate ? `Exam ${reg.examDate}` : "Exam date not set"}{reg.examiners ? ` · Examiners: ${reg.examiners}` : ""}</div>
      {row("AAKF rank registration no.", reg.aakfNo || <span style={{ color: "#bbb" }}>—</span>)}
      {row("WTKF no.", reg.wtkfNo || <span style={{ color: "#bbb" }}>Not assigned yet</span>)}
      {row(`AAKF fee $${reg.aakfFee?.amount ?? DAN_FEES.aakf}`, pill(feeTxt(reg.aakfFee), !!reg.aakfFee?.paid))}
      {row(`WTKF fee $${reg.wtkfFee?.amount ?? DAN_FEES.wtkf}`, pill(feeTxt(reg.wtkfFee), !!reg.wtkfFee?.paid))}
      {row("Form information", pill(complete ? "Complete" : "Needs info", complete))}
      {row("Sent to federations", <span style={{ fontSize: 12 }}>AAKF {reg.sentAakf || "—"} · WTKF {reg.sentWtkf || "—"}</span>)}
      {!complete && <div style={{ fontSize: 11, color: "#fde047", marginTop: 6 }}>Some form fields are still empty and will print blank.</div>}
      <div style={{ display: "flex", gap: 6, marginTop: 10 }}>
        <button onClick={() => danPdfAction("aakf", reg, member, showToast, false)} style={btn}>Save AAKF form (PDF)</button>
        <button onClick={() => danPdfAction("wtkf", reg, member, showToast, false)} style={btn}>Save WTKF form (PDF)</button>
      </div>
      <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
        <button onClick={() => danPdfAction("aakf", reg, member, showToast, true)} style={btn}>Open AAKF to print</button>
        <button onClick={() => danPdfAction("wtkf", reg, member, showToast, true)} style={btn}>Open WTKF to print</button>
      </div>
      <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
        <button onClick={() => setEdit(true)} style={{ ...btn, color: "#C8A04A" }}>{staff ? "Edit registration details" : "Fill out forms"}</button>
        {isInstructor && <button onClick={async () => { if (!window.confirm("Delete this Dan registration?")) return; await deleteDoc(doc(db, "danRegistrations", reg.id)); await logAudit(db, { type: "member", id: reg.uid, name: member?.name }, [{ label: `Dan registration (${danRankLabel(reg.rank)}) deleted` }]); onChange?.(); }} style={{ ...btn, flex: "0 0 auto", padding: "8px 12px", color: "#f87171" }}>Delete</button>}
      </div>
      {edit && <DanRegEditor reg={reg} member={member} staff={staff} db={db} showToast={showToast} onClose={() => setEdit(false)} onSaved={onChange} />}
    </Card>
  );
}
// All of a member's Dan registrations (renders nothing when there are none). `staff` = instructor or manager.
function DanRegSection({ db, member, staff, isInstructor, showToast }) {
  const [regs, reload] = useDanRegs(db, member.id);
  const [busy, setBusy] = useState(false);
  const canCreate = isInstructor && (member.beltIndex || 0) >= 9 && regs && !regs.some(r => r.rank === member.beltIndex);
  if (!regs || (!regs.length && !canCreate)) return null;
  return (
    <div>
      {regs.map(r => <DanRegCard key={r.id} reg={r} member={member} staff={staff} isInstructor={isInstructor} db={db} showToast={showToast} onChange={reload} />)}
      {canCreate && <Btn variant="ghost" disabled={busy} style={{ width: "100%", marginBottom: 14 }} onClick={async () => { setBusy(true); try { await ensureDanReg(db, member, member.beltIndex, { examDate: member.beltAchievedDate || "" }); await reload(); } catch (e) { showToast("Couldn't create: " + e.message, "error"); } setBusy(false); }}>+ Create Dan registration ({danRankLabel(member.beltIndex)})</Btn>}
    </div>
  );
}
// Login reminder: shown every time until the member's form information is complete
function DanReminder({ profile, db, showToast }) {
  const [regs, reload] = useDanRegs(db, profile.id);
  const [dismissed, setDismissed] = useState(false);
  const [editing, setEditing] = useState(null);
  const todo = (regs || []).filter(r => !danInfoComplete(r.info));
  if (dismissed || !todo.length) return null;
  if (editing) return <DanRegEditor reg={editing} member={profile} staff={false} db={db} showToast={showToast} onClose={() => setEditing(null)} onSaved={reload} />;
  return (
    <Modal title="🥋 Dan registration" onClose={() => setDismissed(true)}>
      <div style={{ fontSize: 13, color: "#ddd", marginBottom: 10 }}>Congratulations! Please fill in your registration forms so your Dan rank can be registered with the federations.</div>
      {todo.map(r => (
        <div key={r.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 0", borderTop: "1px solid rgba(255,255,255,0.1)", fontSize: 13 }}>
          <span>{danRankLabel(r.rank)}<div style={{ fontSize: 11, color: "#bbb" }}>AAKF ${DAN_FEES.aakf} · WTKF ${DAN_FEES.wtkf}</div></span>
          <span style={{ fontSize: 11, padding: "2px 9px", borderRadius: 10, background: "rgba(253,224,71,0.15)", color: "#fde047" }}>Needs info</span>
        </div>
      ))}
      <Btn onClick={() => setEditing(todo[0])} style={{ width: "100%", marginTop: 12 }}>Fill out forms</Btn>
      <Btn variant="ghost" onClick={() => setDismissed(true)} style={{ width: "100%", marginTop: 8 }}>Remind me next time</Btn>
    </Modal>
  );
}
// Settings (instructors): create a registration for every current Dan holder who has none
function DanBackfillTool({ db, students, showToast }) {
  const [missing, setMissing] = useState(null);
  const [busy, setBusy] = useState(false);
  const scan = useCallback(async () => {
    try {
      const snap = await getDocs(collection(db, "danRegistrations"));
      const have = new Set(snap.docs.map(d => d.id));
      setMissing(students.filter(s => (s.beltIndex || 0) >= 9 && !have.has(`${s.id}_${s.beltIndex}`)));
    } catch (e) { setMissing([]); }
  }, [db, students]);
  useEffect(() => { scan(); }, [scan]);
  if (!missing) return null;
  return (
    <Card style={{ marginBottom: 14 }}>
      <div style={{ fontWeight: 700, color: "#C8A04A", marginBottom: 6 }}>🥋 Dan registrations</div>
      <div style={{ fontSize: 12, color: "#ccc", marginBottom: 10 }}>{missing.length ? `${missing.length} current Dan holder${missing.length > 1 ? "s have" : " has"} no registration yet: ${missing.slice(0, 6).map(s => s.name).join(", ")}${missing.length > 6 ? "…" : ""}.` : "Every current Dan holder has a registration."}</div>
      {missing.length > 0 && <Btn disabled={busy} onClick={async () => {
        setBusy(true); let n = 0;
        for (const s of missing) { try { if (await ensureDanReg(db, s, s.beltIndex, { examDate: s.beltAchievedDate || "" })) n++; } catch (e) { /* skip, reported by count */ } }
        showToast(`${n} Dan registration${n === 1 ? "" : "s"} created`); await scan(); setBusy(false);
      }}>{busy ? "Creating…" : `Create ${missing.length} registration${missing.length > 1 ? "s" : ""}`}</Btn>}
    </Card>
  );
}

// ─── Finance tab (Treasurer / President) ─────────────────────────────────────
// Only members holding a financeAccess/{uid} record (granted by an instructor in Settings) see this tab.
// Bank data comes from Plaid through the /api/plaid/* server functions, and only when someone taps Refresh.
const FIN_INCOME = ["Grant: SAO", "Grant: SSF", "Club dues", "Donations", "Other income"];
const FIN_EXPENSE = ["Training rental", "Room rental", "Insurance", "Testing fees", "AAKF membership: club", "AAKF membership: members",
  "North Central region registrations", "Other services", "Other events and activities"];
const money = n => (n < 0 ? "-" : "") + "$" + Math.abs(Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const tsDate = t => (t && t.toDate ? t.toDate() : null);
const stampText = d => d ? d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) + ", " + d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }) : "never";
async function finApi(path, body = {}) {
  const token = await auth.currentUser.getIdToken();
  const res = await fetch(`/api/plaid/${path}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(j.error || "Request failed"); e.code = j.code; throw e; }
  return j;
}
function loadPlaidLink() {
  if (window.Plaid) return Promise.resolve(window.Plaid);
  return new Promise((ok, no) => {
    const s = document.createElement("script"); s.src = "https://cdn.plaid.com/link/v2/stable/link-initialize.js";
    s.onload = () => ok(window.Plaid); s.onerror = () => no(new Error("Couldn't load Plaid Link")); document.head.appendChild(s);
  });
}
// Forecast: only "expected" entries count. Money lands in its own month; anything overdue lands in the current month.
function finForecast(entries, balance, today, months = 5) {
  const [ty, tm] = today.split("-").map(Number);
  const rows = Array.from({ length: months }, (_, k) => { const d = new Date(ty, tm - 1 + k, 1); const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; return { key, label: d.toLocaleDateString("en-US", { month: "short" }), inn: 0, out: 0, end: 0 }; });
  for (const e of entries) {
    if (e.status !== "expected") continue;
    const key = e.date < today ? rows[0].key : e.date.slice(0, 7);
    const row = rows.find(r => r.key === key); if (!row) continue;
    if (e.type === "income") row.inn += e.amount; else row.out += e.amount;
  }
  let run = Number(balance) || 0, low = null;
  for (const r of rows) { run = Math.round((run + r.inn - r.out) * 100) / 100; r.end = run; if (!low || run < low.end) low = r; }
  return { rows, low };
}
function finTotals(entries) {
  const t = {}; for (const e of entries) if (e.status === "expected") t[e.category] = (t[e.category] || 0) + e.amount; return t;
}
const finLog = (db, profile, text) => addDoc(collection(db, "financeLog"), { actorId: auth.currentUser.uid, actorName: profile.name || "", text: String(text).slice(0, 200), at: serverTimestamp() }).catch(() => {});

function FinanceAccessCard({ db, students, profile, showToast }) {
  const [list, setList] = useState(null);
  const [pick, setPick] = useState("");
  const load = useCallback(async () => { try { const s = await getDocs(collection(db, "financeAccess")); setList(s.docs.map(d => ({ id: d.id, ...d.data() }))); } catch (e) { setList([]); } }, [db]);
  useEffect(() => { load(); }, [load]);
  if (!list) return null;
  const have = new Set(list.map(x => x.id));
  const cands = students.filter(s => s.isActive !== false && !have.has(s.id)).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  const grant = async () => {
    const m = students.find(s => s.id === pick); if (!m) return;
    try { await setDoc(doc(db, "financeAccess", m.id), { uid: m.id, name: m.name || "", grantedBy: auth.currentUser.uid, at: serverTimestamp() }); await finLog(db, profile, `Finance access granted to ${m.name}`); setPick(""); showToast(`${m.name} now has Finance access`); load(); }
    catch (e) { showToast("Couldn't grant access: " + e.message, "error"); }
  };
  const revoke = async x => {
    if (!window.confirm(`Remove Finance access for ${x.name}?`)) return;
    try { await deleteDoc(doc(db, "financeAccess", x.id)); await finLog(db, profile, `Finance access removed for ${x.name}`); showToast("Finance access removed"); load(); }
    catch (e) { showToast("Couldn't remove: " + e.message, "error"); }
  };
  return (
    <Card style={{ marginBottom: 14 }}>
      <div style={{ fontWeight: 700, color: "#C8A04A", marginBottom: 6 }}>💵 Finance access</div>
      <div style={{ fontSize: 12, color: "#ccc", marginBottom: 8 }}>Only these members see the Finance tab (bank balance, transactions, budget). Instructors don't see it unless they are listed here.</div>
      {list.length === 0 && <div style={{ fontSize: 12, color: "#bbb", marginBottom: 8 }}>Nobody has access yet.</div>}
      {list.map(x => <div key={x.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 0", borderTop: "1px solid rgba(255,255,255,0.08)", fontSize: 13 }}><span>{x.name}</span><button onClick={() => revoke(x)} style={{ background: "none", border: "none", color: "#f87171", cursor: "pointer", fontFamily: "inherit" }}>Remove</button></div>)}
      <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
        <select aria-label="Member to give Finance access" value={pick} onChange={e => setPick(e.target.value)} style={{ flex: 1, background: "rgba(255,255,255,0.08)", color: "#fff", border: "1px solid rgba(255,255,255,0.15)", borderRadius: 8, padding: 8, fontFamily: "inherit" }}>
          <option value="">Choose a member…</option>{cands.map(s => <option key={s.id} value={s.id} style={{ color: "#000" }}>{s.name}</option>)}
        </select>
        <Btn onClick={grant} disabled={!pick}>Give access</Btn>
      </div>
    </Card>
  );
}

const finSel = { background: "rgba(255,255,255,0.08)", color: "#fff", border: "1px solid rgba(255,255,255,0.15)", borderRadius: 8, padding: 9, fontFamily: "inherit", fontSize: 13, width: "100%", boxSizing: "border-box" };
const finBtn = { background: "rgba(255,255,255,0.06)", border: "1px solid rgba(255,255,255,0.15)", borderRadius: 8, color: "#fff", padding: "8px 10px", cursor: "pointer", fontSize: 12, fontWeight: 700, fontFamily: "inherit" };
const EMPTY_ENTRY = { type: "expense", category: FIN_EXPENSE[0], desc: "", date: "", amount: "", event: "", status: "expected" };

function FinanceView({ db, profile, showToast }) {
  const [meta, setMeta] = useState(undefined), [entries, setEntries] = useState([]), [txs, setTxs] = useState([]), [logs, setLogs] = useState([]);
  const [busy, setBusy] = useState(""), [form, setForm] = useState(EMPTY_ENTRY), [editId, setEditId] = useState(null), [err, setErr] = useState("");
  const [showAll, setShowAll] = useState(false), [showLog, setShowLog] = useState(false);
  const today = getLocalToday();
  const load = useCallback(async () => {
    try {
      const [m, e, t, l] = await Promise.all([getDoc(doc(db, "financeMeta", "bank")), getDocs(collection(db, "financeEntries")), getDocs(collection(db, "financeTransactions")), getDocs(collection(db, "financeLog"))]);
      setMeta(m.exists() ? m.data() : {});
      setEntries(e.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => a.date.localeCompare(b.date)));
      setTxs(t.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => b.date.localeCompare(a.date)));
      setLogs(l.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (tsDate(b.at)?.getTime() || 0) - (tsDate(a.at)?.getTime() || 0)).slice(0, 30));
    } catch (e) { setMeta({}); showToast("Couldn't load Finance data: " + e.message, "error"); }
  }, [db, showToast]);
  useEffect(() => { load(); }, [load]);

  const openLink = async (reconnect = false, receivedRedirectUri) => {
    setBusy("link");
    try {
      let token = receivedRedirectUri ? localStorage.getItem("finLinkToken") : null;
      if (!token) { token = (await finApi("link-token", { reconnect })).link_token; try { localStorage.setItem("finLinkToken", token); } catch (e) { /* storage blocked */ } }
      const Plaid = await loadPlaidLink();
      Plaid.create({
        token, receivedRedirectUri,
        onSuccess: async (pub, md) => {
          try { try { localStorage.removeItem("finLinkToken"); } catch (e) { /* ignore */ }
            if (reconnect) { await finApi("sync"); } else { await finApi("exchange", { public_token: pub, institution: md?.institution?.name || "" }); await finApi("sync"); }
            showToast("Bank connected"); await load(); }
          catch (e) { showToast(e.message, "error"); }
          setBusy("");
        },
        onExit: () => setBusy(""),
      }).open();
    } catch (e) { showToast(e.message, "error"); setBusy(""); }
  };
  useEffect(() => { if (/oauth_state_id=/.test(window.location.search)) openLink(false, window.location.href); /* returning from the bank's own login page */ }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = async () => {
    setBusy("sync");
    try { const r = await finApi("sync"); showToast(`Bank refreshed: ${r.added} new transaction${r.added === 1 ? "" : "s"}`); await load(); }
    catch (e) { showToast(e.code === "ITEM_LOGIN_REQUIRED" ? "The bank needs you to sign in again. Tap Reconnect." : e.message, "error"); if (e.code === "ITEM_LOGIN_REQUIRED") load(); }
    setBusy("");
  };
  const disconnect = async () => {
    if (!window.confirm("Disconnect the bank? Saved transactions stay; refreshing stops until you connect again.")) return;
    setBusy("disc"); try { await finApi("disconnect"); await load(); } catch (e) { showToast(e.message, "error"); } setBusy("");
  };

  const accounts = meta?.accounts || [];
  const balance = accounts.reduce((s, a) => s + (Number(a.current) || 0), 0);
  const fc = finForecast(entries, balance, today);
  const totals = finTotals(entries);
  const setType = type => setForm(f => ({ ...f, type, category: (type === "income" ? FIN_INCOME : FIN_EXPENSE)[0] }));
  const saveEntry = async () => {
    const amt = Math.round(parseFloat(form.amount) * 100) / 100;
    if (!form.desc.trim()) return setErr("Enter a description");
    if (!(amt > 0)) return setErr("Enter an amount above zero");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(form.date)) return setErr("Pick a date");
    const id = editId || "e" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const old = entries.find(x => x.id === editId);
    const data = { type: form.type, category: form.category, desc: form.desc.trim().slice(0, 120), date: form.date, amount: amt, event: form.event.trim().slice(0, 60), status: form.status, by: profile.name || "", updatedAt: serverTimestamp() };
    if (old?.actual != null && form.status === "done") data.actual = old.actual;
    if (old?.txId && form.status === "done") data.txId = old.txId;
    try { await setDoc(doc(db, "financeEntries", id), data); await finLog(db, profile, `${editId ? "Edited" : "Added"} ${form.type}: ${data.desc} ${money(amt)}`); setForm(EMPTY_ENTRY); setEditId(null); setErr(""); await load(); }
    catch (e) { setErr("Couldn't save: " + e.message); }
  };
  const editEntry = e => { setForm({ type: e.type, category: e.category, desc: e.desc, date: e.date, amount: String(e.amount), event: e.event || "", status: e.status }); setEditId(e.id); setErr(""); };
  const delEntry = async e => {
    if (!window.confirm(`Delete "${e.desc}"?`)) return;
    try { await deleteDoc(doc(db, "financeEntries", e.id)); await finLog(db, profile, `Deleted ${e.type}: ${e.desc} ${money(e.amount)}`); await load(); } catch (x) { showToast(x.message, "error"); }
  };
  const link = async (tx, entryId) => {
    try {
      if (tx.entryId) { await updateDoc(doc(db, "financeEntries", tx.entryId), { status: "expected", actual: deleteField(), txId: deleteField(), updatedAt: serverTimestamp() }).catch(() => {}); }
      if (entryId) { await updateDoc(doc(db, "financeEntries", entryId), { status: "done", actual: Math.abs(tx.amount), txId: tx.id, updatedAt: serverTimestamp() }); await updateDoc(doc(db, "financeTransactions", tx.id), { entryId }); }
      else await updateDoc(doc(db, "financeTransactions", tx.id), { entryId: deleteField() });
      await load();
    } catch (e) { showToast("Couldn't link: " + e.message, "error"); }
  };
  const exportCsv = () => {
    const q = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = ["Date,Description,Amount,Pending,Linked entry", ...txs.map(t => [t.date, t.name, t.amount.toFixed(2), t.pending ? "yes" : "", entries.find(e => e.id === t.entryId)?.desc || ""].map(q).join(","))];
    const url = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
    const a = document.createElement("a"); a.href = url; a.download = `club-bank-transactions-${today}.csv`; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000);
  };

  if (meta === undefined) return <Spinner />;
  const open = entries.filter(e => e.status === "expected");
  const shownTx = showAll ? txs : txs.slice(0, 15);
  const row = { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "7px 0", borderTop: "1px solid rgba(255,255,255,0.08)", fontSize: 13 };
  const sub = { fontSize: 11, color: "#bbb" };
  return (
    <div>
      <h2 style={{ margin: "0 0 14px", fontSize: 22, fontWeight: 800 }}>Finance</h2>
      <Card style={{ marginBottom: 14 }}>
        {!meta.connected ? <>
          <div style={{ fontWeight: 700, marginBottom: 6 }}>Bank not connected</div>
          <div style={{ fontSize: 12, color: "#ccc", marginBottom: 10 }}>Connect the club's U.S. Bank account once (read-only). The account holder signs in on the bank's own page; the app never sees the bank password.</div>
          <Btn disabled={busy === "link"} onClick={() => openLink(false)}>{busy === "link" ? "Opening…" : "Connect bank"}</Btn>
        </> : <>
          {accounts.map(a => <div key={a.id} style={{ marginBottom: 6 }}><div style={sub}>{meta.institution || "Bank"} · {a.name}{a.mask ? ` ····${a.mask}` : ""}</div><div style={{ fontSize: 26, fontWeight: 800 }}>{money(a.current)}</div>{a.available != null && a.available !== a.current && <div style={sub}>Available {money(a.available)}</div>}</div>)}
          {accounts.length === 0 && <div style={{ fontSize: 13, color: "#ccc", marginBottom: 6 }}>No balance yet. Tap Refresh from bank.</div>}
          <div style={sub}>Bank data as of {stampText(tsDate(meta.lastSyncAt))}{meta.lastSyncByName ? ` · by ${meta.lastSyncByName}` : ""}</div>
          <div style={{ ...sub, marginBottom: 10 }}>Updates only when you tap refresh.</div>
          <div style={{ display: "flex", gap: 6 }}>
            {meta.needsRelogin ? <Btn disabled={!!busy} onClick={() => openLink(true)}>Reconnect bank</Btn> : <Btn disabled={!!busy} onClick={refresh}>{busy === "sync" ? "Refreshing…" : "Refresh from bank"}</Btn>}
            <button style={finBtn} onClick={disconnect}>Disconnect</button>
          </div>
        </>}
      </Card>

      <Card style={{ marginBottom: 14 }}>
        <div style={{ fontWeight: 700 }}>Cash flow forecast</div>
        {fc.low && <div style={{ fontSize: 13, margin: "6px 0 8px", color: fc.low.end < 0 ? "#f87171" : "#4ade80" }}>{fc.low.end < 0 ? `Short by ${money(-fc.low.end)} at the lowest point (${fc.low.label}). Add dues or other income to cover it.` : `Balance stays positive. Lowest point ${money(fc.low.end)} in ${fc.low.label}.`}</div>}
        {fc.rows.map(r => <div key={r.key} style={{ marginBottom: 8 }}>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}><b>{r.label}</b><span style={{ color: "#bbb" }}>+{money(r.inn)} / -{money(r.out)}</span></div>
          <div style={{ fontSize: 11, textAlign: "right", color: r.end < 0 ? "#f87171" : "#bbb" }}>End of month {money(r.end)}</div>
        </div>)}
        <div style={sub}>Counts only entries marked Expected. Starts from the last bank balance.</div>
      </Card>

      <Card style={{ marginBottom: 14 }}>
        <div style={{ fontWeight: 700, marginBottom: 8 }}>{editId ? "Edit entry" : "Add entry"}</div>
        <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
          {["income", "expense"].map(t => <button key={t} onClick={() => setType(t)} style={{ ...finBtn, flex: 1, borderColor: form.type === t ? "#C8A04A" : "rgba(255,255,255,0.15)" }}>{t === "income" ? "Income" : "Expense"}</button>)}
        </div>
        <div style={{ display: "grid", gap: 8 }}>
          <select aria-label="Category" value={form.category} onChange={e => setForm(f => ({ ...f, category: e.target.value }))} style={finSel}>{(form.type === "income" ? FIN_INCOME : FIN_EXPENSE).map(c => <option key={c} style={{ color: "#000" }}>{c}</option>)}</select>
          <input aria-label="Description" placeholder="Description" maxLength={120} value={form.desc} onChange={e => { setErr(""); setForm(f => ({ ...f, desc: e.target.value })); }} style={finSel} />
          <div style={{ display: "flex", gap: 8 }}>
            <input aria-label="Date" type="date" value={form.date} onChange={e => { setErr(""); setForm(f => ({ ...f, date: e.target.value })); }} style={finSel} />
            <input aria-label="Amount" type="number" min="0" step="0.01" placeholder="Amount" value={form.amount} onChange={e => { setErr(""); setForm(f => ({ ...f, amount: e.target.value })); }} style={finSel} />
          </div>
          <input aria-label="Event" placeholder="Event (optional)" maxLength={60} value={form.event} onChange={e => setForm(f => ({ ...f, event: e.target.value }))} style={finSel} />
          <select aria-label="Status" value={form.status} onChange={e => setForm(f => ({ ...f, status: e.target.value }))} style={finSel}><option value="expected" style={{ color: "#000" }}>Expected</option><option value="done" style={{ color: "#000" }}>Done (already in the bank)</option></select>
        </div>
        <div style={{ fontSize: 13, color: "#f87171", minHeight: 18, marginTop: 4 }}>{err}</div>
        <div style={{ display: "flex", gap: 6 }}><Btn onClick={saveEntry} style={{ flex: 1 }}>{editId ? "Save changes" : "Add entry"}</Btn>{editId && <button style={finBtn} onClick={() => { setEditId(null); setForm(EMPTY_ENTRY); setErr(""); }}>Cancel</button>}</div>
      </Card>

      <Card style={{ marginBottom: 14 }}>
        <div style={{ fontWeight: 700, marginBottom: 4 }}>Entries ({entries.length})</div>
        {entries.length === 0 && <div style={{ fontSize: 12, color: "#bbb" }}>No entries yet. Add expected income and bills above to build the forecast.</div>}
        {entries.map(e => <div key={e.id} style={row}>
          <div style={{ minWidth: 0 }}><div>{e.desc}</div><div style={sub}>{e.date} · {e.category}{e.event ? ` · ${e.event}` : ""} · {e.status === "done" ? "Done" : "Expected"}</div></div>
          <div style={{ textAlign: "right", whiteSpace: "nowrap" }}><div style={{ fontWeight: 700, color: e.type === "income" ? "#4ade80" : "#fff" }}>{e.type === "income" ? "+" : "-"}{money(e.amount)}</div>
            <button onClick={() => editEntry(e)} style={{ ...sub, background: "none", border: "none", cursor: "pointer", color: "#C8A04A", fontFamily: "inherit" }}>Edit</button>
            <button onClick={() => delEntry(e)} style={{ ...sub, background: "none", border: "none", cursor: "pointer", color: "#f87171", fontFamily: "inherit" }}>Delete</button></div>
        </div>)}
      </Card>

      <Card style={{ marginBottom: 14 }}>
        <div style={{ fontWeight: 700, marginBottom: 4 }}>Expected by category</div>
        {FIN_INCOME.concat(FIN_EXPENSE).map(c => <div key={c} style={row}><span style={{ color: totals[c] ? "#fff" : "#888" }}>{c}</span><b style={{ color: FIN_INCOME.includes(c) && totals[c] ? "#4ade80" : "#fff" }}>{money(totals[c] || 0)}</b></div>)}
      </Card>

      <Card style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}><div style={{ fontWeight: 700 }}>Bank transactions</div><button style={finBtn} onClick={exportCsv} disabled={!txs.length}>Export CSV</button></div>
        {txs.length === 0 && <div style={{ fontSize: 12, color: "#bbb", marginTop: 6 }}>No transactions yet. They appear after you refresh from the bank.</div>}
        {shownTx.map(t => {
          const opts = open.filter(e => (t.amount >= 0) === (e.type === "income"));
          return <div key={t.id} style={{ ...row, alignItems: "flex-start" }}>
            <div style={{ minWidth: 0, flex: 1 }}><div>{t.name}{t.pending ? " (pending)" : ""}</div><div style={sub}>{t.date}</div>
              <select aria-label={`Link ${t.name} to an entry`} value={t.entryId || ""} onChange={e => link(t, e.target.value)} style={{ ...finSel, marginTop: 4, padding: 5, fontSize: 11 }}>
                <option value="" style={{ color: "#000" }}>{t.entryId ? "Unlink entry" : "Link to an entry…"}</option>
                {t.entryId && <option value={t.entryId} style={{ color: "#000" }}>{entries.find(e => e.id === t.entryId)?.desc || "Linked entry"}</option>}
                {opts.map(e => <option key={e.id} value={e.id} style={{ color: "#000" }}>{e.desc} ({money(e.amount)})</option>)}
              </select></div>
            <b style={{ color: t.amount > 0 ? "#4ade80" : "#fff", whiteSpace: "nowrap" }}>{t.amount > 0 ? "+" : ""}{money(t.amount)}</b>
          </div>;
        })}
        {txs.length > 15 && <button style={{ ...finBtn, width: "100%", marginTop: 8 }} onClick={() => setShowAll(s => !s)}>{showAll ? "Show fewer" : `Show all ${txs.length}`}</button>}
      </Card>

      <Card>
        <button onClick={() => setShowLog(s => !s)} style={{ background: "none", border: "none", color: "#fff", fontWeight: 700, cursor: "pointer", fontFamily: "inherit", padding: 0 }}>{showLog ? "▾" : "▸"} Finance activity ({logs.length})</button>
        {showLog && logs.map(l => <div key={l.id} style={row}><span>{l.text}</span><span style={sub}>{l.actorName} · {stampText(tsDate(l.at))}</span></div>)}
      </Card>
    </div>
  );
}

// Change log under a member record or an event (instructors and managers only; collapsed by default)
function AuditLogPanel({ db, type, id }) {
  const [rows, setRows] = useState(null);
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  useEffect(() => {
    let dead = false;
    const load = async () => {
      try {
        const snap = await getDocs(query(collection(db, "auditLog"), where("targetId", "==", id)));
        const list = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(x => x.targetType === type).sort((a, b) => b.id.localeCompare(a.id));
        if (!dead) setRows(list);
      } catch (e) { if (!dead) setRows([]); }
    };
    load();
    auditBus?.addEventListener("audit", load);
    return () => { dead = true; auditBus?.removeEventListener("audit", load); };
  }, [db, type, id]);
  const when = e => {
    const ms = e.at?.toDate ? e.at.toDate().getTime() : e.at?.seconds ? e.at.seconds * 1000 : Number(String(e.id).split("_")[0]);
    return isNaN(ms) ? "" : new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
  };
  const n = rows?.length ?? 0;
  const shown = all ? rows : (rows || []).slice(0, 5);
  return (
    <div style={{marginTop:12,borderTop:"1px solid rgba(255,255,255,0.1)",paddingTop:8}}>
      <div onClick={()=>setOpen(o=>!o)} role="button" aria-expanded={open} style={{display:"flex",justifyContent:"space-between",alignItems:"center",cursor:"pointer",userSelect:"none",fontSize:13,fontWeight:700,color:"#ccc"}}>
        <span>🕘 Change log {rows ? `(${n})` : ""}</span>
        <span style={{transition:"transform 0.2s",display:"inline-block",transform:open?"rotate(0deg)":"rotate(-90deg)"}}>⌄</span>
      </div>
      {open && (
        <div style={{marginTop:6}}>
          {!n && <div style={{fontSize:12,color:"#bbb",padding:"6px 0"}}>No changes logged yet.</div>}
          {shown.map(e => (
            <div key={e.id} style={{padding:"7px 0",borderBottom:"1px solid rgba(255,255,255,0.06)",fontSize:12}}>
              <div style={{color:"#bbb"}}>{when(e)}</div>
              <div style={{fontWeight:700}}>{e.actorName || "Unknown"} <span style={{fontSize:10,fontWeight:600,background:e.actorRole==="instructor"?"rgba(253,224,71,0.15)":"rgba(96,165,250,0.15)",color:e.actorRole==="instructor"?"#fde047":"#60a5fa",padding:"1px 7px",borderRadius:10,marginLeft:4}}>{e.actorRole}</span></div>
              {(e.changes || []).map((c, i) => (
                <div key={i} style={{color:"#ddd",marginTop:2}}>
                  {c.label}{c.from != null && c.to != null ? <>: <span style={{color:"#bbb"}}>{c.from}</span> → <b>{c.to}</b></> : c.to != null ? <>: <b>{c.to}</b></> : null}
                  {c.note && <span style={{color:"#bbb"}}> ({c.note})</span>}
                </div>
              ))}
            </div>
          ))}
          {!all && n > 5 && <div onClick={()=>setAll(true)} role="button" style={{textAlign:"center",fontSize:12,color:"#C8A04A",padding:"8px 0",cursor:"pointer"}}>Show {n - 5} more</div>}
        </div>
      )}
    </div>
  );
}

function MembersView({ profile, students, setStudents, showToast, db, secondaryAuth, dojoSettings, focusId, clearFocus, openMember }) {
  const [selected, setSelected] = useState(null);
  const [inactiveCollapsed, setInactiveCollapsed] = useState(true);   // inactive members start collapsed
  const [editForm, setEditForm] = useState(null);
  useEffect(() => {   // a name tapped elsewhere in the app opens that member's info
    if (!focusId) return;
    const m = students.find(u => u.id === focusId);
    if (m) { setSelected(m); setEditForm(null); }
    clearFocus && clearFocus();
  }, [focusId]); // eslint-disable-line react-hooks/exhaustive-deps
  const [busy, setBusy] = useState(false);
  const [sortBy, setSortBy] = useState("last");
  const [addingNew, setAddingNew] = useState(false);
  useListScroll(!selected && !addingNew);
  const [emailOpen, setEmailOpen] = useState(false);

  const lastName  = n => n?.trim().split(" ").slice(-1)[0]||"";
  const firstName = n => n?.trim().split(" ")[0]||"";
  const roleMarker = s => s.role==="instructor"?"** ":s.role==="manager"?"* ":"";

  const sorted = [...students].sort((a,b)=>{
    if (sortBy==="status") return statusCmp(a, b);
    if (sortBy==="rank")  return (a.beltIndex||0) - (b.beltIndex||0);
    if (sortBy==="first") return firstName(a.name).localeCompare(firstName(b.name));
    return lastName(a.name).localeCompare(lastName(b.name));
  });

  const saveEdit = async () => {
    if (!editForm) return;
    setBusy(true);
    const isSelf = editForm.id === profile.id;
    const updates = isSelf
      // Manager editing themselves: personal info only
      ? { phone: editForm.phone||"", dob: editForm.dob||"" }
      // Manager editing others: membership info only
      : {
          phone: editForm.phone||"",
          dob: editForm.dob||"",
          memberStatus: editForm.memberStatus||"student",
          membershipFeeType: editForm.membershipFeeType||"student_year",
          membershipFee: editForm.membershipFee||{paid:false,method:""},
          membershipFeeWaived: editForm.membershipFeeWaived||false,
          aakfType: editForm.aakfType||"new",
          aakfFee: editForm.aakfFee||{paid:false,method:""},
        };
    try {
      await saveMember(db, editForm.id, updates, { before: students.find(u=>u.id===editForm.id) });
      setStudents(prev=>prev.map(s=>s.id===editForm.id?{...s,...updates}:s));
      showToast("✅ Updated!");
      setSelected({...editForm,...updates});
      setEditForm(null);
    } catch(e) { showToast("Error: "+e.message,"error"); }
    setBusy(false);
  };

  // ── Edit form
  if (editForm) {
    const isSelf = editForm.id === profile.id;
    return (
      <div>
        <button onClick={()=>setEditForm(null)} style={{background:"none",border:"none",color:"#C8A04A",cursor:"pointer",marginBottom:16,fontSize:14}}>← Back</button>
        <h2 style={{margin:"0 0 6px",fontSize:20,fontWeight:800}}>{editForm.name}</h2>
        {isSelf && <InfoBox type="warn">You can only edit your personal info. Contact the instructor to change status or fees.</InfoBox>}
        <Card>
          <FInput label="Phone Number" type="tel" value={editForm.phone||""} onChange={e=>setEditForm(f=>({...f,phone:e.target.value}))} placeholder="(612) 555-0100" />
          <FInput label="Date of Birth" type="date" value={editForm.dob||""} onChange={e=>setEditForm(f=>({...f,dob:e.target.value}))} />
          {!isSelf && (<>
            <FSelect label="Member Status" value={editForm.memberStatus||"student"} onChange={e=>setEditForm(f=>({...f,memberStatus:e.target.value}))}>
              <option value="student">Student</option>
              <option value="alumni">Alumni</option>
              <option value="community">Community</option>
            </FSelect>
            <div style={{borderTop:"1px solid rgba(255,255,255,0.08)",paddingTop:14,marginTop:4}}>
              <div style={{fontSize:12,color:"#C8A04A",fontWeight:700,marginBottom:10,letterSpacing:"0.08em",textTransform:"uppercase"}}>💰 Fees</div>
              <FSelect label="Membership Fee Type" value={editForm.membershipFeeType||"student_year"} onChange={e=>setEditForm(f=>({...f,membershipFeeType:e.target.value}))}>{MEMBERSHIP_FEE_TYPES.map(t=><option key={t.value} value={t.value}>{t.label}</option>)}</FSelect>
              <FeeField label="Membership Fee" value={editForm.membershipFee||{paid:false,method:""}} onChange={v=>setEditForm(f=>({...f,membershipFee:v}))} waived={editForm.membershipFeeWaived||false} onWaive={w=>setEditForm(f=>({...f,membershipFeeWaived:w}))} />
              <FSelect label="AAKF Fee Type" value={editForm.aakfType||"new"} onChange={e=>setEditForm(f=>({...f,aakfType:e.target.value}))}>
                <option value="new">New Member</option>
                <option value="returning">Returning Member</option>
              </FSelect>
              <FeeField label="AAKF Fee" value={editForm.aakfFee||{paid:false,method:""}} onChange={v=>setEditForm(f=>({...f,aakfFee:v}))} />
            </div>
          </>)}
          <Btn onClick={saveEdit} disabled={busy} style={{width:"100%",marginTop:4}}>{busy?"Saving…":"Save"}</Btn>
        </Card>
      </div>
    );
  }

  // ── Detail view
  if (selected) {
    const s = students.find(u=>u.id===selected.id)||selected;
    // Manager can edit students and themselves, but NOT other instructors
    const canEdit = s.id === profile.id || s.role !== "instructor";
    return (
      <div>
        <button onClick={()=>setSelected(null)} style={{background:"none",border:"none",color:"#C8A04A",cursor:"pointer",marginBottom:16,fontSize:14}}>← All Members</button>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:14}}>
          <h2 style={{margin:0,fontSize:20,fontWeight:800}}>{roleMarker(s)}{s.name}</h2>
          {canEdit
            ? <Btn variant="ghost" onClick={()=>setEditForm({...s})} style={{fontSize:12,padding:"6px 14px"}}>Edit</Btn>
            : <span style={{fontSize:11,color:"#bbb"}}>Instructor — view only</span>
          }
        </div>
        <Card style={{marginBottom:12}}>
          <BeltBadge beltIndex={s.beltIndex||0} size="lg" />
        </Card>
        <Card>
          <div style={{fontWeight:700,color:"#C8A04A",marginBottom:10}}>👤 Membership</div>
          {[
            ["Email", s.email||"—"],
            ["Phone", s.phone||"—"],
            ["Date of Birth", s.dob||"—"],
            ["Status", s.memberStatus ? s.memberStatus.charAt(0).toUpperCase()+s.memberStatus.slice(1) : "Student"],
            ["App Role", s.role==="instructor"?"** Instructor":s.role==="manager"?"* Manager":"Student"],
            ["Member Since", s.joinDate||"—"],
          ].map(([l,v])=>(
            <div key={l} style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",padding:"5px 0",borderBottom:"1px solid rgba(255,255,255,0.06)",fontSize:13}}>
              <span style={{color:"#ccc",flexShrink:0}}>{l}</span>
              <span style={{color:"#fff",wordBreak:"break-all",textAlign:"right",paddingLeft:8}}>{v}</span>
            </div>
          ))}
          {(()=>{
            const isInstr = s.role === "instructor";
            const feeAmt  = !isInstr ? getMembershipFeeAmount(s.membershipFeeType, dojoSettings) : null;
            const aakfRow = !isInstr ? getMemberAakfRow(s, dojoSettings) : null;
            return (
            <div style={{marginTop:10}}>
              {isInstr
              ? <div style={{fontSize:12,color:"#ccc",fontStyle:"italic",padding:"8px 0"}}>Fee not applicable for instructors.</div>
              : (<>
                  <FeeStatusDisplay label={getMembershipFeeLabel(s.membershipFeeType)} amount={feeAmt} fee={s.membershipFee} waived={s.membershipFeeWaived} border />
                  <FeeStatusDisplay label={aakfRow?.label+' (AAKF)'} amount={aakfRow?.amount} fee={s.aakfFee} waived={false} border={false} />
                </>)
            }
            </div>
            );
          })()}
        </Card>
        <DanRegSection db={db} member={s} staff isInstructor={false} showToast={showToast} />
        <AuditLogPanel db={db} type="member" id={s.id} />
      </div>
    );
  }

  // ── Add member (manager can add new members)
  if (addingNew) {
    return <ManagerAddMember db={db} secondaryAuth={secondaryAuth} students={students} setStudents={setStudents} showToast={showToast} onBack={()=>setAddingNew(false)} />;
  }

  // ── List view
  // Non-paying card shown above the list
  const nonPayingSection = <NonPayingMembers students={students} dojoSettings={dojoSettings} openMember={openMember} />;
  const active   = sorted.filter(s => s.isActive !== false);
  const inactive = sorted.filter(s => s.isActive === false);
  const renderCard = s => (
    <Card key={s.id} style={{marginBottom:10,opacity:s.isActive===false?0.6:1}} onClick={()=>setSelected(s)}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
        <div style={{flex:1,minWidth:0}}>
          <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:4}}>
            <span style={{fontWeight:700,fontSize:15}}>{roleMarker(s)&&<span style={{color:"#C8A04A"}}>{roleMarker(s)}</span>}{s.name}</span>
            {s.isActive===false&&<span style={{fontSize:10,background:"rgba(156,163,175,0.2)",color:"#9ca3af",padding:"1px 7px",borderRadius:10,fontWeight:600}}>Inactive</span>}
          </div>
          <BeltBadge beltIndex={s.beltIndex||0} />
        </div>
        <div style={{display:"flex",flexDirection:"column",alignItems:"flex-end",gap:4,marginLeft:14}}>
          <span style={{fontSize:12,fontWeight:700,color:s.membershipFee?.paid?"#4ade80":"#f87171"}}>{s.membershipFee?.paid?"✅":"❌"} Fee</span>
          <span style={{fontSize:12,fontWeight:700,color:s.aakfFee?.paid?"#4ade80":"#f87171"}}>{s.aakfFee?.paid?"✅":"❌"} AAKF</span>
        </div>
      </div>
    </Card>
  );
  return (
    <div>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12}}>
        <h2 style={{margin:0,fontSize:22,fontWeight:800}}>Members ({students.filter(s=>s.isActive!==false).length} active)</h2>
        <div style={{display:"flex",gap:8}}>
          <Btn variant="ghost" onClick={()=>setEmailOpen(true)} style={{fontSize:12,padding:"7px 12px"}}>✉ Email</Btn>
          <Btn onClick={()=>setAddingNew(true)} style={{fontSize:12,padding:"7px 12px"}}>+ Add</Btn>
        </div>
      </div>
      {emailOpen && <EmailMembersModal members={students} profile={profile} showToast={showToast} onClose={()=>setEmailOpen(false)} />}
      <div style={{display:"flex",gap:6,marginBottom:14}}>
        {[["last","Last Name"],["first","First Name"],["rank","Rank"],["status","Status"]].map(([k,l])=>(
          <button key={k} onClick={()=>setSortBy(k)} style={{flex:1,background:sortBy===k?"rgba(200,160,74,0.25)":"rgba(255,255,255,0.05)",border:sortBy===k?"1px solid rgba(200,160,74,0.6)":"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:sortBy===k?"#C8A04A":"#666",padding:"6px 4px",cursor:"pointer",fontSize:11,fontWeight:700,fontFamily:"inherit"}}>{l}</button>
        ))}
      </div>
      <div style={{fontSize:11,color:"#bbb",marginBottom:10}}>** Instructor &nbsp;· &nbsp;* Manager</div>
      {nonPayingSection}
      {active.length>0&&<><div style={{fontSize:11,color:"#4ade80",fontWeight:700,letterSpacing:"0.1em",textTransform:"uppercase",marginBottom:8}}>● Active ({active.length})</div>{sortBy==="status" ? renderStatusGroups(active, renderCard) : active.map(renderCard)}</>}
      {inactive.length>0&&<>
        <div onClick={()=>setInactiveCollapsed(c=>!c)} style={{display:"flex",justifyContent:"space-between",alignItems:"center",cursor:"pointer",userSelect:"none",padding:"6px 0",margin:"10px 0 0",marginBottom:inactiveCollapsed?0:8}}>
          <div style={{fontSize:11,color:"#9ca3af",fontWeight:700,letterSpacing:"0.1em",textTransform:"uppercase"}}>○ Inactive ({inactive.length})</div>
          <span style={{color:"#9ca3af",fontSize:14,transition:"transform 0.2s",display:"inline-block",transform:inactiveCollapsed?"rotate(-90deg)":"rotate(0deg)"}}>⌄</span>
        </div>
        {!inactiveCollapsed && (sortBy==="status" ? renderStatusGroups(inactive, renderCard) : inactive.map(renderCard))}
      </>}
      {students.length===0&&<div style={{color:"#bbb",textAlign:"center",marginTop:40}}>No members yet.</div>}
    </div>
  );
}

// ─── Manager Add Member ───────────────────────────────────────────────────────
function ManagerAddMember({ db, secondaryAuth, students, setStudents, showToast, onBack }) {
  const [form, setForm] = useState({
    name:"", email:"", phone:"", dob:"",
    memberStatus:"student", membershipFeeType:"student",
    membershipFee:{paid:false,method:""}, aakfType:"new",
    aakfFee:{paid:false,method:""}, isActive:true,
  });
  const [busy, setBusy] = useState(false);

  const handleAdd = async () => {
    if (!form.name.trim()||!form.email.trim()) { showToast("Name and email required","error"); return; }
    setBusy(true);
    try {
      const tempPass = "Welcome@"+Math.floor(1000+Math.random()*9000);
      const cred = await createUserWithEmailAndPassword(secondaryAuth, form.email.trim(), tempPass);
      const uid = cred.user.uid;
      const today = getLocalToday();
      const p = {
        name:form.name.trim(), email:form.email.trim(), phone:form.phone.trim(),
        dob:form.dob, role:"student", beltIndex:0,
        joinDate:today, beltAchievedDate:today,
        memberStatus:form.memberStatus, membershipFeeType:form.membershipFeeType,
        membershipFee:form.membershipFee, membershipFeeWaived:form.membershipFeeWaived||false,
        aakfType:form.aakfType, aakfFee:form.aakfFee,
        isActive: form.isActive !== false,
        createdAt:serverTimestamp(),
      };
      await saveMember(db, uid, p, { create: true });
      await sendPasswordResetEmail(secondaryAuth, form.email.trim());
      await signOut(secondaryAuth);
      setStudents(prev=>[...prev,{id:uid,...p}]);
      showToast(`✅ ${form.name} added! Welcome email sent.`);
      onBack();
    } catch(e) {
      showToast(e.code==="auth/email-already-in-use"?"Email already registered":e.message,"error");
    }
    setBusy(false);
  };

  return (
    <div>
      <button onClick={onBack} style={{background:"none",border:"none",color:"#C8A04A",cursor:"pointer",marginBottom:16,fontSize:14}}>← Back</button>
      <h2 style={{margin:"0 0 18px",fontSize:22,fontWeight:800}}>Add Member</h2>
      <Card>
        <FInput label="Full Name" value={form.name} onChange={e=>setForm(f=>({...f,name:e.target.value}))} placeholder="Member's full name" />
        <FInput label="Email" type="email" value={form.email} onChange={e=>setForm(f=>({...f,email:e.target.value}))} placeholder="member@email.com" />
        <FInput label="Phone Number" type="tel" value={form.phone} onChange={e=>setForm(f=>({...f,phone:e.target.value}))} placeholder="(612) 555-0100" />
        <FInput label="Date of Birth" type="date" value={form.dob} onChange={e=>setForm(f=>({...f,dob:e.target.value}))} />
        <FSelect label="Member Status" value={form.memberStatus} onChange={e=>setForm(f=>({...f,memberStatus:e.target.value}))}>
          <option value="student">Student</option>
          <option value="alumni">Alumni</option>
          <option value="community">Community</option>
        </FSelect>
        <div style={{borderTop:"1px solid rgba(255,255,255,0.08)",paddingTop:14,marginTop:4}}>
          <div style={{fontSize:12,color:"#C8A04A",fontWeight:700,marginBottom:10,letterSpacing:"0.08em",textTransform:"uppercase"}}>💰 Fees</div>
          <FSelect label="Membership Fee Type" value={form.membershipFeeType} onChange={e=>setForm(f=>({...f,membershipFeeType:e.target.value}))}>{MEMBERSHIP_FEE_TYPES.map(t=><option key={t.value} value={t.value}>{t.label}</option>)}</FSelect>
          <FeeField label="Membership Fee" value={form.membershipFee} onChange={v=>setForm(f=>({...f,membershipFee:v}))} waived={form.membershipFeeWaived||false} onWaive={w=>setForm(f=>({...f,membershipFeeWaived:w}))} />
          <FSelect label="AAKF Fee Type" value={form.aakfType} onChange={e=>setForm(f=>({...f,aakfType:e.target.value}))}>
            <option value="new">New Member</option>
            <option value="returning">Returning Member</option>
          </FSelect>
          <FeeField label="AAKF Fee" value={form.aakfFee} onChange={v=>setForm(f=>({...f,aakfFee:v}))} />
        </div>
        <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:14,padding:"10px 14px",background:"rgba(255,255,255,0.04)",borderRadius:10,border:"1px solid rgba(255,255,255,0.1)",marginTop:8}}>
          <div style={{flex:1}}><div style={{fontSize:13,fontWeight:600}}>Active Status</div><div style={{fontSize:11,color:"#bbb"}}>New members are Active by default</div></div>
          <div style={{display:"flex",gap:6}}>
            {[true,false].map(v=>(
              <button key={String(v)} type="button" onClick={()=>setForm(f=>({...f,isActive:v}))} style={{background:form.isActive===v?"rgba(200,160,74,0.25)":"rgba(255,255,255,0.05)",border:form.isActive===v?"1px solid rgba(200,160,74,0.6)":"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:form.isActive===v?"#C8A04A":"#666",padding:"6px 12px",cursor:"pointer",fontSize:12,fontWeight:700,fontFamily:"inherit"}}>
                {v?"Active":"Inactive"}
              </button>
            ))}
          </div>
        </div>
        <InfoBox type="info">A welcome email will be sent automatically.</InfoBox>
        <Btn onClick={handleAdd} disabled={busy} style={{width:"100%"}}>{busy?"Adding…":"Add Member & Send Email"}</Btn>
      </Card>
    </div>
  );
}

// ─── Non-Paying Members ───────────────────────────────────────────────────────
// Shared by ReportView (instructor) and MembersView (manager)
function NonPayingMembers({ students, dojoSettings, openMember }) {
  const [expanded, setExpanded] = useState(true);

  const nonPaying = students.filter(s =>
    s.role !== 'instructor' &&
    s.isActive !== false &&
    !s.membershipFeeWaived &&
    !s.membershipFee?.paid
  ).sort((a,b) => a.name.localeCompare(b.name));

  const sendReminder = () => {
    const recipients = nonPaying.filter(s => s.email);
    if (!recipients.length) { alert('No email addresses found for non-paying members.'); return; }
    const bcc     = recipients.map(s => s.email).join(',');
    const subject = encodeURIComponent('Membership Fee Reminder — Traditional Karatedo Academy at UMN');
    const body    = encodeURIComponent(
`Dear Karateka,

This is a friendly reminder that your membership fee for Traditional Karatedo Academy at UMN has not yet been received for the current semester.

Please arrange payment at your earliest convenience. We accept Cash, Venmo, and CashApp.

If you have already paid or have questions about your account, please contact your instructor.

We appreciate your continued commitment to the club and look forward to seeing you on the mat!

Osu!

Traditional Karatedo Academy at UMN`);
    window.open(`mailto:?bcc=${encodeURIComponent(bcc)}&subject=${subject}&body=${body}`);
  };

  return (
    <Card style={{marginBottom:14,border:'1px solid rgba(248,113,113,0.3)'}}>
      {/* Collapsible header */}
      <div onClick={()=>setExpanded(e=>!e)} style={{display:'flex',justifyContent:'space-between',alignItems:'center',cursor:'pointer',marginBottom:expanded?12:0}}>
        <div>
          <span style={{fontWeight:700,color:'#f87171'}}>💰 Non-Paying Active Members</span>
          <span style={{marginLeft:8,background:'rgba(248,113,113,0.2)',color:'#f87171',fontSize:11,fontWeight:700,padding:'1px 8px',borderRadius:10}}>{nonPaying.length}</span>
        </div>
        <span style={{color:'#f87171',fontSize:14,transform:expanded?'rotate(0deg)':'rotate(-90deg)',transition:'transform 0.2s'}}>⌄</span>
      </div>

      {expanded && (<>
        {nonPaying.length === 0 ? (
          <div style={{fontSize:13,color:'#4ade80',textAlign:'center',padding:'10px 0'}}>✅ All active members have paid!</div>
        ) : (<>
          {nonPaying.map(s => {
            const feeAmt = getMembershipFeeAmount(s.membershipFeeType, dojoSettings);
            return (
              <div key={s.id} style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'7px 0',borderBottom:'1px solid rgba(255,255,255,0.06)'}}>
                <div>
                  <div style={{fontSize:13,fontWeight:600,color:'#fff'}}><NameLink id={s.id} openMember={openMember}>{s.name}</NameLink></div>
                  <div style={{fontSize:11,color:'#bbb'}}>{getMembershipFeeLabel(s.membershipFeeType)}</div>
                </div>
                <div style={{textAlign:'right'}}>
                  <div style={{fontSize:13,fontWeight:700,color:'#f87171'}}>{feeAmt ? `$${feeAmt} owed` : 'Unpaid'}</div>
                  <div style={{fontSize:10,color:'#bbb'}}>{s.memberStatus||'student'}</div>
                </div>
              </div>
            );
          })}
          <Btn onClick={sendReminder} variant="danger" style={{width:'100%',marginTop:12,fontSize:12}}>
            📧 Email Reminder to {nonPaying.filter(s=>s.email).length} Member{nonPaying.filter(s=>s.email).length!==1?'s':''}
          </Btn>
        </>)}
      </>)}
    </Card>
  );
}

// ─── Reports ──────────────────────────────────────────────────────────────────
function ReportView({ students, trainingDays, events, dojoSettings, setStudents, openMember }) {
  const [sortBy,           setSortBy]           = useState("points");
  const [sortDir,          setSortDir]          = useState("desc");
  const [search,           setSearch]           = useState("");
  const [selectMode,       setSelectMode]       = useState(false);
  const [selectedIds,      setSelectedIds]      = useState(new Set());
  const [activeCollapsed,  setActiveCollapsed]  = useState(false);
  const [inactiveCollapsed,setInactiveCollapsed]= useState(true);   // inactive members start collapsed

  // ── Period selector (mirrors Dashboard) ────────────────────────────────────
  const defaultMode = (dojoSettings?.semesters?.length > 0) ? "semester"
    : dojoSettings?.yearlyStart ? "yearly" : "alltime";
  const [periodMode,     setPeriodMode]     = useState(defaultMode);
  const [periodSemester, setPeriodSemester] = useState(0);
  const activeRange = getActiveRange(periodMode, dojoSettings, periodSemester);

  // ── Period ranges for per-column breakdown ─────────────────────────────────
  const today = getLocalToday();
  const semesters = dojoSettings?.semesters || [];
  const currentSem = semesters.find(s => today >= s.start && today <= s.end)
    || [...semesters].sort((a,b) => b.start.localeCompare(a.start))[0] || null;
  const yearRange = dojoSettings?.yearlyStart ? getYearlyRange(dojoSettings) : null;

  const lastName  = n => n?.trim().split(" ").slice(-1)[0]||"";
  const firstName = n => n?.trim().split(" ")[0]||"";

  const allRows = [...students].map(s=>{
    const st      = calcStats(s.id,trainingDays,events);
    const semSt   = currentSem
      ? calcStatsForRange(s.id,trainingDays,events,currentSem.start,currentSem.end)
      : null;
    const yearSt  = yearRange
      ? calcStatsForRange(s.id,trainingDays,events,yearRange.start,yearRange.end)
      : null;
    const periodSt = calcStatsForRange(s.id,trainingDays,events,activeRange.start,activeRange.end);
    return {
      ...s, ...st,
      semPts:    semSt?.totalPoints  || 0,
      yearPts:   yearSt?.totalPoints || 0,
      periodPts: periodSt.totalPoints,      // pts for the currently selected period
    };
  });

  const filtered = search
    ? allRows.filter(r=>r.name?.toLowerCase().includes(search.toLowerCase()))
    : allRows;

  // Every comparator is written low→high; "asc" keeps that order, "desc" reverses it.
  const dirMul = sortDir==="asc" ? 1 : -1;
  const sorted = [...filtered].sort((a,b)=>{
    if (sortBy==="status") return statusCmp(a, b, dirMul);
    let cmp = 0;
    if (sortBy==="points") cmp = a.periodPts - b.periodPts;   // uses active period
    else if (sortBy==="rank")  cmp = (a.beltIndex||0) - (b.beltIndex||0);
    else if (sortBy==="last")  cmp = lastName(a.name).localeCompare(lastName(b.name));
    else if (sortBy==="first") cmp = firstName(a.name).localeCompare(firstName(b.name));
    return dirMul * cmp;
  });

  const SORT_OPTS = [["points","Points"],["last","Last Name"],["first","First Name"],["rank","Rank"],["status","Status"]];

  // Build a CSV row for one member
  const memberToCSV = r => {
    const belt = BELT_LEVELS[r.beltIndex||0];
    const escape = v => `"${String(v||"").replace(/"/g,'""')}"`;
    return [
      r.name, r.email||"", r.phone||"", r.dob||"",
      belt?.name||"", belt?.kyu||"",
      r.memberStatus||"student",
      r.membershipFeeType||"student",
      r.membershipFee?.paid?"Yes":"No", r.membershipFee?.method||"",
      r.aakfType||"new",
      r.aakfFee?.paid?"Yes":"No", r.aakfFee?.method||"",
      r.joinDate||"", r.beltAchievedDate||"",
      r.trainingPoints, r.trainingHours.toFixed(1),
      r.eventPoints.toFixed(1), r.totalPoints.toFixed(1),
      r.isActive===false?"Inactive":"Active",
    ].map(escape).join(",");
  };

  const CSV_HEADERS = [
    "Name","Email","Phone","DOB",
    "Belt","Kyu",
    "Member Status",
    "Membership Fee Type","Membership Fee Paid","Membership Fee Method",
    "AAKF Type","AAKF Fee Paid","AAKF Fee Method",
    "Join Date","Belt Achieved Date",
    "Sessions","Hours","Event Points","Total Points","Active Status",
  ].join(",");

  const downloadCSV = (rows, filename) => {
    const csv = [CSV_HEADERS, ...rows.map(memberToCSV)].join("\n");
    const blob = new Blob([csv], { type:"text/csv;charset=utf-8;" });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement("a");
    a.href = url; a.download = filename; a.click();
    URL.revokeObjectURL(url);
  };

  const exportAll      = () => downloadCSV(sorted, `dojo-report-${getLocalToday()}.csv`);
  const exportActive   = () => downloadCSV(sorted.filter(r=>r.isActive!==false), `dojo-active-${getLocalToday()}.csv`);
  const exportInactive = () => downloadCSV(sorted.filter(r=>r.isActive===false),  `dojo-inactive-${getLocalToday()}.csv`);
  const exportSelected = () => {
    const sel = sorted.filter(r=>selectedIds.has(r.id));
    if (!sel.length) { alert("No members selected."); return; }
    downloadCSV(sel, `dojo-selected-${getLocalToday()}.csv`);
    setSelectMode(false); setSelectedIds(new Set());
  };

  const toggleSelect = id => setSelectedIds(prev => {
    const next = new Set(prev);
    next.has(id) ? next.delete(id) : next.add(id);
    return next;
  });

  // Auto-select students with 0 activity in the past 14 days (ignore instructors)
  const selectInactive2Weeks = () => {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 14);
    const cutoffStr = cutoff.toISOString().split("T")[0];
    const qualifying = allRows.filter(r => {
      if (r.role === "instructor") return false;
      const last = getLastActivity(r.id, trainingDays, events);
      return !last || last < cutoffStr;
    });
    setSelectedIds(new Set(qualifying.map(r => r.id)));
    setSelectMode(true);
  };

  // Send encouraging email via mailto to selected members (BCC for privacy)
  const sendEncouragingEmail = () => {
    const recipients = sorted.filter(r => selectedIds.has(r.id) && r.email && r.role !== "instructor");
    if (!recipients.length) { alert("No members with email addresses selected."); return; }
    const bcc  = recipients.map(r => r.email).join(",");
    const subject = encodeURIComponent("We Missed You at Traditional Karatedo Academy at UMN Training!");
    const body = encodeURIComponent(
`Dear Karateka,

We noticed you haven't been at club training recently, and we wanted to reach out personally to let you know — we missed you!

Training is a journey, not a sprint. Whether life has been busy with school, work, or other commitments, we completely understand. What matters is that you know the door is always open and your fellow students are always ready to train alongside you.

Even one class can re-ignite that energy. Come back, bow in, and remember why you started.

We look forward to seeing you at Traditional Karatedo Academy at UMN training very soon.

Osu!

Traditional Karatedo Academy at UMN`);
    window.open(`mailto:?bcc=${encodeURIComponent(bcc)}&subject=${subject}&body=${body}`);
  };

  const copyReport=()=>{
    const activeRows   = sorted.filter(r => r.isActive !== false);
    const inactiveRows = sorted.filter(r => r.isActive === false);
    const formatRow = (r,i,showRank) => {
      const bi=getBeltProgress(r.beltIndex||0,r.joinDate,r.beltAchievedDate,r);
      const rank = showRank ? `#${i+1} ` : "     ";
      return `${rank}${r.name} | ${BELT_LEVELS[r.beltIndex||0].name} | ${r.periodPts.toFixed(0)} pts (${activeRange.label}) | ${r.trainingPoints} sessions | ${r.trainingHours.toFixed(1)}h | Total: ${r.totalPoints.toFixed(0)} pts\n    Progress: ${bi.next?(bi.isYearBased?`${bi.years?.toFixed(1)}/${bi.yearsRequired} yrs`:`${r.trainingHours.toFixed(1)}/${bi.hoursNeeded}h → ${bi.next.name}`):"Max rank"}`;
    };
    const lines=[
      "DOJO TRAINING REPORT",
      `${DOJO_NAME}`,
      `Generated: ${new Date().toLocaleDateString()} | Period: ${activeRange.label}`,
      "",
      `── ACTIVE MEMBERS (${activeRows.length}) ──`,
      ...activeRows.map((r,i)=>formatRow(r,i,true)),
      ...(inactiveRows.length>0 ? [
        "",
        `── INACTIVE MEMBERS (${inactiveRows.length}) ──`,
        ...inactiveRows.map((r,i)=>formatRow(r,i,false)),
      ] : []),
    ].join("\n");
    navigator.clipboard?.writeText(lines).then(()=>alert("Report copied!")).catch(()=>alert("Copy not supported"));
  };

  return (
    <div>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10}}>
        <h2 style={{margin:0,fontSize:22,fontWeight:800}}>Reports</h2>
        <Btn onClick={copyReport} variant="ghost" style={{fontSize:11,padding:"6px 10px"}}>📋 Copy</Btn>
      </div>

      <NonPayingMembers students={students} dojoSettings={dojoSettings} openMember={openMember} />
      {/* Action bar */}
      {!selectMode ? (
        <div style={{marginBottom:14}}>
          <div style={{display:"flex",gap:6,marginBottom:6}}>
            <Btn onClick={exportAll}      variant="ghost" style={{fontSize:11,padding:"6px 8px",flex:1}}>📥 All</Btn>
            <Btn onClick={exportActive}   variant="ghost" style={{fontSize:11,padding:"6px 8px",flex:1}}>📥 Active</Btn>
            <Btn onClick={exportInactive} variant="ghost" style={{fontSize:11,padding:"6px 8px",flex:1}}>📥 Inactive</Btn>
          </div>
          <div style={{display:"flex",gap:6}}>
            <Btn onClick={()=>{ setSelectMode(true); setSelectedIds(new Set()); }} variant="ghost" style={{fontSize:11,padding:"6px 8px",flex:1}}>☑ Select</Btn>
            <Btn onClick={selectInactive2Weeks} variant="ghost" style={{fontSize:11,padding:"6px 8px",flex:1}}>⏱ 2-Wk Inactive</Btn>
          </div>
        </div>
      ) : (
        <div style={{marginBottom:14}}>
          <InfoBox type="info">Tap members to select/deselect. {selectedIds.size} selected.</InfoBox>
          <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
            <Btn onClick={exportSelected} style={{fontSize:11,padding:"6px 10px",flex:1}}>📥 Export ({selectedIds.size})</Btn>
            <Btn onClick={sendEncouragingEmail} variant="green" style={{fontSize:11,padding:"6px 10px",flex:1}}>📧 Email ({selectedIds.size})</Btn>
            <Btn variant="ghost" onClick={()=>{ setSelectMode(false); setSelectedIds(new Set()); }} style={{fontSize:11,padding:"6px 10px",flex:1}}>Cancel</Btn>
          </div>
        </div>
      )}

      {/* Period selector — drives Points sort and copy */}
      <Card style={{marginBottom:12,padding:14}}>
        <div style={{fontSize:11,color:"#C8A04A",fontWeight:700,marginBottom:8,letterSpacing:"0.08em",textTransform:"uppercase"}}>📊 Points Period</div>
        <PeriodSelector dojoSettings={dojoSettings} mode={periodMode} setMode={setPeriodMode} selectedSemester={periodSemester} setSelectedSemester={setPeriodSemester} />
        <div style={{fontSize:11,color:"#ccc",textAlign:"center",marginTop:4}}>Sorting by points uses: <span style={{color:"#C8A04A",fontWeight:600}}>{activeRange.label}</span></div>
      </Card>

      {/* Search */}
      <div style={{position:"relative",marginBottom:10}}>
        <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="🔍 Search by name…" style={{width:"100%",background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.15)",borderRadius:8,padding:"9px 14px",color:"#fff",fontSize:14,fontFamily:"inherit",outline:"none",boxSizing:"border-box"}} />
        {search && <button onClick={()=>setSearch("")} style={{position:"absolute",right:10,top:"50%",transform:"translateY(-50%)",background:"none",border:"none",color:"#ccc",fontSize:16,cursor:"pointer"}}>✕</button>}
      </div>

      {/* Sort controls */}
      <div style={{display:"flex",gap:6,marginBottom:6}}>
        {SORT_OPTS.map(([k,l])=>(
          <button key={k} onClick={()=>{ if(sortBy===k){setSortDir(d=>d==="asc"?"desc":"asc");}else{setSortBy(k);setSortDir(k==="points"||k==="rank"?"desc":"asc");} }} style={{flex:1,background:sortBy===k?"rgba(200,160,74,0.25)":"rgba(255,255,255,0.05)",border:sortBy===k?"1px solid rgba(200,160,74,0.6)":"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:sortBy===k?"#C8A04A":"#666",padding:"6px 2px",cursor:"pointer",fontSize:10,fontWeight:700,fontFamily:"inherit"}}>
            {l}{sortBy===k?(sortDir==="asc"?" ↑":" ↓"):""}
          </button>
        ))}
      </div>
      <div style={{fontSize:11,color:"#bbb",marginBottom:14,textAlign:"right"}}>{sorted.length} member{sorted.length!==1?"s":""}{search?` matching "${search}`:""}</div>

      {(()=>{
        const activeRows   = sorted.filter(r => r.isActive !== false);
        const inactiveRows = sorted.filter(r => r.isActive === false);

        const renderReportCard = (r, i, showRank) => {
          const bi = getBeltProgress(r.beltIndex||0,r.joinDate,r.beltAchievedDate,r);
          const isSelected = selectedIds.has(r.id);
          return (
            <Card key={r.id} style={{marginBottom:10,cursor:selectMode?"pointer":"default",border:isSelected?"1px solid rgba(200,160,74,0.7)":"1px solid rgba(255,255,255,0.1)",background:isSelected?"rgba(200,160,74,0.08)":"rgba(255,255,255,0.05)",opacity:r.isActive===false?0.75:1}} onClick={()=>selectMode&&toggleSelect(r.id)}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:10}}>
                <div style={{display:"flex",alignItems:"flex-start",gap:10}}>
                  {selectMode && (
                    <div style={{width:20,height:20,borderRadius:5,border:`2px solid ${isSelected?"#C8A04A":"rgba(255,255,255,0.3)"}`,background:isSelected?"#C8A04A":"transparent",display:"flex",alignItems:"center",justifyContent:"center",marginTop:2,flexShrink:0}}>
                      {isSelected&&<span style={{color:"#0a0a1a",fontSize:13,fontWeight:900,lineHeight:1}}>✓</span>}
                    </div>
                  )}
                  <div>
                    <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:4}}>
                      {!selectMode&&showRank&&<span style={{color:i<3?"#C8A04A":"#bbb",fontWeight:800}}>#{i+1}</span>}
                      <span style={{fontWeight:700}}>{selectMode ? r.name : <NameLink id={r.id} openMember={openMember}>{r.name}</NameLink>}</span>
                    </div>
                    <BeltBadge beltIndex={r.beltIndex||0} />
                  </div>
                </div>
                <div style={{textAlign:"right"}}>
                  <div style={{color:"#C8A04A",fontWeight:900,fontSize:20}}>{r.periodPts.toFixed(0)}</div>
                  <div style={{fontSize:10,color:"#bbb"}}>{activeRange.label}</div>
                </div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:8,fontSize:12,marginBottom:10}}>
                {[["Sessions",r.trainingPoints],["Hours",r.trainingHours.toFixed(1)+"h"],["Evt Pts",r.eventPoints.toFixed(0)]].map(([l,v])=>(
                  <div key={l} style={{background:"rgba(255,255,255,0.04)",borderRadius:8,padding:"6px 8px",textAlign:"center"}}><div style={{fontWeight:700,color:"#ddd"}}>{v}</div><div style={{color:"#bbb",fontSize:10}}>{l}</div></div>
                ))}
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:6,marginBottom:10}}>
                {[
                  ["semester", currentSem?`Sem: ${currentSem.name}`:"Semester", r.semPts.toFixed(0), !!currentSem],
                  ["yearly",   yearRange?`Year: ${yearRange.name||"Acad."}`:"Acad. Year", r.yearPts.toFixed(0), !!yearRange],
                  ["alltime",  "Total", r.totalPoints.toFixed(0), true],
                ].map(([pid,l,v,hasData])=>{
                  const isActivePeriod = periodMode===pid;
                  return (
                    <div key={pid} style={{background:isActivePeriod?"rgba(200,160,74,0.18)":"rgba(255,255,255,0.04)",border:isActivePeriod?"1px solid rgba(200,160,74,0.5)":"1px solid rgba(255,255,255,0.06)",borderRadius:8,padding:"6px 8px",textAlign:"center"}}>
                      <div style={{fontWeight:800,color:hasData?isActivePeriod?"#E8C86A":"#C8A04A":"#bbb",fontSize:14}}>{hasData?v:"—"}</div>
                      <div style={{color:isActivePeriod?"#C8A04A":"#bbb",fontSize:9,marginTop:2,lineHeight:1.3}}>{l}</div>
                    </div>
                  );
                })}
              </div>
              {bi.next?(<><ProgressBar percent={bi.progress}/><div style={{fontSize:11,color:"#ccc",marginTop:4}}>{bi.isYearBased?`${bi.years?.toFixed(1)} of ${bi.yearsRequired} yrs`:`${r.trainingHours.toFixed(1)}/${bi.hoursNeeded}h → ${bi.next.name}`}</div></>):<div style={{fontSize:12,color:"#C8A04A",fontWeight:700}}>🏆 Highest rank</div>}
            </Card>
          );
        };

        const SectionHeader = ({label, count, color, collapsed, onToggle}) => (
          <div onClick={onToggle} style={{display:"flex",justifyContent:"space-between",alignItems:"center",cursor:"pointer",userSelect:"none",padding:"6px 0",marginBottom:collapsed?0:8}}>
            <div style={{fontSize:11,color,fontWeight:700,letterSpacing:"0.1em",textTransform:"uppercase"}}>{label} ({count})</div>
            <span style={{color,fontSize:14,display:"inline-block",transition:"transform 0.2s",transform:collapsed?"rotate(-90deg)":"rotate(0deg)"}}>⌄</span>
          </div>
        );
        return (<>
          {activeRows.length > 0 && (<>
            <SectionHeader label="● Active" count={activeRows.length} color="#4ade80" collapsed={activeCollapsed} onToggle={()=>setActiveCollapsed(c=>!c)} />
            {!activeCollapsed && (sortBy==="status" ? renderStatusGroups(activeRows, (r,i)=>renderReportCard(r,i,true)) : activeRows.map((r,i) => renderReportCard(r,i,true)))}
          </>)}
          {inactiveRows.length > 0 && (<>
            <div style={{paddingTop:activeRows.length>0&&!activeCollapsed?14:0,marginTop:activeRows.length>0?8:0,borderTop:activeRows.length>0?"1px solid rgba(255,255,255,0.08)":"none"}}>
              <SectionHeader label="○ Inactive" count={inactiveRows.length} color="#9ca3af" collapsed={inactiveCollapsed} onToggle={()=>setInactiveCollapsed(c=>!c)} />
              {!inactiveCollapsed && (sortBy==="status" ? renderStatusGroups(inactiveRows, (r,i)=>renderReportCard(r,i,false)) : inactiveRows.map((r,i) => renderReportCard(r,i,false)))}
            </div>
          </>)}
          {sorted.length===0&&<div style={{color:"#bbb",textAlign:"center",marginTop:40}}>{search?"No members match your search.":"No members yet."}</div>}
        </>);
      })()}
    </div>
  );
}

// ─── My Record ────────────────────────────────────────────────────────────────
function MyRecordView({ profile, trainingDays, events, dojoSettings, students, db, showToast }) {
  const defaultMode = (dojoSettings?.semesters?.length > 0) ? "semester"
    : dojoSettings?.yearlyStart ? "yearly" : "alltime";
  const [mode, setMode] = useState(defaultMode);
  const [selectedSemester, setSelectedSemester] = useState(0);
  const range = getActiveRange(mode, dojoSettings, selectedSemester);
  const { filteredTd, filteredEv } = filterByRange(trainingDays, events, range.start, range.end);
  const stats = calcStats(profile.id, filteredTd, filteredEv);
  const allTimeStats = calcStats(profile.id, trainingDays, events, profile.trainingResetDate);
  const bi = getBeltProgress(profile.beltIndex||0, profile.joinDate, profile.beltAchievedDate, allTimeStats, profile);
  const mySessions = filteredTd.filter(td=>td.attendees?.includes(profile.id));
  const myEvents = filteredEv.filter(ev=>ev.participants?.[profile.id]?.attended);

  return (
    <div>
      <h2 style={{margin:"0 0 18px",fontSize:22,fontWeight:800}}>My Record</h2>
      <DanRegSection db={db} member={profile} staff={false} isInstructor={false} showToast={showToast} />

      {/* Belt progress - always all time */}
      <Card style={{marginBottom:14,background:"linear-gradient(135deg,rgba(200,160,74,0.15),rgba(200,160,74,0.05))",border:"1px solid rgba(200,160,74,0.3)"}}>
        <BeltBadge beltIndex={profile.beltIndex||0} size="lg" />
        {profile.beltAchievedDate&&<div style={{fontSize:11,color:"#ccc",marginTop:4}}>Achieved: {profile.beltAchievedDate}</div>}
        <div style={{marginTop:12}}>
          {bi.next?(<>
            <div style={{fontSize:13,color:"#ddd",marginBottom:8}}>Progress to {bi.next.name}</div>
            <ProgressBar percent={bi.progress} />
            <div style={{fontSize:12,color:"#ccc",marginTop:6}}>
              {bi.isYearBased?`${bi.years?.toFixed(1)} of ${bi.yearsRequired} years since last promotion`:`${allTimeStats.trainingHours.toFixed(1)} of ${bi.hoursNeeded} hours (all time)`}
            </div>
          </>):<div style={{color:"#C8A04A",fontWeight:700,marginTop:8}}>🏆 Highest Rank Achieved!</div>}
        </div>
      </Card>

      {/* Member Info */}
      <Card style={{marginBottom:14}}>
        <div style={{fontWeight:700,color:"#C8A04A",marginBottom:10}}>👤 My Membership</div>
        {[
          ["Email", profile.email||"—"],
          ["Phone", profile.phone||"—"],
          ["Date of Birth", profile.dob||"—"],
          ["Status", profile.memberStatus ? profile.memberStatus.charAt(0).toUpperCase()+profile.memberStatus.slice(1) : "Student"],
          ["Member Since", profile.joinDate||"—"],
        ].map(([l,v])=>(
          <div key={l} style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",padding:"5px 0",borderBottom:"1px solid rgba(255,255,255,0.06)",fontSize:13}}>
            <span style={{color:"#ccc",flexShrink:0}}>{l}</span>
            <span style={{color:"#fff",wordBreak:"break-all",textAlign:"right",paddingLeft:8}}>{v}</span>
          </div>
        ))}
        {(()=>{
          const isInstr = profile.role === "instructor";
          const feeAmt  = !isInstr ? getMembershipFeeAmount(profile.membershipFeeType, dojoSettings) : null;
          const aakfRow = !isInstr ? getMemberAakfRow(profile, dojoSettings) : null;
          return (
          <div style={{marginTop:10}}>
            {isInstr
              ? <div style={{fontSize:12,color:"#ccc",fontStyle:"italic",padding:"8px 0"}}>Fee not applicable for instructors.</div>
              : (<>
                  <FeeStatusDisplay label={getMembershipFeeLabel(profile.membershipFeeType)} amount={feeAmt} fee={profile.membershipFee} waived={profile.membershipFeeWaived} border />
                  <FeeStatusDisplay label={aakfRow?.label+' (AAKF)'} amount={aakfRow?.amount} fee={profile.aakfFee} waived={false} border={false} />
                </>)
            }
          </div>
          );
        })()}
      </Card>

      {/* Period selector */}
      <Card style={{marginBottom:14}}>
        <div style={{fontWeight:700,color:"#C8A04A",marginBottom:10}}>📊 View Period</div>
        <PeriodSelector dojoSettings={dojoSettings} mode={mode} setMode={setMode} selectedSemester={selectedSemester} setSelectedSemester={setSelectedSemester} />
        <div style={{fontSize:12,color:"#ccc",textAlign:"center"}}>Showing: <span style={{color:"#C8A04A",fontWeight:600}}>{range.label}</span>{range.start?` (${range.start} → ${range.end})`:""}</div>
      </Card>

      {/* Stats */}
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:14}}>
        {[["Training Sessions",mySessions.length,"📅"],["Training Hours",stats.trainingHours.toFixed(1)+"h","⏱️"],["Event Points",stats.eventPoints.toFixed(0),"🏆"],["Total Points",stats.totalPoints.toFixed(0),"⭐"]].map(([l,v,ic])=>(
          <Card key={l} style={{textAlign:"center"}}><div style={{fontSize:28}}>{ic}</div><div style={{fontSize:22,fontWeight:900,color:"#C8A04A"}}>{v}</div><div style={{fontSize:11,color:"#ccc"}}>{l}</div></Card>
        ))}
      </div>

      {/* Points breakdown */}
      <Card style={{marginBottom:14}}>
        <div style={{fontWeight:700,color:"#C8A04A",marginBottom:10}}>Points Breakdown — {range.label}</div>
        {[
          ["Training Sessions",stats.trainingPoints,"1 pt per session"],
          ["Event Attendance",stats.eventHours.toFixed(0),"1 pt per hour"],
          ["Competition Placements",(stats.eventPoints-stats.eventHours).toFixed(0),"Top 4 bonus pts"],
          ["Total",stats.totalPoints.toFixed(0),""],
        ].map(([l,v,sub],i)=>(
          <div key={l} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"8px 0",borderBottom:i<3?"1px solid rgba(255,255,255,0.06)":"none",borderTop:i===3?"2px solid rgba(200,160,74,0.3)":"none",marginTop:i===3?4:0}}>
            <div>
              <div style={{fontSize:13,fontWeight:i===3?800:400,color:i===3?"#C8A04A":"#fff"}}>{l}</div>
              {sub&&<div style={{fontSize:11,color:"#bbb"}}>{sub}</div>}
            </div>
            <div style={{fontSize:15,fontWeight:i===3?900:600,color:i===3?"#C8A04A":"#aaa"}}>{v}</div>
          </div>
        ))}
      </Card>

      {/* Training sessions */}
      <Card style={{marginBottom:14}}>
        <div style={{fontWeight:700,color:"#C8A04A",marginBottom:10}}>Training Sessions ({mySessions.length})</div>
        {mySessions.length===0
          ?<div style={{color:"#bbb",fontSize:13}}>No sessions in this period.</div>
          :mySessions.map(td=>(
            <div key={td.id} style={{display:"flex",justifyContent:"space-between",padding:"7px 0",borderBottom:"1px solid rgba(255,255,255,0.06)",fontSize:13}}>
              <span>{td.date}</span><span style={{color:"#C8A04A"}}>+1 pt · {td.durationHours}h</span>
            </div>
          ))
        }
      </Card>

      {/* Events */}
      <Card>
        <div style={{fontWeight:700,color:"#C8A04A",marginBottom:10}}>Events Attended ({myEvents.length})</div>
        {myEvents.length===0
          ?<div style={{color:"#bbb",fontSize:13}}>No events in this period.</div>
          :myEvents.map(ev=>{
            const p=ev.participants[profile.id];
            const h=parseFloat(p.hoursAttended||ev.hours||0);
            const placementPts=getParticipantPtBonus(p,ev.isCompetition);
            return (
              <div key={ev.id} style={{padding:"10px 0",borderBottom:"1px solid rgba(255,255,255,0.06)"}}>
                <div style={{fontSize:14,fontWeight:600}}>{ev.name}</div>
                <div style={{fontSize:12,color:"#ccc"}}>{ev.date}</div>
                <div style={{display:"flex",gap:6,marginTop:4,flexWrap:"wrap"}}>
                  <span style={{fontSize:12,background:"rgba(74,222,128,0.15)",color:"#4ade80",padding:"2px 8px",borderRadius:6}}>+{h} attendance pts</span>
                  {getParticipantPlacements(p).map((pl,i)=><span key={i} style={{fontSize:12,background:"rgba(200,160,74,0.15)",color:"#C8A04A",padding:"2px 8px",borderRadius:6,marginRight:4}}>🏅 {pl.placement}{["st","nd","rd","th"][pl.placement-1]}{pl.category?" ("+pl.category+")":""} +{PLACEMENT_PTS[pl.placement-1]||0}pts</span>)}
                </div>
                <div style={{fontSize:13,fontWeight:700,color:"#C8A04A",marginTop:4}}>Total: +{(h+placementPts).toFixed(0)} pts</div>
              </div>
            );
          })
        }
      </Card>

      {/* Rank Exam History */}
      <Card style={{marginTop:14}}>
        <div style={{fontWeight:700,color:"#C8A04A",marginBottom:10}}>🥋 Rank Examination History</div>
        {(profile.rankHistory||[]).length===0
          ?<div style={{color:"#bbb",fontSize:13}}>No rank exams recorded yet.</div>
          :[...(profile.rankHistory||[])].sort((a,b)=>b.date?.localeCompare(a.date)).map((r,i)=>(
            <div key={i} style={{padding:"10px 0",borderBottom:"1px solid rgba(255,255,255,0.06)"}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start"}}>
                <div>
                  <span style={{fontSize:18,fontWeight:900,color:r.promoted?"#4ade80":"#f87171",marginRight:10}}>{r.code}</span>
                  <span style={{fontSize:13,color:"#ddd"}}>{r.beltTestedName}</span>
                </div>
                <div style={{textAlign:"right"}}>
                  <div style={{fontSize:12,color:"#ccc"}}>{r.date}</div>
                  <div style={{fontSize:11,fontWeight:700,color:r.promoted?"#4ade80":"#f87171"}}>
                    {r.promoted?`✅ Promoted${r.levelsAdvanced>1?` (+${r.levelsAdvanced} levels)`:""}`:"❌ Not promoted"}
                  </div>
                </div>
              </div>
              <div style={{fontSize:11,color:"#bbb",marginTop:4}}>
                {r.result==="S"?"Satisfactory — met requirements":"Excellent — passed with distinction"}
                {r.promoted && <span style={{color:"#4ade80",marginLeft:6}}>→ Advanced to {BELT_LEVELS[r.beltTested]?.name}</span>}
              </div>
            </div>
          ))
        }
      </Card>
    </div>
  );
}

// ─── Fee Schedule Editor ──────────────────────────────────────────────────────
function FeeScheduleEditor({ dojoSettings, setDojoSettings, db, showToast, canEdit }) {
  const liveFees  = getFeeSchedule(dojoSettings);
  const liveAakf  = getAakfFees(dojoSettings);
  const [editing, setEditing] = useState(false);
  const [fees,    setFees]    = useState(liveFees);
  const [aakf,    setAakf]    = useState(liveAakf);
  const liveExam  = getExamFees(dojoSettings);
  const [exam,    setExam]    = useState(liveExam);
  const [busy,    setBusy]    = useState(false);

  const startEdit = () => { setFees(liveFees); setAakf(liveAakf); setExam(liveExam); setEditing(true); };
  const cancelEdit = () => setEditing(false);

  const saveFees = async () => {
    setBusy(true);
    try {
      // Fees are plain numbers: strip anything else, blank → 0
      const cleanExam = Object.fromEntries(Object.entries(exam).map(([k,v]) => [k, String(v ?? "").replace(/[^0-9.]/g, "") || "0"]));
      await setDoc(doc(db,"settings","dojo"), { feeSchedule: fees, aakfFees: aakf, examFees: cleanExam }, { merge: true });
      setDojoSettings(s => ({ ...s, feeSchedule: fees, aakfFees: aakf, examFees: cleanExam }));
      setEditing(false);
      showToast("✅ Fee schedule saved!");
    } catch(e) { showToast("Error: "+e.message,"error"); }
    setBusy(false);
  };

  const updateFee = (i, field, val) => setFees(f => f.map((r,idx)=>idx===i?{...r,[field]:val}:r));
  const updateAakf = (i, val) => setAakf(f => f.map((r,idx)=>idx===i?{...r,amount:val}:r));

  return (
    <Card style={{marginBottom:14}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12}}>
        <div style={{fontWeight:700,color:"#C8A04A"}}>💰 Membership Fee Schedule</div>
        {canEdit && !editing && <Btn variant="ghost" onClick={startEdit} style={{fontSize:11,padding:"4px 12px"}}>Edit</Btn>}
      </div>

      {/* Membership fees table */}
      <table style={{width:"100%",borderCollapse:"collapse",fontSize:12,marginBottom:12}}>
        <thead>
          <tr>{["Member Type","Academic Year","Semester"].map(h=>(
            <th key={h} style={{textAlign:"left",padding:"5px 6px",borderBottom:"1px solid rgba(255,255,255,0.1)",color:"#C8A04A",fontWeight:700,fontSize:11}}>{h}</th>
          ))}</tr>
        </thead>
        <tbody>
          {(editing ? fees : liveFees).map((row,i)=>(
            <tr key={i}>
              <td style={{padding:"6px",borderBottom:"1px solid rgba(255,255,255,0.06)",color:"#ddd",fontSize:11}}>{row.label}</td>
              {editing ? (<>
                <td style={{padding:"4px 6px",borderBottom:"1px solid rgba(255,255,255,0.06)"}}><input value={row.academicYear} onChange={e=>updateFee(i,"academicYear",e.target.value)} style={{width:52,background:"rgba(255,255,255,0.1)",border:"1px solid rgba(200,160,74,0.4)",borderRadius:6,padding:"3px 6px",color:"#fff",fontSize:12,fontFamily:"inherit",outline:"none"}} /></td>
                <td style={{padding:"4px 6px",borderBottom:"1px solid rgba(255,255,255,0.06)"}}><input value={row.semester} onChange={e=>updateFee(i,"semester",e.target.value)} style={{width:52,background:"rgba(255,255,255,0.1)",border:"1px solid rgba(200,160,74,0.4)",borderRadius:6,padding:"3px 6px",color:"#fff",fontSize:12,fontFamily:"inherit",outline:"none"}} /></td>
              </>) : (<>
                <td style={{padding:"6px",borderBottom:"1px solid rgba(255,255,255,0.06)",color:"#4ade80",fontWeight:700}}>${row.academicYear}</td>
                <td style={{padding:"6px",borderBottom:"1px solid rgba(255,255,255,0.06)",color:"#4ade80",fontWeight:700}}>${row.semester}</td>
              </>)}
            </tr>
          ))}
        </tbody>
      </table>

      {/* AAKF fees */}
      <div style={{borderTop:"1px solid rgba(255,255,255,0.08)",paddingTop:10}}>
        <div style={{fontSize:11,color:"#C8A04A",fontWeight:700,marginBottom:6}}>AAKF Registration Fee</div>
        {(editing ? aakf : liveAakf).map((f,i)=>(
          <div key={i} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"4px 0"}}>
            <span style={{fontSize:12,color:"#ddd"}}>{f.label}</span>
            {editing
              ? <input value={f.amount} onChange={e=>updateAakf(i,e.target.value)} style={{width:52,background:"rgba(255,255,255,0.1)",border:"1px solid rgba(200,160,74,0.4)",borderRadius:6,padding:"3px 6px",color:"#fff",fontSize:12,fontFamily:"inherit",outline:"none",textAlign:"right"}} />
              : <span style={{color:"#4ade80",fontWeight:700,fontSize:12}}>${f.amount}</span>
            }
          </div>
        ))}
      </div>

      {/* Rank exam fees, by the belt level being tested */}
      <div style={{borderTop:"1px solid rgba(255,255,255,0.08)",paddingTop:10,marginTop:10}}>
        <div style={{fontSize:11,color:"#C8A04A",fontWeight:700,marginBottom:6}}>Rank Exam Fee (by level tested)</div>
        {BELT_LEVELS.map((b,i)=> isExamLevel(i) ? (
          <div key={i} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"3px 0"}}>
            <span style={{fontSize:12,color:"#ddd"}}>{b.kyu} — {b.name}</span>
            {editing
              ? <input value={exam[i] ?? ""} onChange={e=>setExam(x=>({...x,[i]:e.target.value}))} inputMode="decimal" aria-label={`Exam fee ${b.kyu}`} style={{width:52,background:"rgba(255,255,255,0.1)",border:"1px solid rgba(200,160,74,0.4)",borderRadius:6,padding:"3px 6px",color:"#fff",fontSize:12,fontFamily:"inherit",outline:"none",textAlign:"right"}} />
              : <span style={{color:"#4ade80",fontWeight:700,fontSize:12}}>${liveExam[i]}</span>
            }
          </div>
        ) : null)}
        <div style={{fontSize:11,color:"#bbb",marginTop:4}}>A fee typed on an imported sign-up sheet overrides this.</div>
      </div>

      {editing && (
        <div style={{display:"flex",gap:10,marginTop:14}}>
          <Btn onClick={saveFees} disabled={busy} style={{flex:2}}>{busy?"Saving…":"Save Fee Schedule"}</Btn>
          <Btn variant="ghost" onClick={cancelEdit} style={{flex:1}}>Cancel</Btn>
        </div>
      )}
      {!canEdit && <div style={{fontSize:11,color:"#bbb",marginTop:8,textAlign:"center"}}>Contact your instructor to update fees.</div>}
    </Card>
  );
}

// ─── Venmo CSV Import ─────────────────────────────────────────────────────────
function parseVenmoCSV(text) {
  // Strip BOM and normalize line endings
  const cleaned = text.replace(/^\uFEFF/, '').replace(/\r\n/g,'\n').replace(/\r/g,'\n').trim();
  const lines = cleaned.split('\n');

  // Venmo exports have account-info rows before the real header.
  // Find the row that has both "from" and "type" column headers.
  let headerIdx = -1;
  for (let i = 0; i < Math.min(15, lines.length); i++) {
    const l = lines[i].toLowerCase();
    if (l.includes('from') && l.includes('type') && l.includes('amount')) {
      headerIdx = i; break;
    }
  }
  if (headerIdx === -1) return { error: 'Could not find Venmo data headers. Make sure you exported a Venmo statement CSV from venmo.com → Settings → Statements.' };

  // Proper CSV row parser — handles quoted values containing commas
  const parseRow = line => {
    const vals = []; let cur = ''; let inQ = false;
    for (const ch of line) {
      if (ch === '"') { inQ = !inQ; }
      else if (ch === ',' && !inQ) { vals.push(cur.trim()); cur = ''; }
      else { cur += ch; }
    }
    vals.push(cur.trim());
    return vals;
  };

  // Normalize header names: "Amount (total)" → "amounttotal"
  const headers = parseRow(lines[headerIdx]).map(h =>
    h.toLowerCase().replace(/[^a-z0-9]/g, '')
  );
  const col = name => headers.indexOf(headers.find(h => h.includes(name)) || '');

  const fromCol    = col('from');
  const typeCol    = col('type');
  const statusCol  = col('status');
  const amtCol     = col('amounttotal') !== -1 ? headers.indexOf(headers.find(h=>h==='amounttotal')) : col('amount');
  const noteCol    = col('note');
  const dateCol    = col('datetime') !== -1 ? headers.indexOf(headers.find(h=>h.includes('datetime'))) : col('date');

  const payments = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const vals = parseRow(line).map(v => v.replace(/^"|"$/g,'').trim());

    const type   = (vals[typeCol]   || '').toLowerCase();
    const status = (vals[statusCol] || '').toLowerCase();
    const amtRaw = vals[amtCol] || '';
    const amt    = parseFloat(amtRaw.replace(/[^0-9.-]/g, ''));
    const from   = vals[fromCol]  || '';

    // Include payments TO the account that are complete
    if (!type.includes('payment')) continue;
    if (status && !status.includes('complete')) continue;
    if (isNaN(amt) || amt <= 0) continue;   // negative = money sent out

    payments.push({
      from:   from,
      amount: amt,
      note:   vals[noteCol]  || '',
      date:   (vals[dateCol] || '').slice(0, 10),  // YYYY-MM-DD
    });
  }
  return { payments };
}

function matchVenmoToMember(venmoName, members) {
  if (!venmoName) return null;
  const vn = venmoName.toLowerCase().replace(/[-_]/g,' ').trim();
  const vParts = vn.split(/\s+/);
  const vFirst = vParts[0] || '';
  const vLast  = vParts[vParts.length - 1] || '';

  const scored = members
    .filter(m => m.role !== 'instructor')
    .map(m => {
      const mn     = m.name.toLowerCase().trim();
      const mParts = mn.split(/\s+/);
      const mFirst = mParts[0] || '';
      const mLast  = mParts[mParts.length - 1] || '';
      let score = 0;
      if (mn === vn)                                        score = 100;
      else if (mFirst === vFirst && mLast === vLast)        score = 90;
      else if (mn.includes(vn) || vn.includes(mn))         score = 80;
      else if (mLast === vLast && mLast.length > 2)         score = 65;
      else if (mFirst === vFirst && mFirst.length > 2)      score = 45;
      else if (vn.includes(mLast) || mLast.includes(vLast)) score = 30;
      return { member: m, score };
    })
    .filter(s => s.score >= 30)
    .sort((a,b) => b.score - a.score);

  return scored[0] || null;  // { member, score } or null
}

function VenmoImport({ students, db, setStudents, showToast, dojoSettings }) {
  // Auto-detect current semester start as default cutoff
  const today = getLocalToday();
  const semesters = dojoSettings?.semesters || [];
  const currentSem = semesters.find(s => today >= s.start && today <= s.end)
    || [...semesters].sort((a,b) => b.start.localeCompare(a.start))[0] || null;

  const [csvText,    setCsvText]    = useState('');
  const [feeTarget,  setFeeTarget]  = useState('membership');
  const [cutoffDate, setCutoffDate] = useState(currentSem?.start || '');
  const [decisions,  setDecisions]  = useState(null); // array of decision objects
  const [busy,       setBusy]       = useState(false);
  const [applied,    setApplied]    = useState(false);

  const handleFile = e => {
    const f = e.target.files[0];
    if (!f) return;
    const r = new FileReader();
    r.onload = ev => { setCsvText(ev.target.result); setDecisions(null); setApplied(false); };
    r.readAsText(f);
  };

  const handleParse = () => {
    const { payments, error } = parseVenmoCSV(csvText);
    if (error) { showToast(error, 'error'); return; }

    // Apply semester cutoff filter
    const filtered = cutoffDate
      ? payments.filter(p => !p.date || p.date >= cutoffDate)
      : payments;

    if (!filtered.length) {
      showToast(cutoffDate
        ? `No payments found on or after ${cutoffDate}. Try adjusting the date filter.`
        : 'No incoming payments found in this file.', 'error');
      return;
    }

    // Build unified decision list
    const memberList = [...students].filter(s => s.role !== 'instructor')
      .sort((a,b) => a.name.localeCompare(b.name));

    const built = filtered.map((p, i) => {
      const hit = matchVenmoToMember(p.from, memberList);
      return {
        ...p,
        key: i,
        autoMatch:        hit,               // { member, score } | null
        selectedMemberId: hit?.member.id || '', // editable
        included:         !!hit,             // auto-include matched, skip unmatched
      };
    });
    setDecisions(built);
    setApplied(false);
  };

  const update = (key, changes) =>
    setDecisions(prev => prev.map(d => d.key === key ? { ...d, ...changes } : d));

  const readyCount = (decisions||[]).filter(d => d.included && d.selectedMemberId).length;

  const handleApply = async () => {
    setBusy(true);
    const field = feeTarget === 'aakf' ? 'aakfFee' : 'membershipFee';
    const toCommit = decisions.filter(d => d.included && d.selectedMemberId);
    let count = 0;
    for (const d of toCommit) {
      const member = students.find(s => s.id === d.selectedMemberId);
      if (!member) continue;
      const upd = { [field]: { paid: true, method: 'venmo' } };
      try {
        await updateDoc(doc(db, 'users', member.id), upd);
        await logAudit(db, { type: "member", id: member.id, name: member.name }, [{ label: field === 'aakfFee' ? "AAKF fee" : "Dues", from: fmtFee(member[field]), to: "Paid (venmo)", note: "Venmo import" }]);
        setStudents(prev => prev.map(s => s.id === member.id ? { ...s, ...upd } : s));
        count++;
      } catch(e) { console.error('Failed to update', member.name, e); }
    }
    showToast(`✅ ${count} member${count !== 1 ? 's' : ''} marked paid via Venmo!`);
    setApplied(true);
    setBusy(false);
  };

  const confColor = s => s >= 90 ? '#4ade80' : s >= 60 ? '#facc15' : '#fb923c';
  const confLabel = s => s >= 90 ? 'High' : s >= 60 ? 'Med' : 'Low';
  const sortedMembers = [...students].filter(s => s.role !== 'instructor').sort((a,b) => a.name.localeCompare(b.name));

  return (
    <Card style={{marginBottom:14,border:'1px solid rgba(200,160,74,0.3)'}}>
      <div style={{fontWeight:700,color:'#C8A04A',marginBottom:12}}>💸 Venmo Payment Import</div>

      {/* Fee target */}
      <div style={{marginBottom:12}}>
        <div style={{fontSize:11,color:'#C8A04A',fontWeight:600,marginBottom:6,letterSpacing:'0.08em',textTransform:'uppercase'}}>Apply to</div>
        <div style={{display:'flex',gap:6}}>
          {[['membership','Membership Fee'],['aakf','AAKF Fee']].map(([v,l])=>(
            <button key={v} onClick={()=>setFeeTarget(v)} style={{flex:1,background:feeTarget===v?'rgba(200,160,74,0.2)':'rgba(255,255,255,0.05)',border:feeTarget===v?'1px solid rgba(200,160,74,0.6)':'1px solid rgba(255,255,255,0.1)',borderRadius:8,color:feeTarget===v?'#C8A04A':'#bbb',padding:'7px',cursor:'pointer',fontSize:12,fontWeight:700,fontFamily:'inherit'}}>{l}</button>
          ))}
        </div>
      </div>

      {/* Semester date cutoff */}
      <div style={{marginBottom:12}}>
        <label style={{display:'block',fontSize:11,color:'#C8A04A',marginBottom:4,fontWeight:600,letterSpacing:'0.08em',textTransform:'uppercase'}}>
          Only include payments on or after
        </label>
        <input type="date" value={cutoffDate} onChange={e=>setCutoffDate(e.target.value)}
          style={{width:'100%',background:'rgba(255,255,255,0.08)',border:'1px solid rgba(255,255,255,0.15)',borderRadius:8,padding:'9px 14px',color:'#fff',fontSize:14,fontFamily:'inherit',outline:'none',boxSizing:'border-box'}} />
        {currentSem && <div style={{fontSize:11,color:'#bbb',marginTop:4}}>Auto-set from {currentSem.name} ({currentSem.start})</div>}
        {!currentSem && <div style={{fontSize:11,color:'#bbb',marginTop:4}}>No semester configured — set a date or leave blank for all payments</div>}
      </div>

      <InfoBox type="info">
        Export from <strong>venmo.com → Settings → Statements → Download CSV</strong>.
      </InfoBox>

      {/* File upload */}
      <div style={{marginBottom:12}}>
        <label style={{display:'block',fontSize:12,color:'#C8A04A',marginBottom:4,fontWeight:600,letterSpacing:'0.08em',textTransform:'uppercase'}}>Upload Venmo CSV</label>
        <input type="file" accept=".csv" onChange={handleFile} style={{color:'#fff',fontSize:13}} />
      </div>

      {csvText && !decisions && (
        <Btn onClick={handleParse} style={{width:'100%',marginBottom:4}}>🔍 Parse & Match Payments</Btn>
      )}

      {/* Decision list */}
      {decisions && !applied && (<>
        <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:10,marginTop:4}}>
          <div style={{fontSize:12,color:'#bbb'}}>{decisions.length} payment{decisions.length!==1?'s':''} found{cutoffDate?` after ${cutoffDate}`:''}</div>
          <div style={{display:'flex',gap:6}}>
            <button onClick={()=>setDecisions(prev=>prev.map(d=>({...d,included:!!d.selectedMemberId})))} style={{background:'none',border:'none',color:'#4ade80',fontSize:11,cursor:'pointer',fontFamily:'inherit'}}>All ✅</button>
            <button onClick={()=>setDecisions(prev=>prev.map(d=>({...d,included:false})))} style={{background:'none',border:'none',color:'#f87171',fontSize:11,cursor:'pointer',fontFamily:'inherit'}}>None ❌</button>
          </div>
        </div>

        {decisions.map(d => {
          const assignedMember = d.selectedMemberId ? students.find(s=>s.id===d.selectedMemberId) : null;
          const isAutoMatch = d.autoMatch && d.selectedMemberId === d.autoMatch.member.id;
          const borderColor = d.included
            ? 'rgba(74,222,128,0.35)'
            : 'rgba(255,255,255,0.08)';
          const bgColor = d.included
            ? 'rgba(74,222,128,0.06)'
            : 'rgba(255,255,255,0.02)';

          return (
            <div key={d.key} style={{background:bgColor,border:`1px solid ${borderColor}`,borderRadius:10,padding:'10px 12px',marginBottom:8,opacity:d.included?1:0.55,transition:'all 0.15s'}}>
              {/* Row 1: toggle + name + amount */}
              <div style={{display:'flex',alignItems:'flex-start',gap:10}}>
                {/* Include/Skip toggle */}
                <button onClick={()=>update(d.key,{included:!d.included})} style={{flexShrink:0,background:'none',border:'none',fontSize:20,cursor:'pointer',lineHeight:1,marginTop:1,padding:0}}>
                  {d.included ? '✅' : '❌'}
                </button>
                <div style={{flex:1,minWidth:0}}>
                  {/* Venmo sender + date */}
                  <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start'}}>
                    <div>
                      <div style={{fontSize:13,fontWeight:700,color:'#fff'}}>{d.from || 'Unknown sender'}</div>
                      <div style={{fontSize:11,color:'#bbb'}}>
                        {d.date || ''}
                        {d.note ? <span style={{marginLeft:6,fontStyle:'italic'}}>"{d.note}"</span> : ''}
                      </div>
                    </div>
                    <div style={{textAlign:'right',flexShrink:0,marginLeft:8}}>
                      <div style={{fontSize:15,fontWeight:800,color:d.included?'#4ade80':'#bbb'}}>${d.amount.toFixed(2)}</div>
                      {d.autoMatch && isAutoMatch && (
                        <div style={{fontSize:10,color:confColor(d.autoMatch.score)}}>{confLabel(d.autoMatch.score)} match</div>
                      )}
                    </div>
                  </div>
                  {/* Member assignment dropdown */}
                  <div style={{marginTop:8}}>
                    <select
                      value={d.selectedMemberId}
                      onChange={e=>update(d.key,{selectedMemberId:e.target.value,included:!!e.target.value})}
                      style={{width:'100%',background:'#1a1a2e',border:`1px solid ${d.selectedMemberId?'rgba(200,160,74,0.4)':'rgba(255,255,255,0.15)'}`,borderRadius:8,padding:'6px 10px',color:d.selectedMemberId?'#fff':'#bbb',fontSize:12,fontFamily:'inherit',outline:'none'}}
                    >
                      <option value="">— Assign to member —</option>
                      {sortedMembers.map(s=>(
                        <option key={s.id} value={s.id}>
                          {s.name}{d.autoMatch?.member.id===s.id?' ← auto-match':''}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
            </div>
          );
        })}

        {/* Summary + commit */}
        <div style={{background:'rgba(200,160,74,0.08)',border:'1px solid rgba(200,160,74,0.2)',borderRadius:10,padding:'10px 14px',marginTop:8,marginBottom:12}}>
          <div style={{fontSize:13,color:'#C8A04A',fontWeight:700}}>
            {readyCount} of {decisions.length} payment{decisions.length!==1?'s':''} will be committed
          </div>
          <div style={{fontSize:11,color:'#bbb',marginTop:2}}>
            {feeTarget==='aakf'?'AAKF Fee':'Membership Fee'} → Paid · Venmo
          </div>
          {decisions.filter(d=>d.included&&!d.selectedMemberId).length > 0 && (
            <div style={{fontSize:11,color:'#fb923c',marginTop:4}}>
              ⚠️ {decisions.filter(d=>d.included&&!d.selectedMemberId).length} included row{decisions.filter(d=>d.included&&!d.selectedMemberId).length!==1?'s':''} missing a member assignment — they will be skipped
            </div>
          )}
        </div>
        <Btn onClick={handleApply} disabled={busy||readyCount===0} style={{width:'100%'}}>
          {busy ? 'Committing…' : `Commit ${readyCount} Payment${readyCount!==1?'s':''}`}
        </Btn>
      </>)}

      {applied && (
        <div style={{marginTop:8}}>
          <InfoBox type="success">Import complete! Upload another CSV to continue.</InfoBox>
          <Btn variant="ghost" onClick={()=>{setCsvText('');setDecisions(null);setApplied(false);}} style={{width:'100%',marginTop:6}}>Import Another CSV</Btn>
        </div>
      )}
    </Card>
  );
}

// ─── Activity Checker ─────────────────────────────────────────────────────────
function ActivityChecker({ students, setStudents, trainingDays, events, db, showToast }) {
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);

  const runCheck = async () => {
    setBusy(true);
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - INACTIVE_DAYS);
    const cutoffStr = cutoff.toISOString().split("T")[0];

    const toFlag = [];
    const toKeep = [];

    students.forEach(s => {
      if (s.role === "instructor") return; // never auto-flag instructors
      const last = getLastActivity(s.id, trainingDays, events);
      const autoInactive = !last || last < cutoffStr;
      if (autoInactive && s.isActive !== false) toFlag.push(s);
      else toKeep.push(s);
    });

    // Update Firestore and local state for all flagged members
    for (const s of toFlag) {
      await updateDoc(doc(db,"users",s.id), { isActive: false });
      await logAudit(db, { type: "member", id: s.id, name: s.name }, [{ label: "Status", from: "Active", to: "Inactive", note: "flagged inactive" }]);
      setStudents(prev=>prev.map(u=>u.id===s.id?{...u,isActive:false}:u));
    }

    setResult({ flagged: toFlag.length, names: toFlag.map(s=>s.name) });
    showToast(toFlag.length > 0
      ? `Marked ${toFlag.length} member${toFlag.length>1?"s":""} Inactive`
      : "All members are active — no changes made"
    );
    setBusy(false);
  };

  return (
    <Card style={{marginBottom:14,border:"1px solid rgba(200,160,74,0.3)"}}>
      <div style={{fontWeight:700,color:"#C8A04A",marginBottom:8}}>📋 Member Activity Check</div>
      <div style={{fontSize:12,color:"#ccc",marginBottom:12}}>
        Scans all members and marks anyone with no training or events in the past 9 months as Inactive. Instructors are never auto-flagged.
      </div>
      {result && (
        <div style={{marginBottom:12}}>
          {result.flagged > 0
            ? <InfoBox type="warn">{result.flagged} member{result.flagged>1?"s":""} marked Inactive: {result.names.join(", ")}</InfoBox>
            : <InfoBox type="success">All members have recent activity — no changes made.</InfoBox>
          }
        </div>
      )}
      <Btn onClick={runCheck} disabled={busy} style={{width:"100%"}}>
        {busy?"Checking…":"Check Member Activity"}
      </Btn>
    </Card>
  );
}

// ─── Contact info (phone + date of birth) ─────────────────────────────────────
// Used in Settings and in the prompt shown at login. Saved to the member's private record.
function ContactForm({ profile, db, setProfile, setStudents, showToast, onDone, requireBoth, children }) {
  const [phone, setPhone] = useState(profile.phone || "");
  const [dob, setDob] = useState(profile.dob || "");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (requireBoth && (!phone.trim() || !dob)) { showToast("Phone number and date of birth are both required", "error"); return; }
    const err = validateContact({ phone, dob });
    if (err) { showToast(err, "error"); return; }
    const upd = {};
    if (phone.trim()) upd.phone = phone.trim();
    if (dob) upd.dob = dob;
    if (!Object.keys(upd).length) { showToast("Enter your phone number or date of birth", "error"); return; }
    setBusy(true);
    try {
      await saveMember(db, profile.id, upd);
      setProfile(p => ({ ...p, ...upd }));
      setStudents(prev => prev.map(s => s.id === profile.id ? { ...s, ...upd } : s));
      showToast("✅ Contact info saved");
      onDone && onDone();
    } catch (e) { showToast("Error: " + e.message, "error"); }
    setBusy(false);
  };
  return (<>
    <FInput label="Phone Number" type="tel" value={phone} onChange={e=>setPhone(e.target.value)} placeholder="(612) 555-0100" />
    <FInput label="Date of Birth" type="date" value={dob} max={getLocalToday()} onChange={e=>setDob(e.target.value)} />
    <div style={{fontSize:11,color:"#bbb",marginBottom:12}}>🔒 Only the instructors and managers can see your phone number, date of birth and email.</div>
    <div style={{display:"flex",gap:10}}>
      <Btn onClick={save} disabled={busy} style={{flex:2}}>{busy ? "Saving…" : "Save"}</Btn>
      {children}
    </div>
  </>);
}

// Full-screen and cannot be dismissed: shown at every login until both phone number and date of birth are on file
function ContactPrompt({ profile, onLogout, ...rest }) {
  return (
    <Modal title="Complete your profile" required>
      <div style={{fontSize:13,color:"#ddd",marginBottom:14}}>
        Hi {String(profile.name || "").split(" ")[0] || "there"}! Both fields are required before you can continue.
      </div>
      <ContactForm profile={profile} requireBoth {...rest}>
        <Btn variant="ghost" onClick={onLogout} style={{flex:1}}>Log out</Btn>
      </ContactForm>
    </Modal>
  );
}

// Instructor tool: move phone / DOB / email out of the public member records (run once, safe to repeat)
function PrivateDataMigration({ db, showToast }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const run = async () => {
    if (!window.confirm("Move every member's phone, date of birth and email to private storage?")) return;
    setBusy(true);
    try {
      const r = await migratePrivateFields(db);
      setResult(r);
      showToast(r.failed.length ? `Moved ${r.moved}, ${r.failed.length} failed` : `✅ Moved ${r.moved} member${r.moved!==1?"s":""}`, r.failed.length ? "error" : "success");
    } catch (e) { showToast("Error: " + e.message, "error"); }
    setBusy(false);
  };
  return (
    <Card style={{marginBottom:14}}>
      <div style={{fontWeight:700,color:"#C8A04A",marginBottom:6}}>🔒 Private Member Data</div>
      <div style={{fontSize:12,color:"#ddd",marginBottom:10}}>
        Phone, date of birth and email are now stored where only instructors, managers and the member can read them. Run this once to move the existing records. It is safe to run again.
      </div>
      <Btn onClick={run} disabled={busy} style={{width:"100%"}}>{busy ? "Moving…" : "Move existing data to private storage"}</Btn>
      {result && (
        <div style={{marginTop:10,fontSize:12,color:"#ddd"}}>
          {result.moved} moved · {result.already} already private
          {result.failed.length > 0 && <div style={{color:"#fca5a5",marginTop:4}}>Failed: {result.failed.join(" · ")}</div>}
        </div>
      )}
    </Card>
  );
}

// ─── Settings ─────────────────────────────────────────────────────────────────
function SettingsView({ profile, setProfile, authUser, db, showToast, isInstructor, isManager, dojoSettings, setDojoSettings, students, setStudents, trainingDays, events }) {
  const [newEmail, setNewEmail] = useState(profile.email);
  const [currentPass, setCurrentPass] = useState("");
  const [newPass, setNewPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [geoStatus, setGeoStatus] = useState("");

  // Period management state
  const [semForm, setSemForm] = useState({ name:"", start:"", end:"" });
  const [yearlyForm, setYearlyForm] = useState({ name: dojoSettings?.yearlyName||"", start: dojoSettings?.yearlyStart||"" });
  const semesters = dojoSettings?.semesters || [];

  const saveEmail = async () => {
    if (!newEmail.trim()||!currentPass) { showToast("Email and current password required","error"); return; }
    if (newEmail.trim() === profile.email) { showToast("That is already your current email","error"); return; }
    setBusy(true);
    try {
      // Re-authenticate with current credentials first
      const cred = EmailAuthProvider.credential(authUser.email, currentPass);
      await reauthenticateWithCredential(authUser, cred);
      // Update Firebase Auth email (this updates login credentials)
      await updateEmail(authUser, newEmail.trim());
      // Update Firestore profile to match
      await saveMember(db, profile.id, { email: newEmail.trim() });
      // Update local profile state
      setProfile(p=>({...p, email: newEmail.trim()}));
      showToast("✅ Email updated! Use your new email to log in next time.");
      setCurrentPass(""); setNewEmail(newEmail.trim());
    } catch(e) {
      if (e.code==="auth/wrong-password"||e.code==="auth/invalid-credential") showToast("Current password is incorrect","error");
      else if (e.code==="auth/email-already-in-use") showToast("That email is already in use by another account","error");
      else if (e.code==="auth/invalid-email") showToast("Invalid email address","error");
      else if (e.code==="auth/requires-recent-login") showToast("Session expired — please log out and log back in first","error");
      else showToast("Error: "+e.message,"error");
    }
    setBusy(false);
  };

  const savePassword = async () => {
    if (!currentPass||!newPass) { showToast("Both fields required","error"); return; }
    if (newPass.length<6) { showToast("Password must be 6+ characters","error"); return; }
    setBusy(true);
    try {
      const cred=EmailAuthProvider.credential(authUser.email,currentPass);
      await reauthenticateWithCredential(authUser,cred);
      await updatePassword(authUser,newPass);
      showToast("Password updated!"); setCurrentPass(""); setNewPass("");
    } catch(e) { showToast(e.code==="auth/wrong-password"?"Current password incorrect":"Error: "+e.message,"error"); }
    setBusy(false);
  };

  const setDojoLocation = () => {
    setGeoStatus("getting");
    navigator.geolocation.getCurrentPosition(async pos=>{
      const lat=pos.coords.latitude, lng=pos.coords.longitude;
      await setDoc(doc(db,"settings","dojo"),{lat,lng,updatedAt:serverTimestamp()},{merge:true});
      setDojoSettings(s=>({...s,lat,lng}));
      setGeoStatus("saved");
      showToast(`✅ Dojo location set! (${lat.toFixed(5)}, ${lng.toFixed(5)})`);
    }, ()=>{ setGeoStatus("error"); showToast("Could not get location","error"); });
  };

  const addSemester = async () => {
    if (!semForm.name||!semForm.start||!semForm.end) { showToast("All semester fields required","error"); return; }
    if (semForm.start >= semForm.end) { showToast("End date must be after start date","error"); return; }
    const updated = [...semesters, { name:semForm.name, start:semForm.start, end:semForm.end }];
    await setDoc(doc(db,"settings","dojo"),{semesters:updated},{merge:true});
    setDojoSettings(s=>({...s,semesters:updated}));
    setSemForm({name:"",start:"",end:""});
    showToast("Semester added!");
  };

  const deleteSemester = async i => {
    const updated = semesters.filter((_,idx)=>idx!==i);
    await setDoc(doc(db,"settings","dojo"),{semesters:updated},{merge:true});
    setDojoSettings(s=>({...s,semesters:updated}));
    showToast("Semester removed");
  };

  const saveYearly = async () => {
    if (!yearlyForm.start) { showToast("Start date required","error"); return; }
    await setDoc(doc(db,"settings","dojo"),{yearlyName:yearlyForm.name||"Current Year",yearlyStart:yearlyForm.start},{merge:true});
    setDojoSettings(s=>({...s,yearlyName:yearlyForm.name||"Current Year",yearlyStart:yearlyForm.start}));
    showToast("Yearly period saved!");
  };

  return (
    <div>
      <h2 style={{margin:"0 0 18px",fontSize:22,fontWeight:800}}>Settings</h2>

      {isInstructor && (<>
        {/* Dojo Location */}
        <Card style={{marginBottom:14,border:"1px solid rgba(200,160,74,0.3)"}}>
          <div style={{fontWeight:700,color:"#C8A04A",marginBottom:12}}>📍 Dojo Location (Check-In)</div>
          {dojoSettings?.lat
            ?<InfoBox type="success">Location set: {dojoSettings.lat.toFixed(5)}, {dojoSettings.lng.toFixed(5)}</InfoBox>
            :<InfoBox type="warn">No location set — students cannot check in until configured.</InfoBox>}
          <Btn onClick={setDojoLocation} disabled={geoStatus==="getting"} style={{width:"100%"}}>
            {geoStatus==="getting"?"📡 Getting location…":dojoSettings?.lat?"🔄 Update Location":"📍 Set Dojo Location"}
          </Btn>
        </Card>

        {/* Yearly Period */}
        <Card style={{marginBottom:14,border:"1px solid rgba(200,160,74,0.3)"}}>
          <div style={{fontWeight:700,color:"#C8A04A",marginBottom:12}}>📆 Yearly Period</div>
          {dojoSettings?.yearlyStart && (
            <InfoBox type="success">
              {dojoSettings.yearlyName||"Current Year"}: {dojoSettings.yearlyStart} → {getYearlyRange(dojoSettings)?.end}
            </InfoBox>
          )}
          <FInput label="Period Name (e.g. 2024-2025)" value={yearlyForm.name} onChange={e=>setYearlyForm(f=>({...f,name:e.target.value}))} placeholder="2024-2025 Academic Year" />
          <FInput label="Start Date" type="date" value={yearlyForm.start} onChange={e=>setYearlyForm(f=>({...f,start:e.target.value}))} />
          {yearlyForm.start && <div style={{fontSize:12,color:"#ccc",marginBottom:10}}>Period: {yearlyForm.start} → {(() => { const d=new Date(yearlyForm.start); d.setFullYear(d.getFullYear()+1); d.setDate(d.getDate()-1); return d.toISOString().split("T")[0]; })()}</div>}
          <Btn onClick={saveYearly} style={{width:"100%"}}>Save Yearly Period</Btn>
        </Card>

        {/* Semesters */}
        <Card style={{marginBottom:14,border:"1px solid rgba(200,160,74,0.3)"}}>
          <div style={{fontWeight:700,color:"#C8A04A",marginBottom:12}}>🗓️ Semesters</div>
          {semesters.length===0
            ?<div style={{color:"#bbb",fontSize:13,marginBottom:12}}>No semesters added yet.</div>
            :semesters.map((s,i)=>(
              <div key={i} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"8px 0",borderBottom:"1px solid rgba(255,255,255,0.06)"}}>
                <div>
                  <div style={{fontSize:13,fontWeight:600,color:"#fff"}}>{s.name}</div>
                  <div style={{fontSize:11,color:"#ccc"}}>{s.start} → {s.end}</div>
                </div>
                <button onClick={()=>deleteSemester(i)} style={{background:"rgba(220,38,38,0.3)",border:"none",borderRadius:6,color:"#fca5a5",padding:"3px 10px",cursor:"pointer",fontSize:12}}>✕</button>
              </div>
            ))
          }
          <div style={{marginTop:14,paddingTop:12,borderTop:"1px solid rgba(255,255,255,0.08)"}}>
            <div style={{fontSize:12,color:"#C8A04A",fontWeight:600,marginBottom:8,textTransform:"uppercase",letterSpacing:"0.08em"}}>Add Semester</div>
            <FInput label="Semester Name" value={semForm.name} onChange={e=>setSemForm(f=>({...f,name:e.target.value}))} placeholder="e.g. Fall 2025" />
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
              <FInput label="Start Date" type="date" value={semForm.start} onChange={e=>setSemForm(f=>({...f,start:e.target.value}))} />
              <FInput label="End Date" type="date" value={semForm.end} onChange={e=>setSemForm(f=>({...f,end:e.target.value}))} />
            </div>
            <Btn onClick={addSemester} style={{width:"100%"}}>+ Add Semester</Btn>
          </div>
        </Card>
      </>)}

      {/* Fee Schedule — display to all, editable by instructor/manager */}
      <FeeScheduleEditor dojoSettings={dojoSettings} setDojoSettings={setDojoSettings} db={db} showToast={showToast} canEdit={isInstructor||isManager} />

      {/* Venmo Payment Import — instructor only */}
      {isInstructor && (
        <VenmoImport students={students} setStudents={setStudents} db={db} showToast={showToast} dojoSettings={dojoSettings} />
      )}

      {/* Activity Check — instructor only */}
      {isInstructor && (
        <ActivityChecker students={students} setStudents={setStudents} trainingDays={trainingDays} events={events} db={db} showToast={showToast} />
      )}

      {/* Private member data move — instructor only */}
      {isInstructor && <PrivateDataMigration db={db} showToast={showToast} />}
      {isInstructor && <DanBackfillTool db={db} students={students} showToast={showToast} />}
      {isInstructor && <FinanceAccessCard db={db} students={students} profile={profile} showToast={showToast} />}

      {/* Account settings */}
      <Card style={{marginBottom:14}}>
        <div style={{fontWeight:700,color:"#C8A04A",marginBottom:12}}>My Contact Info</div>
        <ContactForm profile={profile} db={db} setProfile={setProfile} setStudents={setStudents} showToast={showToast} />
      </Card>

      <Card style={{marginBottom:14}}>
        <div style={{fontWeight:700,color:"#C8A04A",marginBottom:12}}>Change Email</div>
        <FInput label="New Email" type="email" value={newEmail} onChange={e=>setNewEmail(e.target.value)} />
        <FInput label="Current Password (to confirm)" type="password" value={currentPass} onChange={e=>setCurrentPass(e.target.value)} />
        <Btn onClick={saveEmail} disabled={busy} style={{width:"100%"}}>{busy?"Updating…":"Update Email"}</Btn>
      </Card>

      <Card style={{marginBottom:14}}>
        <div style={{fontWeight:700,color:"#C8A04A",marginBottom:12}}>Change Password</div>
        <FInput label="Current Password" type="password" value={currentPass} onChange={e=>setCurrentPass(e.target.value)} />
        <FInput label="New Password" type="password" value={newPass} onChange={e=>setNewPass(e.target.value)} />
        <Btn onClick={savePassword} disabled={busy} style={{width:"100%"}}>{busy?"Updating…":"Update Password"}</Btn>
      </Card>

      <Card style={{background:"rgba(0,0,0,0.3)"}}>
        <div style={{fontSize:13,color:"#bbb"}}>Logged in as: <span style={{color:"#ddd"}}>{profile.email}</span></div>
        <div style={{fontSize:13,color:"#bbb",marginTop:4}}>Role: <span style={{color:profile.role==="instructor"?"#C8A04A":"#aaa",textTransform:"capitalize"}}>{profile.role}</span></div>
        <div style={{fontSize:13,color:"#bbb",marginTop:4}}>Member since: <span style={{color:"#ddd"}}>{profile.joinDate}</span></div>
      </Card>

      <div style={{textAlign:"center",marginTop:24,paddingBottom:8}}>
        <div style={{fontSize:11,color:"#fff",letterSpacing:"0.1em",textTransform:"uppercase"}}>{DOJO_NAME}</div>
      </div>
    </div>
  );
}
