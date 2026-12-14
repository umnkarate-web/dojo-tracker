import { plaid, adb, requireFinance, privDoc, logFinance, plaidFail } from "../_lib.mjs";
export default async function handler(req, res) {
  const user = await requireFinance(req, res); if (!user) return;
  try {
    const p = await privDoc().get();
    if (p.exists) { try { await plaid.itemRemove({ access_token: p.data().access_token }); } catch (e) { /* already removed at Plaid */ } await privDoc().delete(); }
    await adb.doc("financeMeta/bank").set({ connected: false, accounts: [], needsRelogin: false }, { merge: true });
    await logFinance(user, "Disconnected bank");
    res.json({ ok: true });
  } catch (e) { plaidFail(res, e); }
}
