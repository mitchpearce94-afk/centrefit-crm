import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

/**
 * Session security policy (Phase 0 of vault rollout):
 *
 *   - IDLE_TIMEOUT_MS — sliding window. Each authenticated request bumps the
 *     `cf-last-activity` cookie to now. If a request arrives with the cookie
 *     stale by more than this window, we sign the user out.
 *   - MAX_SESSION_MS — hard cap from first authenticated request. Set the
 *     `cf-session-started` cookie when missing; if exceeded, sign out.
 *
 * Both checks live in middleware so that the very next navigation after
 * idleness redirects to /login. The IdleLogout client component (mounted
 * in the dashboard layout) handles the "tab left open overnight" case by
 * triggering a signOut even without user navigation.
 */
// Idle went 30min → 4h on 2026-07-06: the aggressive window was
// compensating for password-only logins; with TOTP MFA enforced, one MFA
// login per workday (12h cap) is the stronger overall posture. The vault
// keeps its own unlock regardless.
const IDLE_TIMEOUT_MS = 4 * 60 * 60 * 1000;    // 4 hours
const MAX_SESSION_MS = 12 * 60 * 60 * 1000;    // 12 hours
// Passkey-authenticated sessions get a longer hard cap (Mitchell 2026-07-28):
// a passkey login is possession + biometric in one phishing-resistant ceremony
// and re-auth after idle is a one-tap Face ID, so the phone experience is
// "open and you're in" without weakening the password+TOTP posture — those
// sessions keep the 12h cap. Idle stays 4h for everyone.
const PASSKEY_MAX_SESSION_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
// "Keep me signed in" (Mitchell 2026-08-11): sessions started with the
// remember-me box ticked get a 14-day idle window AND 14-day cap — tick it on
// a trusted device and the CRM stops logging you out every morning. MFA is
// still required at sign-in and the vault keeps its own 15-min unlock. The
// choice is baked into the session-started stamp (":r" suffix) so it's scoped
// to that login, not to whatever the cookie says later.
const REMEMBER_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const REMEMBER_COOKIE = "cf-remember";

const LAST_ACTIVITY_COOKIE = "cf-last-activity";
const SESSION_STARTED_COOKIE = "cf-session-started";

// The enforcement cookies MUST outlive the windows they measure — a cookie
// that expires with the window deletes the very evidence of staleness (the
// original bug: idle > 4h meant the browser dropped cf-last-activity, the
// check was skipped as "first request", and nobody ever idled out).
const ENFORCEMENT_COOKIE_MAX_AGE_S = 60 * 60 * 24 * 30; // 30 days

// Stable id for the current Supabase login session, from the JWT's session_id
// claim. Stamping it into the enforcement cookies scopes them to ONE login:
// a fresh sign-in gets fresh windows even though the cookies now long outlive
// the session.
function sessionIdFromJwt(token: string | undefined): string | null {
  if (!token) return null;
  try {
    const payload = token.split(".")[1];
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const claims = JSON.parse(json) as { session_id?: string };
    return claims.session_id ?? null;
  } catch {
    return null;
  }
}

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax" as const,
  path: "/",
};

// Routes that bypass auth entirely (public endpoints, webhooks, the public
// recurring-signup form, etc.) Pulled out so the timeout check skips them too —
// otherwise a Stripe/GC webhook would never set our session cookies and we'd
// fight ourselves on every callback.
const PUBLIC_PATH_PREFIXES = [
  "/login",
  "/forgot-password",
  "/auth",
  "/api/auth/forgot-password",
  "/api/auth/reset-password",
  "/reset-password",
  "/api/quotes/respond",
  "/api/quotes/by-token/",
  "/api/nbn-enquiries/create",
  "/api/xero/webhook",
  "/api/gocardless/webhook",
  "/api/resend/webhook",
  "/api/cron/",
  "/api/public/",
  // Read-only daily stats for Mark's Cortex briefing — bearer-token auth
  // (STATS_READONLY_TOKEN) inside the route, no session path.
  "/api/stats/",
  // Mark's Cortex CRM API — bearer-token auth (CORTEX_API_TOKEN) inside the
  // routes, no session path. docs/cortex-api.md.
  "/api/cortex/",
  // Build id for the DeployWatcher (components/deploy-watcher.tsx) — a login
  // redirect here would hand the client HTML instead of JSON.
  "/api/version",
  "/quote-response",
  "/proposal/",
  "/recurring-thanks",
  "/status-board",
  "/monitoring-form",
  "/handover",
  // Receipts app: does its own auth (MFA-satisfied session OR paired-device
  // cookie — see lib/receipts/snap-device.ts). Public here so a phone whose
  // session died isn't bounced to /login before the device cookie is seen.
  // /api/snap/pair is deliberately NOT listed — pairing needs a full session.
  "/snap",
  "/api/receipts/snap",
  // Stock app (bin QR scanning): same paired-device model as Receipts — see
  // lib/inventory/stock-device.ts. /api/stock/pair is deliberately NOT listed.
  "/stock",
  "/api/stock/move",
  "/api/stock/lookup",
];

