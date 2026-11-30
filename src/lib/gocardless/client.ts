import "server-only";

/**
 * Minimal GoCardless API client. We only need a handful of endpoints
 * (customers, redirect_flows, billing requests for mandates) so a
 * focused fetch wrapper is lighter than pulling the full SDK.
 *
 * Auth: bearer token via GOCARDLESS_API_TOKEN env var.
 * Environment: GOCARDLESS_ENVIRONMENT=live | sandbox.
 *
 * Webhook signature verification lives in `webhook-verify.ts` so it can be
 * imported without dragging the whole client into webhook routes.
 */

const LIVE_BASE = "https://api.gocardless.com";
const SANDBOX_BASE = "https://api-sandbox.gocardless.com";

// GoCardless API version. 2015-07-06 is the only one we've confirmed
// works with our account — bumping to 2018-11-29 returned
// "version_not_found" 400. `lock_customer_details` IS supported on
// 2015-07-06 (confirmed by GC support 2026-05-05) but only when paired
// with the `collect_customer_details` action on the billing request
// FIRST — passing prefilled_customer on the flow alone leaves the
// fields editable on the hosted page. See `collectCustomerDetails`
// below for the action endpoint we now call between create-billing-
// request and create-billing-request-flow.
const GC_VERSION = "2015-07-06";

function baseUrl(): string {
  return process.env.GOCARDLESS_ENVIRONMENT === "sandbox" ? SANDBOX_BASE : LIVE_BASE;
}

function token(): string {
  const t = process.env.GOCARDLESS_API_TOKEN;
  if (!t) throw new Error("GOCARDLESS_API_TOKEN is not set");
  return t;
}

interface GcRequestInit {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  body?: unknown;
  /** Idempotency key — required by GC for POSTs that mutate state. */
  idempotencyKey?: string;
}

class GoCardlessApiError extends Error {
  constructor(
    public status: number,
    public body: unknown,
    message: string,
  ) {
    super(message);
    this.name = "GoCardlessApiError";
  }
}

async function gcFetch<T>(path: string, init: GcRequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token()}`,
    "GoCardless-Version": GC_VERSION,
    Accept: "application/json",
  };
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  if (init.idempotencyKey) headers["Idempotency-Key"] = init.idempotencyKey;

  const res = await fetch(`${baseUrl()}${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    cache: "no-store",
  });

  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }

  if (!res.ok) {
    const msg =
      typeof parsed === "object" && parsed && "error" in parsed
        ? JSON.stringify((parsed as { error: unknown }).error)
        : text || res.statusText;
    throw new GoCardlessApiError(res.status, parsed, `GoCardless ${res.status}: ${msg}`);
  }

  return parsed as T;
}

// ─── Types (just the shapes we use) ─────────────────────────────────────────

export interface GcAddress {
  address_line1?: string;
  address_line2?: string;
  city?: string;
  region?: string;
  postal_code?: string;
  country_code?: string; // ISO 3166-1 alpha-2; "AU" for Centrefit
}

export interface GcCustomerInput extends GcAddress {
  email: string;
  given_name?: string;
  family_name?: string;
  company_name?: string;
  language?: string;
}

export interface GcCustomer extends GcCustomerInput {
  id: string;
  created_at: string;
}

export interface GcRedirectFlowInput {
  description: string;
  session_token: string;
  success_redirect_url: string;
  /**
   * Pre-fill the customer fields in the hosted form so they can't be edited
   * (well, can't be changed in a way that breaks our linking). Email is the
   * critical one — we lock it to the alias so the resulting mandate matches
   * the right Xero contact.
   */
  prefilled_customer?: GcCustomerInput;
  /** Existing GC customer ID — when set, GC ties the new mandate to it. */
  links?: { customer?: string };
}

export interface GcRedirectFlow {
  id: string;
  description: string;
  redirect_url: string;
  scheme: string;
  session_token: string;
  created_at: string;
  links: { customer?: string; mandate?: string; creditor?: string };
}

export interface GcMandate {
  id: string;
  status:
    | "pending_customer_approval"
    | "pending_submission"
    | "submitted"
    | "active"
    | "failed"
    | "cancelled"
    | "expired"
    | "consumed"
    | "blocked";
  scheme: string;
  reference: string | null;
  created_at: string;
  // Earliest date GoCardless can take a payment against this mandate. For a
  // fresh AU BECS mandate this is several business days out — a subscription
  // start_date before it is rejected with a 422 validation error.
  next_possible_charge_date: string | null;
  links: { customer: string; creditor: string; customer_bank_account: string };
}

