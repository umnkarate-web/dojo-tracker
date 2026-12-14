import { plaid, adb, FieldValue, requireFinance, privDoc, logFinance, plaidFail } from "../_lib.mjs";
export default async function handler(req, res) {
  const user = await requireFinance(req, res); if (!user) return;
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    if (typeof body.public_token !== "string" || body.public_token.length > 200) return res.status(400).json({ error: "Bad request" });
    const old = await privDoc().get();
    const r = await plaid.itemPublicTokenExchange({ public_token: body.public_token });
    if (old.exists && old.data().access_token && old.data().access_token !== r.data.access_token) {
      try { await plaid.itemRemove({ access_token: old.data().access_token }); } catch (e) { /* old Item already gone */ }
    }
    await privDoc().set({ access_token: r.data.access_token, item_id: r.data.item_id, cursor: null, connectedBy: user.uid, connectedAt: FieldValue.serverTimestamp() });
    const inst = String(body.institution || "").replace(/[<>]/g, "").slice(0, 80);
    await adb.doc("financeMeta/bank").set({ connected: true, institution: inst, accounts: [], lastSyncAt: null, needsRelogin: false, connectedAt: FieldValue.serverTimestamp(), connectedByName: user.name }, { merge: true });
    await logFinance(user, `Connected bank${inst ? ": " + inst : ""}`);
    res.json({ ok: true });
  } catch (e) { plaidFail(res, e); }
}