function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function redirectToLogin(request: NextRequest, reason: "idle" | "expired" | null) {
  const url = request.nextUrl.clone();
  url.pathname = "/login";
  url.search = reason ? `?reason=${reason}` : "";
  const res = NextResponse.redirect(url);
  // Clear our own activity cookies so the next login starts fresh.
  res.cookies.set(LAST_ACTIVITY_COOKIE, "", { ...COOKIE_OPTIONS, maxAge: 0 });
  res.cookies.set(SESSION_STARTED_COOKIE, "", { ...COOKIE_OPTIONS, maxAge: 0 });
  return res;
}

// ── Cortex "act as Mark" bridge (Mitchell, 8 Dec 2026: "make it so he can do
// whatever the fuck he wants with it") ───────────────────────────────────────
// An /api/* request carrying the Cortex bearer token skips the session path
// and is stamped with the actor to run as; src/lib/supabase/server.ts turns
// that stamp into a service-role client answering auth.getUser() as Mark, so
// every existing route runs for his Cortex exactly as for him in the browser.
// The stamp headers can only come from here: a request that arrives with one
// but no valid bearer is refused outright.
const CORTEX_ACTOR_HEADER = "x-cortex-actor";
const CORTEX_ACTOR_EMAIL_HEADER = "x-cortex-actor-email";
const CORTEX_ACTOR_ID = process.env.CORTEX_ACTOR_ID || "9cc99a5f-a23e-41bb-aa63-578023956f19"; // staff.id == auth user id — Mark Pearce
const CORTEX_ACTOR_EMAIL = process.env.CORTEX_ACTOR_EMAIL || "mark@centrefit.com.au";

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function cortexBearerOk(request: NextRequest): boolean {
  const expected = process.env.CORTEX_API_TOKEN || process.env.STATS_READONLY_TOKEN;
  if (!expected) return false;
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  return !!token && safeEqual(token, expected);
}

