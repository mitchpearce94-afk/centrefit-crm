// 21 Dec 2026 — the shared Workspace 360 Xero contact (aa1bc05c) was renamed
// "Snap Fitness Warralily" by the Owner-tab sync on 5 Nov (and its email
// overwritten twice). Restore it, re-point Diggers Rest PP2 INV-7911 to it,
// align the Diggers Rest site. Idempotent. `--dry` to look only.
import { db, xeroHeaders, X } from "./_xero-crm.mjs";
const DRY = process.argv.includes("--dry");
const WS = "aa1bc05c-d31b-4712-b6a8-8d3e560aa561";
const INV_ID = "a5c780c9-6f3d-4ebe-8b3c-e4d5d4ca959f", XINV = "4bd6433d-a6b2-43e5-8feb-bb4cd1646978";
const SITE = "e32de175-9bdf-41c1-a5ea-0192551fc066", SITE_NAME = "Snap Fitness Diggers Rest";
const NAME = "Workspace 360", EMAIL = "finance@workspace360.com.au";
const H = await xeroHeaders();
const call = async (m, p, body) => { const r = await fetch(X + p, { method: m, headers: H, body: body ? JSON.stringify(body) : undefined }); const j = await r.json(); if (!r.ok) throw new Error(`${m} ${p}: ${JSON.stringify(j).slice(0, 400)}`); return j; };

// 1. contact
const c = (await call("GET", `Contacts/${WS}`)).Contacts[0];
console.log("contact now:", c.Name, c.EmailAddress);
if (c.Name !== NAME || c.EmailAddress !== EMAIL) {
  if (!DRY) { const u = (await call("POST", `Contacts/${WS}`, { Contacts: [{ ContactID: WS, Name: NAME, EmailAddress: EMAIL }] })).Contacts[0]; console.log("contact →", u.Name, u.EmailAddress); }
  else console.log("would set →", NAME, EMAIL);
} else console.log("contact already right");

// 2. invoice
const inv = (await call("GET", `Invoices/${XINV}`)).Invoices[0];
console.log("INV", inv.InvoiceNumber, inv.Status, "on", inv.Contact.Name, "ref", JSON.stringify(inv.Reference), "paid", inv.AmountPaid);
if (!(inv.Status === "DRAFT" || (inv.Status === "AUTHORISED" && Number(inv.AmountPaid) === 0))) throw new Error("invoice not re-pointable");
const baseRef = (inv.Reference ?? "").trim() || "CF-2026-0057";
const ref = baseRef.toLowerCase().startsWith(SITE_NAME.toLowerCase()) ? baseRef : `${SITE_NAME} - ${baseRef}`;
if (inv.Contact.ContactID !== WS || inv.Reference !== ref) {
  if (!DRY) { const u = (await call("POST", `Invoices/${XINV}`, { Invoices: [{ InvoiceID: XINV, Contact: { ContactID: WS }, Reference: ref }] })).Invoices[0]; console.log("invoice →", u.Contact.Name, JSON.stringify(u.Reference), u.Status); }
  else console.log("would re-point →", NAME, ref);
} else console.log("invoice already right");

// 3. CRM
if (!DRY) {
  const now = new Date().toISOString();
  let r = await db.from("invoices").update({ xero_contact_id: WS, bill_to_name: NAME, xero_last_synced_at: now, xero_last_error: null }).eq("id", INV_ID); if (r.error) throw r.error;
  r = await db.from("customer_sites").update({ xero_contact_id: WS, invoice_name: NAME, billing_email: EMAIL }).eq("id", SITE); if (r.error) throw r.error;
  r = await db.from("document_activity").insert({ document_type: "invoice", document_id: INV_ID, event_type: "invoice.contact_changed", actor: "system", metadata: { from: "Snap Fitness Diggers Rest", to: NAME, xero_contact_id: WS, reference: ref, site_linked: true, by: "Cortex for Mitchell (21 Dec 2026) — shared WS360 contact had been renamed Warralily by the Owner-tab sync" } }); if (r.error) console.warn("activity log failed:", r.error.message);
  const chk = await db.from("invoices").select("bill_to_name, xero_contact_id").eq("id", INV_ID).single(); console.log("CRM invoice →", chk.data);
  const sk = await db.from("customer_sites").select("invoice_name, billing_email, xero_contact_id").eq("id", SITE).single(); console.log("CRM site →", sk.data);
}
