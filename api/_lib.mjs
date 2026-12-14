// Shared server helpers for the Finance tab. Secrets come ONLY from Vercel environment variables.
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { Configuration, PlaidApi, PlaidEnvironments } from "plaid";

if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
export const adb = getFirestore();
export { FieldValue };

export const plaid = new PlaidApi(new Configuration({
  basePath: PlaidEnvironments[process.env.PLAID_ENV || "sandbox"],
  baseOptions: { headers: { "PLAID-CLIENT-ID": process.env.PLAID_CLIENT_ID, "PLAID-SECRET": process.env.PLAID_SECRET } },
}));

// Every endpoint: POST only, valid Firebase sign-in, and the caller must hold the Finance role
// (a financeAccess/{uid} document that only an instructor can create).
export async function requireFinance(req, res) {
  if (req.method !== "POST") { res.status(405).json({ error: "POST only" }); return null; }
  try {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
    if (!m) throw new Error("no token");
    const dec = await getAuth().verifyIdToken(m[1]);
    const acc = await adb.doc(`financeAccess/${dec.uid}`).get();
    if (!acc.exists) { res.status(403).json({ error: "Finance access required" }); return null; }
    return { uid: dec.uid, name: String(acc.data().name || dec.email || "").slice(0, 80) };
  } catch (e) { res.status(401).json({ error: "Sign in again" }); return null; }
}

export async function logFinance(user, text) {
  await adb.collection("financeLog").add({ actorId: user.uid, actorName: user.name, text: String(text).slice(0, 200), at: FieldValue.serverTimestamp() });
}
// Plaid errors: never forward raw responses (they can echo identifiers); keep the code and a short message.
export function plaidFail(res, e) {
  const d = e?.response?.data;
  const code = d?.error_code || "SERVER_ERROR";
  res.status(code === "ITEM_LOGIN_REQUIRED" ? 409 : 500).json({ error: String(d?.error_message || "Bank request failed").slice(0, 200), code });
}
export const privDoc = () => adb.doc("plaidPrivate/club");