export async function updateSession(request: NextRequest) {
  const spoofed = request.headers.has(CORTEX_ACTOR_HEADER) || request.headers.has(CORTEX_ACTOR_EMAIL_HEADER);
  const bearerOk = request.nextUrl.pathname.startsWith("/api/") && cortexBearerOk(request);
  if (bearerOk) {
    const h = new Headers(request.headers);
    h.set(CORTEX_ACTOR_HEADER, CORTEX_ACTOR_ID);
    h.set(CORTEX_ACTOR_EMAIL_HEADER, CORTEX_ACTOR_EMAIL);
    return NextResponse.next({ request: { headers: h } });
  }
  if (spoofed) return NextResponse.json({ error: "Unauthorised" }, { status: 401 });

  let supabaseResponse = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          );
          supabaseResponse = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          );
        },
      },
    }
  );

  // Refresh the session — don't remove this
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const pathname = request.nextUrl.pathname;
  const isPublic = isPublicPath(pathname);

  // ── MFA state (security hardening 2026-07-06) ────────────────────────────
  // TOTP is ENFORCED for every staff account: no verified factor → forced
  // enrolment; verified factor but aal1 session → verify step. Computed from
  // the local session JWT (no network call).
  const onMfaVerify = pathname === "/login/mfa";
  const onMfaSetup = pathname === "/login/mfa-setup";
  let needsVerify = false;
  let needsEnrol = false;
  let passkeyAuthed = false;
  if (user) {
    const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    // A passkey sign-in is possession + biometric in one phishing-resistant
    // ceremony — treated as MFA-satisfied, no TOTP step. Detected from the
    // session's AMR claim (entries may be strings or {method} objects).
    const methods = (aal?.currentAuthenticationMethods ?? []) as Array<string | { method: string }>;
    passkeyAuthed = methods.some((m) => {
      const name = typeof m === "string" ? m : m?.method ?? "";
      return name.includes("passkey") || name.includes("webauthn");
    });
    if (!passkeyAuthed) {
      needsVerify = aal?.nextLevel === "aal2" && aal?.currentLevel !== "aal2";
      needsEnrol = aal?.nextLevel === "aal1";
    }
  }

  function redirectTo(path: string) {
    const url = request.nextUrl.clone();
    url.pathname = path;
    url.search = "";
    return NextResponse.redirect(url);
  }

  // Redirect unauthenticated users to login (except for auth routes and
  // explicitly public endpoints which do their own secret-header auth)
  if (!user && !isPublic) {
    return redirectToLogin(request, null);
  }

  // MFA gate — an aal1 session can't touch anything non-public.
  if (user && !isPublic) {
    if (needsVerify) return redirectTo("/login/mfa");
    if (needsEnrol) return redirectTo("/login/mfa-setup");
  }

  // Authenticated request on a non-public path → enforce idle + max session.
  if (user && !isPublic) {
    const now = Date.now();
    // Cookie format "sessionId:timestamp" — a stamp only counts when it was
    // written by THIS login session, so re-logins start fresh windows and
    // legacy plain-timestamp cookies are treated as absent.
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const sid = sessionIdFromJwt(session?.access_token) ?? user.id;

    // Stamp format "sessionId:timestamp[:r]" — ":r" marks a session started
    // with remember-me ticked.
    const readStamp = (raw: string | undefined): { ts: number; remembered: boolean } | null => {
      if (!raw) return null;
      const [cookieSid, ts, flag] = raw.split(":");
      if (cookieSid !== sid) return null;
      const n = Number(ts);
      return Number.isFinite(n) ? { ts: n, remembered: flag === "r" } : null;
    };

    const lastActivity = readStamp(request.cookies.get(LAST_ACTIVITY_COOKIE)?.value);
    const sessionStarted = readStamp(request.cookies.get(SESSION_STARTED_COOKIE)?.value);

    // Remembered: from the baked session-started stamp, or — on the session's
    // very first request, before the stamp exists — from the login form's
    // preference cookie, which is about to be baked in below.
    const remembered = sessionStarted
      ? sessionStarted.remembered
      : request.cookies.get(REMEMBER_COOKIE)?.value === "1";
    const rememberSuffix = remembered ? ":r" : "";

    // Idle check — first request of a login session has no stamp yet, so we
    // skip and set it below. Remembered sessions idle out at 14 days.
    const idleMs = remembered ? REMEMBER_MS : IDLE_TIMEOUT_MS;
    if (lastActivity && now - lastActivity.ts > idleMs) {
      await supabase.auth.signOut();
      return redirectToLogin(request, "idle");
    }

    // Hard-cap check — independent of activity. Password+TOTP sessions cap at
    // 12h; passkey and remembered sessions at 14 days.
    const maxSessionMs = remembered || passkeyAuthed ? Math.max(PASSKEY_MAX_SESSION_MS, REMEMBER_MS) : MAX_SESSION_MS;
    if (sessionStarted && now - sessionStarted.ts > maxSessionMs) {
      await supabase.auth.signOut();
      return redirectToLogin(request, "expired");
    }

    // Bump activity (sliding window) and set session-started on first request.
    supabaseResponse.cookies.set(LAST_ACTIVITY_COOKIE, `${sid}:${now}${rememberSuffix}`, {
      ...COOKIE_OPTIONS,
      maxAge: ENFORCEMENT_COOKIE_MAX_AGE_S,
    });
    if (!sessionStarted) {
      supabaseResponse.cookies.set(SESSION_STARTED_COOKIE, `${sid}:${now}${rememberSuffix}`, {
        ...COOKIE_OPTIONS,
        maxAge: ENFORCEMENT_COOKIE_MAX_AGE_S,
      });
    }
  }

  // Admin-segment hard gate: every /api/admin/* route requires the admin
  // role. Belt-and-braces single chokepoint — several admin routes
  // historically checked only "is logged in", letting any authenticated
  // staffer trigger destructive Xero/recurring ops (audit 2026-06-01).
  if (user && pathname.startsWith("/api/admin")) {
    const { data: me } = await supabase
      .from("staff")
      .select("role")
      .eq("id", user.id)
      .single();
    if (me?.role !== "admin") {
      return NextResponse.json(
        { error: "Forbidden — admin access required" },
        { status: 403 },
      );
    }
  }

  // Login + MFA page routing for authenticated users: each page only serves
  // its own state; anything else moves along (prevents loops).
  if (user) {
    if (pathname === "/login") {
      return redirectTo(needsVerify ? "/login/mfa" : needsEnrol ? "/login/mfa-setup" : "/");
    }
    if (onMfaVerify && !needsVerify) {
      return redirectTo(needsEnrol ? "/login/mfa-setup" : "/");
    }
    if (onMfaSetup && needsVerify) {
      return redirectTo("/login/mfa");
    }
    if (onMfaSetup && !needsEnrol) {
      return redirectTo("/");
    }
  }

  return supabaseResponse;
}