// ─── API surface ─────────────────────────────────────────────────────────────

/**
 * Create a GoCardless customer record. Pre-creating the customer means the
 * mandate signup form only asks for bank details — name/email/address are
 * locked in by us, which is what makes the email-alias-per-site pattern work.
 */
export async function createCustomer(
  input: GcCustomerInput,
  idempotencyKey?: string,
): Promise<GcCustomer> {
  const res = await gcFetch<{ customers: GcCustomer }>("/customers", {
    method: "POST",
    body: { customers: input },
    idempotencyKey,
  });
  return res.customers;
}

/**
 * Create a redirect flow for the customer to authorise a mandate. The
 * returned `redirect_url` is the GC-hosted form URL we email to the
 * customer — they fill in bank details, sign, GC sends them back to
 * `success_redirect_url`.
 */
export async function createRedirectFlow(
  input: GcRedirectFlowInput,
  idempotencyKey?: string,
): Promise<GcRedirectFlow> {
  const res = await gcFetch<{ redirect_flows: GcRedirectFlow }>("/redirect_flows", {
    method: "POST",
    body: { redirect_flows: input },
    idempotencyKey,
  });
  return res.redirect_flows;
}

/**
 * Complete a redirect flow once the customer returns to our success URL.
 * Returns the final mandate + customer linkage. Idempotent — calling it
 * multiple times with the same session_token returns the same mandate.
 */
export async function completeRedirectFlow(
  redirectFlowId: string,
  sessionToken: string,
): Promise<GcRedirectFlow> {
  const res = await gcFetch<{ redirect_flows: GcRedirectFlow }>(
    `/redirect_flows/${redirectFlowId}/actions/complete`,
    {
      method: "POST",
      body: { data: { session_token: sessionToken } },
    },
  );
  return res.redirect_flows;
}

export async function getMandate(mandateId: string): Promise<GcMandate> {
  const res = await gcFetch<{ mandates: GcMandate }>(`/mandates/${mandateId}`);
  return res.mandates;
}

/**
 * List mandates, optionally filtered to a customer. Used by the "attach
 * existing mandate" path in the new-plan wizard so staff can pick from
 * the customer's already-signed mandates instead of asking them to sign
 * again.
 */
export async function listMandates(params: {
  customerId?: string;
  status?: GcMandate["status"][];
  limit?: number;
} = {}): Promise<GcMandate[]> {
  const qs = new URLSearchParams();
  if (params.customerId) qs.set("customer", params.customerId);
  if (params.status && params.status.length > 0) qs.set("status", params.status.join(","));
  qs.set("limit", String(params.limit ?? 50));
  const res = await gcFetch<{ mandates: GcMandate[] }>(`/mandates?${qs.toString()}`);
  return res.mandates;
}

/**
 * Fetch a customer bank account so we can show the last 4 digits + bank
 * name next to a mandate ID — staff need that to feel confident they're
 * picking the right mandate.
 */
export interface GcCustomerBankAccount {
  id: string;
  account_holder_name: string;
  account_number_ending: string;
  bank_name: string;
  currency: string;
  enabled: boolean;
}
export async function getCustomerBankAccount(id: string): Promise<GcCustomerBankAccount> {
  const res = await gcFetch<{ customer_bank_accounts: GcCustomerBankAccount }>(
    `/customer_bank_accounts/${id}`,
  );
  return res.customer_bank_accounts;
}

/**
 * Cancel a GoCardless mandate. After cancellation the mandate can no longer
 * be used to take payments. Idempotent — calling on an already-cancelled
 * mandate returns success without changing state.
 */
export async function cancelMandate(mandateId: string): Promise<GcMandate> {
  const res = await gcFetch<{ mandates: GcMandate }>(
    `/mandates/${mandateId}/actions/cancel`,
    { method: "POST" },
  );
  return res.mandates;
}

// ─── Billing Requests (newer API, supports field locking) ────────────────────
//
// AU BECS accounts block direct POST /customers but support the Billing
// Request flow. BRs let us lock prefilled customer fields so the customer
// can't accidentally edit the email — critical when we're using `+sitename`
// aliases for multi-site mandate→Xero contact mapping.

