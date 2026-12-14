import { plaid, requireFinance, privDoc, plaidFail } from "../_lib.mjs";
export default async function handler(req, res) {
  const user = await requireFinance(req, res); if (!user) return;
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const cfg = { user: { client_user_id: user.uid }, client_name: "Dojo Tracker club finance", products: ["transactions"], country_codes: ["US"], language: "en" };
    if (process.env.PLAID_REDIRECT_URI) cfg.redirect_uri = process.env.PLAID_REDIRECT_URI;   // needed for U.S. Bank (OAuth)
    if (body.reconnect) { const p = await privDoc().get(); if (p.exists) { delete cfg.products; cfg.access_token = p.data().access_token; } }   // update mode: re-login without a new Item
    const r = await plaid.linkTokenCreate(cfg);
    res.json({ link_token: r.data.link_token });
  } catch (e) { plaidFail(res, e); }
}
