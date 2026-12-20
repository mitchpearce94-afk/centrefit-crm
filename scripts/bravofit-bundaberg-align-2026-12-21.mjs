// 21 Dec 2026 (Mitchell): PF Bundaberg bills as "Bravofit Bundaberg Pty Ltd"
// + invoices@bravofit.com.au like every other PF club (see the
// bravofit-entity-on-invoices rule). Idempotent; `--dry` to look only.
import { db, xeroHeaders, X } from "./_xero-crm.mjs";
const DRY = process.argv.includes("--dry");
const XC = "9830c75e-98b1-4be5-b864-c2471851e278";
const NAME = "Bravofit Bundaberg Pty Ltd";
const EMAIL = "invoices@bravofit.com.au";
const H = await xeroHeaders();
const call = async (m, p, body) => {
  const r = await fetch(X + p, { method: m, headers: H, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json();
  if (!r.ok) throw new Error(`${m} ${p}: ${JSON.stringify(j).slice(0, 400)}`);
  return j;
};
const { data: site } = await db
  .from("customer_sites")
  .select("id, name, customer_id, invoice_name, billing_email, xero_contact_id, customers:customer_id(id, name, billing_email, xero_contact_id)")
  .eq("name", "Planet Fitness Bundaberg")
  .single();
console.log("site", site.id, "contact", site.xero_contact_id, "owner", site.customers);
const { data: sib } = await db.from("customer_sites").select("name").eq("customer_id", site.customer_id).neq("id", site.id);
console.log("other sites on owner row:", sib?.map((s) => s.name));
const { count } = await db.from("customer_sites").select("id", { count: "exact", head: true }).eq("xero_contact_id", XC).neq("id", site.id);
console.log("other sites on this Xero contact:", count);
if (site.xero_contact_id !== XC) throw new Error("site not linked to the expected contact");
const inv = (await call("GET", `Invoices?where=${encodeURIComponent(`Contact.ContactID==Guid("${XC}")`)}&order=Date%20DESC`)).Invoices ?? [];
console.log("xero invoices on contact:", inv.map((i) => `${i.InvoiceNumber} ${i.Status} total ${i.Total} due ${i.AmountDue}`).join(" | "));
const { data: crmInv } = await db.from("invoices").select("id, xero_invoice_number, status, bill_to_name").eq("xero_contact_id", XC);
console.log("crm invoices on contact:", crmInv);
if (DRY) {
  console.log("DRY — would rename contact →", NAME, EMAIL, "and set site invoice_name/billing_email");
  process.exit(0);
}
const u = (await call("POST", `Contacts/${XC}`, { Contacts: [{ ContactID: XC, Name: NAME, EmailAddress: EMAIL }] })).Contacts[0];
console.log("contact →", u.Name, u.EmailAddress);
let r = await db.from("customer_sites").update({ invoice_name: NAME, billing_email: EMAIL }).eq("id", site.id);
if (r.error) throw r.error;
// Owner row is Bundaberg-only (checked above) → name it after the entity like the other PF clubs.
if ((sib ?? []).length === 0) {
  r = await db.from("customers").update({ name: NAME, billing_email: EMAIL, xero_contact_id: XC }).eq("id", site.customer_id);
  console.log("owner row →", r.error?.message ?? `${NAME} / ${EMAIL}`);
}
r = await db.from("invoices").update({ bill_to_name: NAME }).eq("xero_contact_id", XC).in("status", ["draft", "authorised", "sent", "overdue"]);
console.log("crm invoice snapshots updated:", r.error?.message ?? "ok");
console.log("site →", (await db.from("customer_sites").select("invoice_name, billing_email").eq("id", site.id).single()).data);