export interface GcBillingRequestInput {
  mandate_request: {
    scheme: string; // "becs" for AU
    currency?: string;
    metadata?: Record<string, string>;
    description?: string;
  };
  metadata?: Record<string, string>;
}

export interface GcBillingRequest {
  id: string;
  status:
    | "pending"
    | "ready_to_fulfil"
    | "fulfilling"
    | "fulfilled"
    | "cancelled"
    | "failed";
  created_at: string;
  links: {
    customer?: string;
    customer_billing_detail?: string;
    mandate_request?: string;
    mandate_request_mandate?: string;
    payment_request?: string;
    payment_request_payment?: string;
  };
  metadata: Record<string, string>;
}

export interface GcBillingRequestFlowInput {
  redirect_uri: string;
  exit_uri?: string;
  links: { billing_request: string };
  prefilled_customer?: GcCustomerInput;
  /** Locks all prefilled customer detail fields. Customer cannot edit them. */
  lock_customer_details?: boolean;
  /** Lock individual fields. Use this OR lock_customer_details, not both. */
  lock_bank_account_details?: boolean;
  /** Auto-fulfil the billing request once the customer completes. */
  auto_fulfil?: boolean;
  /** Show the success / cancel redirect buttons on the GC-hosted form. */
  show_redirect_buttons?: boolean;
}

export interface GcBillingRequestFlow {
  id: string;
  authorisation_url: string;
  expires_at: string;
  redirect_uri: string;
  links: { billing_request: string };
}

export async function createBillingRequest(
  input: GcBillingRequestInput,
  idempotencyKey?: string,
): Promise<GcBillingRequest> {
  const res = await gcFetch<{ billing_requests: GcBillingRequest }>("/billing_requests", {
    method: "POST",
    body: { billing_requests: input },
    idempotencyKey,
  });
  return res.billing_requests;
}

export async function createBillingRequestFlow(
  input: GcBillingRequestFlowInput,
  idempotencyKey?: string,
): Promise<GcBillingRequestFlow> {
  const res = await gcFetch<{ billing_request_flows: GcBillingRequestFlow }>(
    "/billing_request_flows",
    { method: "POST", body: { billing_request_flows: input }, idempotencyKey },
  );
  return res.billing_request_flows;
}

export async function getBillingRequest(billingRequestId: string): Promise<GcBillingRequest> {
  const res = await gcFetch<{ billing_requests: GcBillingRequest }>(
    `/billing_requests/${billingRequestId}`,
  );
  return res.billing_requests;
}

export interface GcCustomerBillingDetail {
  address_line1?: string;
  address_line2?: string;
  city?: string;
  region?: string;
  postal_code?: string;
  country_code?: string;
}

export interface CollectCustomerDetailsInput {
  customer: {
    email: string;
    given_name?: string;
    family_name?: string;
    company_name?: string;
    language?: string;
  };
  customer_billing_detail?: GcCustomerBillingDetail;
}

/**
 * Attach prefilled customer details to a billing request via its
 * `collect_customer_details` action. This is the missing step that
 * `lock_customer_details: true` on the subsequent billing_request_flow
 * actually depends on — without it, the lock is a no-op and the
 * customer can still edit name/email on the hosted page.
 *
 * GC docs: POST /billing_requests/{id}/actions/collect_customer_details
 * with `{ data: { customer, customer_billing_detail } }`.
 */
export async function collectCustomerDetails(
  billingRequestId: string,
  input: CollectCustomerDetailsInput,
  idempotencyKey?: string,
): Promise<GcBillingRequest> {
  const res = await gcFetch<{ billing_requests: GcBillingRequest }>(
    `/billing_requests/${billingRequestId}/actions/collect_customer_details`,
    { method: "POST", body: { data: input }, idempotencyKey },
  );
  return res.billing_requests;
}

// ─── Subscriptions ───────────────────────────────────────────────────────────
//
// A subscription tells GoCardless to charge a mandate on a recurring schedule.
// This is what actually collects the money — the CRM creates one per cadence
// against the customer's mandate, and GC does the debiting. Amount is in the
// minor currency unit (cents for AUD).

