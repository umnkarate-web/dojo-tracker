import { useState, useEffect, useCallback, Component } from "react";
import { initializeApp } from "firebase/app";
import {
  getAuth, signInWithEmailAndPassword, signOut, onAuthStateChanged,
  updatePassword, updateEmail, EmailAuthProvider, reauthenticateWithCredential,
  sendPasswordResetEmail, createUserWithEmailAndPassword,
} from "firebase/auth";
import {
  getFirestore, doc, getDoc, setDoc, updateDoc, deleteDoc,
  collection, getDocs, query, where, serverTimestamp, runTransaction,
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
const APP_VERSION = "2.25.00";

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
            {view==="myrecord" && <MyRecordView {...shared} />}
            {view==="settings" && <SettingsView {...shared} authUser={authUser} setProfile={setProfile} students={students} setStudents={setStudents} trainingDays={trainingDays} events={events} />}
          </TabErrorBoundary>
        )}
      </div>

      <div style={{position:"fixed",bottom:0,left:"50%",transform:"translateX(-50%)",width:"100%",maxWidth:480,background:"rgba(10,10,26,0.95)",borderTop:"1px solid rgba(200,160,74,0.2)",display:"flex",justifyContent:"space-around",padding:"8px 0 14px",backdropFilter:"blur(10px)",zIndex:100}}>
        {navItems.map(n=>(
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
          {[["last","Last Name"],["first","First Name"],["rank","Rank"]].map(([k,l])=>(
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
              {!activeCollapsed && active.map(renderCard)}
            </>}
            {inactive.length>0&&<>
              <SectionHeader label="○ Inactive" count={inactive.length} color="#9ca3af" collapsed={inactiveCollapsed} onToggle={()=>setInactiveCollapsed(c=>!c)} />
              {!inactiveCollapsed && inactive.map(renderCard)}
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
async function buildDanPdf(kind, reg, member) {
  const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
  const bytes = Uint8Array.from(atob(DAN_FORM_B64[kind]), c => c.charCodeAt(0));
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
  const [emailOpen, setEmailOpen] = useState(false);

  const lastName  = n => n?.trim().split(" ").slice(-1)[0]||"";
  const firstName = n => n?.trim().split(" ")[0]||"";
  const roleMarker = s => s.role==="instructor"?"** ":s.role==="manager"?"* ":"";

  const sorted = [...students].sort((a,b)=>{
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
        {[["last","Last Name"],["first","First Name"],["rank","Rank"]].map(([k,l])=>(
          <button key={k} onClick={()=>setSortBy(k)} style={{flex:1,background:sortBy===k?"rgba(200,160,74,0.25)":"rgba(255,255,255,0.05)",border:sortBy===k?"1px solid rgba(200,160,74,0.6)":"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:sortBy===k?"#C8A04A":"#666",padding:"6px 4px",cursor:"pointer",fontSize:11,fontWeight:700,fontFamily:"inherit"}}>{l}</button>
        ))}
      </div>
      <div style={{fontSize:11,color:"#bbb",marginBottom:10}}>** Instructor &nbsp;· &nbsp;* Manager</div>
      {nonPayingSection}
      {active.length>0&&<><div style={{fontSize:11,color:"#4ade80",fontWeight:700,letterSpacing:"0.1em",textTransform:"uppercase",marginBottom:8}}>● Active ({active.length})</div>{active.map(renderCard)}</>}
      {inactive.length>0&&<>
        <div onClick={()=>setInactiveCollapsed(c=>!c)} style={{display:"flex",justifyContent:"space-between",alignItems:"center",cursor:"pointer",userSelect:"none",padding:"6px 0",margin:"10px 0 0",marginBottom:inactiveCollapsed?0:8}}>
          <div style={{fontSize:11,color:"#9ca3af",fontWeight:700,letterSpacing:"0.1em",textTransform:"uppercase"}}>○ Inactive ({inactive.length})</div>
          <span style={{color:"#9ca3af",fontSize:14,transition:"transform 0.2s",display:"inline-block",transform:inactiveCollapsed?"rotate(-90deg)":"rotate(0deg)"}}>⌄</span>
        </div>
        {!inactiveCollapsed && inactive.map(renderCard)}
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

  const sorted = [...filtered].sort((a,b)=>{
    let cmp = 0;
    if (sortBy==="points") cmp = b.periodPts - a.periodPts;   // uses active period
    else if (sortBy==="rank")  cmp = (b.beltIndex||0) - (a.beltIndex||0);
    else if (sortBy==="last")  cmp = lastName(a.name).localeCompare(lastName(b.name));
    else if (sortBy==="first") cmp = firstName(a.name).localeCompare(firstName(b.name));
    return sortDir==="asc" ? -cmp : cmp;
  });

  const SORT_OPTS = [["points","Points"],["last","Last Name"],["first","First Name"],["rank","Rank"]];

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
            {!activeCollapsed && activeRows.map((r,i) => renderReportCard(r,i,true))}
          </>)}
          {inactiveRows.length > 0 && (<>
            <div style={{paddingTop:activeRows.length>0&&!activeCollapsed?14:0,marginTop:activeRows.length>0?8:0,borderTop:activeRows.length>0?"1px solid rgba(255,255,255,0.08)":"none"}}>
              <SectionHeader label="○ Inactive" count={inactiveRows.length} color="#9ca3af" collapsed={inactiveCollapsed} onToggle={()=>setInactiveCollapsed(c=>!c)} />
              {!inactiveCollapsed && inactiveRows.map((r,i) => renderReportCard(r,i,false))}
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

// ─── Blank federation forms (embedded so they print offline; do not edit) ─────────────────────
// AAKF Dan Rank Registration (letter) and WTKF Dan Ranking Registration Application (A4), as supplied by the federations.
const DAN_FORM_B64 = {
  aakf: [
    "JVBERi0xLjcNCiW1tbW1DQoxIDAgb2JqDQo8PC9UeXBlL0NhdGFsb2cvUGFnZXMgMiAwIFIvTGFuZyhlbi1VUykgL01ldGFkYXRhIDI5IDAgUi",
    "9WaWV3ZXJQcmVmZXJlbmNlcyAzMCAwIFI+Pg0KZW5kb2JqDQoyIDAgb2JqDQo8PC9UeXBlL1BhZ2VzL0NvdW50IDEvS2lkc1sgMyAwIFJdID4+",
    "DQplbmRvYmoNCjMgMCBvYmoNCjw8L1R5cGUvUGFnZS9QYXJlbnQgMiAwIFIvUmVzb3VyY2VzPDwvRm9udDw8L0YxIDUgMCBSL0YyIDkgMCBSL0",
    "YzIDExIDAgUi9GNCAxMyAwIFIvRjUgMTggMCBSPj4vRXh0R1N0YXRlPDwvR1M3IDcgMCBSL0dTOCA4IDAgUj4+L1Byb2NTZXRbL1BERi9UZXh0",
    "L0ltYWdlQi9JbWFnZUMvSW1hZ2VJXSA+Pi9NZWRpYUJveFsgMCAwIDYxMiA3OTJdIC9Db250ZW50cyA0IDAgUi9Hcm91cDw8L1R5cGUvR3JvdX",
    "AvUy9UcmFuc3BhcmVuY3kvQ1MvRGV2aWNlUkdCPj4vVGFicy9TPj4NCmVuZG9iag0KNCAwIG9iag0KPDwvRmlsdGVyL0ZsYXRlRGVjb2RlL0xl",
    "bmd0aCA5NTU+Pg0Kc3RyZWFtDQp4nL2Z3WvbSBDA3w3+H/ahD1Ihm5393nAcpLQpXKHQ1nAPyRF8qeOaELlN3HL97zsj20l61jglHckPYRXL+u",
    "18z6y+jEdGG/oUsMqoiH9TsepmNh79/Vw149GLyXh0eALKJl2imlyOR4D3GQUKrNfOq5hBJzW5xttef0hqfouPVPP2Km+uXo9Hp9Xx8ZsTVf+j",
    "Jn+NR6/woe/Goy+/QbdgdAwP6C10w3o5rQ981aj306Y+cNWVINe5ogsw3Pf1ga1m88XtirA309Vi2cihfU46ZQb9RBGtAtDG/8RJVhuLho1WJy",
    "8FcntA3mhvd0Bv61BNr+uDUM3qUh2RRdU5fmqA6vy8ayW3M2uctsDtTJQEXtvAk85FYR5dx7EwSVB6RCpBViza7RFq4ySCwBJ15oFr4gPfFAM7",
    "HzWwWu0hMCHrvAt6SYHZqBsKzWlzhcFJa4eJD5cLitNbXKxoQZHbftf+uyGlzLeRvInZOz3dB7SgqULULnGCPEwhglYyaB7HMnv0DswkLFfeO0",
    "JJGnY4r/7DnJ029l6b/0lg3wEGzJU5doIVPtSjpScXp38Y8yIaE+KfYhKDtVR5uyUW1CzYoAOn2WaK2rxeR5Uc0WPyZID3Jff/sSoYoBao0HZv",
    "oJfKHvyvAO9W/URq0qH0707bQE3oVd1ZfNW2V2qJnnVJaVph+NZg1262qCM63Qrva6N52abvtVMIOiBW75CZPf5shENC31voELcnbRmbvI7A7K",
    "YHywRHeYUtsGI86lgiy+so3G3RnrZXcWt+SatjJ2Mit59L2fwWWdBsVuff8mjo9OigLYt8FvDB5MFGUMiC7uo44hNF6yzAJWtbGBDVXZCruTSC",
    "ZRAWKnSCog6JA118Ih+5uKLJXl1TYH6cKYyL5dfV2m/QlO1qqY6P8es3NYTqRLBWAO5OWg37UpKzNGMMAAKjwy6IdPj5c5t+lt9mH0nV/36X7L",
    "BK20J2wyUzHOoxWg50VmGPjFJuG2XKsme1ZFU1OnHwTV93NxjvTmCy7VZgdyJ6CoA/LSxItEcADW4IkVJs0/oAIuU0kJWK0wC8SP323CUMEPib",
    "9OZzpkOiAUAx0di/P4/Kz+HY4XSS+x/EIXMyi07iXhdWubeL2lfzZrrtlr9SJp8d0TC192BLNg0ZDYnbYS/HnklHHih6gpZpPn5MNOmj1cIie4",
    "haH6itGwBkHb2v2jP9H+FSkIsjQows9z4aNtP8wy5kO+D38joHZwlmTz0o3WCaKgOAXDYUKQOAQtbl0beOPwBli83BDQplbmRzdHJlYW0NCmVu",
    "ZG9iag0KNSAwIG9iag0KPDwvVHlwZS9Gb250L1N1YnR5cGUvVHJ1ZVR5cGUvTmFtZS9GMS9CYXNlRm9udC9UaW1lc05ld1JvbWFuUFMtQm9sZE",
    "1UL0VuY29kaW5nL1dpbkFuc2lFbmNvZGluZy9Gb250RGVzY3JpcHRvciA2IDAgUi9GaXJzdENoYXIgMzIvTGFzdENoYXIgMTE2L1dpZHRocyAy",
    "MSAwIFI+Pg0KZW5kb2JqDQo2IDAgb2JqDQo8PC9UeXBlL0ZvbnREZXNjcmlwdG9yL0ZvbnROYW1lL1RpbWVzTmV3Um9tYW5QUy1Cb2xkTVQvRm",
    "xhZ3MgMzIvSXRhbGljQW5nbGUgMC9Bc2NlbnQgODkxL0Rlc2NlbnQgLTIxNi9DYXBIZWlnaHQgNjc3L0F2Z1dpZHRoIDQyNy9NYXhXaWR0aCAy",
    "NTU4L0ZvbnRXZWlnaHQgNzAwL1hIZWlnaHQgMjUwL0xlYWRpbmcgNDIvU3RlbVYgNDIvRm9udEJCb3hbIC01NTggLTIxNiAyMDAwIDY3N10gPj",
    "4NCmVuZG9iag0KNyAwIG9iag0KPDwvVHlwZS9FeHRHU3RhdGUvQk0vTm9ybWFsL2NhIDE+Pg0KZW5kb2JqDQo4IDAgb2JqDQo8PC9UeXBlL0V4",
    "dEdTdGF0ZS9CTS9Ob3JtYWwvQ0EgMT4+DQplbmRvYmoNCjkgMCBvYmoNCjw8L1R5cGUvRm9udC9TdWJ0eXBlL1RydWVUeXBlL05hbWUvRjIvQm",
    "FzZUZvbnQvQkNERUVFK0NhbGlicmkvRW5jb2RpbmcvV2luQW5zaUVuY29kaW5nL0ZvbnREZXNjcmlwdG9yIDEwIDAgUi9GaXJzdENoYXIgMzIv",
    "TGFzdENoYXIgMzIvV2lkdGhzIDIyIDAgUj4+DQplbmRvYmoNCjEwIDAgb2JqDQo8PC9UeXBlL0ZvbnREZXNjcmlwdG9yL0ZvbnROYW1lL0JDRE",
    "VFRStDYWxpYnJpL0ZsYWdzIDMyL0l0YWxpY0FuZ2xlIDAvQXNjZW50IDc1MC9EZXNjZW50IC0yNTAvQ2FwSGVpZ2h0IDc1MC9BdmdXaWR0aCA1",
    "MjEvTWF4V2lkdGggMTc0My9Gb250V2VpZ2h0IDQwMC9YSGVpZ2h0IDI1MC9TdGVtViA1Mi9Gb250QkJveFsgLTUwMyAtMjUwIDEyNDAgNzUwXS",
    "AvRm9udEZpbGUyIDIzIDAgUj4+DQplbmRvYmoNCjExIDAgb2JqDQo8PC9UeXBlL0ZvbnQvU3VidHlwZS9UcnVlVHlwZS9OYW1lL0YzL0Jhc2VG",
    "b250L1RpbWVzTmV3Um9tYW5QU01UL0VuY29kaW5nL1dpbkFuc2lFbmNvZGluZy9Gb250RGVzY3JpcHRvciAxMiAwIFIvRmlyc3RDaGFyIDMyL0",
    "xhc3RDaGFyIDEyMS9XaWR0aHMgMjcgMCBSPj4NCmVuZG9iag0KMTIgMCBvYmoNCjw8L1R5cGUvRm9udERlc2NyaXB0b3IvRm9udE5hbWUvVGlt",
    "ZXNOZXdSb21hblBTTVQvRmxhZ3MgMzIvSXRhbGljQW5nbGUgMC9Bc2NlbnQgODkxL0Rlc2NlbnQgLTIxNi9DYXBIZWlnaHQgNjkzL0F2Z1dpZH",
    "RoIDQwMS9NYXhXaWR0aCAyNjE0L0ZvbnRXZWlnaHQgNDAwL1hIZWlnaHQgMjUwL0xlYWRpbmcgNDIvU3RlbVYgNDAvRm9udEJCb3hbIC01Njgg",
    "LTIxNiAyMDQ2IDY5M10gPj4NCmVuZG9iag0KMTMgMCBvYmoNCjw8L1R5cGUvRm9udC9TdWJ0eXBlL1R5cGUwL0Jhc2VGb250L1RpbWVzTmV3Um",
    "9tYW5QU01UL0VuY29kaW5nL0lkZW50aXR5LUgvRGVzY2VuZGFudEZvbnRzIDE0IDAgUi9Ub1VuaWNvZGUgMjQgMCBSPj4NCmVuZG9iag0KMTQg",
    "MCBvYmoNClsgMTUgMCBSXSANCmVuZG9iag0KMTUgMCBvYmoNCjw8L0Jhc2VGb250L1RpbWVzTmV3Um9tYW5QU01UL1N1YnR5cGUvQ0lERm9udF",
    "R5cGUyL1R5cGUvRm9udC9DSURUb0dJRE1hcC9JZGVudGl0eS9EVyAxMDAwL0NJRFN5c3RlbUluZm8gMTYgMCBSL0ZvbnREZXNjcmlwdG9yIDE3",
    "IDAgUi9XIDI2IDAgUj4+DQplbmRvYmoNCjE2IDAgb2JqDQo8PC9PcmRlcmluZyhJZGVudGl0eSkgL1JlZ2lzdHJ5KEFkb2JlKSAvU3VwcGxlbW",
    "VudCAwPj4NCmVuZG9iag0KMTcgMCBvYmoNCjw8L1R5cGUvRm9udERlc2NyaXB0b3IvRm9udE5hbWUvVGltZXNOZXdSb21hblBTTVQvRmxhZ3Mg",
    "MzIvSXRhbGljQW5nbGUgMC9Bc2NlbnQgODkxL0Rlc2NlbnQgLTIxNi9DYXBIZWlnaHQgNjkzL0F2Z1dpZHRoIDQwMS9NYXhXaWR0aCAyNjE0L0",
    "ZvbnRXZWlnaHQgNDAwL1hIZWlnaHQgMjUwL0xlYWRpbmcgNDIvU3RlbVYgNDAvRm9udEJCb3hbIC01NjggLTIxNiAyMDQ2IDY5M10gL0ZvbnRG",
    "aWxlMiAyNSAwIFI+Pg0KZW5kb2JqDQoxOCAwIG9iag0KPDwvVHlwZS9Gb250L1N1YnR5cGUvVHJ1ZVR5cGUvTmFtZS9GNS9CYXNlRm9udC9UaW",
    "1lc05ld1JvbWFuUFMtSXRhbGljTVQvRW5jb2RpbmcvV2luQW5zaUVuY29kaW5nL0ZvbnREZXNjcmlwdG9yIDE5IDAgUi9GaXJzdENoYXIgMzIv",
    "TGFzdENoYXIgMTE3L1dpZHRocyAyOCAwIFI+Pg0KZW5kb2JqDQoxOSAwIG9iag0KPDwvVHlwZS9Gb250RGVzY3JpcHRvci9Gb250TmFtZS9UaW",
    "1lc05ld1JvbWFuUFMtSXRhbGljTVQvRmxhZ3MgMzIvSXRhbGljQW5nbGUgLTE2LjQvQXNjZW50IDg5MS9EZXNjZW50IC0yMTYvQ2FwSGVpZ2h0",
    "IDY5NC9BdmdXaWR0aCA0MDIvTWF4V2lkdGggMTgzMS9Gb250V2VpZ2h0IDQwMC9YSGVpZ2h0IDI1MC9MZWFkaW5nIDQyL1N0ZW1WIDQwL0Zvbn",
    "RCQm94WyAtNDk4IC0yMTYgMTMzMyA2OTRdID4+DQplbmRvYmoNCjIwIDAgb2JqDQo8PC9BdXRob3IoQXJ0IFdvbmcpIC9DcmVhdG9yKP7/AE0A",
    "aQBjAHIAbwBzAG8AZgB0AK4AIABXAG8AcgBkACAAMgAwADEANikgL0NyZWF0aW9uRGF0ZShEOjIwMjEwMjA4MTI0OTIxLTA2JzAwJykgL01vZE",
    "RhdGUoRDoyMDIxMDIwODEyNDkyMS0wNicwMCcpIC9Qcm9kdWNlcij+/wBNAGkAYwByAG8AcwBvAGYAdACuACAAVwBvAHIAZAAgADIAMAAxADYp",
    "ID4+DQplbmRvYmoNCjIxIDAgb2JqDQpbIDI1MCAwIDAgMCA1MDAgMCAwIDAgMCAwIDAgMCAwIDAgMjUwIDAgNTAwIDAgMCAwIDAgNTAwIDAgMC",
    "AwIDAgMCAwIDAgMCAwIDAgMCA3MjIgMCAwIDcyMiAwIDYxMSAwIDAgMCAwIDc3OCAwIDAgMCAwIDAgMCA3MjIgMCAwIDAgMCAwIDAgMCAwIDAg",
    "MCAwIDAgMCAwIDUwMCAwIDAgMCA0NDQgMCA1MDAgMCAyNzggMCA1NTYgMCAwIDU1NiA1MDAgMCAwIDQ0NCAzODkgMzMzXSANCmVuZG9iag0KMj",
    "IgMCBvYmoNClsgMjI2XSANCmVuZG9iag0KMjMgMCBvYmoNCjw8L0ZpbHRlci9GbGF0ZURlY29kZS9MZW5ndGggMTkzODkvTGVuZ3RoMSA4MTc0",
    "MD4+DQpzdHJlYW0NCnic7H0HfFRV2v45907LzCQzk2SSSSZhZpgkBIYUIIEEkAyk0DuDCTUhhYABAoQiAkZR0Cj2XtG1rVgmA2rA7mJZC/a+Fn",
    "ZdV1ex7eoqAvmec985ENjV/7fV9fvPmzzzPOc95Z763pMfyQ/GGWN2fOhYbeWoihkF/Wy3M+6ZwBh/onLUhPKrmqviGc/MYEwpnDy9YOC1j9bd",
    "g7yzUKu2fkld60XvXoSyJ12C/A/qV7d5d7W+UczYtgsY0z/Q1LpwycZ31SGMLV3LWHxgYcvJTa9W7ihi7BbUsX3Q3FjX8O3Ek8Noz4r2BjfDEX",
    "9nxn6kK5DOal7StnbEOOMBpD9ibNEdLcvq6/Ia+t7M2L2FKD5zSd3a1nxz9pvIb0Z575LGtrqrTt+2mnFfMtJnLK1b0njdga/nM/Yp+lu4snXZ",
    "yrZuN9vMeMZBUb51RWNr0sLeaYydchMe9wkTc2EYum/24jUfz7cN/5qlmZiw+z9Z/6zg18eumfz9gUPtcZ+aBiMZxxRGhnoGdpjxPeZt3x84sC",
    "3uU62lHpZ2h/C4+7F2ZmfDoRVwAdvCWOJg7bmcqboAv4DpmUl/pX4QmuxFrL7ANivMxBSbXlEUnaroPmD53Y+wrFO0HsAmTvd6WZCx7GepD8br",
    "lBwv490iT71PnyBGypJ1CUd7w59n/9+b4XV2x0/dh/8rpmtkN/zUffh7zGD49/RX3f/zmod/h+mKWO1P3YeY/fOmPM2u/Kn78HMw5fdszD9Sj3",
    "/DWv7VfYlZzGIWs5j946Zczc0/mFfL9v8n+/JzMbWYnfNT9yFmMYtZzGL2j5vuUdb0H3/mEnbef/qZMYtZzGIWs5jFLGYxi1nMYhaz/7sW+zkz",
    "ZjGLWcxiFrOYxSxmMYtZzGIWs5jF7L/beOy30WMWs5jFLGYxi1nMYhazmMUsZjGLWcxiFrOYxSxmMYtZzGIWs5jFLGYxi1nMYhazmMUsZjGLWc",
    "xiFrOYxSxmMYtZzP5LrHv3T92DmMXsJzY1iozo/yTVgRSUsprp2FKkU5gdHgNUPOvNJrIGtoJtyyz1xmU/2639z0/we//Kz7u/xvn6C7uXp3fX",
    "f7Jlf5/3Toi2n/jXPVDHqZczA/9US315/P9opf0fVvT/Xynsx433aO/fYRV/T2Ge/iN55/6zXfkPm/ovbe0/urOCszaf2bZyxfLWZUuXtJy0eF",
    "HzwqbGhgXz582dM3tWTXVoxvRpU6dMnjRxwvhxY8eMrqqsKB81Mlg24oThw4aWlgwZXFyQn9c/Nyc7y9/b40p22G3xFnOcyWjQ61SFs/6V/qpa",
    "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",
    "R4Z0pYpGF9TlkrD7j1+xFDM+rB0MWDsYoHaAPbf24Sutswdn/VnVN8XOccE/PP5ugPeS3m06Zd8emPjNNsswd5bwhy9r7NteCM3+sflZu4dhe+",
    "dbbjrY9TTegtv75CSHAunEMaXD2ys2LhZ+fTtr6InahUmbbdk1G39b03nDKJuNv85NOzzc3eJ2Ru4tnqhj88Cba60Tj1VFbh1ydh+HmbM268kR",
    "5ZNugyta/hH1w6Uw6TqVNCR/ZbnEKeBkr69eXL1o5XB6cMEKof9Nh13lLnm7Srs/eH2180Bnr7hUv6WjtJead9sqHHq2ri5i1tjfPt/8+YQ2v/",
    "WonDrk1qSEce6PKwLTrs0MD9gQNGD/1h7veCermN0rN2+cHTbmxKJC9tP41FneIR1quqqkXyb98LXT+tY+44788QNzwrTnwx4eF+2eWjpxR7W3",
    "vsMwN7/vjvr6hXWY17VPl2NfVM7e4OGzak3GPbHXiMt+wkXDSq50GHLSu28P0b4t/Xu2Zz78ZdSgwNM+VzVDnPpF5VW9wC7vWMcoHna+2rVqZ5",
    "tTKX1vdq1wuu0j3OG2LfILwbU9NdpRl7Q329fujpq//8Fej/7nx067FyckV62dXntv0JKNby5syriyp6zo87ozdX1vCv1XufitXDU6s/DG5PT8",
    "YZsDx/3a/+vBu/P8/B7VKWv8ZrBn9ApN2HN5fOSkfTax+0+tiAjUz3muepFPDGC7DBk+Z0GPhKBx5zaVtLq4OP6PuZt2RJUr5p24dKZkqrF21o",
    "HaebuJ8ldfPJu8LmltXNCCwbJva4sloRu9ERi/YV39oCibXvFoA7oxuDMjvm9hEX/5zqoD3F98JgWTA6niBn+FmlAeV953gvAv/dIH7Fuwa8Fm",
    "NV6UDCODhvF4qMwNNSlzIjKRjDcpc70/rcz9CX09WbQECk+wisrIolKyaJbRSBwmWTSW7Glgx8BbBv2ryyz4VwhAM7lSrC2QaHScLL2S7GUkwC",
    "CD2/IITywWgw8+gffUh6F76tR3MApAT0d/O0Rm/I4Mh/Bs6kIs8/GEFfMuJRe4c06e1We2W2g3t9llyez5veeOPlFgP3OPbBiH3eNFjfYX5dh3",
    "u3resj0cvjt6zbIn8vOS3e1CVpQNkY2bOXpKVGLKWfvZX5xw7+vx5LPeU0THN73NvtrDiuO/8Eb3NitObfHMK+165bb0UGT3/FE+T1xGr5ypHz",
    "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",
    "Xd6hefXsDZMHtQwpMgfrzpdqWSRvu+yoXy82y2H53NTTs6zP/XUzVleW2LaucDvfm2g5ll6fO/PXBtw5raRyq6dQIK1157YQxsXm3w9p9wv9mf",
    "Xir4uY+aazcZfUmNJW/Km+du6YhGCIys6HHHa3bszeNe1S1aUdUonuBZzvL35ceHddj1lT+p/jBf2bzEWTZs5fvWvy5Pm9G08bSzIwAABCVRn2",
    "DQplbmRzdHJlYW0NCmVuZG9iag0KMjYgMCBvYmoNClsgMFsgNzc4XSAgM1sgMjUwXSAgMTFbIDMzMyAzMzNdICAxOFsgMjc4XSAgMjlbIDI3OF",
    "0gIDM2WyA3MjJdICAzOVsgNzIyIDYxMV0gIDQ5WyA3MjJdICA2NlsgNTAwXSAgNjhbIDQ0NCA1MDBdICA3MVsgNTAwIDQ0NCAzMzMgNTAwXSAg",
    "NzZbIDI3OF0gIDc4WyA1MDBdICA4MFsgNzc4IDUwMCA1MDAgNTAwXSAgODVbIDMzMyAzODkgMjc4IDUwMCA1MDBdICA5MVsgNTAwIDUwMF0gID",
    "E3N1sgNTAwXSAgMTgyWyAzMzNdIF0gDQplbmRvYmoNCjI3IDAgb2JqDQpbIDI1MCAwIDAgMCAwIDAgMCAwIDMzMyAzMzMgMCAwIDAgMCAwIDI3",
    "OCAwIDAgMCAwIDAgMCAwIDAgMCAwIDI3OCAwIDAgMCAwIDAgMCA3MjIgMCAwIDcyMiA2MTEgMCAwIDAgMCAwIDAgMCAwIDcyMiAwIDAgMCAwID",
    "AgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDUwMCAwIDQ0NCA1MDAgMCA1MDAgNDQ0IDMzMyA1MDAgMCAyNzggMCA1MDAgMCA3NzggNTAwIDUwMCA1",
    "MDAgMCAzMzMgMzg5IDI3OCA1MDAgNTAwIDAgNTAwIDUwMF0gDQplbmRvYmoNCjI4IDAgb2JqDQpbIDI1MCAwIDAgMCAwIDAgMCAwIDAgMCAwID",
    "AgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgNjExIDAgMCAwIDAgNjExIDAgMCAwIDAgNjY3IDAgMCAwIDAgMCAw",
    "IDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDUwMCAwIDQ0NCA1MDAgNDQ0IDAgMCA1MDAgMCAwIDQ0NCAwIDcyMiAwIDUwMCAwIDAgMC",
    "AwIDI3OCA1MDBdIA0KZW5kb2JqDQoyOSAwIG9iag0KPDwvVHlwZS9NZXRhZGF0YS9TdWJ0eXBlL1hNTC9MZW5ndGggMzA1OD4+DQpzdHJlYW0N",
    "Cjw/eHBhY2tldCBiZWdpbj0i77u/IiBpZD0iVzVNME1wQ2VoaUh6cmVTek5UY3prYzlkIj8+PHg6eG1wbWV0YSB4bWxuczp4PSJhZG9iZTpucz",
    "ptZXRhLyIgeDp4bXB0az0iMy4xLTcwMSI+CjxyZGY6UkRGIHhtbG5zOnJkZj0iaHR0cDovL3d3dy53My5vcmcvMTk5OS8wMi8yMi1yZGYtc3lu",
    "dGF4LW5zIyI+CjxyZGY6RGVzY3JpcHRpb24gcmRmOmFib3V0PSIiICB4bWxuczpwZGY9Imh0dHA6Ly9ucy5hZG9iZS5jb20vcGRmLzEuMy8iPg",
    "o8cGRmOlByb2R1Y2VyPk1pY3Jvc29mdMKuIFdvcmQgMjAxNjwvcGRmOlByb2R1Y2VyPjwvcmRmOkRlc2NyaXB0aW9uPgo8cmRmOkRlc2NyaXB0",
    "aW9uIHJkZjphYm91dD0iIiAgeG1sbnM6ZGM9Imh0dHA6Ly9wdXJsLm9yZy9kYy9lbGVtZW50cy8xLjEvIj4KPGRjOmNyZWF0b3I+PHJkZjpTZX",
    "E+PHJkZjpsaT5BcnQgV29uZzwvcmRmOmxpPjwvcmRmOlNlcT48L2RjOmNyZWF0b3I+PC9yZGY6RGVzY3JpcHRpb24+CjxyZGY6RGVzY3JpcHRp",
    "b24gcmRmOmFib3V0PSIiICB4bWxuczp4bXA9Imh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC8iPgo8eG1wOkNyZWF0b3JUb29sPk1pY3Jvc2",
    "9mdMKuIFdvcmQgMjAxNjwveG1wOkNyZWF0b3JUb29sPjx4bXA6Q3JlYXRlRGF0ZT4yMDIxLTAyLTA4VDEyOjQ5OjIxLTA2OjAwPC94bXA6Q3Jl",
    "YXRlRGF0ZT48eG1wOk1vZGlmeURhdGU+MjAyMS0wMi0wOFQxMjo0OToyMS0wNjowMDwveG1wOk1vZGlmeURhdGU+PC9yZGY6RGVzY3JpcHRpb2",
    "4+CjxyZGY6RGVzY3JpcHRpb24gcmRmOmFib3V0PSIiICB4bWxuczp4bXBNTT0iaHR0cDovL25zLmFkb2JlLmNvbS94YXAvMS4wL21tLyI+Cjx4",
    "bXBNTTpEb2N1bWVudElEPnV1aWQ6OTc4MERCRUEtRDQxRS00NTAxLUIxMDgtNDZDNkIzOUVBNEM0PC94bXBNTTpEb2N1bWVudElEPjx4bXBNTT",
    "pJbnN0YW5jZUlEPnV1aWQ6OTc4MERCRUEtRDQxRS00NTAxLUIxMDgtNDZDNkIzOUVBNEM0PC94bXBNTTpJbnN0YW5jZUlEPjwvcmRmOkRlc2Ny",
    "aXB0aW9uPgogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIC",
    "AgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAg",
    "ICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIC",
    "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAg",
    "ICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCi",
    "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAg",
    "ICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIC",
    "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAg",
    "ICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgIC",
    "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAg",
    "ICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIC",
    "AgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAg",
    "ICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIC",
    "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAg",
    "ICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgIC",
    "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAg",
    "CiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIC",
    "AgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAg",
    "ICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIC",
    "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAg",
    "ICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgIC",
    "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAg",
    "ICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIC",
    "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAg",
    "ICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKPC9yZGY6UkRGPjwveDp4bXBtZXRhPjw/eHBhY2tldCBlbm",
    "Q9InciPz4NCmVuZHN0cmVhbQ0KZW5kb2JqDQozMCAwIG9iag0KPDwvRGlzcGxheURvY1RpdGxlIHRydWU+Pg0KZW5kb2JqDQozMSAwIG9iag0K",
    "PDwvVHlwZS9YUmVmL1NpemUgMzEvV1sgMSA0IDJdIC9Sb290IDEgMCBSL0luZm8gMjAgMCBSL0lEWzxFQURCODA5NzFFRDQwMTQ1QjEwODQ2Qz",
    "ZCMzlFQTRDND48RUFEQjgwOTcxRUQ0MDE0NUIxMDg0NkM2QjM5RUE0QzQ+XSAvRmlsdGVyL0ZsYXRlRGVjb2RlL0xlbmd0aCAxMjE+Pg0Kc3Ry",
    "ZWFtDQp4nGNgAIL//xmBpCADA4gqh1DrwRTjOTDFehlMsTWDKfYSCLUSQt0DUxxtYIqzDExxKYMpbgEINR1CbQVTPBEQahGY4l0ApvhCwBS/D5",
    "gS0AJTgsIQSg9MxbqBqbhGMPXxBJj6dBpMfb4Apr6AXc3I8IWBAQCLSRa3DQplbmRzdHJlYW0NCmVuZG9iag0KeHJlZg0KMCAzMg0KMDAwMDAw",
    "MDAwMCA2NTUzNSBmDQowMDAwMDAwMDE3IDAwMDAwIG4NCjAwMDAwMDAxMTkgMDAwMDAgbg0KMDAwMDAwMDE3NSAwMDAwMCBuDQowMDAwMDAwND",
    "YyIDAwMDAwIG4NCjAwMDAwMDE0OTEgMDAwMDAgbg0KMDAwMDAwMTY2NyAwMDAwMCBuDQowMDAwMDAxOTA4IDAwMDAwIG4NCjAwMDAwMDE5NjEg",
    "MDAwMDAgbg0KMDAwMDAwMjAxNCAwMDAwMCBuDQowMDAwMDAyMTgyIDAwMDAwIG4NCjAwMDAwMDI0MjIgMDAwMDAgbg0KMDAwMDAwMjU5NSAwMD",
    "AwMCBuDQowMDAwMDAyODMyIDAwMDAwIG4NCjAwMDAwMDI5NjcgMDAwMDAgbg0KMDAwMDAwMjk5NyAwMDAwMCBuDQowMDAwMDAzMTYwIDAwMDAw",
    "IG4NCjAwMDAwMDMyMzQgMDAwMDAgbg0KMDAwMDAwMzQ4OCAwMDAwMCBuDQowMDAwMDAzNjY4IDAwMDAwIG4NCjAwMDAwMDM5MTYgMDAwMDAgbg",
    "0KMDAwMDAwNDEzOCAwMDAwMCBuDQowMDAwMDA0MzcxIDAwMDAwIG4NCjAwMDAwMDQzOTggMDAwMDAgbg0KMDAwMDAyMzg3OCAwMDAwMCBuDQow",
    "MDAwMDI0MTkzIDAwMDAwIG4NCjAwMDAwNjE4OTYgMDAwMDAgbg0KMDAwMDA2MjE1NSAwMDAwMCBuDQowMDAwMDYyNDE2IDAwMDAwIG4NCjAwMD",
    "AwNjI2MzkgMDAwMDAgbg0KMDAwMDA2NTc4MCAwMDAwMCBuDQowMDAwMDY1ODI1IDAwMDAwIG4NCnRyYWlsZXINCjw8L1NpemUgMzIvUm9vdCAx",
    "IDAgUi9JbmZvIDIwIDAgUi9JRFs8RUFEQjgwOTcxRUQ0MDE0NUIxMDg0NkM2QjM5RUE0QzQ+PEVBREI4MDk3MUVENDAxNDVCMTA4NDZDNkIzOU",
    "VBNEM0Pl0gPj4NCnN0YXJ0eHJlZg0KNjYxNDcNCiUlRU9GDQp4cmVmDQowIDANCnRyYWlsZXINCjw8L1NpemUgMzIvUm9vdCAxIDAgUi9JbmZv",
    "IDIwIDAgUi9JRFs8RUFEQjgwOTcxRUQ0MDE0NUIxMDg0NkM2QjM5RUE0QzQ+PEVBREI4MDk3MUVENDAxNDVCMTA4NDZDNkIzOUVBNEM0Pl0gL1",
    "ByZXYgNjYxNDcvWFJlZlN0bSA2NTgyNT4+DQpzdGFydHhyZWYNCjY2OTQ0DQolJUVPRg==",
  ].join(""),
  wtkf: [
    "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",
    "+KjvEh+lBX2vukFIZNpddVN5CXHY7G05rIq1/H0G0+otlXtc2stNj6h0cD4bA4v4z+ib+GgVMSn6atVCpqUq8CGtq+DaNX6kfIeuiIDeKaWrlD",
    "Eqonfn/7AFkD/4kN3iCWc+okAFpNR2g+j1tlp4EHbGktoAdenbwhD+z2fMEm4bYBB/GmO+tll1mFHS2kVYX/frJOwIdHFhxYekg3pWi7O7BBMg",
    "3XdnIFGFhbAx4fwAnCQ6ltiUNbZ8+SBbwXvceoWJFn+yQhAAruw5UFDOQmyZcBZqax9/kspFKvVsD7UObqzz+SD7Fp37XnZW/cQqSuWzUlAGq3",
    "4eiQcVi/xAo4vQjpElkNXQkAiuEXcJ2bpSlrH880Xl9tX/AX/NTa4KZW5kc3RyZWFtCmVuZG9iagoxIDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9Q",
    "YXJlbnQgMiAwIFIgL1Jlc291cmNlcyA1IDAgUiAvQ29udGVudHMgNiAwIFIgL01lZGlhQm94IFswIDAgNTk1IDg0Ml0KL1JvdGF0ZSAwIC9Bbm",
    "5vdHMgMTQgMCBSIC9BQVBMOlBQS0hhc2ggMyAwIFIgL0FBUEw6UFBLIDQgMCBSID4+CmVuZG9iago1IDAgb2JqCjw8IC9Qcm9jU2V0IFsgL1BE",
    "RiAvVGV4dCBdIC9Db2xvclNwYWNlIDw8IC9DczEgNyAwIFIgPj4gL0ZvbnQgPDwgL1RUMiA5IDAgUgovVFQ0IDExIDAgUiAvVFQ2IDEzIDAgUi",
    "A+PiA+PgplbmRvYmoKMTQgMCBvYmoKWyAxNSAwIFIgMTYgMCBSIDE3IDAgUiBdCmVuZG9iagozIDAgb2JqCjw8IC9MZW5ndGggNDcgL0ZpbHRl",
    "ciAvRmxhdGVEZWNvZGUgPj4Kc3RyZWFtCngBASQA2/9waAAEJYSq+4zg39TpSpkW9FXVzOAxdzk5B/AytAQahXWy8mBOxxIJCmVuZHN0cmVhbQ",
    "plbmRvYmoKNCAwIG9iago8PCAvTGVuZ3RoIDMwMiAvRmlsdGVyIC9GbGF0ZURlY29kZSA+PgpzdHJlYW0KeAFLLkopYWNgYZAS1RIWEmRiXFQ4",
    "a/axOvHpAl6ifgKmrlqcXIwMQixCTAyMRp2MXAkMDAxMno9YJjIuUviVJ3bbh3HupDk6XJVGs3IOZ6/yieCH8vVatz7mki98Ygo0b8ZV9rppbT",
    "v4LnkocDyAml/YcHj/w/pf0zqh/EmzC3/OTH/x9Y4QW1J+aV5KsRB7shOEwZ1flJmaV5JYkpmfJ8SeUpRYnpmXrrSGUQrhMqVORqU2Ri4WBkYm",
    "ZiEdLi0uFg5GAUYhJSUFoHNRgEPTDDDfoSsATAuZcBkBVTMBVWt5aXCpJakQpYuHiwuoi1mAWYhJg0kIwmMRYBNi8mKAhCIkVKKb8pKW736y4b",
    "mSO7JrVbmUuZg4WIVkk6Q5mITEnaAhj6YHa3QAAKHTaJQKZW5kc3RyZWFtCmVuZG9iagoxOCAwIG9iago8PCAvTiAzIC9BbHRlcm5hdGUgL0Rl",
    "dmljZVJHQiAvTGVuZ3RoIDI2MTIgL0ZpbHRlciAvRmxhdGVEZWNvZGUgPj4Kc3RyZWFtCngBnZZ3VFPZFofPvTe90BIiICX0GnoJINI7SBUEUY",
    "lJgFAChoQmdkQFRhQRKVZkVMABR4ciY0UUC4OCYtcJ8hBQxsFRREXl3YxrCe+tNfPemv3HWd/Z57fX2Wfvfde6AFD8ggTCdFgBgDShWBTu68Fc",
    "EhPLxPcCGBABDlgBwOFmZgRH+EQC1Py9PZmZqEjGs/buLoBku9ssv1Amc9b/f5EiN0MkBgAKRdU2PH4mF+UClFOzxRky/wTK9JUpMoYxMhahCa",
    "KsIuPEr2z2p+Yru8mYlybkoRpZzhm8NJ6Mu1DemiXho4wEoVyYJeBno3wHZb1USZoA5fco09P4nEwAMBSZX8znJqFsiTJFFBnuifICAAiUxDm8",
    "cg6L+TlongB4pmfkigSJSWKmEdeYaeXoyGb68bNT+WIxK5TDTeGIeEzP9LQMjjAXgK9vlkUBJVltmWiR7a0c7e1Z1uZo+b/Z3x5+U/09yHr7Vf",
    "Em7M+eQYyeWd9s7KwvvRYA9iRamx2zvpVVALRtBkDl4axP7yAA8gUAtN6c8x6GbF6SxOIMJwuL7OxscwGfay4r6Df7n4Jvyr+GOfeZy+77Vjum",
    "Fz+BI0kVM2VF5aanpktEzMwMDpfPZP33EP/jwDlpzcnDLJyfwBfxhehVUeiUCYSJaLuFPIFYkC5kCoR/1eF/GDYnBxl+nWsUaHVfAH2FOVC4SQ",
    "fIbz0AQyMDJG4/egJ961sQMQrIvrxorZGvc48yev7n+h8LXIpu4UxBIlPm9gyPZHIloiwZo9+EbMECEpAHdKAKNIEuMAIsYA0cgDNwA94gAISA",
    "SBADlgMuSAJpQASyQT7YAApBMdgBdoNqcADUgXrQBE6CNnAGXARXwA1wCwyAR0AKhsFLMAHegWkIgvAQFaJBqpAWpA+ZQtYQG1oIeUNBUDgUA8",
    "VDiZAQkkD50CaoGCqDqqFDUD30I3Qaughdg/qgB9AgNAb9AX2EEZgC02EN2AC2gNmwOxwIR8LL4ER4FZwHF8Db4Uq4Fj4Ot8IX4RvwACyFX8KT",
    "CEDICAPRRlgIG/FEQpBYJAERIWuRIqQCqUWakA6kG7mNSJFx5AMGh6FhmBgWxhnjh1mM4WJWYdZiSjDVmGOYVkwX5jZmEDOB+YKlYtWxplgnrD",
    "92CTYRm40txFZgj2BbsJexA9hh7DscDsfAGeIccH64GFwybjWuBLcP14y7gOvDDeEm8Xi8Kt4U74IPwXPwYnwhvgp/HH8e348fxr8nkAlaBGuC",
    "DyGWICRsJFQQGgjnCP2EEcI0UYGoT3QihhB5xFxiKbGO2EG8SRwmTpMUSYYkF1IkKZm0gVRJaiJdJj0mvSGTyTpkR3IYWUBeT64knyBfJQ+SP1",
    "CUKCYUT0ocRULZTjlKuUB5QHlDpVINqG7UWKqYup1aT71EfUp9L0eTM5fzl+PJrZOrkWuV65d7JU+U15d3l18unydfIX9K/qb8uAJRwUDBU4Gj",
    "sFahRuG0wj2FSUWaopViiGKaYolig+I1xVElvJKBkrcST6lA6bDSJaUhGkLTpXnSuLRNtDraZdowHUc3pPvTk+nF9B/ovfQJZSVlW+Uo5RzlGu",
    "WzylIGwjBg+DNSGaWMk4y7jI/zNOa5z+PP2zavaV7/vCmV+SpuKnyVIpVmlQGVj6pMVW/VFNWdqm2qT9QwaiZqYWrZavvVLquNz6fPd57PnV80",
    "/+T8h+qwuol6uPpq9cPqPeqTGpoavhoZGlUalzTGNRmabprJmuWa5zTHtGhaC7UEWuVa57VeMJWZ7sxUZiWzizmhra7tpy3RPqTdqz2tY6izWG",
    "ejTrPOE12SLls3Qbdct1N3Qk9LL1gvX69R76E+UZ+tn6S/R79bf8rA0CDaYItBm8GooYqhv2GeYaPhYyOqkavRKqNaozvGOGO2cYrxPuNbJrCJ",
    "nUmSSY3JTVPY1N5UYLrPtM8Ma+ZoJjSrNbvHorDcWVmsRtagOcM8yHyjeZv5Kws9i1iLnRbdFl8s7SxTLessH1kpWQVYbbTqsPrD2sSaa11jfc",
    "eGauNjs86m3ea1rakt33a/7X07ml2w3Ra7TrvP9g72Ivsm+zEHPYd4h70O99h0dii7hH3VEevo4bjO8YzjByd7J7HTSaffnVnOKc4NzqMLDBfw",
    "F9QtGHLRceG4HHKRLmQujF94cKHUVduV41rr+sxN143ndsRtxN3YPdn9uPsrD0sPkUeLx5Snk+cazwteiJevV5FXr7eS92Lvau+nPjo+iT6NPh",
    "O+dr6rfS/4Yf0C/Xb63fPX8Of61/tPBDgErAnoCqQERgRWBz4LMgkSBXUEw8EBwbuCHy/SXyRc1BYCQvxDdoU8CTUMXRX6cxguLDSsJux5uFV4",
    "fnh3BC1iRURDxLtIj8jSyEeLjRZLFndGyUfFRdVHTUV7RZdFS5dYLFmz5EaMWowgpj0WHxsVeyR2cqn30t1Lh+Ps4grj7i4zXJaz7NpyteWpy8",
    "+ukF/BWXEqHhsfHd8Q/4kTwqnlTK70X7l35QTXk7uH+5LnxivnjfFd+GX8kQSXhLKE0USXxF2JY0muSRVJ4wJPQbXgdbJf8oHkqZSQlKMpM6nR",
    "qc1phLT4tNNCJWGKsCtdMz0nvS/DNKMwQ7rKadXuVROiQNGRTChzWWa7mI7+TPVIjCSbJYNZC7Nqst5nR2WfylHMEeb05JrkbssdyfPJ+341Zj",
    "V3dWe+dv6G/ME17msOrYXWrlzbuU53XcG64fW+649tIG1I2fDLRsuNZRvfbore1FGgUbC+YGiz7+bGQrlCUeG9Lc5bDmzFbBVs7d1ms61q25ci",
    "XtH1YsviiuJPJdyS699ZfVf53cz2hO29pfal+3fgdgh33N3puvNYmWJZXtnQruBdreXM8qLyt7tX7L5WYVtxYA9pj2SPtDKosr1Kr2pH1afqpO",
    "qBGo+a5r3qe7ftndrH29e/321/0wGNA8UHPh4UHLx/yPdQa61BbcVh3OGsw8/rouq6v2d/X39E7Ujxkc9HhUelx8KPddU71Nc3qDeUNsKNksax",
    "43HHb/3g9UN7E6vpUDOjufgEOCE58eLH+B/vngw82XmKfarpJ/2f9rbQWopaodbc1om2pDZpe0x73+mA050dzh0tP5v/fPSM9pmas8pnS8+Rzh",
    "Wcmzmfd37yQsaF8YuJF4c6V3Q+urTk0p2usK7ey4GXr17xuXKp2737/FWXq2euOV07fZ19ve2G/Y3WHruell/sfmnpte9tvelws/2W462OvgV9",
    "5/pd+y/e9rp95Y7/nRsDiwb67i6+e/9e3D3pfd790QepD14/zHo4/Wj9Y+zjoicKTyqeqj+t/dX412apvfTsoNdgz7OIZ4+GuEMv/5X5r0/DBc",
    "+pzytGtEbqR61Hz4z5jN16sfTF8MuMl9Pjhb8p/rb3ldGrn353+71nYsnE8GvR65k/St6ovjn61vZt52To5NN3ae+mp4req74/9oH9oftj9MeR",
    "6exP+E+Vn40/d3wJ/PJ4Jm1m5t/3hPP7CmVuZHN0cmVhbQplbmRvYmoKNyAwIG9iagpbIC9JQ0NCYXNlZCAxOCAwIFIgXQplbmRvYmoKMiAwIG",
    "9iago8PCAvVHlwZSAvUGFnZXMgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL0NvdW50IDEgL0tpZHMgWyAxIDAgUiBdID4+CmVuZG9iagoxOSAw",
    "IG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjE3IDAgb2JqCjw8IC9Cb3JkZXIgWyAwIDAgMCBdIC9SZWN0IF",
    "sgMjE0NzQ4MzY0NyAtMjE0NzQ4MzY0OCAyMTQ3NDgzNjQ3IC0yMTQ3NDgzNjQ4Cl0gL1QgKE1vYmlsZSBVc2VyKSAvRiA2NDQgL0JTIDIwIDAg",
    "UiAvREEgKC9IZWx2ZXRpY2EgMTIgVGYgMCBnKSAvU3VidHlwZSAvU3RhbXAKL0FQIDIxIDAgUiAvTSAoRDoyMDI2MTIxMzIyNTEyN1owMCcwMC",
    "cpIC9BQVBMOkFLRXh0cmFzIDIyIDAgUiAvVHlwZSAvQW5ub3QKPj4KZW5kb2JqCjIyIDAgb2JqCjw8IC9BQVBMOkFLUERGQW5ub3RhdGlvbkRp",
    "Y3Rpb25hcnkgMjMgMCBSIC9QUEsgKFkzSmtkQVlBQVFBYUZTb1RFaEVDQWFKeG1wdktjN3FQSW14bklkQ0NlU28xQ2dRQ0FBRURFZ1FTQWdBQk",
    "VnWVNCQUFiSGg0U0JCSUNBRFlTR1JJWEFJVURBa3dCTmdFZEFhQUNBdFFCTlFhZUFWa0IyUUV5eWdFS3NBSExDQ3JqVUpZd1dRdEVhUW42WSsr",
    "MUFBQUFBQWFSQUJ3ZTAvYXRxWGYrQkFBQUFBSko3Z2t3R0ZNQllGNU0wTnJMQ0NyZE90UXdoQTRjTkpJa1U5Sk1BYUp4bXB2S2RHNkcyMXl1Y0",
    "9wOHlBR2RrcHpFZzN2ZWtGM2w0RkxlejhrQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFQRFRBSHNRUFRHaEhrdzZUeHNEU0RGaWdFWU91ZTJu",
    "TythSWZld0JuWktjeElONys1UWlKWEVlaHN4UUFBQUFBT3hiQUZvR0tFYkQ5YWhDc1JJTVkyRnVkbUZ6UW05MWJtUnpFZ2R6ZEhKdmEyVnpJbm",
    "thTlFvRUFBRUNBeElHRWdRQUd4NGVFZ1FTQWdBMkVnUVNBZ0FCRWhrU0Z3Q0ZBd0pNQVRZQkhRR2dBZ0xVQVRVR25nRlpBZGtCSWlzS0tRb0ND",
    "QVFTSTBvaENoOUNIU29iRWhrREVRSUJuWktjTEFwNVc0SnVZcWU3NUxEbkJRRmtjbUYzS2hNU0VRSUJvbkdhbThwenVvOGliR2NoMElKNUlva0",
    "NHalVLQkFNQkFnQVNHUklYQUlVREFrd0JOZ0VkQWFBQ0F0UUJOUWFlQVZrQjJRRVNCQklDQURZU0JCSUNBQUVTQmhJRUFCc2VIaUt5QVNLdkFR",
    "b0NBQUVTS2dvb0NnSUlCUklpSWlCLzhBQUFBQUFBQUgvd0FBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQko5U25zS0RRZ0pFZ2tLQVFvU0",
    "JCSUNBQndTYWhvSENnSUlCaUlCQVJvTENnUUlCeEFORUFFaUFRSWFDd29FQ0FjUUN4QUNJZ0VER2dzS0JBZ0hFQVFRQnlJQkJCb0xDZ1FJQnhB",
    "Q0VBSWlBUVVhQ1FvQ0NBY1FBaUlCQmhvS0NnZ0lCaEQvLy8vL0R5SUpDZ0VIRWdRU0FnQU9LZ2tLQVFnU0JCSUNBQndxR3hJWkF4RUNBWjJTbk",
    "N3S2VWdUNibUtudStTdzV3VUJaSEpoZHc9PSkKL1BQS1R5cGUgKGRyYXcpIC9BQVBMOkFLQW5ub3RhdGlvblYyIChZbkJzYVhOME1ERFVBUUlE",
    "QkFVR0J3cFlKSFpsY25OcGIyNVpKR0Z5WTJocGRtVnlWQ1IwYjNCWUpHOWlhbVZqZEhNU0FBR0dvRjhRRDA1VFMyVjVaV1JCY21Ob2FYWmxjdE",
    "VJQ1ZSeWIyOTBnQUd2RUJFTERDNHZQVDQvUUI5QlFrTkxURlJWVmxVa2JuVnNiTjhRRVEwT0R4QVJFaE1VRlJZWEdCa2FHeHdkSGg4Z0lTRWlI",
    "aVFsSmg0b0poNHJMQzFmRUJGMFpYaDBTWE5HYVhobFpFaGxhV2RvZEY4UUhHOXlhV2RwYm1Gc1RXOWtaV3hDWVhObFUyTmhiR1ZHWVdOMGIzSl",
    "haSEpoZDJsdVoxWmhhMUJzWVhSV1lXdFdaWEp6WHhBUFptOXliVU52Ym5SbGJuUlVlWEJsWHhBUVFVdEpjMFp2Y20xR2FXVnNaRXRsZVZSVlZV",
    "bEVXWEpsWTNSaGJtZHNaVjhRR0hOb2IzVnNaRlZ6WlZCc1lXTmxhRzlzWkdWeVZHVjRkRjEwWlhoMFNYTkRiR2x3Y0dWa1cyUnlZWGRwYm1kVG",
    "FYcGxYeEFlWldScGRITkVhWE5oWW14bFFYQndaV0Z5WVc1alpVOTJaWEp5YVdSbFh4QVFkR1Y0ZEVselJtbDRaV1JYYVdSMGFGOFFGV04xYzNS",
    "dmJWQnNZV05sYUc5c1pHVnlWR1Y0ZEZZa1kyeGhjM05mRUJkdmNtbG5hVzVoYkVWNGFXWlBjbWxsYm5SaGRHbHZiZ2dqQUFBQUFBQUFBQUNBRE",
    "JBQ0VBQUlnQUtBQXdrSWdBMEpDSUFBZ0JBUUFWOFFKRUkxTmpSRlJqSTFMVGxHT0RRdE5ESkRRaTFDUlRoRkxUTTJSamt4TXpKR09UTkNPZE13",
    "TVJ3eU56eFhUbE11YTJWNWMxcE9VeTV2WW1wbFkzUnpwRE0wTlRhQUJJQUZnQWFBQjZRNE9EbzdnQWlBQ0lBSmdBcUFDMVZYYVdSMGFGWklaV2",
    "xuYUhSUldWRllJLy93QUFBQUFBQUFJMy93QUFBQUFBQUEwa1JGUmtkYUpHTnNZWE56Ym1GdFpWZ2tZMnhoYzNObGMxOFFFMDVUVFhWMFlXSnNa",
    "VVJwWTNScGIyNWhjbm1qU0VsS1h4QVRUbE5OZFhSaFlteGxSR2xqZEdsdmJtRnllVnhPVTBScFkzUnBiMjVoY25sWVRsTlBZbXBsWTNSUEVEMG",
    "Zpd2dBQUFBQUFBQVQ0MkFRMHVMZ0V1Q1NVdUhnOGhKWWJYMmU1YUMwMjRzMnplYXZJVi9ubmduaTQyQVErQThGOVJJTUFOckljNjB1QUFBQTB6",
    "QXhIRTFRUEtJek5JQUVnQVdpVVZLQURvQVBnQXNqUUlLWUFBQUFBQUFqUUlwUUFBQUFBQURTUkVWWFdGOFFFRUZMU1c1clFXNXViM1JoZEdsdm",
    "JqS2tXVnBiU2w4UUVFRkxTVzVyUVc1dWIzUmhkR2x2YmpKZkVBOUJTMGx1YTBGdWJtOTBZWFJwYjI1Y1FVdEJibTV2ZEdGMGFXOXVBQWdBRVFB",
    "YUFDUUFLUUF5QURjQVNRQk1BRkVBVXdCbkFHMEFrZ0NtQU1VQXpRRFVBTnNBN1FFQUFRVUJEd0VxQVRnQlJBRmxBWGdCa0FHWEFiRUJzZ0c3QW",
    "IwQnZ3SEJBY0lCeEFIR0FjY0J5QUhLQWNzQnpBSE9BZEFCMGdINUFnQUNDQUlUQWhnQ0dnSWNBaDRDSUFJbEFpY0NLUUlyQWkwQ0x3STFBandD",
    "UGdKQUFra0NVZ0pYQW1JQ2F3S0JBb1VDbXdLb0FyRUM4UUw0QXZzQy9RTC9Bd0lEQkFNR0F3Z0RFUU1hQXg4RE1nTTNBMG9EWEFBQUFBQUFBQU",
    "lCQUFBQUFBQUFBRndBQUFBQUFBQUFBQUFBQUFBQUFBTnApCj4+CmVuZG9iagoyMyAwIG9iago8PCAvVHlwZSAvQW5ub3QgL1QgKE1vYmlsZSBV",
    "c2VyKSAvQlMgMjAgMCBSIC9Cb3JkZXIgWyAwIDAgMCBdIC9SZWN0IFsgMjE0NzQ4MzY0NwotMjE0NzQ4MzY0OCAyMTQ3NDgzNjQ3IC0yMTQ3ND",
    "gzNjQ4IF0gL00gKEQ6MjAyNjEyMTMyMjUxMjdaMDAnMDAnKSAvREEgKC9IZWx2ZXRpY2EgMTIgVGYgMCBnKQovRiA2NDQgL1N1YnR5cGUgL1N0",
    "YW1wID4+CmVuZG9iagoyMSAwIG9iago8PCAvTiAyNSAwIFIgPj4KZW5kb2JqCjIwIDAgb2JqCjw8IC9XIDAgPj4KZW5kb2JqCjE2IDAgb2JqCj",
    "w8IC9Cb3JkZXIgWyAwIDAgNSBdIC9SZWN0IFsgMzQuODMzMzMgNTM1LjUgMjYwLjE2NjcgNTU2LjUgXSAvVCAoTW9iaWxlIFVzZXIpCi9GIDQg",
    "L0JTIDI2IDAgUiAvU3VidHlwZSAvRnJlZVRleHQgL0RBICgvSGVsdmV0aWNhIDEyIFRmIDAgZykgL0FQIDI3IDAgUiAvTQooRDoyMDI2MTIxMz",
    "IyNTEyN1owMCcwMCcpIC9Db250ZW50cyAoQW1lcmljYW4gQW1hdGV1ciBLYXJhdGUgRmVkZXJhdGlvbikgL0FBUEw6QUtFeHRyYXMKMjggMCBS",
    "IC9UeXBlIC9Bbm5vdCA+PgplbmRvYmoKMjggMCBvYmoKPDwgL0FBUEw6QUtQREZBbm5vdGF0aW9uRGljdGlvbmFyeSAyOSAwIFIgL1BQSyAoWT",
    "NKa2RBWUFCQUFhRlNvVEVoRUNBYUp4bXB2R2RIS0daVG9NQ1ArOTZDbzFDZ1FEQVFJQUVnUVNBZ0EyRWdZU0JBQWJIaDRTQkJJQ0FBRVNHUklY",
    "QUlVREFrd0JOZ0VkQWFBQ0F0UUJOUWFlQVZrQjJRRXlzd2NLa0FiTENDcmRPdFF3aEE0Y05KSWtVOUpNeXdncTQxQ1dNRmtMUkdrSittUHZ0UU",
    "FBQUFKSjRnNzBHYzNhd1hUb2ZsVUFBQUFBQnBFQUhCN1Q5cTJwZC80RUFaMlNuZGtOZXBxZmRFVk91Rm4rTlFHZGtwMXdKM2RmanVzTmxGSEtw",
    "eW9CblpLaVE4Qjhmb3h3MzVuSjc1WUNBWjJTblhBbmQzU0F4ZU4rZXQyd1VnR2RrcDF3SjNkMGdNWUw1SmxGYVdrQUFBQUFBQUFBQUFBQUFBQU",
    "FBQUFBQUFBQUFWai9ER2NDVUhjUytKRWlZQnNEU0RES3JFb1NxNERoaUFCVlpjTUJuWktlR1J0L3RZRGxCUWVoSzF1REFaMlNuaGtjY2h5VVpz",
    "Q1kyMHhvSmdHZGtwNFpISE1tZ000ZDBiZklpellCblpLZUdSeDBISW5idUd5dTQycnVBWjJTbmhrY2RRbVdqbklXbTFTSFdnR2RrcDRaSEhiTW",
    "xNMTQ4YVY0YlA0Qm5aS2VHUngzdlpwQkxXeUJJa3JSQVoyU25oa2NlTE9GL0p3NlR5U3Z1Z0dka3A0WkhIbXBnYnFOM3VHdjgwVUJuWktlR1J4",
    "NnQ1WHBRV3ZIUFl3dEFaMlNuaGtjZTdHRUxsWDdFbHFtSWdHZGtwNFpISHlybTVPcEZOZzU0ZGtCblpLZUdSeDloSk0xRW1wRXNjLzVBWjJTbm",
    "hrY2ZsMk10eEJiYVh1K1dBR2RrcDRaSEg4dW5NcitkMW5McmdNQm5aS2VHUjF3QkpZOEZVelFZUWl2QVoyU25oa2RlRkdHRFdKb1puejJSZ0dk",
    "a3A0WkhYazZpcm9ZUUYxa09JRUJuWktlR1IxNS80ak91WG1oeHV1NkFaMlNuaGtkZXRpREVuU0NybjJ3MlFHZGtwNFpIWHVwbE1HNGtnczYrdn",
    "NCblpLZUdSMThjWTcwMFdQNEJWWmhBWjJTbmhrZGZUS0d2MFkwU25FYUtBR2RrcDRaSFgzN2dPM0xhMkdKSTh3Qm5aS2VHUjErdTRQUHc2VFN2",
    "RmRkQVoyU25oa2RmNFNaUTJWSzd2d0had0dka3A0WkhuQkZob29kaFBBREV1QUJuWktlR1I1eERvNVlYT1dpNVRyOEFaMlNuaGtlY2NxS0dUUm",
    "tXdUg5ZGdHZGtwNFpIbktQaFlMRXNCRUU1LzhCblpLZUdSNXpUNE5xZHg0RU5welRBWjJTbmhrZWRBZVlwWnVlejM5a2pBR2RrcDRaSG5USW44",
    "ZVpaM1JYVUNRQm5aS2VHUjUxclpMSTBsZzJUVDdtQVoyU25oa2VlQWVkaXE3Nm1JbFVyd0dka3Axd0ozbFRpb3pHcU9JZ3RMa0JvbkdhbThaND",
    "hZVlo3TkxCbDE0a0VnVm1jbUZ0WlJJTGMzUnliMnRsUTI5c2IzSVNDM04wY205clpWZHBaSFJvRWdSMGVYQmxFZ2R2Y0dGamFYUjVFZ1ZqYjJ4",
    "dmNoSUpaR2x5WldOMGFXOXVFZ2xoYkdsbmJtMWxiblFTQkdadmJuUVNDVWhsYkhabGRHbGpZUklUYzJWamIyNWtZWEo1VUhKdmNHVnlkR2xsY3",
    "hJRWRHVjRkQklWWlcxd2RIbFRkSEpwYm1kQmRIUnlhV0oxZEdWekVnNXlaWE5wZW1WQ1pXaGhkbWx2Y2lMSEdSbzFDZ1FBQVFJREVoa1NGd0NG",
    "QXdKTUFUWUJIUUdnQWdMVUFUVUduZ0ZaQWRrQkVnWVNCQUFiSGg0U0JCSUNBQUVTQkJJQ0FEWWkrQmdpOVJnS0JnQUJBZ01FQ2hJc0Npb0tCQW",
    "dFRUdjU0lpSWdRRU1xcXFxcXFxUkFjZy8vLy8vLy9rQnJTcXFxcXFxclFDd0FBQUFBQUFBU0hnb2NDZ0lJQlJJV1NoUUtFaUlRQUFBQUFBQUFB",
    "QUFBQUFBQUFBQUFBQklSQ2c4S0FnZ0dFZ2tSQUFBQUFBQUFGRUFTRGdvTUNnSUlCeElHWWdRU0FuSUFFaEVLRHdvQ0NBZ1NDUkVBQUFBQUFBRH",
    "dQeExtRnlMakZ3b0RDd3dORXZRV0t2RVdDaUpCYldWeWFXTmhiaUJCYldGMFpYVnlJRXRoY21GMFpTQkdaV1JsY21GMGFXOXVHZ2NLQWdnSkln",
    "RUJHZzBLQWdnS0VDSWFBZ2dMSWdFQ0dnc0tCQWdLRUNJUUNDSUJBeG9LQ2dnSUNSRC8vLy8vRHlJSkNnRUtFZ1FTQWdBcUtna0tBUXNTQkJJQ0",
    "FDc3lVUWdCRWhZSUJSSVNJaEFBQUFBQUFBQUFBQUFBQUFBL2dBQUFFZ1lJQmhJQ0tBRVNCZ2dIRWdJb0FoSWZDQWdTRzNJWkNnUUFBUUlFRWdJ",
    "WUNSSUZmUUFBTUVFU0FpZ0FFZ0lvQUJvRUNBd1FBekpSQ0FFU0ZnZ0ZFaElpRUFBQUFBQUFBQUFBQUFBQUFEK0FBQUFTQmdnR0VnSW9BUklHQ0",
    "FjU0FpZ0NFaDhJQ0JJYmNoa0tCQUFCQWdRU0FoZ0pFZ1Y5QUFBd1FSSUNLQUFTQWlnQUdnUUlEUkFDTWxFSUFSSVdDQVVTRWlJUUFBQUFBQUFB",
    "QUFBQUFBQUFQNEFBQUJJR0NBWVNBaWdCRWdZSUJ4SUNLQUlTSHdnSUVodHlHUW9FQUFFQ0JCSUNHQWtTQlgwQUFEQkJFZ0lvQUJJQ0tBQWFCQW",
    "dPRUFJeVVRZ0JFaFlJQlJJU0loQUFBQUFBQUFBQUFBQUFBQUEvZ0FBQUVnWUlCaElDS0FFU0JnZ0hFZ0lvQWhJZkNBZ1NHM0laQ2dRQUFRSUVF",
    "Z0lZQ1JJRmZRQUFNRUVTQWlnQUVnSW9BQm9FQ0E4UUFqSlJDQUVTRmdnRkVoSWlFQUFBQUFBQUFBQUFBQUFBQUQrQUFBQVNCZ2dHRWdJb0FSSU",
    "dDQWNTQWlnQ0VoOElDQkliY2hrS0JBQUJBZ1FTQWhnSkVnVjlBQUF3UVJJQ0tBQVNBaWdBR2dRSUVCQUNNbEVJQVJJV0NBVVNFaUlRQUFBQUFB",
    "QUFBQUFBQUFBQVA0QUFBQklHQ0FZU0FpZ0JFZ1lJQnhJQ0tBSVNId2dJRWh0eUdRb0VBQUVDQkJJQ0dBa1NCWDBBQURCQkVnSW9BQklDS0FBYU",
    "JBZ1JFQUl5VVFnQkVoWUlCUklTSWhBQUFBQUFBQUFBQUFBQUFBQS9nQUFBRWdZSUJoSUNLQUVTQmdnSEVnSW9BaElmQ0FnU0czSVpDZ1FBQVFJ",
    "RUVnSVlDUklGZlFBQU1FRVNBaWdBRWdJb0FCb0VDQklRQWpKUkNBRVNGZ2dGRWhJaUVBQUFBQUFBQUFBQUFBQUFBRCtBQUFBU0JnZ0dFZ0lvQV",
    "JJR0NBY1NBaWdDRWg4SUNCSWJjaGtLQkFBQkFnUVNBaGdKRWdWOUFBQXdRUklDS0FBU0FpZ0FHZ1FJRXhBQ01sRUlBUklXQ0FVU0VpSVFBQUFB",
    "QUFBQUFBQUFBQUFBUDRBQUFCSUdDQVlTQWlnQkVnWUlCeElDS0FJU0h3Z0lFaHR5R1FvRUFBRUNCQklDR0FrU0JYMEFBREJCRWdJb0FCSUNLQU",
    "FhQkFnVUVBSXlVUWdCRWhZSUJSSVNJaEFBQUFBQUFBQUFBQUFBQUFBL2dBQUFFZ1lJQmhJQ0tBRVNCZ2dIRWdJb0FoSWZDQWdTRzNJWkNnUUFB",
    "UUlFRWdJWUNSSUZmUUFBTUVFU0FpZ0FFZ0lvQUJvRUNCVVFBakpSQ0FFU0ZnZ0ZFaElpRUFBQUFBQUFBQUFBQUFBQUFEK0FBQUFTQmdnR0VnSW",
    "9BUklHQ0FjU0FpZ0NFaDhJQ0JJYmNoa0tCQUFCQWdRU0FoZ0pFZ1Y5QUFBd1FSSUNLQUFTQWlnQUdnUUlGaEFDTWxFSUFSSVdDQVVTRWlJUUFB",
    "QUFBQUFBQUFBQUFBQUFQNEFBQUJJR0NBWVNBaWdCRWdZSUJ4SUNLQUlTSHdnSUVodHlHUW9FQUFFQ0JCSUNHQWtTQlgwQUFEQkJFZ0lvQUJJQ0",
    "tBQWFCQWdYRUFJeVVRZ0JFaFlJQlJJU0loQUFBQUFBQUFBQUFBQUFBQUEvZ0FBQUVnWUlCaElDS0FFU0JnZ0hFZ0lvQWhJZkNBZ1NHM0laQ2dR",
    "QUFRSUVFZ0lZQ1JJRmZRQUFNRUVTQWlnQUVnSW9BQm9FQ0JnUUFqSlJDQUVTRmdnRkVoSWlFQUFBQUFBQUFBQUFBQUFBQUQrQUFBQVNCZ2dHRW",
    "dJb0FSSUdDQWNTQWlnQ0VoOElDQkliY2hrS0JBQUJBZ1FTQWhnSkVnVjlBQUF3UVJJQ0tBQVNBaWdBR2dRSUdSQUNNbEVJQVJJV0NBVVNFaUlR",
    "QUFBQUFBQUFBQUFBQUFBQVA0QUFBQklHQ0FZU0FpZ0JFZ1lJQnhJQ0tBSVNId2dJRWh0eUdRb0VBQUVDQkJJQ0dBa1NCWDBBQURCQkVnSW9BQk",
    "lDS0FBYUJBZ2FFQUl5VVFnQkVoWUlCUklTSWhBQUFBQUFBQUFBQUFBQUFBQS9nQUFBRWdZSUJoSUNLQUVTQmdnSEVnSW9BaElmQ0FnU0czSVpD",
    "Z1FBQVFJRUVnSVlDUklGZlFBQU1FRVNBaWdBRWdJb0FCb0VDQnNRQWpKUkNBRVNGZ2dGRWhJaUVBQUFBQUFBQUFBQUFBQUFBRCtBQUFBU0JnZ0",
    "dFZ0lvQVJJR0NBY1NBaWdDRWg4SUNCSWJjaGtLQkFBQkFnUVNBaGdKRWdWOUFBQXdRUklDS0FBU0FpZ0FHZ1FJSEJBQ01sRUlBUklXQ0FVU0Vp",
    "SVFBQUFBQUFBQUFBQUFBQUFBUDRBQUFCSUdDQVlTQWlnQkVnWUlCeElDS0FJU0h3Z0lFaHR5R1FvRUFBRUNCQklDR0FrU0JYMEFBREJCRWdJb0",
    "FCSUNLQUFhQkFnZEVBSXlVUWdCRWhZSUJSSVNJaEFBQUFBQUFBQUFBQUFBQUFBL2dBQUFFZ1lJQmhJQ0tBRVNCZ2dIRWdJb0FoSWZDQWdTRzNJ",
    "WkNnUUFBUUlFRWdJWUNSSUZmUUFBTUVFU0FpZ0FFZ0lvQUJvRUNCNFFBakpSQ0FFU0ZnZ0ZFaElpRUFBQUFBQUFBQUFBQUFBQUFEK0FBQUFTQm",
    "dnR0VnSW9BUklHQ0FjU0FpZ0NFaDhJQ0JJYmNoa0tCQUFCQWdRU0FoZ0pFZ1Y5QUFBd1FSSUNLQUFTQWlnQUdnUUlIeEFDTWxFSUFSSVdDQVVT",
    "RWlJUUFBQUFBQUFBQUFBQUFBQUFQNEFBQUJJR0NBWVNBaWdCRWdZSUJ4SUNLQUlTSHdnSUVodHlHUW9FQUFFQ0JCSUNHQWtTQlgwQUFEQkJFZ0",
    "lvQUJJQ0tBQWFCQWdnRUFJeVVRZ0JFaFlJQlJJU0loQUFBQUFBQUFBQUFBQUFBQUEvZ0FBQUVnWUlCaElDS0FFU0JnZ0hFZ0lvQWhJZkNBZ1NH",
    "M0laQ2dRQUFRSUVFZ0lZQ1JJRmZRQUFNRUVTQWlnQUVnSW9BQm9FQ0NFUUFqSlJDQUVTRmdnRkVoSWlFQUFBQUFBQUFBQUFBQUFBQUQrQUFBQV",
    "NCZ2dHRWdJb0FSSUdDQWNTQWlnQ0VoOElDQkliY2hrS0JBQUJBZ1FTQWhnSkVnVjlBQUF3UVJJQ0tBQVNBaWdBR2dRSUloQUNNbEVJQVJJV0NB",
    "VVNFaUlRQUFBQUFBQUFBQUFBQUFBQVA0QUFBQklHQ0FZU0FpZ0JFZ1lJQnhJQ0tBSVNId2dJRWh0eUdRb0VBQUVDQkJJQ0dBa1NCWDBBQURCQk",
    "VnSW9BQklDS0FBYUJBZ2pFQUl5VVFnQkVoWUlCUklTSWhBQUFBQUFBQUFBQUFBQUFBQS9nQUFBRWdZSUJoSUNLQUVTQmdnSEVnSW9BaElmQ0Fn",
    "U0czSVpDZ1FBQVFJRUVnSVlDUklGZlFBQU1FRVNBaWdBRWdJb0FCb0VDQ1FRQWpKUkNBRVNGZ2dGRWhJaUVBQUFBQUFBQUFBQUFBQUFBRCtBQU",
    "FBU0JnZ0dFZ0lvQVJJR0NBY1NBaWdDRWg4SUNCSWJjaGtLQkFBQkFnUVNBaGdKRWdWOUFBQXdRUklDS0FBU0FpZ0FHZ1FJSlJBQ01sRUlBUklX",
    "Q0FVU0VpSVFBQUFBQUFBQUFBQUFBQUFBUDRBQUFCSUdDQVlTQWlnQkVnWUlCeElDS0FJU0h3Z0lFaHR5R1FvRUFBRUNCQklDR0FrU0JYMEFBRE",
    "JCRWdJb0FCSUNLQUFhQkFnbUVBSXlVUWdCRWhZSUJSSVNJaEFBQUFBQUFBQUFBQUFBQUFBL2dBQUFFZ1lJQmhJQ0tBRVNCZ2dIRWdJb0FoSWZD",
    "QWdTRzNJWkNnUUFBUUlFRWdJWUNSSUZmUUFBTUVFU0FpZ0FFZ0lvQUJvRUNDY1FBakpSQ0FFU0ZnZ0ZFaElpRUFBQUFBQUFBQUFBQUFBQUFEK0",
    "FBQUFTQmdnR0VnSW9BUklHQ0FjU0FpZ0NFaDhJQ0JJYmNoa0tCQUFCQWdRU0FoZ0pFZ1Y5QUFBd1FSSUNLQUFTQWlnQUdnUUlLQkFDTWxFSUFS",
    "SVdDQVVTRWlJUUFBQUFBQUFBQUFBQUFBQUFQNEFBQUJJR0NBWVNBaWdCRWdZSUJ4SUNLQUlTSHdnSUVodHlHUW9FQUFFQ0JCSUNHQWtTQlgwQU",
    "FEQkJFZ0lvQUJJQ0tBQWFCQWdwRUFJeVVRZ0JFaFlJQlJJU0loQUFBQUFBQUFBQUFBQUFBQUEvZ0FBQUVnWUlCaElDS0FFU0JnZ0hFZ0lvQWhJ",
    "ZkNBZ1NHM0laQ2dRQUFRSUVFZ0lZQ1JJRmZRQUFNRUVTQWlnQUVnSW9BQm9FQ0NvUUFqSlJDQUVTRmdnRkVoSWlFQUFBQUFBQUFBQUFBQUFBQU",
    "QrQUFBQVNCZ2dHRWdJb0FSSUdDQWNTQWlnQ0VoOElDQkliY2hrS0JBQUJBZ1FTQWhnSkVnVjlBQUF3UVJJQ0tBQVNBaWdBR2dRSUt4QUNNbEVJ",
    "QVJJV0NBVVNFaUlRQUFBQUFBQUFBQUFBQUFBQVA0QUFBQklHQ0FZU0FpZ0JFZ1lJQnhJQ0tBSVNId2dJRWh0eUdRb0VBQUVDQkJJQ0dBa1NCWD",
    "BBQURCQkVnSW9BQklDS0FBYUJBZ3NFQUl5VVFnQkVoWUlCUklTSWhBQUFBQUFBQUFBQUFBQUFBQS9nQUFBRWdZSUJoSUNLQUVTQmdnSEVnSW9B",
    "aElmQ0FnU0czSVpDZ1FBQVFJRUVnSVlDUklGZlFBQU1FRVNBaWdBRWdJb0FCb0VDQzBRQWhKWkNsY0tCQWd1RUNRU1QwcE5Da3RhU1FvQ0dBVU",
    "tFaUlRQUFBQUFBQUFBQUFBQUFBQVA0QUFBQW9DR0FjS0FpZ0NDZ0lZQ0FvYmNoa0tCQUFCQWdRU0FoZ0pFZ1Y5QUFBd1FSSUNLQUFTQWlnQUNn",
    "SVlCZ29DS0FFU0Nnb0lDZ0lJTHhJQ0tBWXFFeElSQWdHZGtwMXdKbnNGZ2hvZ3VDNnpTVllpY3hvMUNnUUFBd0lCRWhrU0Z3Q0ZBd0pNQVRZQk",
    "hRR2dBZ0xVQVRVR25nRlpBZGtCRWdRU0FnQTJFZ1FTQWdBQkVnWVNCQUFiSGg0aUpRb2pDZ0lJTUJJZFloc0lCUklYUWhVcUV4SVJBZ0dka3Ax",
    "d0puc0ZnaG9ndUM2elNWWXFFeElSQWdHaWNacWJ4blJ5aG1VNkRBai92ZWc9KQovQUFQTDpBS0Fubm90YXRpb25PYmplY3QgKFluQnNhWE4wTU",
    "REVUFRSURCQVVHQndwWUpIWmxjbk5wYjI1WkpHRnlZMmhwZG1WeVZDUjBiM0JZSkc5aWFtVmpkSE1TQUFHR29GOFFEMDVUUzJWNVpXUkJjbU5v",
    "YVhabGN0RUlDVlJ5YjI5MGdBR3ZFQ29MREVCQlFsQlJVbE5VVlZaWFdHQmthVzl3ZW50OGZZcVFsWnFzcmJPN3ZLZTl2OFBIeXMzWDJ0MVZKRz",
    "UxYkd6ZkVCc05EZzhRRVJJVEZCVVdGeGdaR2hzY0hSNGZJQ0VpSXlRbEppY29LU29wTEMwdUx6QXBNak11TERBcE5qY3NPQ2tvS1M0OVBqOWZF",
    "Qmh6YUc5MWJHUlZjMlZRYkdGalpXaHZiR1JsY2xSbGVIUmZFQkYwWlhoMFNYTkdhWGhsWkVobGFXZG9kRjhRRTNSNWNHbHVaMEYwZEhKcFluVj",
    "BaWE5TVkVaZkVCQjBaWGgwU1hOR2FYaGxaRmRwWkhSb1h4QVhiM0pwWjJsdVlXeEZlR2xtVDNKcFpXNTBZWFJwYjI1ZkVCeHZjbWxuYVc1aGJF",
    "MXZaR1ZzUW1GelpWTmpZV3hsUm1GamRHOXlYeEFTWm05eVpXZHliM1Z1WkVOdmJHOXlVMFJTWFhKdmRHRjBhVzl1UVc1bmJHVldZV3RXWlhKel",
    "h4QVFRVXRKYzBadmNtMUdhV1ZzWkV0bGVWWWtZMnhoYzNOYmMzUnliMnRsVjJsa2RHaGZFQTltYVd4c1EyOXNiM0pUZEhKcGJtZGFZbkoxYzJo",
    "VGRIbHNaVlpoYTFCc1lYUmRkR1Y0ZEVselEyeHBjSEJsWkZseVpXTjBZVzVuYkdWZkVCRnpkSEp2YTJWRGIyeHZjbE4wY21sdVoxOFFEMlp2Y2",
    "0xRGIyNTBaVzUwVkhsd1pWUlZWVWxFV1doaGMxTm9ZV1J2ZDE4UUhtVmthWFJ6UkdsellXSnNaVUZ3Y0dWaGNtRnVZMlZQZG1WeWNtbGtaVlpr",
    "WVhOb1pXUmZFQlZqZFhOMGIyMVFiR0ZqWldodmJHUmxjbFJsZUhSZkVCQmhkSFJ5YVdKMWRHVmtVM1J5YVc1blh4QVFkSGx3YVc1blFYUjBjbW",
    "xpZFhSbGMxOFFFV0Z1Ym05MFlYUnBiMjVVWlhoMFVsUkdDUWlBSlFnUUFDTUFBQUFBQUFBQUFJQUFJNEFBQUFBQUFBQUFFQUlJZ0NralFCUUFB",
    "QUFBQUFDQUFBaUFCSUFEZ0FJSUNRaUFBSUFRZ0NhQURsOFFKRGxCUmtaR1EwTTVMVVV3UlVZdE5EUXlRUzFDUlRGRUxUWTJRMFV4UkVGRE16Sk",
    "VOMThRUmpBdU1EQXdNREF3SURBdU1EQXdNREF3SURBdU1EQXdNREF3SURBdU1EQXdNREF3SUd0RFIwTnZiRzl5VTNCaFkyVkZlSFJsYm1SbFpG",
    "TlNSMElnTVM0d01EQXdNRERUUTBRWFJVcFBWMDVUTG10bGVYTmFUbE11YjJKcVpXTjBjNlJHUjBoSmdBV0FCb0FIZ0Fpa1MweE5Ub0FKZ0FxQU",
    "M0QU1nQTFWVjJsa2RHaFdTR1ZwWjJoMFVWbFJXQ05BYTBxcXFxcXFxeU5BTEFBQUFBQUFBQ05BZ05nQUFBQUFBU05BUXlxcXFxcXFwTkpaV2x0",
    "Y1dpUmpiR0Z6YzI1aGJXVllKR05zWVhOelpYTmZFQk5PVTAxMWRHRmliR1ZFYVdOMGFXOXVZWEo1bzExZVgxOFFFMDVUVFhWMFlXSnNaVVJwWT",
    "NScGIyNWhjbmxjVGxORWFXTjBhVzl1WVhKNVdFNVRUMkpxWldOMDBtRVhZbU5YVGxNdVpHRjBZVThSQVMxN1hISjBaakZjWVc1emFWeGhibk5w",
    "WTNCbk1USTFNbHhqYjJOdllYSjBaakk1TURnS1hHTnZZMjloZEdWNGRITmpZV3hwYm1jeFhHTnZZMjloY0d4aGRHWnZjbTB4ZTF4bWIyNTBkR0",
    "pzWEdZd1hHWnpkMmx6YzF4bVkyaGhjbk5sZERBZ1NHVnNkbVYwYVdOaE8zMEtlMXhqYjJ4dmNuUmliRHRjY21Wa01qVTFYR2R5WldWdU1qVTFY",
    "R0pzZFdVeU5UVTdYSEpsWkRCY1ozSmxaVzR3WEdKc2RXVXdPMzBLZTF3cVhHVjRjR0Z1WkdWa1kyOXNiM0owWW13N08xeGpjM055WjJKY1l6Qm",
    "NZekJjWXpBN2ZRcGNjR0Z5WkZ4d1lYSmthWEp1WVhSMWNtRnNYSEZqWEhCaGNuUnBaMmgwWlc1bVlXTjBiM0l3Q2dwY1pqQmNabk15TWlCY1ky",
    "WXlJRUZ0WlhKcFkyRnVJRUZ0WVhSbGRYSWdTMkZ5WVhSbElFWmxaR1Z5WVhScGIyNTlnQS9TV1ZwbFpsMU9VMDExZEdGaWJHVkVZWFJobzJkb1",
    "gxMU9VMDExZEdGaWJHVkVZWFJoVms1VFJHRjBZZE5xRjJ0c2JXNVlUbE5UZEhKcGJtZGNUbE5CZEhSeWFXSjFkR1Z6Z0JHQUpJQVNYeEFpUVcx",
    "bGNtbGpZVzRnUVcxaGRHVjFjaUJMWVhKaGRHVWdSbVZrWlhKaGRHbHZidE5EUkJkeGRYbWpjbk4wZ0JPQUZJQVZvM1ozZUlBV2dCaUFHb0FoVj",
    "A1VFEyOXNiM0pmRUJCT1UxQmhjbUZuY21Gd2FGTjBlV3hsVms1VFJtOXVkTmgrZjRDQmdoZURoSVdHaG9lSWlZWXdYeEFWVlVsRGIyeHZja052",
    "YlhCdmJtVnVkRU52ZFc1MFYxVkpSM0psWlc1V1ZVbENiSFZsVjFWSlFXeHdhR0ZWVGxOU1IwSlZWVWxTWldSY1RsTkRiMnh2Y2xOd1lXTmxFQV",
    "FpQUFBQUFDSS9nQUFBUlRBZ01DQXdnQmZUV1ZxTGpJMk9XeVJqYkdGemMyaHBiblJ6VjFWSlEyOXNiM0tpakYraGoxZE9VME52Ykc5eTA1RVhr",
    "aTZVTUZwT1UxUmhZbE4wYjNCelcwNVRRV3hwWjI1dFpXNTBnQUNBR2RKWldwYVhYeEFYVGxOTmRYUmhZbXhsVUdGeVlXZHlZWEJvVTNSNWJHV2",
    "ptSmxmWHhBWFRsTk5kWFJoWW14bFVHRnlZV2R5WVhCb1UzUjViR1ZmRUJCT1UxQmhjbUZuY21Gd2FGTjBlV3hsMjV1Y25aNmZGNkNob3FPa0xT",
    "MmxwcWVvTEtjdXBpbGZFQ0pWU1VadmJuUk5ZWGhwYlhWdFVHOXBiblJUYVhwbFFXWjBaWEpUWTJGc2FXNW5YeEFaVlVsR2IyNTBVRzlwYm5SVG",
    "FYcGxSbTl5VTJOaGJHbHVaMThRRUZWSlJtOXVkRVJsYzJOeWFYQjBiM0pXVGxOT1lXMWxWazVUVTJsNlpWeFZTVVp2Ym5SVWNtRnBkSE5mRUE5",
    "VlNVWnZiblJRYjJsdWRGTnBlbVZmRUJsVlNVWnZiblJVWlhoMFUzUjViR1ZHYjNKVFkyRnNhVzVuV2xWSlJtOXVkRTVoYldWY1ZVbFRlWE4wWl",
    "cxR2IyNTBnQnlBR3lOQUpnQUFBQUFBQUlBamdBQ0FHd2haU0dWc2RtVjBhV05oMDY0WHI3Q3hzbDhRRjFWSlJtOXVkRVJsYzJOeWFYQjBiM0pQ",
    "Y0hScGIyNXpYeEFhVlVsR2IyNTBSR1Z6WTNKcGNIUnZja0YwZEhKcFluVjBaWE1TZ0FBQUFJQWlnQjNUUTBRWHRMZDVvclcyZ0I2QUg2SzRwb0",
    "FnZ0J1QUlWOFFFMDVUUm05dWRGTnBlbVZCZEhSeWFXSjFkR1ZmRUJOT1UwWnZiblJPWVcxbFFYUjBjbWxpZFhSbDBsbGFYcjZpWGwvU1dWckF3",
    "VjhRRUZWSlJtOXVkRVJsYzJOeWFYQjBiM0tpd2w5ZkVCQlZTVVp2Ym5SRVpYTmpjbWx3ZEc5eTAxbGFpOFRGeGxaVlNVWnZiblNpeEYraGZOSl",
    "pXc2pKWHhBU1RsTkJkSFJ5YVdKMWRHVmtVM1J5YVc1bm9zaGYwbUVYeTJOUEVRRU1lMXh5ZEdZeFhHRnVjMmxjWVc1emFXTndaekV5TlRKY1ky",
    "OWpiMkZ5ZEdZeU9UQTRDbHhqYjJOdllYUmxlSFJ6WTJGc2FXNW5NVnhqYjJOdllYQnNZWFJtYjNKdE1YdGNabTl1ZEhSaWJGeG1NRnhtYzNkcG",
    "MzTmNabU5vWVhKelpYUXdJRWhsYkhabGRHbGpZVHQ5Q250Y1kyOXNiM0owWW13N1hISmxaREkxTlZ4bmNtVmxiakkxTlZ4aWJIVmxNalUxTzF4",
    "eVpXUXdYR2R5WldWdU1GeGliSFZsTUR0OUNudGNLbHhsZUhCaGJtUmxaR052Ykc5eWRHSnNPenRjWTNOemNtZGlYR013WEdNd1hHTXdPMzBLWE",
    "hCaGNtUmNjR0Z5WkdseWJtRjBkWEpoYkZ4eFkxeHdZWEowYVdkb2RHVnVabUZqZEc5eU1Bb0tYR1l3WEdaek1qSWdYR05tTWlCaGZZQVAwME5F",
    "Rjg3U2VhTnpkSEtBRklBVmdCT2owM2pWZ0NlQUdvQW9nQ0hUa1JlU0xwUXdnQUNBR2RoK2Y0Q0JnaGVEaElXR2hvZmJpWVl3UlRBZ01DQXdnQm",
    "ZTV1ZyZTMxOFFFMEZMVkdWNGRFSnZlRUZ1Ym05MFlYUnBiMjZtNE9IaTQrUmZYeEFUUVV0VVpYaDBRbTk0UVc1dWIzUmhkR2x2Ymw4UUhFRkxV",
    "bVZqZEdGdVozVnNZWEpUYUdGd1pVRnVibTkwWVhScGIyNWZFQkZCUzFOb1lYQmxRVzV1YjNSaGRHbHZibDhRRTBGTFUzUnliMnRsWkVGdWJtOT",
    "BZWFJwYjI1Y1FVdEJibTV2ZEdGMGFXOXVBQWdBRVFBYUFDUUFLUUF5QURjQVNRQk1BRkVBVXdDQUFJWUF2d0RhQU80QkJBRVhBVEVCVUFGbEFY",
    "TUJlZ0dOQVpRQm9BR3lBYjBCeEFIU0Fkd0I4QUlDQWdjQ0VRSXlBamtDVVFKa0FuY0Npd0tNQW8wQ2p3S1FBcElDbXdLZEFxWUNxQUtwQXFzQ3",
    "RBSzJBcmNDdVFLN0FyMEN2Z0svQXNBQ3dnTEVBc1lDeUFMdkF6Z0RQd05IQTFJRFZ3TlpBMXNEWFFOZkEyUURaZ05vQTJvRGJBTnVBM1FEZXdO",
    "OUEzOERpQU9SQTVvRG93T29BN01EdkFQU0E5WUQ3QVA1QkFJRUJ3UVBCVUFGUWdWSEJWVUZXUVZuQlc0RmRRVitCWXNGalFXUEJaRUZ0Z1c5Qm",
    "NFRnd3WEZCY2NGeXdYTkJjOEYwUVhUQmRzRjdnWDFCZ1lHSGdZbUJpMEdOUVk3QmtFR1RnWlFCbFVHV2daZ0JtSUdhUVoxQm4wR2dBYUNCb29H",
    "a1FhY0JxZ0dxZ2FzQnJFR3l3YlBCdWtHL0FjVEJ6Z0hWQWRuQjI0SGRRZUNCNVFIc0FlN0I4Z0h5Z2ZNQjlVSDF3ZlpCOXNIM0FmbUIrMElCd2",
    "drQ0NrSUt3Z3RDRFFJTndnNUNEc0lQZ2hBQ0VJSVJBaGFDSEFJZFFoNENIMElrQWlUQ0tZSXJRaTBDTGNJdVFpK0NOTUkxZ2piQ2VzSjdRbjBD",
    "ZmdKK2duOENmNEtBZ29FQ2dZS0NBb0tDaEVLRXdvVkNpWUtMQW91Q2pNS1NRcFFDbVlLaFFxWkNxOEFBQUFBQUFBQ0FRQUFBQUFBQUFEbEFBQU",
    "FBQUFBQUFBQUFBQUFBQUFLdkE9PSkKL1BQS0hhc2ggKGNHZ0FCQjYwZ3B4MzRkTW9HZzlRSEZzSjRYbHE5SFR2ZXRvR2NadnlPUWVNdlpqQikg",
    "Pj4KZW5kb2JqCjI5IDAgb2JqCjw8IC9UeXBlIC9Bbm5vdCAvVCAoTW9iaWxlIFVzZXIpIC9CUyAyNiAwIFIgL0JvcmRlciBbIDAgMCA1IF0gL0",
    "NvbnRlbnRzIChBbWVyaWNhbiBBbWF0ZXVyIEthcmF0ZSBGZWRlcmF0aW9uKQovUmVjdCBbIDM0LjgzMzMzIDUzNS41IDI2MC4xNjY3IDU1Ni41",
    "IF0gL0RBICgvSGVsdmV0aWNhIDEyIFRmIDAgZykgL0YgNCAvTQooRDoyMDI2MTIxMzIyNTEyN1owMCcwMCcpIC9TdWJ0eXBlIC9GcmVlVGV4dC",
    "A+PgplbmRvYmoKMjcgMCBvYmoKPDwgL04gMzEgMCBSID4+CmVuZG9iagoyNiAwIG9iago8PCAvVyA1ID4+CmVuZG9iagoxNSAwIG9iago8PCAv",
    "Qm9yZGVyIFsgMCAwIDAgXSAvUmVjdCBbIDI1My42IDUzMS4xOTIgMzY2LjAxNiA1NTcuODQ4IF0gL1QgKE1vYmlsZSBVc2VyKQovRiA0IC9CUy",
    "AzMiAwIFIgL1N1YnR5cGUgL0ZyZWVUZXh0IC9EQSAoL0hlbHZldGljYSAxMiBUZiAwIGcpIC9BUCAzMyAwIFIgL00KKEQ6MjAyNjEyMTMyMjUx",
    "MjdaMDAnMDAnKSAvQ29udGVudHMgKFRyYWRpdGlvbmFsIEthcmF0ZWRvKSAvQUFQTDpBS0V4dHJhcwozNCAwIFIgL1R5cGUgL0Fubm90ID4+Cm",
    "VuZG9iagozNCAwIG9iago8PCAvQUFQTDpBS1BERkFubm90YXRpb25EaWN0aW9uYXJ5IDM1IDAgUiAvUFBLIChZM0prZEFZQUJBQWFGU29URWhF",
    "Q0FhSnhtcHZFZFlDRkR6OWdQYVNCeVNvMUNnUUJBZ01BRWdRU0FnQTJFZ1FTQWdBQkVoa1NGd0NGQXdKTUFUWUJIUUdnQWdMVUFUVUduZ0ZaQW",
    "RrQkVnWVNCQUFiSGg0eTh3VUswQVRMQ0NyalVKWXdXUXRFYVFuNlkrKzFBQUFBQUFhUkFCd2UwL2F0cVhmK0JBQUFBQUpKNEE4WERHd3NoUkt2",
    "T0FiTENDcmRPdFF3aEE0Y05KSWtVOUpNQWFKeG1iNERkdjJNZWV3UDZPSjJMd0dka3B4VjdYak1uTDlGbTRDMkljWUJuWktjVmUxNTZvdSs0Y2",
    "pFeVI0QUFaMlNuRlh0ZUxlUm5Sd2VGUGZOS2dHZGtweFY3WGY3Z3VIN2paRkxyNVFBQUFBQUFBQUFBQUFBQUFBQUFBQUFQLy9seVpDNFBXSUpz",
    "THRPaG1uTkJpVDhyZmdDNjNzWG9HQXQxSDZ0aXFVQUFBQUFmVFVJZnhLbloyNW9tR0dtQWFKeG1ZWkRldHlJYUlpWGNSMzlyZ0dpY1ptSU4zS0",
    "hoNjY5cDBncFc0c0JvbkdaaXhKNHpJYk16Qnl1KzJUbkFhSnhtWXl5ZVBtZk9admxvUVFFUndHaWNabU8yWGd3a3hMZXdVQUtnYW9Cb25HWmtV",
    "Qng4NG14TnVLT3UvSlVBYUp4bVpNVGRHNko1VVQvSUdlNCtBR2ljWm1VUG5HNm1BcEJkY256QUNnQm9uR1psbU4zaElEbC9hbEVUY29uQWFKeG",
    "1aZzNlNFNEalFxYjdqcDVod0dpY1ptYVduKzluWjFnY01xcHdJa0JvbkdabnZCeXA1dFcrTWVLS01ZOUFhSnhtYVJ2YzRpTFJGNjltS1h1SGdH",
    "aWNabW9KSG9ja1pBVmxuNDVOM3NCb25HWnFlWnd3SUtzQ241TmdHN0FBYUp4bWF0MWVhR1hZeXFUaDBpVldRR2ljWm10TjNLSGtBMXU3dWVuWG",
    "93Qm9uR1pydWQrdDRKT1VNZ3h6MzF3QWFKeG1iWkJlRUdKRU1JUldrMUtjQUdpY1ptNHFYdUVsVDFyL3QxY2p1b2JBMGd4NzJaT0NydDM4ZlNR",
    "WENZRkFhSnhtYmlxZVoyYUgwa2lUYkZJd2dHZGtweFY3WGxMaXgvUllFeHR4VFlCb25HYW04UjVrSmRWUytRNkpXZUdFZ1ZtY21GdFpSSUxjM1",
    "J5YjJ0bFEyOXNiM0lTQzNOMGNtOXJaVmRwWkhSb0VnUjBlWEJsRWdkdmNHRmphWFI1RWdWamIyeHZjaElKWkdseVpXTjBhVzl1RWdsaGJHbG5i",
    "bTFsYm5RU0JHWnZiblFTQ1VobGJIWmxkR2xqWVJJVGMyVmpiMjVrWVhKNVVISnZjR1Z5ZEdsbGN4SUVkR1Y0ZEJJVlpXMXdkSGxUZEhKcGJtZE",
    "JkSFJ5YVdKMWRHVnpFZzV5WlhOcGVtVkNaV2hoZG1sdmNpTE5FQm8xQ2dRQUFRSURFZ1lTQkFBYkhoNFNCQklDQURZU0JCSUNBQUVTR1JJWEFJ",
    "VURBa3dCTmdFZEFhQUNBdFFCTlFhZUFWa0IyUUVpL2c4aSt3OEtCZ0FCQWdNRUNoSXRDaXNLQlFnRUVKc0NFaUlpSUVCdjB6TXpNek0xUUhIU2",
    "JwZU5UK0JBVzVxZnZuYkl0a0E0cCsrZHNpMFFFaDRLSEFvQ0NBVVNGa29VQ2hJaUVBQUFBQUFBQUFBQUFBQUFBQUFBQUFBU0V3b1JDZ1FJQmhB",
    "QkVna1JBQUFBQUFBQUFBQVNEZ29NQ2dJSUJ4SUdZZ1FTQW5JQUVoRUtEd29DQ0FnU0NSRUFBQUFBQUFEd1B4THBEaUxtRGdvREN3d05FdmNOS3",
    "ZRTkNoUlVjbUZrYVhScGIyNWhiQ0JMWVhKaGRHVmtieG9IQ2dJSUNTSUJBUm9QQ2dRSUNoQU1FQlFhQWdnTElnRUNHZ3NLQkFnTUVBUVFDQ0lC",
    "QXhvSkNnSUlEQkFFSWdFRUdnb0tDQWdKRVAvLy8vOFBJaEFLQWd3S0VnUVNBZ0FNRWdRU0Fnd1VLaEFLQWlFTEVnUVNBZ0FORWdRU0FnQVZNbE",
    "VJQVJJV0NBVVNFaUlRQUFBQUFBQUFBQUFBQUFBQVA0QUFBQklHQ0FZU0FpZ0JFZ1lJQnhJQ0tBSVNId2dJRWh0eUdRb0VBQUVDQkJJQ0dBa1NC",
    "WDBBQUVCQkVnSW9BQklDS0FBYUJBZ05FQUl5VVFnQkVoWUlCUklTSWhBQUFBQUFBQUFBQUFBQUFBQS9nQUFBRWdZSUJoSUNLQUVTQmdnSEVnSW",
    "9BaElmQ0FnU0czSVpDZ1FBQVFJRUVnSVlDUklGZlFBQVFFRVNBaWdBRWdJb0FCb0VDQTRRQVRKUkNBRVNGZ2dGRWhJaUVBQUFBQUFBQUFBQUFB",
    "QUFBRCtBQUFBU0JnZ0dFZ0lvQVJJR0NBY1NBaWdDRWg4SUNCSWJjaGtLQkFBQkFnUVNBaGdKRWdWOUFBQkFRUklDS0FBU0FpZ0FHZ1FJRHhBQk",
    "1sRUlBUklXQ0FVU0VpSVFBQUFBQUFBQUFBQUFBQUFBUDRBQUFCSUdDQVlTQWlnQkVnWUlCeElDS0FJU0h3Z0lFaHR5R1FvRUFBRUNCQklDR0Fr",
    "U0JYMEFBRUJCRWdJb0FCSUNLQUFhQkFnUUVBRXlVUWdCRWhZSUJSSVNJaEFBQUFBQUFBQUFBQUFBQUFBL2dBQUFFZ1lJQmhJQ0tBRVNCZ2dIRW",
    "dJb0FoSWZDQWdTRzNJWkNnUUFBUUlFRWdJWUNSSUZmUUFBUUVFU0FpZ0FFZ0lvQUJvRUNCRVFBVEpSQ0FFU0ZnZ0ZFaElpRUFBQUFBQUFBQUFB",
    "QUFBQUFEK0FBQUFTQmdnR0VnSW9BUklHQ0FjU0FpZ0NFaDhJQ0JJYmNoa0tCQUFCQWdRU0FoZ0pFZ1Y5QUFCQVFSSUNLQUFTQWlnQUdnUUlFaE",
    "FCTWxFSUFSSVdDQVVTRWlJUUFBQUFBQUFBQUFBQUFBQUFQNEFBQUJJR0NBWVNBaWdCRWdZSUJ4SUNLQUlTSHdnSUVodHlHUW9FQUFFQ0JCSUNH",
    "QWtTQlgwQUFFQkJFZ0lvQUJJQ0tBQWFCQWdURUFFeVVRZ0JFaFlJQlJJU0loQUFBQUFBQUFBQUFBQUFBQUEvZ0FBQUVnWUlCaElDS0FFU0JnZ0",
    "hFZ0lvQWhJZkNBZ1NHM0laQ2dRQUFRSUVFZ0lZQ1JJRmZRQUFRRUVTQWlnQUVnSW9BQm9FQ0JRUUFUSlJDQUVTRmdnRkVoSWlFQUFBQUFBQUFB",
    "QUFBQUFBQUQrQUFBQVNCZ2dHRWdJb0FSSUdDQWNTQWlnQ0VoOElDQkliY2hrS0JBQUJBZ1FTQWhnSkVnVjlBQUJBUVJJQ0tBQVNBaWdBR2dRSU",
    "ZSQUJNbEVJQVJJV0NBVVNFaUlRQUFBQUFBQUFBQUFBQUFBQVA0QUFBQklHQ0FZU0FpZ0JFZ1lJQnhJQ0tBSVNId2dJRWh0eUdRb0VBQUVDQkJJ",
    "Q0dBa1NCWDBBQUVCQkVnSW9BQklDS0FBYUJBZ1dFQUV5VVFnQkVoWUlCUklTSWhBQUFBQUFBQUFBQUFBQUFBQS9nQUFBRWdZSUJoSUNLQUVTQm",
    "dnSEVnSW9BaElmQ0FnU0czSVpDZ1FBQVFJRUVnSVlDUklGZlFBQVFFRVNBaWdBRWdJb0FCb0VDQmNRQVRKUkNBRVNGZ2dGRWhJaUVBQUFBQUFB",
    "QUFBQUFBQUFBRCtBQUFBU0JnZ0dFZ0lvQVJJR0NBY1NBaWdDRWg4SUNCSWJjaGtLQkFBQkFnUVNBaGdKRWdWOUFBQkFRUklDS0FBU0FpZ0FHZ1",
    "FJR0JBQk1sRUlBUklXQ0FVU0VpSVFBQUFBQUFBQUFBQUFBQUFBUDRBQUFCSUdDQVlTQWlnQkVnWUlCeElDS0FJU0h3Z0lFaHR5R1FvRUFBRUNC",
    "QklDR0FrU0JYMEFBRUJCRWdJb0FCSUNLQUFhQkFnWkVBRXlVUWdCRWhZSUJSSVNJaEFBQUFBQUFBQUFBQUFBQUFBL2dBQUFFZ1lJQmhJQ0tBRV",
    "NCZ2dIRWdJb0FoSWZDQWdTRzNJWkNnUUFBUUlFRWdJWUNSSUZmUUFBUUVFU0FpZ0FFZ0lvQUJvRUNCb1FBVEpSQ0FFU0ZnZ0ZFaElpRUFBQUFB",
    "QUFBQUFBQUFBQUFEK0FBQUFTQmdnR0VnSW9BUklHQ0FjU0FpZ0NFaDhJQ0JJYmNoa0tCQUFCQWdRU0FoZ0pFZ1Y5QUFCQVFSSUNLQUFTQWlnQU",
    "dnUUlHeEFCTWxFSUFSSVdDQVVTRWlJUUFBQUFBQUFBQUFBQUFBQUFQNEFBQUJJR0NBWVNBaWdCRWdZSUJ4SUNLQUlTSHdnSUVodHlHUW9FQUFF",
    "Q0JCSUNHQWtTQlgwQUFFQkJFZ0lvQUJJQ0tBQWFCQWdjRUFFeVVRZ0JFaFlJQlJJU0loQUFBQUFBQUFBQUFBQUFBQUEvZ0FBQUVnWUlCaElDS0",
    "FFU0JnZ0hFZ0lvQWhJZkNBZ1NHM0laQ2dRQUFRSUVFZ0lZQ1JJRmZRQUFRRUVTQWlnQUVnSW9BQm9FQ0IwUUFUSlJDQUVTRmdnRkVoSWlFQUFB",
    "QUFBQUFBQUFBQUFBQUQrQUFBQVNCZ2dHRWdJb0FSSUdDQWNTQWlnQ0VoOElDQkliY2hrS0JBQUJBZ1FTQWhnSkVnVjlBQUJBUVJJQ0tBQVNBaW",
    "dBR2dRSUhoQUJNbEVJQVJJV0NBVVNFaUlRQUFBQUFBQUFBQUFBQUFBQVA0QUFBQklHQ0FZU0FpZ0JFZ1lJQnhJQ0tBSVNId2dJRWh0eUdRb0VB",
    "QUVDQkJJQ0dBa1NCWDBBQUVCQkVnSW9BQklDS0FBYUJBZ2ZFQUV5VVFnQkVoWUlCUklTSWhBQUFBQUFBQUFBQUFBQUFBQS9nQUFBRWdZSUJoSU",
    "NLQUVTQmdnSEVnSW9BaElmQ0FnU0czSVpDZ1FBQVFJRUVnSVlDUklGZlFBQVFFRVNBaWdBRWdJb0FCb0VDQ0FRQVJKWkNsY0tCQWdpRUNZU1Qw",
    "cE5Da3RhU1FvQ0dBY0tBaWdDQ2dJWUNBb2JjaGtLQkFBQkFnUVNBaGdKRWdWOUFBQkFRUklDS0FBU0FpZ0FDZ0lZQlFvU0loQUFBQUFBQUFBQU",
    "FBQUFBQUEvZ0FBQUNnSVlCZ29DS0FFU0Nnb0lDZ0lJSXhJQ0tBWXFFeElSQWdHZGtweFY3WG4zamMxZTVNRWhlVUFpY3hvMUNnUUFBUUlERWdZ",
    "U0JBQWJIaDRTQkJJQ0FEWVNCQklDQUFFU0dSSVhBSVVEQWt3Qk5nRWRBYUFDQXRRQk5RYWVBVmtCMlFFaUpRb2pDZ0lJSkJJZFloc0lCUklYUW",
    "hVcUV4SVJBZ0dka3B4VjdYbjNqYzFlNU1FaGVVQXFFeElSQWdHaWNacWJ4SFdBaFE4L1lEMmtnY2s9KQovQUFQTDpBS0Fubm90YXRpb25PYmpl",
    "Y3QgKFluQnNhWE4wTUREVUFRSURCQVVHQndwWUpIWmxjbk5wYjI1WkpHRnlZMmhwZG1WeVZDUjBiM0JZSkc5aWFtVmpkSE1TQUFHR29GOFFEMD",
    "VUUzJWNVpXUkJjbU5vYVhabGN0RUlDVlJ5YjI5MGdBR3ZFQ29MREQ5QVFVOVFVVkpUVkZWV1YxOWphRzV2ZVhwN2ZJbVBsSm1yckxLNnU2YTh2",
    "c0xHeWN6VzJkeFZKRzUxYkd6ZkVCc05EZzhRRVJJVEZCVVdGeGdaR2hzY0hSNGZJQ0VpSXlRbEppY29LU29wTEMwdUx6QXBNaTB1TERBcE5UWX",
    "NOeWtvS1M0OFBUNWZFQmh6YUc5MWJHUlZjMlZRYkdGalpXaHZiR1JsY2xSbGVIUmZFQkYwWlhoMFNYTkdhWGhsWkVobGFXZG9kRjhRRTNSNWNH",
    "bHVaMEYwZEhKcFluVjBaWE5TVkVaZkVCQjBaWGgwU1hOR2FYaGxaRmRwWkhSb1h4QVhiM0pwWjJsdVlXeEZlR2xtVDNKcFpXNTBZWFJwYjI1Zk",
    "VCeHZjbWxuYVc1aGJFMXZaR1ZzUW1GelpWTmpZV3hsUm1GamRHOXlYeEFTWm05eVpXZHliM1Z1WkVOdmJHOXlVMFJTWFhKdmRHRjBhVzl1UVc1",
    "bmJHVldZV3RXWlhKelh4QVFRVXRKYzBadmNtMUdhV1ZzWkV0bGVWWWtZMnhoYzNOYmMzUnliMnRsVjJsa2RHaGZFQTltYVd4c1EyOXNiM0pUZE",
    "hKcGJtZGFZbkoxYzJoVGRIbHNaVlpoYTFCc1lYUmRkR1Y0ZEVselEyeHBjSEJsWkZseVpXTjBZVzVuYkdWZkVCRnpkSEp2YTJWRGIyeHZjbE4w",
    "Y21sdVoxOFFEMlp2Y20xRGIyNTBaVzUwVkhsd1pWUlZWVWxFV1doaGMxTm9ZV1J2ZDE4UUhtVmthWFJ6UkdsellXSnNaVUZ3Y0dWaGNtRnVZMl",
    "ZQZG1WeWNtbGtaVlprWVhOb1pXUmZFQlZqZFhOMGIyMVFiR0ZqWldodmJHUmxjbFJsZUhSZkVCQmhkSFJ5YVdKMWRHVmtVM1J5YVc1blh4QVFk",
    "SGx3YVc1blFYUjBjbWxpZFhSbGMxOFFFV0Z1Ym05MFlYUnBiMjVVWlhoMFVsUkdDUWlBSlFnUUFDTUFBQUFBQUFBQUFJQUFJNEFBQUFBQUFBQU",
    "FFQUlJZ0NtQUFBaUFCSUFEZ0FJSUNRaUFBSUFRZ0NhQURsOFFKREl4UkRsRFFrWTVMVUpETXpjdE5EVTNOUzFDUVRWQkxVWTVRVU0wTjBVMU1U",
    "WXlPVjhRUmpBdU1EQXdNREF3SURBdU1EQXdNREF3SURBdU1EQXdNREF3SURBdU1EQXdNREF3SUd0RFIwTnZiRzl5VTNCaFkyVkZlSFJsYm1SbF",
    "pGTlNSMElnTVM0d01EQXdNRERUUWtNWFJFbE9WMDVUTG10bGVYTmFUbE11YjJKcVpXTjBjNlJGUmtkSWdBV0FCb0FIZ0Fpa1NrdE1UWUFKZ0Fx",
    "QUM0QU1nQTFWVjJsa2RHaFdTR1ZwWjJoMFVWbFJXQ05BVzVxZnZuYkl0aU5BT0tmdm5iSXRFQ05BZ0tHSk4wdkdxQ05BYjlNek16TXpOZEpZV1",
    "ZwYldpUmpiR0Z6YzI1aGJXVllKR05zWVhOelpYTmZFQk5PVTAxMWRHRmliR1ZFYVdOMGFXOXVZWEo1bzF4ZFhsOFFFMDVUVFhWMFlXSnNaVVJw",
    "WTNScGIyNWhjbmxjVGxORWFXTjBhVzl1WVhKNVdFNVRUMkpxWldOMDBtQVhZV0pYVGxNdVpHRjBZVThSQVI5N1hISjBaakZjWVc1emFWeGhibk",
    "5wWTNCbk1USTFNbHhqYjJOdllYSjBaakk1TURnS1hHTnZZMjloZEdWNGRITmpZV3hwYm1jeFhHTnZZMjloY0d4aGRHWnZjbTB4ZTF4bWIyNTBk",
    "R0pzWEdZd1hHWnpkMmx6YzF4bVkyaGhjbk5sZERBZ1NHVnNkbVYwYVdOaE8zMEtlMXhqYjJ4dmNuUmliRHRjY21Wa01qVTFYR2R5WldWdU1qVT",
    "FYR0pzZFdVeU5UVTdYSEpsWkRCY1ozSmxaVzR3WEdKc2RXVXdPMzBLZTF3cVhHVjRjR0Z1WkdWa1kyOXNiM0owWW13N08xeGpjM055WjJKY1l6",
    "QmNZekJjWXpBN2ZRcGNjR0Z5WkZ4d1lYSmthWEp1WVhSMWNtRnNYSEZqWEhCaGNuUnBaMmgwWlc1bVlXTjBiM0l3Q2dwY1pqQmNabk15TkNCY1",
    "kyWXlJRlJ5WVdScGRHbHZibUZzSUV0aGNtRjBaV1J2ZllBUDBsaFpaR1ZkVGxOTmRYUmhZbXhsUkdGMFlhTm1aMTVkVGxOTmRYUmhZbXhsUkdG",
    "MFlWWk9VMFJoZEdIVGFSZHFhMnh0V0U1VFUzUnlhVzVuWEU1VFFYUjBjbWxpZFhSbGM0QVJnQ1NBRWw4UUZGUnlZV1JwZEdsdmJtRnNJRXRoY2",
    "1GMFpXUnYwMEpERjNCMGVLTnhjbk9BRTRBVWdCV2pkWFozZ0JhQUdJQWFnQ0ZYVGxORGIyeHZjbDhRRUU1VFVHRnlZV2R5WVhCb1UzUjViR1ZX",
    "VGxOR2IyNTAySDErZjRDQkY0S0RoSVdGaG9lSWhUQmZFQlZWU1VOdmJHOXlRMjl0Y0c5dVpXNTBRMjkxYm5SWFZVbEhjbVZsYmxaVlNVSnNkV1",
    "ZYVlVsQmJIQm9ZVlZPVTFKSFFsVlZTVkpsWkZ4T1UwTnZiRzl5VTNCaFkyVVFCQ0lBQUFBQUlqK0FBQUJGTUNBd0lEQ0FGOU5ZV1lxTGpJMWJK",
    "R05zWVhOemFHbHVkSE5YVlVsRGIyeHZjcUtMWHFHT1YwNVRRMjlzYjNMVGtCZVJMcE13V2s1VFZHRmlVM1J2Y0hOYlRsTkJiR2xuYm0xbGJuU0",
    "FBSUFaMGxoWmxaWmZFQmRPVTAxMWRHRmliR1ZRWVhKaFozSmhjR2hUZEhsc1phT1htRjVmRUJkT1UwMTFkR0ZpYkdWUVlYSmhaM0poY0doVGRI",
    "bHNaVjhRRUU1VFVHRnlZV2R5WVhCb1UzUjViR1hibXB1Y25aNFhuNkNob3FNdExhU2xwcWNzcGk2bEtWOFFJbFZKUm05dWRFMWhlR2x0ZFcxUW",
    "IybHVkRk5wZW1WQlpuUmxjbE5qWVd4cGJtZGZFQmxWU1VadmJuUlFiMmx1ZEZOcGVtVkdiM0pUWTJGc2FXNW5YeEFRVlVsR2IyNTBSR1Z6WTNK",
    "cGNIUnZjbFpPVTA1aGJXVldUbE5UYVhwbFhGVkpSbTl1ZEZSeVlXbDBjMThRRDFWSlJtOXVkRkJ2YVc1MFUybDZaVjhRR1ZWSlJtOXVkRlJsZU",
    "hSVGRIbHNaVVp2Y2xOallXeHBibWRhVlVsR2IyNTBUbUZ0WlZ4VlNWTjVjM1JsYlVadmJuU0FISUFiSTBBb0FBQUFBQUFBZ0NPQUFJQWJDRmxJ",
    "Wld4MlpYUnBZMkhUclJldXI3Q3hYeEFYVlVsR2IyNTBSR1Z6WTNKcGNIUnZjazl3ZEdsdmJuTmZFQnBWU1VadmJuUkVaWE5qY21sd2RHOXlRWF",
    "IwY21saWRYUmxjeEtBQUFBQWdDS0FIZE5DUXhlenRuaWl0TFdBSG9BZm9yZWxnQ0NBRzRBaFh4QVRUbE5HYjI1MFUybDZaVUYwZEhKcFluVjBa",
    "VjhRRTA1VFJtOXVkRTVoYldWQmRIUnlhV0oxZEdYU1dGbGR2YUpkWHRKWVdiL0FYeEFRVlVsR2IyNTBSR1Z6WTNKcGNIUnZjcUxCWGw4UUVGVk",
    "pSbTl1ZEVSbGMyTnlhWEIwYjNMVFdGbUt3OFRGVmxWSlJtOXVkS0xEWHFGNzBsaFp4OGhmRUJKT1UwRjBkSEpwWW5WMFpXUlRkSEpwYm1laXgx",
    "N1NZQmZLWWs4UkFReDdYSEowWmpGY1lXNXphVnhoYm5OcFkzQm5NVEkxTWx4amIyTnZZWEowWmpJNU1EZ0tYR052WTI5aGRHVjRkSE5qWVd4cG",
    "JtY3hYR052WTI5aGNHeGhkR1p2Y20weGUxeG1iMjUwZEdKc1hHWXdYR1p6ZDJsemMxeG1ZMmhoY25ObGREQWdTR1ZzZG1WMGFXTmhPMzBLZTF4",
    "amIyeHZjblJpYkR0Y2NtVmtNalUxWEdkeVpXVnVNalUxWEdKc2RXVXlOVFU3WEhKbFpEQmNaM0psWlc0d1hHSnNkV1V3TzMwS2Uxd3FYR1Y0Y0",
    "dGdVpHVmtZMjlzYjNKMFltdzdPMXhqYzNOeVoySmNZekJjWXpCY1l6QTdmUXBjY0dGeVpGeHdZWEprYVhKdVlYUjFjbUZzWEhGalhIQmhjblJw",
    "WjJoMFpXNW1ZV04wYjNJd0NncGNaakJjWm5NeU5DQmNZMll5SUdGOWdBL1RRa01YemRGNG8zSnhjNEFVZ0JPQUZhUFMwM2VBSjRBb2dCcUFJZE",
    "9RRjVFdWt6Q0FBSUFaMkgxK2Y0Q0JGNEtEaElXRmh0cUloVEJGTUNBd0lEQ0FGOUpZV2QzZVh4QVRRVXRVWlhoMFFtOTRRVzV1YjNSaGRHbHZi",
    "cWJmNE9IaTQxNWZFQk5CUzFSbGVIUkNiM2hCYm01dmRHRjBhVzl1WHhBY1FVdFNaV04wWVc1bmRXeGhjbE5vWVhCbFFXNXViM1JoZEdsdmJsOF",
    "FFVUZMVTJoaGNHVkJibTV2ZEdGMGFXOXVYeEFUUVV0VGRISnZhMlZrUVc1dWIzUmhkR2x2Ymx4QlMwRnVibTkwWVhScGIyNEFDQUFSQUJvQUpB",
    "QXBBRElBTndCSkFFd0FVUUJUQUlBQWhnQy9BTm9BN2dFRUFSY0JNUUZRQVdVQmN3RjZBWTBCbEFHZ0FiSUJ2UUhFQWRJQjNBSHdBZ0lDQndJUk",
    "FqSUNPUUpSQW1RQ2R3S0xBb3dDalFLUEFwQUNrZ0tiQXAwQ3BnS29BcWtDcXdLdEFxNENzQUt5QXJRQ3RRSzJBcmNDdVFLN0FyMEN2d0xtQXk4",
    "RE5nTStBMGtEVGdOUUExSURWQU5XQTFzRFhRTmZBMkVEWXdObEEyc0RjZ04wQTNZRGZ3T0lBNUVEbWdPZkE2b0Rzd1BKQTgwRDR3UHdBL2tEL2",
    "dRR0JTa0ZLd1V3QlQ0RlFnVlFCVmNGWGdWbkJYUUZkZ1Y0QlhvRmtRV1lCWndGbmdXZ0JhSUZwZ1dvQmFvRnJBV3VCYllGeVFYUUJlRUYrUVlC",
    "QmdnR0VBWVdCaHdHS1FZckJqQUdOUVk3QmowR1JBWlFCbGdHV3daZEJtVUdiQVozQm9NR2hRYUhCb3dHcGdhcUJzUUcxd2J1QnhNSEx3ZENCMG",
    "tIVUFkZEIyOEhpd2VXQjZNSHBRZW5CN0FIc2dlMEI3WUh0d2ZCQjhnSDRnZi9DQVFJQmdnSUNBOElFZ2dVQ0JZSUdRZ2JDQjBJSHdnMUNFc0lV",
    "QWhUQ0ZnSWF3aHVDSUVJaUFpUENKSUlsQWlaQ0s0SXNRaTJDY1lKeUFuUENkTUoxUW5YQ2RrSjNRbmZDZUVKNHdubENld0o3Z253Q2dFS0J3b0",
    "pDZzRLSkFvckNrRUtZQXAwQ29vQUFBQUFBQUFDQVFBQUFBQUFBQURrQUFBQUFBQUFBQUFBQUFBQUFBQUtsdz09KQovUFBLSGFzaCAoY0dnQUJI",
    "amkvQVhoM21pVDZjV3RNODEycnBZWFNmck9JWWFFV00wVG11ZFhlSCtCKSA+PgplbmRvYmoKMzUgMCBvYmoKPDwgL1R5cGUgL0Fubm90IC9UIC",
    "hNb2JpbGUgVXNlcikgL0JTIDMyIDAgUiAvQm9yZGVyIFsgMCAwIDAgXSAvQ29udGVudHMgKFRyYWRpdGlvbmFsIEthcmF0ZWRvKQovUmVjdCBb",
    "IDI1My42IDUzMS4xOTIgMzY2LjAxNiA1NTcuODQ4IF0gL0RBICgvSGVsdmV0aWNhIDEyIFRmIDAgZykgL0YgNCAvTQooRDoyMDI2MTIxMzIyNT",
    "EyN1owMCcwMCcpIC9TdWJ0eXBlIC9GcmVlVGV4dCA+PgplbmRvYmoKMzMgMCBvYmoKPDwgL04gMzcgMCBSID4+CmVuZG9iagozMiAwIG9iago8",
    "PCAvVyAwID4+CmVuZG9iagoyNSAwIG9iago8PCAvVHlwZSAvWE9iamVjdCAvU3VidHlwZSAvRm9ybSAvRm9ybVR5cGUgMSAvQkJveCBbMCAwID",
    "AgMF0gL1Jlc291cmNlcyAyNCAwIFIKL0xlbmd0aCAxMSAvRmlsdGVyIC9GbGF0ZURlY29kZSA+PgpzdHJlYW0KeAErVAgEAAHnAOMKZW5kc3Ry",
    "ZWFtCmVuZG9iagoyNCAwIG9iago8PCAvUHJvY1NldCBbIC9QREYgXSA+PgplbmRvYmoKMzEgMCBvYmoKPDwgL1R5cGUgL1hPYmplY3QgL1N1Yn",
    "R5cGUgL0Zvcm0gL0Zvcm1UeXBlIDEgL0JCb3ggWzAgMCAyMjUuMzMzMyAyMV0gL1Jlc291cmNlcwozMCAwIFIgL0xlbmd0aCAyMjMgL0ZpbHRl",
    "ciAvRmxhdGVEZWNvZGUgPj4Kc3RyZWFtCngBhZAxb4MwEIV3fsUbYcD4bExgTFAaqZ0QljpUHRChVQYSBafK3+/FwQyNotqL79173518RoMzJF",
    "+ljNB8oAjTgHccYXBFVjuNuvUWibZGtnOEb8cp8mJKSHUuSp/VshAm6kfo0sOYVlZMvFeg/IZueabH9m7Guv4f3MaCwjiCKcRKUlFAVZUgJRXs",
    "iMzaFa9kv/CBeD0OCVIpFOLpEF59l0R37RgkJDC5qG6BLmiXBD64EH5CZ2K7b70tpOl5LJhf/vL2gTdPiOJHyrL0KZh550/YV2wtf1/zC9OyWb",
    "oKZW5kc3RyZWFtCmVuZG9iagozMCAwIG9iago8PCAvUHJvY1NldCBbIC9QREYgL1RleHQgXSAvQ29sb3JTcGFjZSA8PCAvQ3MzIDM4IDAgUiA+",
    "PiAvRXh0R1N0YXRlIDw8IC9HczEKNDAgMCBSID4+IC9Gb250IDw8IC9UVDcgMzkgMCBSID4+ID4+CmVuZG9iagozNyAwIG9iago8PCAvVHlwZS",
    "AvWE9iamVjdCAvU3VidHlwZSAvRm9ybSAvRm9ybVR5cGUgMSAvQkJveCBbMCAwIDExMi40MTYgMjYuNjU2XSAvUmVzb3VyY2VzCjM2IDAgUiAv",
    "TGVuZ3RoIDE3NCAvRmlsdGVyIC9GbGF0ZURlY29kZSA+PgpzdHJlYW0KeAFFULEKwjAU3PsVNyZD07wXE5tVcdGpEHAQh1IrCLbS1v/H0DaVt9",
    "y7u3cHb0CFAToOEasdObBTzjqMLa7oURwng2aaHRpTE800LzkhZ2uUgyGtSl1mTYdDAPEqM9ha5b21YO8UeWaEDkUI+xgRnrhBBAnjVAkx1hK5",
    "VgzxWEAmXon5SszKRnyS0iewXb8Tg/XoUstsCf5XpMA2mddOiJh8RzjjFOJbqh+nADmsCmVuZHN0cmVhbQplbmRvYmoKMzYgMCBvYmoKPDwgL1",
    "Byb2NTZXQgWyAvUERGIC9UZXh0IF0gL0NvbG9yU3BhY2UgPDwgL0NzMyAzOCAwIFIgPj4gL0ZvbnQgPDwgL1RUNyAzOSAwIFIKPj4gPj4KZW5k",
    "b2JqCjQwIDAgb2JqCjw8IC9UeXBlIC9FeHRHU3RhdGUgL0NBIDAgPj4KZW5kb2JqCjQxIDAgb2JqCjw8IC9OIDMgL0FsdGVybmF0ZSAvRGV2aW",
    "NlUkdCIC9MZW5ndGggMjYxMiAvRmlsdGVyIC9GbGF0ZURlY29kZSA+PgpzdHJlYW0KeAGdlndUU9kWh8+9N73QEiIgJfQaegkg0jtIFQRRiUmA",
    "UAKGhCZ2RAVGFBEpVmRUwAFHhyJjRRQLg4Ji1wnyEFDGwVFEReXdjGsJ7601896a/cdZ39nnt9fZZ+9917oAUPyCBMJ0WAGANKFYFO7rwVwSE8",
    "vE9wIYEAEOWAHA4WZmBEf4RALU/L09mZmoSMaz9u4ugGS72yy/UCZz1v9/kSI3QyQGAApF1TY8fiYX5QKUU7PFGTL/BMr0lSkyhjEyFqEJoqwi",
    "48SvbPan5iu7yZiXJuShGlnOGbw0noy7UN6aJeGjjAShXJgl4GejfAdlvVRJmgDl9yjT0/icTAAwFJlfzOcmoWyJMkUUGe6J8gIACJTEObxyDo",
    "v5OWieAHimZ+SKBIlJYqYR15hp5ejIZvrxs1P5YjErlMNN4Yh4TM/0tAyOMBeAr2+WRQElWW2ZaJHtrRzt7VnW5mj5v9nfHn5T/T3IevtV8Sbs",
    "z55BjJ5Z32zsrC+9FgD2JFqbHbO+lVUAtG0GQOXhrE/vIADyBQC03pzzHoZsXpLE4gwnC4vs7GxzAZ9rLivoN/ufgm/Kv4Y595nL7vtWO6YXP4",
    "EjSRUzZUXlpqemS0TMzAwOl89k/fcQ/+PAOWnNycMsnJ/AF/GF6FVR6JQJhIlou4U8gViQLmQKhH/V4X8YNicHGX6daxRodV8AfYU5ULhJB8hv",
    "PQBDIwMkbj96An3rWxAxCsi+vGitka9zjzJ6/uf6Hwtcim7hTEEiU+b2DI9kciWiLBmj34RswQISkAd0oAo0gS4wAixgDRyAM3AD3iAAhIBIEA",
    "OWAy5IAmlABLJBPtgACkEx2AF2g2pwANSBetAEToI2cAZcBFfADXALDIBHQAqGwUswAd6BaQiC8BAVokGqkBakD5lC1hAbWgh5Q0FQOBQDxUOJ",
    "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",
    "K0a0RupHrUfPjPmM3Xqx9MXwy4yX0+OFvyn+tveV0auffnf7vWdiycTwa9HrmT9K3qi+OfrW9m3nZOjk03dp76anit6rvj/2gf2h+2P0x5Hp7E",
    "/4T5WfjT93fAn88ngmbWbm3/eE8/sKZW5kc3RyZWFtCmVuZG9iagozOCAwIG9iagpbIC9JQ0NCYXNlZCA0MSAwIFIgXQplbmRvYmoKOSAwIG9i",
    "ago8PCAvVHlwZSAvRm9udCAvU3VidHlwZSAvVHJ1ZVR5cGUgL0Jhc2VGb250IC9BQUFBQUMrQ2FsaWJyaS1Cb2xkIC9Gb250RGVzY3JpcHRvcg",
    "o0MiAwIFIgL1RvVW5pY29kZSA0MyAwIFIgL0ZpcnN0Q2hhciAzMyAvTGFzdENoYXIgODggL1dpZHRocyBbIDkwNiA2NzYgNTYzCjQyMyA2MzAg",
    "MjI2IDQ5NSA2MDYgMjY3IDY1OSA1NDcgNDg4IDMwNiA0NTkgMzE2IDI0NiA0MTggNDk0IDI0NiA1MzcgMzk5IDUwMwo1MzggNTM3IDQ3NCA0Mz",
    "ggNjM3IDQ3MyAyNTggNTMyIDUyOSA4NzQgNjMxIDU2MSA1MjAgNTUxIDg5OCAyNjcgMzI2IDMxMiAzMTIKNDc4IDY1MyA1MDcgNTkxIDI3NiA1",
    "MzcgMzQ3IDUzNyA1MzcgMzU1IDQ4MCA0NzQgODEzIDUzNyA0NzMgXSA+PgplbmRvYmoKNDMgMCBvYmoKPDwgL0xlbmd0aCA1NTggL0ZpbHRlci",
    "AvRmxhdGVEZWNvZGUgPj4Kc3RyZWFtCngBXZTNattAFEb3eopZpougscaSExCCkBDwIm2p2wfQz8gIaknI8sJv3/Ndp2nJ4hiO74xmvqsZpc/7",
    "l/04rC79vkztIa6uH8ZuiefpsrTRNfE4jMkmc93Qru9m/7Wnek5SJh+u5zWe9mM/ubJMnEt/MOW8Lld399RNTfyi/74tXVyG8ejufj0f7J/DZZ",
    "5/x1McV+eTqnJd7HncWz1/rU/RpTb1ft9RH9brPbP+jfh5naNjR8zY3LbUTl08z3Ubl3o8xqT0vipfX6skjt2nUu5vM5r+fWi2qUrhfb6rkjLL",
    "UPB+20sDClQz6RYFqq00RwHdSgsUvOcX3aHAXKs+oMDgjaqPKKCP0hoFNEobFNBG2qKA5tIOBRbqpBEFqrZuj4L3hTTQC4FqoUBWgQYpWQWqXQ",
    "WyClQBA1mF9zutG8gqUJtL1mB5C6uSNVjeQq0LZBU8SokCWQVzbRtkDZaXblMlqyCC3kIgq6B1thBZwy2v7YqswfLmXoPJKpirwVuyClTNodkG",
    "+iAlq0C1LjMMFtKueI0GaoPJSsM1WAvRXYO2KxE7NVC1jseXvEoG85ZRwgkeVUsJJ1D1iuNjeM+7QAknqOqVcQQMqjaXcJxGqoWeTGiDTupc5Q",
    "QUVJWIc2qgViUgPaS6o8p9+Hvw80/3gDNaCubpxLFLA9ULYVsGqqZyVQyeqsbQLANl+/8tovun78THvW4vy8KVto+J3Xbd4mGMH9+beZr1AOMP",
    "eOwonwplbmRzdHJlYW0KZW5kb2JqCjQyIDAgb2JqCjw8IC9UeXBlIC9Gb250RGVzY3JpcHRvciAvRm9udE5hbWUgL0FBQUFBQytDYWxpYnJpLU",
    "JvbGQgL0ZsYWdzIDQgL0ZvbnRCQm94ClstNTE5IC0zMDYgMTI0MCA5NzFdIC9JdGFsaWNBbmdsZSAwIC9Bc2NlbnQgOTUyIC9EZXNjZW50IC0y",
    "NjkgL0NhcEhlaWdodCA4NDYKL1N0ZW1WIDAgL1hIZWlnaHQgNjM1IC9NYXhXaWR0aCAxMzI4IC9Gb250RmlsZTIgNDQgMCBSID4+CmVuZG9iag",
    "o0NCAwIG9iago8PCAvTGVuZ3RoMSAyNTMyMCAvTGVuZ3RoIDE0MzIyIC9GaWx0ZXIgL0ZsYXRlRGVjb2RlID4+CnN0cmVhbQp4AeV9eWBU1fX/",
    "ve/Nktn3PZklsyWZZCb7RkiGkIQsBLJKAgQSAgguZY0IiuKuKGrdlyrW3aJlMkEchKpVqrWKbdW6W7W1rVu+4la/gpn8zn1nJgSX7t/v949fyJ",
    "nPu+u799xzzz3n3jth4/qRFURBthGeFA6fOrSWCD+BzwEuHj5toxvDZghLMlauPfFUDGd+TYjMcOIpm1diOHiYkOrnVq0YWo5hAumkfBVEYJiW",
    "AvpWnbrxdAwHtIDvnrJmOJUePBPCG08dOj31fvIGhN0/GDp1BeZf9hhgztr1K1LptI8Q048w7W98UkirIhcQsZCHI1oSIYOEKIfpLCGGpYtvTR",
    "R/frJ8qabmC2LLEKL3f3jms+zhqYvuvfToaxM7ZB9Jf0EokRFOSCbwTKS3TrxGiPy2o68duVD2EYs57qdqVMYnuK/izixXgvvvuDME8GXcmQ/w",
    "V4QvED7HtM8w9CnCJwiHET5G+C/MOY7wEUZ+iPABwvsI7yH8BeHPCH9CeDfulEEj/oihPyC8E8/SQ+Tb8SwbwFvxrAjA7xHeRHgD4XXM8hqGXk",
    "V4BeFlhJcQfofwIsILCM8j/BbhNwi/RngOG3EI4VmEZxB+ha99GnP+EuEphCcRfoFwEOEJhMcRfo7wGMKjWOcjCD/DyAMI+xEeRtiHkEB4CGEv",
    "woMIexDGEOIIo/HMYuBgDGF3PLMEQj9FeADhfoRdCD+JZxZBlvsQ7sVy9yDcjXAXwp0IdyDcjsV/jHAbwk6EWxFuQfgRVn0zwk1Y/EaEGxCuR7",
    "gO4Vosdw3C1QhXIfwQ4UqEKxAux6p3YPHLEC5F2I5wCcLFWOAihAsRLkA4H+E8hHPjjlLgyzkI2xDORjgLYSvCmQhnIGxB2IxwOsImhNMQRhA2",
    "ImxAWI+wDmEtwpq4vQwa8QOEUxFOQTgZ4SSE1QirEE5EWImwAmE5wjDCMoQhhEGEpQhLEAYQFiMsQliI0B+3VUDL+hAWIJyA0IvQg9CN0IXQid",
    "CBMB9hHkI7wlyENoRWhBaEZoQ5CE0IjQgNCLMR6hFmIUQR6hBqEWYi1CDMQKhGqIpbq6B/lQgVCOUIZQilCCUIxQhFCIUC8DRuDUMtEYwMIxQg",
    "5COEEPIQchFyEIIIAQR/3DIDKvMheOMWNtGz45ZqAA9GuhFcCE6ELIRMBAeCHcGGYEWwIJgRTPgGI77BgJF6BB2CFkGDoEZQISgRFAhyBBnWmY",
    "EgxUgJghhBhMAjcAgUgQhAJxGSCBMIXyMcRTiC8BXCfyN8KbyW/lXoEf0CIz9H+AzhU4RPEA4jfIzwXwjjCB8hfIjwAcL7CO8h/AXf9+e42etK",
    "0D8hvBs3w8yhf0T4Q9xcCaF3EN6Om2dD6K24uQHg9whvIrwRNzdC5OtxcxPAawivIryCVb+M8BJW9jus7EWEFxCex8p+i+V+g/BrhOcQDiE8i/",
    "AMlvsVVv00wi+x8U8hPInv+0XcXA8tO4gFnsAXPY6t/jlW9hjCowiPIPwM4QDCfoSHsep9WHUCq34Iq96L8CDCHnzRGEIcYRRfG0PYjfBTrPoB",
    "hPsRdiH8BOG+uAm0Pr03bpoFcA/C3XFTO4TuipvmAdwZN80HuCNu6gK4PW6KAvwYs9yGWXZillsxyy2Y9iPMeTOGbsKcNyLcgAWuR7gubuqAOq",
    "/F4tcgXI1wFTbph5jzSsx5BcLlcVMnlNuBOS9DuBRhe9zYB2mXxI39ABfHjYsBLoobBwAujBtbAS6IGxcBnI9p52HOczHLOdHdkPWwptH1sbrZ",
    "9bZynutxoJ8DPQb0qOIEVxxoFCgGtBvop0APAN0PtAvoJ0D3Ad0LdA/Q3UB3Ad0JdAfQ7UA/BroNaCfQrfJVrpuAbgS6Aeh6oOuArgW6BuhqoK",
    "uAfgh0pWyV6wqgy4F2AF0GNEvGfc0dIScQF3cUcBVx0bPjBlCZ9Ky4nk3AjQgb4jomtesR1iGsRViD8AOEUxFOQTgZ4SSEGoQZcS2rrBqhCqES",
    "oQKhHKEMoRShBKE4DgxO0CKEQgQ9gg5Bi6BBUCOo4jAoCapEUCDIEWQIGQjSuIoNtSS6CPC/gMaBPgL6EOgDoPdhON8C+j3Qm0BvAL0O9BrQqz",
    "AsrwC9DPQI0M+ADgDtB3oY6BYYih8BJeg25PSWuI5Njs3InNMRNiGchjCCMBuhHvkwCyGKUIdQizATu2xCMCIYGOzjeZ6LR113PsJzZA/QQSCe",
    "J9iWMxC6cdS7sGWdCB0I8xHmIbQjzEVoQ2hFaEFoRpiD0ITQiNCAkI3gwca7EVwIToQshEwEB4IdwYZgxW5aEMzRm6G7E0BfAx0FOgL0FcjAfw",
    "N9CfRXoC+APgf6DEb1U6BPgP4C9GegPwG9C/RHoD8AvQOjewjoWaBngH4F9DTQL4GeAnoS6BdAB4GeAEoAPQQjvhfoQaA9QGNAN7PR5yaQx1sR",
    "zkRYHdeBKURXIZyIbFmJsAJhOcIwwjKEIYRBhKUISxAGEBYjLEJYiNCP0IewAOEEhF6EHoQIQhhZXYCQjxBCyEPIRchBCCIEEPw4Nj4EL4IYQY",
    "TAI3AIFGckid4OgzQJlAR6Dxj7EtDvgF4EegHoeaDfAv0G6NdAzwGj9wFdwPtd5/Nh13k07Dq3eVvvObu29Z7dvLX3rF1bexVbZ2xt28ortjoA",
    "zti6a+vrWyVnNm/pPWPXll7RFuMWTr65eVPv6bs29So2UeVpzSO9PSPvjnw+whtHekaWj2wcuWbkRYiQ3jmyZ+TgCJ+YfCyqH6mc0bRt5MoRzg",
    "jpHBmhGhbtGVGomzY2r+/dsGt9r2h96Xpuxufr6dvrKVe4nnasH1zPQa6x9b6cJpa7bL3Z3qRdX7g+up5f17ymd+2uNb3z16xZc/aanWseXSM+",
    "e80Va7jd8MRF18hUTT9oPrX3rVMpOcBNEi3QY9xknJev2c8lYdfjYy4ZnaQnAwNOAkasDp/Yu2rXib0rw8t7V+xa3jscXtY7FB7sXRoe6F2ya6",
    "B3cXhh76JdC3v7w329CyD/CeGe3t5dPb3d4c7erl2dvfPD83rnQXx7uK137q623tZwc2/LrubejmY6J9zU28iXu2AFIU74Xevc5jzsFCkGs9Zm",
    "cWuz3s46nMWvzTycyZ3toBr72fYr7LwGPjj8sLlsV9h22nbbxBrhgVeu1W/Tc2t123RcoS6q+43ubZ2I6G7TcZorNDs1uzX8fM1SzceaSY1ot4",
    "buVj+q/rWan69eql6j5jVqFua1UXW4qEmjcqmicyIqviaiqlPNV/FXqGhUFS5uiqp8waY65XzlUiW/U0mjykBu08fySTkXlUPCx7JJGTcpo4Sn",
    "bkoJ1QLwGWyMqMnVlKBkzEzFNEGvHO3pDoXaEtLJrrZYRseiGL045u9mn9HOhTHJxTHSu3BR3yill/ePUm52T8zY1rkQwxfs2EHqs9piWd19sd",
    "uy+tti2+Ahyh4m4YFkjZpJfX9oyYaRDRs2hjaE4ANoyQaI2TgCvwJQ+ITnEfhgTwSyhL7nh+WARMgtZNowsnQE6oDMEM1qH4EHFmBZvqeK/91o",
    "1rb/sx/6f/bm/+9fbF26hO3eEpK8etqO7TnkHPIjsos8SB4mPye/Ii+Qz6gc9oovII+SP5IPyKfkKExTKTXRTJo7rdy/+Zg8T3wqUfGPEQmxED",
    "J5ZPL95H2T78OmtHpazNUQsogCx2Im9ZPj34xLXp1MJJ+TKIhWKKvlnoHaDtPxySNcHZTUTpazMHcRexbedFh6a3J3cudxHVhL1pMRcjrZTLaQ",
    "M8hWchY5m5xHLiQXkYvJJcCLs+H5UnIZ2UEuJ1eQK8kPyVXkanINuZZcR64nN5AbyU3kZuDjLeRWsjOVxsK3wr/rhFSWcju5m9xH7ge8g9xJ7i",
    "L3kHsh/BPg/v3kpxCHMRh+AGJuIz+G2LshH8t1P3mA7IZ/MTJK4mSM7IExw3A6lCCPkb3kIZIg+2A095MD5GfkERjHx2BkHxfiWEw6/P05Mf8T",
    "5CD5BXmSPEV+SZ4GyXiGPEsOkefIr8m/kvKLqVpYDb8hvyXPg6y9SH5HXiIvk1fJ6+T35C3yNvkDSN1H30p/BXK8BnneTOV6B3L9ibwPOcehJq",
    "wH87wBdbxD3hNqeBHqfpu8SzPIF5QjR8kkPLHRu04YoRuFcWSjdxOM250Cn9l47IYwGyHkOhubB4DnD8D4spFhzzelRuOnkHcU+JrmNOPyt3nz",
    "XGqskN8HIA/jBeMncvM3wGEcM1bPI1Mcf0bgU1wY0cenxuLYKDAeMv69TNLceWMaD/9E/ixwhnH3FYF3b0zjHuPyu8BBNgqsjuN5+wcoi6PDyj",
    "KeM56my7C01yD8PmiHj4DTDD8URuJD8pep57+k0sfJf5GPyRfC52HyCeiTz8jnEP4rxByG0MfweXzsN2O+JF+S/yZfkSMwgl+TiWmh6c8sZYIk",
    "YYwJpZSjPEkeezoWy1KoCEwMCei0DCqjcqqkKqqmGjBFpN9IUUyl6L6VcqzUsTSZUI+eGqgR9KWFWqmdOkBvZlEndVEPzabH0mxTKW5I8VIf9a",
    "fKmYWStqmyLjCRLKlaWN5cWkg3wWeIhmkEnotoKS2jFbQKYgogXAzhakgrFLCedJBl5BRyRPwe9yy0ywhaZTTatHTJwOJFC/v7enu6uzo75s9r",
    "n9vW2tI8p6mxYXb9rGhd7cyaGdVVlRXlZZFwQX5OwO/zZrusRp1Wo1LIZRlSiVjEc5TkN3qbBt2xwGBMFPA2NxewsHcIIoamRQzG3BDVdHyemJ",
    "uVG4Kk43JGIefKb+SMYs7oVE6qddeQmoJ8d6PXHTvU4HUn6MLOPnje0eDtd8fGhed24VkUEAIqCHg8UMLdaF3V4I7RQXdjrOm0VdsbBxsK8umo",
    "Qj7bO3uFvCCfjMoV8KiAp1iOd+0ozamlwgOX01g9ypEMFXttjPc3Di2PdXT2NTY4PJ5+IY7MFuqKSWbHpEJd7tUxaDO51D2a/9j2yxJasmwwpF",
    "zuXT60uC/GD0Gh7Xzj9u0XxXShWK63IZa75V0rMHBFLN/b0BgLeaFhbV1TL6AxsV/rdW//gkDjveMfQaunxQylYiR+7ReEJbIuTrEpRofSzwTa",
    "Bi2E/nk8rC2XJqJkGQRi2zr7MOwmyxxxEo2E+mPcIEt5LJ1i6mUp29IpU8UHvcDZRm/jYOr3tFXW2LZl7oJ8GFnh1x8T+SHdHeMDg8uGVzEcWr",
    "Hd2wA9BF6SHrDOG+AhOpRiZuNoYQTyDw1CJ1YzNnT2xSLetTGjtx65DRFQib9xdXefUARjG2PG2TEyOJwqFYs0QlkQkcbtbGBYA1ld3s6+faRk",
    "8u3RUrdjrISUkn7Wjph5NgxKoHF73/KVMdegYznI50p3n8MTi/YD+/q9fSv62Sh5tbHct+F18AMDKJSCvn0jdzozdDsm9We4+zgH389GCyLcTf",
    "Dhra+BBG1MgkE2ovU17j7qIOls8JZUDvZ0XD0Q4P2zm6EwIBSd3ezwgHALP3+jSQ7sADQjljHVJhE0QnysTfie720a5mYNynU3rmiY1sDjKoWA",
    "0MBUbd/dTo7xIsUMaEIGG85m1oeCfA6e3ZCcEeOgn0IUG0WrO0Y63H3eFd5+L8hQtKOPDQ7jtTC+bd1e5gEKo52Skp7jQpheiWkx4mnr6UsHwH",
    "/sizWFhHFlwyqE5wjhqWDzN5Jb0snu7Rnetu7t7OXeVIXEDTMIBkcSaBm6tFJfCpO1CRSlt2nI69a6m7YPJSa3Lds+Go1uX9s4uKoapsF2b8vy",
    "7d7uvhoYS2Heb3VsYa/Wkzba1lNfkA+6p37USy/uHI3Si7sX9u0DW9Z9cU9fnAPvd7C+f9QHaX373IREhViOxbJIlsXNAqymLghkCPkd+6KEbB",
    "NSRUKEEB4GB1yIw0wQR8lwgsM4bTofB3EijIsKcf3wAzPMugqGAPRwo3s5G54z+1dtH+xnk4uYYSjhl8aot5bEOG8t+OwSZUzuXVEfU3jrWXwd",
    "i6/DeAmLl3rrY9RMgTkJ0EnbB72gp0Dk+oiD9oN0aJn0c353YnKyp89zyDHe74EpsRhoYV9MFoJ1QOxvhXxzGA1C9JzYtuEh1g7SC1OdzcyW4X",
    "6YC+kKIUtLTAY1yFI1QI4moQwTRyg0DGMDAyiU3waB2Lb+WH+IvbRvNWuR262NkWZvNQw71ikOsBdF+rfrvcVMsCFrTO6/iIEM2kZgN0KIcUAQ",
    "XgYKl/VIqoSWD3shaXjQDSMgIsPdIOqoS+Vs3CBmBahEUWCFQHJHKpGwbvF+hUoek4WhQvhlz4owVAi/0n5gCuu8ELoolQHerY0poEWBaaxMFQ",
    "DuQFILawv8XgSNZ1l/zqrpTJAu7+mgGlmjhVdJITmm8rcMgfLH8gqI8VamC0NdGX4Wxeo4iLFS1nMl8J339yQm7/FuZhog/VOQ72WLAxNM4tgH",
    "gk36t38zIrYoVJCf8c1YlRC9fXuG6rsLIL8yVFMItRCRmhD6a0JEr4LPeSbZIaoh88UKsoP/C9D9ZIfYRlrESrKDy4a0QYhbRnZIkhDfCLSadI",
    "jqIf4ciP8lqeP/SpTiKnKZaD8xS6MkJFpFPKIcouVfICX8Z2SOqI2cxfeTZsA2kZS0chcTG/8McbB4+iU5mX9ZwLMk55KzWJyoXch7FvcKlCsi",
    "LdyT0MY2spl/mpj5XxEzdzP5M6clFq6M3MZ5yVZuA5nBnUVOBhrizyWbpYXQLzX4q9BF+Md+lOAPbwH0kEpiJhqigxgxpBkIR+REDTfjJKSESI",
    "mLZJNMYic+kk/yiJMESYCESTnJIHpSCB61iKjgfhhPrODHV5BiuGdWSsqIjRihXhMpgvpDxEGySC7xEjfxkxxSILwfPGPaTj/mzuU+4i8QZYre",
    "Em8XPy6ZJblS2pMhydic8VfZPfJh+eOKfMWVyjzlQyqP6jb1ZZqw5qB2UJev26s/YKg2XGHUGDtNBtNNZpV5tyVspdYbbEbb+bbP7fX20+2P2V",
    "93EEez40rHW5lPZ53I7sIlN/Cvwy4BD/2qIu1kHuk5QFT0Fmh6NX1mT0NDRoH0EQhyxE2fgR5SekvUIOJUDkedt0xyGd+pa6mTXsb1kLqJ37/5",
    "JHwc0ldFDtHIm+MvjWsnntRVRcZfHC8qpDqPTiCjmpNKJRJvdpgrCwbKS0qKa7my0oA3W80JcaXlFbV8SbGT4yEnxtRyLEz517+ezzdO+LjNnh",
    "ndRWIa8ltchowM3uVU+UvcmrZ2b3mOXSzKkPDiDGmwvN7bu6k1+zm5NZiZFbTKAbMyASceF6uPfCpWH10gajh6gHuvqq/WJ9msUnBiWcYtOU6T",
    "ryhzZptKoxKrHRZ7pjRDp5bnNQ9N3Gj3W+Ryi9+e6Wd1+SdmAEcsk0dET4iNIA0B8g7bcu0FO8o3+d4ehYbO9SYm34s62ZNfqfJaVcRM1eaAQu",
    "7NlhO3yEt13oA/QfOizqiCKKmeVyqDWT6v1ylXmYk32yrVZ3Xpe8W9xFpXV6e3VFXqSnTAWfBRSuzt48XUFlkyYLceKi7ZetHBg9R6cMkAPhYV",
    "wsYsqIbpzXiQteLfeVtRYSjU7zebcdyCvEeq5r3ZgUB5BcXBski9vEc0qpSYK4tKqpxK0YKkvUukyioLhUuNEiW9QqL11pbMaArqJI/Th+iaZb",
    "48k5iXaVVUNKE2KEQSS55XdKbOpOB5hdnwJNym5GFfiYjKQTKdMFsqyc40f13c1Q/aFSaTgiS4H8XzAyUJbnNcYQ8mKD9WVCT1AdsF/vsS1B+V",
    "aTtLraz3pQmaG49Ke4CdwL5Q3XgImDleRSPjxZFxEFJ9FQipY/RfrKaosJ8a1SKvJztQpistL/GAvJqYpDt5WhrmvF4dE3PDsUdReWD2wNqz5y",
    "Xv9RQUeGjjprvW1VjDs0MVA405yfuthS0zL7i6qqHAPNtZvbD5R49UtFW46PmNa0+ozTEE80Wr8oM5nWf2RLobSrXy4vkn0beCtbnmZMwRqZv4",
    "qmBOoT15paVgNtNr8yc/FCnFXpjZlyL/4pkk9Aj3FCgzKx0CRRRIcSuQoINxQ7cI3MaHygoFlhUm6LJ4VHaCwLKJ0IvjdewDOPbiQWDVgX+1Au",
    "CV36hGBVCqLy+HuS1hvGJznWkBk9EJ8x3nvEjJS+TmukUjDRe8dF1H361vXlC+vLfBIZfwIrlapgm3rGhq39ybH1lwRnvTypaISq7MEB20eW16",
    "i89j7rrj89vvouSnC/VZAYc+M5DpzLMrvSFv3cjdq9bfc0qZJ8edYQ0RmMdM0h4DSdODZl+HfHqUGGABIcTOXQWq3JrikjVBw1GZutMhMMiRoD",
    "3xqHiaTDHmMDna9w+XQMnhjpMc8TQ5eWzgp1/dn3xGkJK5D3xy1wnJw6Gl126+4JJTrhku4m6KT9zWhgLRufODOxbfunHW11dWrrsXRh76xF8G",
    "fQKnHXvEZJu7KqqRGdwGN/TJblXBvLA/THOZEOxV0fZAQGJLzx6b0FNVZ1DoKUyucDwqmdZTmD2h8RCNwMSpikS048XQ673/iSpRPI5niCAeHl",
    "16VnnxEbon18gmTmO84S6UqeViMQhFspheJNOwZ40suZk+z55PhAVAgWyS24JOWAYUyYMKCywMAYs8ebXCGmRzZcfkEX4YOBYk+1IckxoS3DVR",
    "syqLOLOkORraLrUqVXSuVKuAx4fpAmKYPLwXng0GmyQx+fYY5AAE9aOmcyUJumhPNLvTJmhwpnOYxgGehRjXDuqqBJZFdf/BeqdkaTqn0qtoWi",
    "1BFxXApX66Q6ZWiIXnDUpXcTBQ4lQBH4dYrOh2Z65VmbxTbs1xOnPsiqRToVVIJPAhujY/qLDlAbdaJj8Q3Sz2kTryOnJrLDNTYwUJi5OgZj93",
    "I5g8MGsYS6zAkjEQL8DDY0qGNLgnO7sqUrufRsACkacmlxw4FpVVdRsFkTMm6NJ4NILaBxQ20z1sAUQGgg4ah0B6qv3PvCbNz+MUU3mFDla+sl",
    "JQUII86pjeZ8YMiyl2ioApMpVMVT14Qd+SG06pnnHStQvzT/B/oTcy4aQPam0GuWnW4Imry27+4icLB2Nf3diz/cQGh1LUmJVnk/vyfLM23bNi",
    "zX3rq41Gml9QnhmwKBRml3FiwllgzzTK++/77KadE6NLLJ5AZgnKrOhssEAi5Nc4CvtIBAXRnxJIWA8FwVSkUJ5CArgHRserTHBXxy0+BQBYIp",
    "a8Lp/Af99+OgzuhRKMGCNbQDVKl5JTgpVynF0iGCQhYUWlkRfHiwVFgKeKjqjsX64rrQQYX8FwPCbDuCyYIA7ZzZlEZ6ucxYFgSZYqmal0ohyr",
    "nCWBYLFTSd9VZZUEA8VOlU+ulUsk8MEpJr5IP4ueTD8l/fT19DNylV4LXDWRvDRXCXfNg1G5tgsNMhqBLoPwjaUjjmtwumn0WmiaMLFULmji9G",
    "Yce3VK84hq4X0lZBm+71FSyF0Dq7Ocuxoakc09OZafb5IluGej6igxBbs8cq2jSztlHVZV1QH3oUlsfmgnilnToorvyjbVzkAgSL+DrylzzmSU",
    "SCk1m0W1Cld57qwqmzS5+VvMPUNqdBcHc0pdSr0teQs9zywLKnQKiRxGa+XETVMa4wkFsl4x8SoXUOnkItAjcp0vmIxMPJTrYNyGlaoHem8nbW",
    "lum0DtKohM02USZNGUoAPTlx8aOSR08XszpLuJ9tiU0DCvogcWBvnEbk9BSkhU9HqIEP/AmetQwhJxfVoMjn6ssOWiLEjWwapQQ17F1kUVqsJC",
    "SyQiD1ut9gS3fI+vSKmUw8NDxFfeaVMqrPtpAcyc8OThPVovN7cI1F7UzZ4sWvapwk9LpLAoLHHldLp6p8x8ZuezyQMjWVxczMZ0vFhXAnMKbP",
    "+qmZGSEl0JjOyD/9m3pHklzDUvZYZ9mAtS7zTpYF6ak7PQEiYe7NEkWafIKvT7CjOVXPISkd5VmJ1d6NLzyes4hTMC8VmK8oL7w/WFbiW1imi2",
    "ypVb6R91BG3HJqIo6+i7IA28mK0qmUf/mOa76JySco23Ku/rCZ7mVfs0aiiVniMJsZ7MJA/iOOwNauRhjcaY4ErjznAxwB7irOzKZezWawLc3N",
    "yccLZSy56UCokmQbc+FJTb2IIchudj4gTeVVUVuABVIVheqkLIdeB5BJjO2B3/D9SZ5jGyFuae12w2fZvBBidvKQkwFyIlsqKE1uE3rPWWhHJs",
    "yUcyqy2cSKRwhH3esF1ekbMjUJrrM3xtDuUE9JTnlZlhX3bYJl9sAQ2u9tcVcwPlW2c0XzF3YpEcl2+56NJIROUsCyaDoe7ujpymGxq5pXKtUi",
    "xWauVgB3dMvi+2if2w3xE8ZgcbucfBDnbCp5zYUks1WIeLozJNt1eYnl5heoqnlmpmF6bt4H+0BHAIPKjjHH7BDJ7mEIhtHbe+f+P171zXBnjT",
    "1e9c3578yN2+bXDo3A6Pe+62IYbcdT9Ojg7Mv/3IrluOxpbMu/3LvSvv2TSrZcsdi0667/S65jPvYtY+eO08zOhM2H/ZhrI06pPsB1WrI1ncz6",
    "MyovML/QL3PDQmkSiZJ59y6WloT9TUqZyy6QSDhM3TlAX8zxVMd/r4uQZmhWi6C8A3nPuzbaeklhJlUQ4tCndv3NSTnxwvbGrPXXtaXW95Jn/B",
    "qfduqEkOT82iyyIRqaV26dnLGvryFMmW7Jm9qZ63Q8/LSQO5BXu+RxvW5cr3w+YZIRXczfHcOh2zBzLD2nSnteBHj0WjlpnpiJngSu+Nejot6f",
    "WHLf8CIwR3+kUYejaTYOqM/mu1pGcL00N8mAfvOS0ZaMSaLU4+5V1bLGYzLQ0EA4GUjy1qz3BWF+cVZylFG005RdG8rjTjwM2eX1LvmLd1QdgT",
    "XVKTVVKQYzhVI08+UF1vLCk47cLKnsrMbIVGDjNMp6Seorkl9qRhip/X5wdFvKJ8wab2WSf31BrUOVUt4cmAl18e7dOLJckfOooamJaqm3wf3B",
    "I/aSH7kb/7yCzu+gd9xb5ipYPtVxBlmC0PFUROC/bqKuCfuSbN2JoELYgqZznEud1mQQDNCdoHDubUxGKKKgSaijlcWvDEX4QFHwJsLTxAwv+h",
    "atNCmR0WpWxawR0vKw1LUuFvuusS/rK55/50ePaGvhl2hQgcLnVJx5qWwrllmYXty1Ytay9sHNnZH17cUWuUijleqlIoCpsWV4SiIVNk/vJVy+",
    "cV0vNX3nRiqdmVbS8Ku/LsCk+Ox5JXG8ivKwoVzuzd2DmwYyCstjqNaovXnpVjV2Z6HCZ/aVYI0zcA35Xgu30Akp1NelMzmkjAdxuz6iT6NHv1",
    "gkeWNW32FtPIwYlDTFD/Zq40R6YZoh62WjItzXwAeDNzNg8wi4K5UckDcnRG5fyVzP0U3Z6Va1MeHZ8SJoPSlpvlzLMpmCsFrb9s8n3RA2ABhc",
    "gCbP0B4uauhBlpBptcKQ90abumdhwWTxcIWKxQ0UYVfyNTuv3CCp9eWnSpbZZpi80DTRf/8twtj184R/AHwVwNzBmeWbuswa9kHSsCe/oPmw6c",
    "2zDzzH1n8lMzY0LUvq7VH2g5uYFXpDvI+mQGLXs39MlHurFPcWIDc6l9b9RncyttFuZZK6Iqm6vLKtanzGo92LG2iBUtWbv2TTvIN4zOQ9/Iw/",
    "SDYKaIghT2INkOUto4KYY9SimvE2t9tcU5VTk2nUyUPFspttWUh0szFWI6g9IykTKrPBIuMUiVYbbhSEUZSp1KdAbbkRTJjZqv7fw7OpNS2JKE",
    "foQmj0iN0I8acjb2IyqLyJWkprBQCTZHe1Reo7RYVX6vV5md4K6N6qNWZUVXXlehV8Ef5ylZquqmdc4WqarSV1m1bAbbYA8F9WVU871Fp/oMKt",
    "HLp420qd4bSgypjdjUE+OD+C2JKa++pKoxRy/+NXdQrA/OrqiGgCT5moyzVZVEKjLl/B/pRyKVq7ygsMqlFn3O/ZGXZ5ZG8ovMvGy2NUsjFmuy",
    "rHzp189asrTCs2i1L9cs5hUmw9ce/hWDVSUWqazGr3P4N7QWlVhsDvmBZx4Y+wbgWSTNswPgw1wDxyE+riMqD1siYSv8I+B5Lt8TNSvcYD0zzh",
    "GF2+tV5HZ5FbqsLl16dQHWMMaVROxWkIj28ZRcgN6DFKYHQUKi31mK8ezYnrXANGHL+pjQGASuMV5RUVCvsNZVRspdavFnn0rUroqC0iqj0kDL",
    "k2/rVZbaqkiFWyX545sScCkLiqvNCl3y7WFvnlkikmmV9IVkgVIrE0nMeV6ujDP4QiBLEJ/sofezeLE5zzdxGDijBc5YgTN5pB2laR8cUF0bVy",
    "ndbBc7zwF72tdE5VGlv8sh0XdJBDuDzQrwNyeq3hzXvsR6+9A3Utn8PrZETuud2WwpKS+vmOokdwM6PS5l8laDwlJbEa5wa6RXmnJNnCHHcLlY",
    "4ywNVdVZlHr6YbIqPZnpU9zP/bnQH4VenXw8vLKyfGWY1mgNSpHYlOeDPpWA/3Yv6N5cck66T1ruT3vdZvhHAgnug7gsW5dWwroE7Y3KHZ3KqY",
    "3FBekt1PFQMWzLg04eP4RLHFPM/0xJNt7MUmBeH1POFXSamjabBJOBeorN0Fq2cSjOCYmVFh39a1Kt1LGtMJ2SeyY3KFaZdUk9l2UwrsrKscnD",
    "+flGT3ZOJp+psOZkOnNt8rxAkSPoDzq+/rgQbKo5sOKfBmeTJSRKc1OaTmYpTXCL9pBgkFQnuMaoVsdb6GcWakkoS+nXpbSUfe9CxrYSS0vDs/",
    "IS1Bp1vJ1N+a3ZO7K5aHZH9mA2r8l2ZXNKUXa2KAt2aqJqJezBZFm1tD3rSLiV2WJwtkHbZ74bVbaLiDWSPtVghhicEQ0MLB0QtstCA+vGB9YB",
    "Tw9WsV1apk6jmv/j1gjjxI6SwNUpSx0FsmWpBGwM4QggtZ8mElxNKR4KmEuKyyv404yhvIJcXcWOE+ZsWlA4c/OeTQt0wVmFdcNzS7TC5kNm05",
    "I1M1ZfO5j/5eDME8ptc+rK+sMutVYq1arnzKj3t5zSPG9Dm688ry7PmJmdqbYHLC5fltdpyO29cPFrel+JpzJaDn+ehCNnwZpMxGthps4k16XG",
    "Ve4p388Nwo5MiDsf3ASTvLzMIxIXpmUbDkzaoqpAq6NJO7dKMOCqErQVxLs9fepUx86dLGAmCw4DG4y9/2odbNKnzOJg+vjk2Fquw9Ug7UJJdW",
    "bgXy0nIqXLrlhUMG9Oow9MD6cLpFkJfry/MEuZ3dDQnDO8fUFO8qgub3aJrbCk3Fk2VFbUUGCkH2165MJmXaA6d0iwj+UahdibdimTBvD81fMv",
    "HBupOqmrSJ1dnpN8pWFOccdK0AzNkx/wHv4lOPtOeRtw+hR8hNsonD7Bl3emDinhrM4VN7SKHqbNpAjmhgI21YvyBRbmJ2gTnEIhC2ETODR1DH",
    "WQnTmwY6h/rybUGqnzKMHvBvtWCHqz4ck5dRgFXRFLrdWtC8In7jylYvbpdy7LaZ9dZpaJeaNWFyhtLl62yl7SXlLaVhlQyZRSUczutWosHrs2",
    "unXPxguf2FYLJqxZY/XaqiMgetdf1fyDVr8r4JI7wAbkSBvokWfh/n8AzuquTcmbwlG1n4MvKJAItz4qN3iaFFVBh0idlxY40BwtUZm1deqIs2",
    "VPVN0unsvOjJlThtKGRiJOfdm/WkdatzIbcvqcLTZbpnYrePDCpvnrFfyzcmuu051jUzRev3jljv6ckmVXLW3bUsO2jvywdXSkfLi8aE7IpM9t",
    "KLUXlZS70f0C8Rpu7QKJGmZiN3MGhb0h4fRBPlHa0FzUtaKs8qTuYk12RQ7jWyvwbS/o3xAppWLk25jB4MlPcLPjoVJRgnHOw+cb8jlH/hMipn",
    "gtcBZBRFoRN7dDNCjibhPFRLCtkhkBrrJzBIZRN+SJvBtotf6VqLVqTserZVY4upBZIYPsq2hmWhxDL4KyHQc+M707sG7JQGh8yQBo2+I32V4s",
    "U7ay/913C2pB4vVMk1vQDtOlmzMFy4VxkvJ7c30T7zhmDMyqX95SqJEpM3hOlKGqXrixftPY6TNqT7vvpLU7VxZ+zi9aWjgnYuPokXB+1cCsbI",
    "PFINV7bGaXWaO2WnQ1Wx7euunRC5rqR25b4j5ps29mdwTmvg2+a3KD+HSwmzekRsWsJeACLx0rzPPDUU/WWPkceyAtyXD87NobLWx2z9U2M+kV",
    "xBfMAXDQSiYOlrAD533gMv9jhaapRkEeTcI6AnN62kZC+gwH1hxhzou4G0QZcolUZ8u2OIJ25R3McTMa7lBmFvt8RVmKtQaDGKLW+No3dQabct",
    "QykejTLK9BKs2Q6vwzQl1yS05WRWQizPaS2Q4z93ykIivHIm9bdMmiMFwnsQXhRoMjeTV/O9x3qoVbNksph3yJztcUSvlKb2tJ6xOtvKuVtr7z",
    "NOyaKqny6W7q7KbWbtr9ySG4Om+ixKQ1cRqTabCS/6qmOc+dX3+gHu5A0vpDla2aRVTLL3o26p6Piw3IZd34wAAYj4IdwEwCCA68JACsQUw2e6",
    "e/WdFK//7Lj727pv7Zek5UTzV/8/3w2nQLjmvAgNACWMFgUGArVFjIAkEJ6FuzJbW7kz5UqwArAS4FsU82UmYLWHCw5TNlFbB7FYFgUA1bQsIa",
    "x99u1q42G0qHLukJzTMpDSXhV+du6gxVb9w9sv7HJ0Z0nkJXKFIe8uZVLLu4K6/dQx06U/JnHS3+Sr++Y06g0m+Y0Vw3ZncZJCsWV80rNPKDhW",
    "HrTM+8zd0hk1rlM2f5uQy4y7ukpn7khGJftL/MU1NRbLHMj8wYCnqXtcw7o7dALstPftXcYQtVuRrmW/MqJk4oKOTEBq/bqS0utQQizD8+C3Ys",
    "ngf7opicinKwjyi4pfHiPNjQHhyDzYHpG3DtUVm0oNXXZJuLyh3nhz613wZDGf/H8k/X4jrB2AKJP7a5JswEzqRDl9rEP6/MLPL5izKVBl9VoH",
    "BZWdpWSOOsi1oWbW3Pzk4LPZ2Y1VqW1TR7Ync6ZrqdEK2rWXXpMNPZJ08eoTvE88CQ8pBG7P2jsNfxKGzJmsC+ksPXes94MGrTtmBvX4K1LL3R",
    "se870o7vVaoTBraGM8kBkaFb0i1Oo6G2p3fGzN6emqm281tg3YEzbo2cFs6trmyZO6MqNUr7YZRKj53MFUELs4kSPuGeFrd3rKDADP7rQ+xkzp",
    "ytEOe0ZDbppoYJXFQw9qD9bH8UTubeZdNO8V3ZpnXiHzmZ4/crsopzcks8emny5XSv0kgzMoyeooC/xKXUaJJHaVip8IDHw1xSFX0pmfPt0fn6",
    "Ezqs1AuqS6HJNiRfSRYYs7D/dAv030TYNWS43xbVqEwUzDOFnKoIVYjAYR1kB6NNOFSpg1HBAxmA49FU9LTOHbNRvz0qU4NxTGywDRIZrPAdZB",
    "e2YbQJ7mUsHXM6i4HxS+MdtUFmlReDc43b9LBj3R5va51+E6wdhmdWa21TQWVLwdxjs4jtLaQMJRCwKti4ZpfChMXm36rs+P4yp+a4efatiJTM",
    "mlJ7WWi8myQyZWahPwCHaTpvmb9gcTmMr4/Z6rrscl948dR0lNtzXe48i7z16o6KvsZiXU57W1uwf0ube4qfnK7gGxPz2zH8mWmxOLGjwxKq8Y",
    "dqg4aaE7e3T2krGIPitI8/mmdgTHcKSos4QVkdHgOjXVBazFVlYwD7ewWteTZfyxTDYS1g7IbzIeYApRn9z5T8O5w9npHfr8GmWHZj99/RYMex",
    "BdgxBPqrGXxDEXDjG+dkI8I52cjx52R2OCdrnTony5zuDX7POdnfLAH9T7t9KcuFSzt5aV9FJKrZkjhjU2xj5cwtD51xemxDZXLCVNxdV9lT7j",
    "AX9dRW9ZTb6fvrD1zcWn9W4rT1P7uoddZZiXPq13SFc+evmQNYkDtvDfTyrOS1IgK9nO4Be8rhrAg94Av+lgfcop3/b3vAf6+OaawIfnsRM32f",
    "BwxOyJLgrJk17rS2lNtyXWxfJ9g2rzuyjHnAR3S5s4tt4JE4ywZLixrzTXR806MXNmtcYVdycdoZEf0+PV9W58zMNbZfGN9UtbqrSMM84Ndmtx",
    "R3Mg8YVnluP/CwhMD35pj+HA1oQGNGlcSukbvkETmv4uFGznts7oBR3A17f6HWgMbkbjEJXlxaQYFCBVM4NWPgwtTfyz+NN8xQ+o5FHvkj4faD",
    "xS/PMNqcelNeASz1qe2A9ATx1lZWZqqcbivcCuP4Nh8cPDOT11eTP/Fiuv/Hpsia4lkBDS+VyZUmvCP2Pvcp9L6FvI+9Z6dh4anTsIYorKOiMA",
    "2/WwHLifwvuoooUyEV7gqOF07GNDUUDscORx3sAlLNu+xkrNWsZftmcJlaKzJ/OrW1AvwJCef4oQHhfGzpQEg7PgC/xx2SRd3/w287xvZ/+OyM",
    "+7Rq1eXdxYuaC81KOImQKULR3vLssqDRP7O9s32mv3jJRT1586P5hgwRz0uVGbJAVVthdrFbG6id3zm/NkCdczfOC2osVlNBfpbXJLU57Wp7jt",
    "0Zcmdm50cX1kVPnpun1Js0GpPL4sg2Sk1Wk9ruNbry3Jme/Gg/yKhl8iPuctEoqSZX4yg9pNOpZsB3EwrY6mpRFaSdtAJw0sa8zVmqdISKbdtY",
    "mosSdA7crU7tcoEzfAiIRkomig8Wsyt7wnpakFqc/6lKgJ+wo4v366au3aVdNs403bETbH/m6HGXK/ReONpo+0Fz9skGuHankZ+kyEI79nEmsk",
    "bDE+EZRrdNJ5UoJOIt+REDGH6B+ad30afRZ3sKpjhsB2vlT6FXlxxoaZHKpFIT2+3ezPZp+CdhJTw5NaMVYH6wTRoXtzSqMRS0BBViW0vqEh2s",
    "gt/YkmEzWjBmBQ9M/Y9kRy7g3Yj03svUpgue48GtRPRjORPsuoBC8+Ra5a03di3e2u4ROg9Wg94PRvxQRXr3Zco4gOW+ZtUlK7mpiGRGk2AtcJ",
    "3pGQ79hvM8fgz6nZ8+YY1rPfCHpc7fGzV53BKPN8ENRJVR4vbktHgU9hZFSn2xoxu7lZ3b6Kumneh9I1Nq3kinbh+lTlfZwZ7BggcYcM46Rnmx",
    "KPm5WBecXV42O6ATJz+HkxtFZpE/lx34PyOR/JJXZUYC/ohdzu8Uq3Vm9devsrM8sdKk5YNGt1oCPRKJZTrlxDqbjbtCqQOjWK4RziuT1/J7oH",
    "8+sgrHdS+VydTEDlsW9XBmaXfL7XC7dUNUE1XbXS02uaFF3iaaT9qE3QpQPdMO91L9BMlnZ8tR5Xdmhy57eNz8rjCw23iB0pT1x07wmKNrNkq5",
    "806RdbTnFFo56SaVSZw8pLLCHeLiTLX0ef4xiSG/IlTlyEgetJmlWquOhiQ2NV/q9ZsyeDhgndjFDdl1GRlmP9yf4sifJz/hiHgVWPK5xHUAvK",
    "0EcYO3dflehdjvaNc2kbq6N59LeVnpYeDTMmVI+4ipCPoOldtCYHTa5NSudJXlwC1AlVjlKc/NhVMylbsiN7fco6L3ptdK/jKVUSWRqgyqo/Nz",
    "K7M1muzK3LwqrwYuejHeW5Jv0LupB74TZRrVgkdx+ZheYckk2hcPQYOeLCpkpzpS4SsnYa7CkLZ76N0Z+kzThVKdNdue5dNS8RZtdqkfvlaoSe",
    "TMqq7IekyuzoC9GLisbbw1O88slZrzgA+3TX5GH+Z3C7abY5SAt514SO70gomqaSZ1h+rglSXsavY3rawpCyPNgofVrLvlHqUSUf3NMG/Oq/Rp",
    "NL7KvFC1T6v1VU8051WxiKq8vBkMZ7C+b4X23E1zCFx3jMv4udAE1t9pvuvds3p6orN6u6NXDkTr+pZE61ipGfQKrpIbYN9RixOpYh8wT0Qi4C",
    "VDabapwo7AUt9D4SrN1uSgzWy20duUOqWYflkdjlRVhuFyN6vp5OROLlN8JXwTLftRYqdHQJFp6VfwRTee2zhmcikuIHURGpl4Cb7OBVVL4OsZ",
    "eovZiIIbDPNsMFJf2OIsPScs6JKYC3IycxwavryjzO4on1/GKa25bl/Yyov7nkgOvfZ6cvhJrUWbIZIqpKteePn1dWtff/nF1fCNLV6qNkN7hq",
    "A9emiPh/jg+43chrjeJN4PzdKA4390zGSXY4PYt8uEFjHRYMfhgUBpRbm+rJQLBtAJsJj1nN5eNr+c1zhyMnMLzJLuBSf0inlbgd8Fd9r5Vadw",
    "9nWvv/zCKmiIKAOadJDufP01uvMJlVkNjckQP5/sBnnZzC/nXhNvSs8bEyeBofJwkr25YkdgjnYOzJtD7Mwy3Rhh22pq4qSlKMgLrTKbuCdkpm",
    "y7w2uE/WQH/O2FfIc8eYrM6LU7sk0Z8CctWOSsIv7yqdPXR9OLUXLW8XEmE+wowh/xkOwWzyRr4S/znE9OH1t3nhVurT27J6y0FlTu53Qwmmdw",
    "mgetvdZe0pTg1FHr8MZJV46r6KxJnVR5XnidT6xzwb8lcKmL7j3l/M6Fkx1t+yglS0hkAr7xk7phBLt17Go3u4sKXT0oXDrSTrwEpha7OClMFm",
    "GRhl046D+zfYSzO0sFqjQpL2HLM8QL53vHnarg7rRP2N6TlBSLzGaxcIwgSm3nVUAHjQVNw+d2FXXUBMFIb2n2R5rLvGaZxlt9woa27Orykkyd",
    "KLcUjBoJPUHtL/dWh5wGWf6an1217MfblreWONWFp/3imvazl9YopPDNIU6coaxbvaPnkeTnu+ZbCttPuvSB3259iIrvnT8x6JyV663IyzJk5J",
    "cacgtKXHAXhLZce8npfSUGf4Uvp8KnteSURZt8kY2b1/WXq52F3na9nt33T85qbQzM6h1Ymt9xxal1wcYla7Zu21Zz6v2n1+mNeqkx2252mjQK",
    "s0m74K4Pr+76yd23XDbSE+667oXXKio9FY3NjfaaJlVWxMPPhhkA30jlY2ILfKM0ddM1qpLlUlkOzQhS+GMpcNwIh8cauHpSCH/QJRe+cTHmtC",
    "rggP33D0KkzgDXnLZGZd6uXI2WKsTgh4eO3XUFM7m4bgJUXOgQ7KuDrgA7mQxQ2Jp1RK25OTQX3jPtVewN/0h9IABLB7CegYH0GXxqCS8BM0uC",
    "m7cV/tTGBnwbDlbzmAS+iDJRnqEGKwyePvmNJUsn4TLUSmoWa6xBVyBizXhBBmeNyzOD7LuXwvc4FXzrBoVYlxewuszqjD0iMU/BKpYdfUH4Eg",
    "+IO4VvcVFA+C8qQMeTWexndmj20Cmrl61fXVC/5hT2n1L8P1EG3EYKZW5kc3RyZWFtCmVuZG9iagoxMSAwIG9iago8PCAvVHlwZSAvRm9udCAv",
    "U3VidHlwZSAvVHJ1ZVR5cGUgL0Jhc2VGb250IC9BQUFBQUUrQ2FsaWJyaSAvRm9udERlc2NyaXB0b3IKNDUgMCBSIC9Ub1VuaWNvZGUgNDYgMC",
    "BSIC9GaXJzdENoYXIgMzMgL0xhc3RDaGFyIDkzIC9XaWR0aHMgWyA1NDMgNTI1IDQ5OAoyMjYgNTY3IDM0OSA1MjUgNDc5IDIyOSA1MjUgNTA3",
    "IDI1MCA1MDcgNTA3IDUwNyA1MDcgNjMxIDQ1MiA0NTkgNzE1IDMzNSAzOTUKMjI5IDQ3MSAyNTIgNjQ2IDUyNyA0NTUgMzA1IDM5MSA2MTUgMj",
    "Y4IDQ5OCAyNTIgNTI1IDUyNSA0NTMgNzk5IDUyNSA0MjMgMzA2CjIyMSA0NTkgNTI1IDY2MiA4NTUgNDg4IDQ4NyA1NzkgNTIwIDQ4NyA2NDIg",
    "NTMzIDMwMyAzMDMgNjIzIDUxOSA1MTcgNDIwIDU0NAo4OTAgXSA+PgplbmRvYmoKNDYgMCBvYmoKPDwgL0xlbmd0aCA1NzkgL0ZpbHRlciAvRm",
    "xhdGVEZWNvZGUgPj4Kc3RyZWFtCngBXZTJittAFEX3+opadhaNy66S7QYhCB0avMhAnHyAhpIRxJKQ5YX/Puc+d3dCL67g6g16pwatng9fDkO/",
    "uNWPeWyOaXFdP7RzuozXuUmuTqd+yNYb1/bN8ursXXOupmxF8fF2WdL5MHSjK4rMudVPSi7LfHMPn9uxTp/07vvcprkfTu7h9/PR3hyv0/Qnnd",
    "OwOJ+VpWtTR7uv1fStOie3stLHQ0u8X26PVP3L+HWbkmMiKtb3kZqxTZepatJcDaeUFd6XxctLmaWh/RDK/b2i7l5TN+uykLzPN2VWbDZY5P0u",
    "lw1Y5P3WbMQi73kSzbGI2q3sFouotVY7LKLWkvdYhF0r+QmLsE+yFRZhk2yNRd4HizZYxHcbRVtssqi16rCIZE+Uhwmr7wbgJO/jThY4iSE1cw",
    "BOAiHIAicRtWTgggHurBVw4Q5YKRk4iZk1VQBOwlotcAyPZVSiwEmMYRa4YIDbTlHgJGprWQAlrA0JazDenQ0JazDeqKkivBK8mirCKkGkzhFW",
    "ie9qJSOsEoBaOhqY+NBeFlaJqCXDGo132yoKa7wDan/pZ3rrDFw0QDadKHASUSFE4CQ6a48icBJRGxI4lkXWPgQc72V16nLgJIjEmwMnERUCx9",
    "aE1dKxjSaShUCFCUsr7sPbwd9/uAeEC4k2WmMOdJHb3nJmsWBLRM2CTntNZBbs3NAZk2SwJZJ1LnKwJayWLQdbopZ1+m8iXVb9VN5/As11nrn/",
    "9uexX4OufD+k95/TNE5qYPoL1rMzEwplbmRzdHJlYW0KZW5kb2JqCjQ1IDAgb2JqCjw8IC9UeXBlIC9Gb250RGVzY3JpcHRvciAvRm9udE5hbW",
    "UgL0FBQUFBRStDYWxpYnJpIC9GbGFncyA0IC9Gb250QkJveCBbLTUwMyAtMzA3IDEyNDAgOTY0XQovSXRhbGljQW5nbGUgMCAvQXNjZW50IDk1",
    "MiAvRGVzY2VudCAtMjY5IC9DYXBIZWlnaHQgODQ2IC9TdGVtViAwIC9YSGVpZ2h0CjYzNSAvTWF4V2lkdGggMTMyOCAvRm9udEZpbGUyIDQ3ID",
    "AgUiA+PgplbmRvYmoKNDcgMCBvYmoKPDwgL0xlbmd0aDEgMzAxMDAgL0xlbmd0aCAxNzAxOSAvRmlsdGVyIC9GbGF0ZURlY29kZSA+PgpzdHJl",
    "YW0KeAHVvHl8VNX9Pn7OvbPv+5pkZjLJTJLJnpCFQDJAEhLClkAgAQIJOyj7voq4VZS6oRarVbu4YXUIIEHaSlustS1qrdVuWv10cam0dlWBJL",
    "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",
    "NSaHHnRH1jFuxsqt9129MbX9c7MKpKymmqn+E0VQHq68XkWOZ6FtF4Ic2J05wYzc2gsSCNKhU310dzccbOQ2NuGnPRmA3LFzRHTXNUNBGkSi12",
    "8Fpc5PFBeFjlVvZzYEnGJ2FaT0YxTg8PX0pm4gobKxYbGwZsbEJmY52LjQ0NNvYNwjhR8TqMbfBXWLGwbfGkAckqVWlJPIh1IWPSoEpEbDZDpM",
    "PATz2hNCrOl5ezvoE5pul5aQJfdWDbkuyohSgZ0TuMdBJXbAaL+iy+6OtGHfbgSFtE/pnLcaf4VsPgByabGSOMQUtfVTuzCrMiZVm2O+3uoYel",
    "ofn0Ubo+Ehv6SKyRUJvGluVzZvm9ZtmBbhlftTbrL/0gKr0/OJaVRAd650dQk0vJRPLtpBPH2grUNF/x+gvwDUQDbWQ1OsxM3EjLdDBYmVKjM3",
    "eW0dqy1rJVZXICG03s2LGeWCxh/LE11qeiO1B607ePw86kjnUduBX8ET8GuaWOVtU11y2vk3MwtxiQEklLSS5Wl/4WDmur/lEwC1+L0x3V8pP8",
    "OEGAUb/nHdiM7fwmlMNSCGBI5IZV6jxbd2ILAFcsjVSPOj8ljr+P9MFV8iOu0vZdj69PtE8oxGFBjVFnzBvfUdF3S1ehNOZQ79V3dcfLV399Y/",
    "ueBcm4/ensib0NExbUZfhr5k1su1V6dvaTD96yss5oczhCAU/AorY6rG17H1kQKq1bfuusOV/e2pw/bc2Bh5v3PX11acmMpWPqFjfmsmELPxTf",
    "fqWK0hD8hYcJ7KcpManv6lWLN676/wB3KXcQCmVuZHN0cmVhbQplbmRvYmoKMTMgMCBvYmoKPDwgL1R5cGUgL0ZvbnQgL1N1YnR5cGUgL1RydW",
    "VUeXBlIC9CYXNlRm9udCAvQUFBQUFHK0NhbGlicmktSXRhbGljIC9Gb250RGVzY3JpcHRvcgo0OCAwIFIgL1RvVW5pY29kZSA0OSAwIFIgL0Zp",
    "cnN0Q2hhciAzMyAvTGFzdENoYXIgNDMgL1dpZHRocyBbIDMwMyA2MTUgNTc5CjY0NSAyMjYgNTQzIDUyMCA2NTQgNDIwIDQ4NyAzMDMgXSA+Pg",
    "plbmRvYmoKNDkgMCBvYmoKPDwgL0xlbmd0aCAyOTEgL0ZpbHRlciAvRmxhdGVEZWNvZGUgPj4Kc3RyZWFtCngBXZHLasMwEEX3+opZpotg2U3a",
    "BIwhpAS86IO6/QBbGgdBLQtZWfjve8dNU+jiLI40dxiNsmP9VHuXKHuLo2k4Ue+8jTyNl2iYOj47r/KCrDPpasuZGdqgMoSbeUo81L4fqSwVUf",
    "aOyJTiTKuDHTu+k7PXaDk6f6bV57FZTppLCF88sE+kVVWR5R7tntvw0g5M2RJd1xb3Ls1rpP4qPubAhImQyH9GMqPlKbSGY+vPrEqtq/J0qhR7",
    "++8qvya6/lpa5FUpaF3sKlUWBRRovdmI3kMBNBfdQAGURbdQgOxW9AEKtN4Woo9QgOJOdAcF0F50DwVQI9pCAbJ70Q4K0BmKZ/zOKy+Szd82ZS",
    "4xYknL9yz7k704z7cfDGOQBgvfrMuQVQplbmRzdHJlYW0KZW5kb2JqCjQ4IDAgb2JqCjw8IC9UeXBlIC9Gb250RGVzY3JpcHRvciAvRm9udE5h",
    "bWUgL0FBQUFBRytDYWxpYnJpLUl0YWxpYyAvRmxhZ3MgNjggL0ZvbnRCQm94ClstNzI1IC0yNzYgMTI1OSAxMDE0XSAvSXRhbGljQW5nbGUgMC",
    "AvQXNjZW50IDk1MiAvRGVzY2VudCAtMjY5IC9DYXBIZWlnaHQKODQ2IC9TdGVtViAwIC9YSGVpZ2h0IDYzNSAvTWF4V2lkdGggMTMyOCAvRm9u",
    "dEZpbGUyIDUwIDAgUiA+PgplbmRvYmoKNTAgMCBvYmoKPDwgL0xlbmd0aDEgMTE0ODggL0xlbmd0aCA2NDE3IC9GaWx0ZXIgL0ZsYXRlRGVjb2",
    "RlID4+CnN0cmVhbQp4AdWaCVgUV7aA763qjd73BhroaopGEBAURVACLdC4oCJLm25XEFBMJCqLW0SJWTQYk8yYmMVozL6QTIrSJJhNk5hkspht",
    "MkkmqzOTSWYmIclkmZlnArxz6wCKb5Lve+993/velH3qv+fcc2+de+6tW9WN7a0dTcRAughPchpa6tcR5RCOACY0bGgXULcvIUTtXLluVQvqHv",
    "CLcaxas3kl6n6A4ZHmpvpG1MmPwLxmMKBOJwNTmlvaN6EuXAbMWbO2Ybhe+AT0+Jb6TcPXJx+ALlxU39KE/pl9wLR1rU3D9TRCiI3Dup85U6gz",
    "kvOJWvHhiJVkkzqIvJ/OVyysXn2wrzdxw1+XWwq/J3E6xfz451tfYYUXdt67+/TkgZf1Tl0C4UgMCB7QTntw4D1C9IdOTz5tgHpCbx6uQxh7Y/",
    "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",
    "aIx60zwotJH1cbNE1KK0hMyod/6Wnqgj5Kg+b0TGNakjvGo9MmJor5fVT1aDCzSgzbhjcv2KHhCQYPr4J+duPmTlKeWDTW+taAreAt0GEp9v73",
    "u8JUcVpYF7A2Rnc3fgKspLNXz9jtnVOljqvcWDmlxD6FV+vd4xLiBZuWy9UlTq6a1raW07uT4zx+u5b7WpeTSOOW7F6W/Vhsbk3B4ciN0c7KAD",
    "8U2tpcFefY0jj4B4ffFGOClaG3mGjOlIXF4sC7bLdg7xmqh8b5UkJNS5KnjXcPzs2pbGR7xzHI72rY7caTtWOzG9R74Z2OGg0Gk/A45wEHDzch",
    "aA2aAtVG4uUNVGOv1mAuYfdXngSQ0myW1Fy4ue0F7DFg/ilnlqbRdPDwMFfeqcbeTm63RsstWM4pO70A23vdBxreGhC9yc4Y1Sp7golLmZP+vc",
    "YSm5KUkmowmug/BpNHdkb6Efcee7/iIQ+DB4raigo3FNLVenMMDy8Ddhh3x+A9nKTeTQIk6yhx0itkvTrhcXoS3kI99PQRtd9yedpj3HauC96X",
    "Moqz4Q6Bt8iP4DlONXqOrXnPyPtIKtwS8fiq6HY7uftablyeqTW5zDw1J8XZ4mwxXCArve5gh8rkEjyeBIt6xV2Djw++NPjhjikdGztyjTaDmt",
    "Po1G2U33cJfNMbT4vv1eq1vEZvJXTofYjS/V+ifFWJ8geI8nLLmSizYT8diZLPi1deZselFsHdyaK1u5x6TotvTpN9o0HC9hRnj7PpuMCE9PoD",
    "HWoM0jz4+p00RPNpMguyfbLBZlTz8A7bOjhwwyWDnw++Pfj0fRolSPjDCjsoYTllh4a4CJnBjpkZpfVrVq9oXZ01ux0KDeQ/AX/gDOwKZW5kc3",
    "RyZWFtCmVuZG9iagozOSAwIG9iago8PCAvVHlwZSAvRm9udCAvU3VidHlwZSAvVHJ1ZVR5cGUgL0Jhc2VGb250IC9BQUFBQUgrSGVsdmV0aWNh",
    "IC9Gb250RGVzY3JpcHRvcgo1MSAwIFIgL0VuY29kaW5nIC9NYWNSb21hbkVuY29kaW5nIC9GaXJzdENoYXIgMzIgL0xhc3RDaGFyIDExNyAvV2",
    "lkdGhzIFsgMjc4CjAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCA2NjcgMCAw",
    "IDAKMCA2MTEgMCAwIDAgMCA2NjcgMCAwIDAgMCAwIDAgMCAwIDYxMSAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCA1NTYgMCA1MDAgNTU2CjU1Ni",
    "AwIDAgMCAyMjIgMCAwIDIyMiA4MzMgNTU2IDU1NiAwIDAgMzMzIDAgMjc4IDU1NiBdID4+CmVuZG9iago1MSAwIG9iago8PCAvVHlwZSAvRm9u",
    "dERlc2NyaXB0b3IgL0ZvbnROYW1lIC9BQUFBQUgrSGVsdmV0aWNhIC9GbGFncyAzMiAvRm9udEJCb3ggWy05NTEgLTQ4MSAxNDQ1IDExMjJdCi",
    "9JdGFsaWNBbmdsZSAwIC9Bc2NlbnQgNzcwIC9EZXNjZW50IC0yMzAgL0NhcEhlaWdodCA3MTcgL1N0ZW1WIDAgL1hIZWlnaHQKNTIzIC9BdmdX",
    "aWR0aCA0NDEgL01heFdpZHRoIDE1MDAgL0ZvbnRGaWxlMiA1MiAwIFIgPj4KZW5kb2JqCjUyIDAgb2JqCjw8IC9MZW5ndGgxIDI0NzYgL0xlbm",
    "d0aCAxNjgyIC9GaWx0ZXIgL0ZsYXRlRGVjb2RlID4+CnN0cmVhbQp4AZVWfVBUVRQ/5+57b0EQeAvLGiK6LiyBqMh+YYAiFqyKiGB+MBYRIaiQ",
    "RFjmmGOJM+AkieZH40cpZQTWVpKaSn9YVhaT1iSVYx+mlmMxNk1lwb63nft2U9r+8u6ce+7vnXvPOffc331vGxtWVsEwWAc6GFNWUb8EtBaSC4",
    "C1lXUV9X6ML5J+v7r2iYCdPQMg5tdUVTzkt4OXtLOGHvgx2kkn1tQ1rgrghaTdtSsqA3bG11nrKlYF/MMFwmMerqir8s8PiSedWL/i0UY/1n9B",
    "2u0f30aPNNcAObQ33hhE0a8aQH81bLP2hNupZUtnl5VHZv8BcoiGy2c/q+kr18Qrf1V5k8PaQv6mB6EQmM+1lKKmAIQj2fvD2m5atHXUGUQD5L",
    "HJVKX5kCBcAg/p3aTNwqNQIgBkkc4kceOH0ETSInVCE2EuWawTWmiticbryBcGvIeDBIcJj4H5/4tHj2+zsZvz/dXhkBILamIQvgUlGuohhKri",
    "b8M0FQbhMBwitHEk9VEga+MYiAEbzIAlsBr6UEQnrsZNuAvPMcYy2Fy2irXTPAZ5lMRZsYdOTA9gk81yMkme0HrU+4PYMzD9qDB78BCQNYEqm0",
    "PzGHE3jEoUhtE2tOjMOgvqWr/r33CRGc9vU46/0Ms2szLWojyuqxyYjkdVN61B8FCUThpR7tFmo1nmYvHoBr297DNl4odiT7ea51E4RxF2U6Qi",
    "mktRom0ymkPRjHrZsvsk68VoZQ9rVBVF/fmk2KPYWa/yhncru3hR1VaaKcppWkk7QR5ANjuE06r8sSqLPZ6B38QISoPvpcR3QSgQZkAkZEE20T",
    "7WluFy5mAERqKkl4zodDkddqtlrF7SW6agLcMUa5RjaJLTZYxAy9hkazJXVofd6YrGiIai8kXbzTUZdQ9OKsXuKcbw9as3ZZmHdYg32nseW2lK",
    "Ck+QU9Os96XGhro+XbOt59iOjWfK0mYcaDPGSxHD4ydWY21I2ojxi0sLU0s/2OV271R2xI/V6TaES3mWXPeyt5u3vRSNlylvBlm+i7qzQhHEwU",
    "jCsSbLBEqDEvbnZuNJMUcU2PSs75LJE9Ww9uDM9OYt9evv8CT8evzzATR8ES8UvfFl5fqOuhf3XWh5/NwptP2IcXgXkY5Bpu+8rl88SXUfRdeJ",
    "b1crgmQEU6xJtskWBw8ADrvB9ueWfU/uO7C6+VXcWJqe89r+qQdXHFIHrn+L5Ve/PP3Je2c/Zi57wiw2amDKtsqFOH7gGi7gdXf7zgtxVPd4SI",
    "QkbQexVFpzApXY5XRR/lRwiULItAe0JtMJSHpk3X2ZTkOU97q4ecemeekxb+rnTCp5YlrJR+o1HPEDjg67c+ZrazpEtAgFy++dWztzf/up+5wF",
    "WW0TiuOj0IISMsxTrSvznz60EflLj3baRPzIIp5onCeOWWSb0dJ0hJqQOtgn9vTSLIQW6jjj6bbyOS3d3fxCcA/IPUhJQgFYuc1IfOEkMf3LFY",
    "vM2SMZybFd2wWNmt7KtS96ZF1RWmL2/qqvilKPL5+97PkjcSn1S17pFibunJOYMzUxf37p7nmtiotdXV7cekBpY8frMmbtPaN89G/Wun6q3h10",
    "/jzqkGg8CNUuAikQNnUVdtZcLk47Mip9bW7KzMzxI7vxFQpxf8kLC/Yrc1n7g9kPDY/NczyyVDlD7mh/Wb6vBTPxKhxGkHdINDgCaROxDHQazE",
    "zHrvHq+w3phcde3r69vQ8TvOqNb1QvGn6SGjHywPb7n/O+1XVZd179Rf1dVdTXcZyXblSu6K8k20LVojdTIO9Yk5Fzl5eopcv40nJxxKiokVHN",
    "W6gU7zh3Md27OuZpUHZqtTb5rrNQsYxy4+dAJyXHmG5dRquDiGnrONzVZTVOGp4QM3p68tqytjaxTD23VbknMzoMWWtoyFPV7NRWrYrrfJd039",
    "K2Tdwf+l3Rdef8dmnsSyaPSZgZl77+xN1J3Z3MYq/eeqV0PHqEicrkEvsDHWV7WMTgZ3tzUuc9X9LCvqLD4JzSmq8KAt9TP77ZG2ikI9anwARw",
    "wd2QDwX0dS2EOVAMc6EE7oUFwL/YnFsGEt4kepfDNN7c49xVtY9VNS6trNBmaGbqikkWk9SSrCGh/wj87QkHSU6QcB5fIPmFxEuuw0niSdJIsk",
    "kKSRb7Ao3mwM0x0jfvv3haEM4PwrOC8LwgzDMf6r8yCPN3/1C7Vsch+SwNstcG4bog/HAQXhGEG4Kw9r9nSLyV3P4PXy9lzAplbmRzdHJlYW0K",
    "ZW5kb2JqCjUzIDAgb2JqCjw8IC9UaXRsZSAoV29ya2Jvb2szLnhsc3gpIC9Qcm9kdWNlciAoaU9TIFZlcnNpb24gMjcuMi4xIFwoQnVpbGQgMj",
    "RCMTU2XCkgUXVhcnR6IFBERkNvbnRleHQpCi9DcmVhdG9yIChFeGNlbCkgL0NyZWF0aW9uRGF0ZSAoRDoyMDI2MTIxMzIyNTEyN1owMCcwMCcp",
    "IC9Nb2REYXRlIChEOjIwMjYxMjEzMjI1MTI3WjAwJzAwJykKPj4KZW5kb2JqCnhyZWYKMCA1NAowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMD",
    "M5MzUgMDAwMDAgbiAKMDAwMDAwNzUwMyAwMDAwMCBuIAowMDAwMDA0MjYyIDAwMDAwIG4gCjAwMDAwMDQzODAgMDAwMDAgbiAKMDAwMDAwNDEw",
    "MCAwMDAwMCBuIAowMDAwMDAwMDIyIDAwMDAwIG4gCjAwMDAwMDc0NjcgMDAwMDAgbiAKMDAwMDAwMDAwMCAwMDAwMCBuIAowMDAwMDM0NjQ0ID",
    "AwMDAwIG4gCjAwMDAwMDAwMDAgMDAwMDAgbiAKMDAwMDA1MDMwMCAwMDAwMCBuIAowMDAwMDAwMDAwIDAwMDAwIG4gCjAwMDAwNjg2ODUgMDAw",
    "MDAgbiAKMDAwMDAwNDIyMSAwMDAwMCBuIAowMDAwMDIxNjAyIDAwMDAwIG4gCjAwMDAwMTA2MzMgMDAwMDAgbiAKMDAwMDAwNzYzNiAwMDAwMC",
    "BuIAowMDAwMDA0NzU0IDAwMDAwIG4gCjAwMDAwMDc1ODYgMDAwMDAgbiAKMDAwMDAxMDYwNiAwMDAwMCBuIAowMDAwMDEwNTc0IDAwMDAwIG4g",
    "CjAwMDAwMDc4ODUgMDAwMDAgbiAKMDAwMDAxMDM1OCAwMDAwMCBuIAowMDAwMDMwODY2IDAwMDAwIG4gCjAwMDAwMzA3MDcgMDAwMDAgbiAKMD",
    "AwMDAyMTU3NSAwMDAwMCBuIAowMDAwMDIxNTQzIDAwMDAwIG4gCjAwMDAwMTA5MTQgMDAwMDAgbiAKMDAwMDAyMTI5NSAwMDAwMCBuIAowMDAw",
    "MDMxMjg2IDAwMDAwIG4gCjAwMDAwMzA5MDYgMDAwMDAgbiAKMDAwMDAzMDY4MCAwMDAwMCBuIAowMDAwMDMwNjQ4IDAwMDAwIG4gCjAwMDAwMj",
    "E4NjkgMDAwMDAgbiAKMDAwMDAzMDQxNCAwMDAwMCBuIAowMDAwMDMxNzQ5IDAwMDAwIG4gCjAwMDAwMzE0MTUgMDAwMDAgbiAKMDAwMDAzNDYw",
    "NyAwMDAwMCBuIAowMDAwMDc1OTk1IDAwMDAwIG4gCjAwMDAwMzE4NDkgMDAwMDAgbiAKMDAwMDAzMTg5NCAwMDAwMCBuIAowMDAwMDM1NjYyID",
    "AwMDAwIG4gCjAwMDAwMzUwMzEgMDAwMDAgbiAKMDAwMDAzNTg4OCAwMDAwMCBuIAowMDAwMDUxMzU1IDAwMDAwIG4gCjAwMDAwNTA3MDMgMDAw",
    "MDAgbiAKMDAwMDA1MTU3NiAwMDAwMCBuIAowMDAwMDY5MjU5IDAwMDAwIG4gCjAwMDAwNjg4OTUgMDAwMDAgbiAKMDAwMDA2OTQ4OSAwMDAwMC",
    "BuIAowMDAwMDc2MzczIDAwMDAwIG4gCjAwMDAwNzY2MTIgMDAwMDAgbiAKMDAwMDA3ODM4MiAwMDAwMCBuIAp0cmFpbGVyCjw8IC9TaXplIDU0",
    "IC9Sb290IDE5IDAgUiAvSW5mbyA1MyAwIFIgL0lEIFsgPGFkNzQ3MDg3YjhjYmVlOTQ4OTJmYmY0YzVjNTE3ZmVjPgo8YWQ3NDcwODdiOGNiZW",
    "U5NDg5MmZiZjRjNWM1MTdmZWM+IF0gPj4Kc3RhcnR4cmVmCjc4NTg2CiUlRU9GCg==",
  ].join(""),
};
