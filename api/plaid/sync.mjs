import { plaid, adb, FieldValue, requireFinance, privDoc, logFinance, plaidFail } from "../_lib.mjs";
const MIN_GAP_MS = 60 * 1000;   // one refresh per minute at most (each refresh costs a Plaid request)
export default async function handler(req, res) {
  const user = await requireFinance(req, res); if (!user) return;
  try {
    const p = await privDoc().get();
    if (!p.exists) return res.status(409).json({ error: "No bank connected", code: "NOT_CONNECTED" });
    const meta = await adb.doc("financeMeta/bank").get();
    const last = meta.exists && meta.data().lastSyncAt?.toMillis ? meta.data().lastSyncAt.toMillis() : 0;
    if (Date.now() - last < MIN_GAP_MS) return res.status(429).json({ error: "Refreshed a moment ago. Try again in a minute.", code: "TOO_SOON" });
    const { access_token } = p.data();
    let cursor = p.data().cursor || null, added = 0, modified = 0, removed = 0, more = true, retried = false;
    while (more) {
      let r;
      try { r = await plaid.transactionsSync({ access_token, cursor: cursor || undefined, count: 250 }); }
      catch (e) {
        if (e?.response?.data?.error_code === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" && !retried) { retried = true; continue; }
        throw e;
      }
      const d = r.data, batch = adb.batch();
      const put = t => batch.set(adb.doc(`financeTransactions/${t.transaction_id}`), {
        accountId: t.account_id, date: t.date, name: String(t.merchant_name || t.name || "").slice(0, 120),
        amount: Math.round(-t.amount * 100) / 100,   // Plaid: positive = money out. Ours: positive = money in.
        pending: !!t.pending, category: String(t.personal_finance_category?.primary || "").slice(0, 40), syncedAt: FieldValue.serverTimestamp(),
      }, { merge: true });   // merge keeps the Treasurer's tag and note
      d.added.forEach(put); d.modified.forEach(put);
      d.removed.forEach(t => batch.delete(adb.doc(`financeTransactions/${t.transaction_id}`)));
      await batch.commit();
      added += d.added.length; modified += d.modified.length; removed += d.removed.length;
      cursor = d.next_cursor; more = d.has_more;
      await privDoc().update({ cursor });
    }
    const bal = await plaid.accountsBalanceGet({ access_token });
    const accounts = bal.data.accounts.map(a => ({ id: a.account_id, name: String(a.name || "").slice(0, 60), mask: String(a.mask || ""), subtype: String(a.subtype || ""),
      current: a.balances.current ?? null, available: a.balances.available ?? null }));
    await adb.doc("financeMeta/bank").set({ connected: true, accounts, lastSyncAt: FieldValue.serverTimestamp(), lastSyncBy: user.uid, lastSyncByName: user.name, needsRelogin: false }, { merge: true });
    await logFinance(user, `Refreshed from bank (${added} new, ${modified} changed, ${removed} removed)`);
    res.json({ ok: true, added, modified, removed });
  } catch (e) {
    if (e?.response?.data?.error_code === "ITEM_LOGIN_REQUIRED") await adb.doc("financeMeta/bank").set({ needsRelogin: true }, { merge: true });
    plaidFail(res, e);
  }
}