export interface GcSubscriptionInput {
  amount: number; // integer cents
  currency: string; // "AUD"
  interval_unit: "weekly" | "monthly" | "yearly";
  interval?: number; // default 1
  /** First charge date, YYYY-MM-DD. GC schedules subsequent charges from here. */
  start_date?: string;
  /** Day of month for monthly subs (1-28, or -1 for last). Optional when start_date is set. */
  day_of_month?: number;
  name?: string;
  metadata?: Record<string, string>;
  links: { mandate: string };
}

export interface GcSubscription {
  id: string;
  status:
    | "pending_customer_approval"
    | "customer_approval_denied"
    | "active"
    | "finished"
    | "cancelled"
    | "paused";
  amount: number;
  currency: string;
  interval_unit: string;
  /** Cadence multiplier — e.g. interval_unit=monthly + interval=3 is quarterly. */
  interval?: number;
  day_of_month?: number | null;
  start_date: string | null;
  name: string | null;
  created_at: string;
  metadata?: Record<string, string>;
  /** Next charges GC has scheduled — first entry is the next debit. */
  upcoming_payments?: Array<{ charge_date: string; amount: number }>;
  links: { mandate: string };
}

/**
 * Create a subscription against an existing mandate. Pass a stable
 * idempotencyKey (e.g. plan id + cadence) so retries return the SAME
 * subscription instead of creating duplicate billing schedules.
 */
export async function createSubscription(
  input: GcSubscriptionInput,
  idempotencyKey?: string,
): Promise<GcSubscription> {
  const res = await gcFetch<{ subscriptions: GcSubscription }>("/subscriptions", {
    method: "POST",
    body: { subscriptions: input },
    idempotencyKey,
  });
  return res.subscriptions;
}

// ─── One-off payments ────────────────────────────────────────────────────────
//
// A single debit against a mandate outside any subscription — used for the
// pro-rata stub when a plan joins an existing mandate part-way through a
// billing period (docs/recurring-shared-mandate-CONTEXT.md D4).

export interface GcPaymentInput {
  amount: number; // integer cents
  currency: string; // "AUD"
  /** Debit date, YYYY-MM-DD. Must not precede the mandate's next_possible_charge_date. */
  charge_date?: string;
  /** Shows on the customer's bank statement / GC emails. Max 100 chars. */
  description?: string;
  metadata?: Record<string, string>;
  links: { mandate: string };
}

export interface GcPayment {
  id: string;
  status: string;
  amount: number;
  currency: string;
  charge_date: string;
  description?: string | null;
  metadata?: Record<string, string>;
  links: { mandate: string; subscription?: string };
}

export async function createPayment(input: GcPaymentInput, idempotencyKey?: string): Promise<GcPayment> {
  const res = await gcFetch<{ payments: GcPayment }>("/payments", {
    method: "POST",
    body: { payments: input },
    idempotencyKey,
  });
  return res.payments;
}

export async function getSubscription(subscriptionId: string): Promise<GcSubscription> {
  const res = await gcFetch<{ subscriptions: GcSubscription }>(`/subscriptions/${subscriptionId}`);
  return res.subscriptions;
}

export interface GcSubscriptionUpdate {
  /** New amount in integer cents. Applies to payments GC has not yet created
   *  (it raises each payment a few days before the charge date). */
  amount?: number;
  name?: string;
  metadata?: Record<string, string>;
}

/**
 * Re-price (or rename) an existing subscription. A subscription carries a
 * FIXED amount — editing a plan's services in the CRM does nothing to what
 * GoCardless collects unless this is called (Golden Bay, Oct 2026: Xero
 * invoiced $96.25, GoCardless kept taking $24.75).
 */
export async function updateSubscription(
  subscriptionId: string,
  input: GcSubscriptionUpdate,
): Promise<GcSubscription> {
  const res = await gcFetch<{ subscriptions: GcSubscription }>(`/subscriptions/${subscriptionId}`, {
    method: "PUT",
    body: { subscriptions: input },
  });
  return res.subscriptions;
}

/**
 * Cancel a subscription so GoCardless stops charging. Idempotent at GC for an
 * already-cancelled subscription.
 */
export async function cancelSubscription(subscriptionId: string): Promise<GcSubscription> {
  const res = await gcFetch<{ subscriptions: GcSubscription }>(
    `/subscriptions/${subscriptionId}/actions/cancel`,
    { method: "POST" },
  );
  return res.subscriptions;
}

export { GoCardlessApiError };
