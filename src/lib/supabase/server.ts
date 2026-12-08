import { createServerClient } from "@supabase/ssr";
import { cookies, headers } from "next/headers";
import type { Session, User } from "@supabase/supabase-js";

/**
 * Cortex "act as" bridge (Mitchell, 8 Dec 2026: "make it so he can do whatever
 * the fuck he wants with it"). When the auth middleware has verified the
 * Cortex bearer token on an /api/* request it stamps `x-cortex-actor` with the
 * staff/auth user id to act as (Mark). Here that turns into a service-role
 * client whose `auth.getUser()` / `getSession()` answer as that user, so every
 * existing API route — send quote, invoices, Xero, job edits, the lot — runs
 * for Mark's Cortex exactly as it would for Mark in the browser, same code
 * paths, same audit trails (staff.id == auth user id in this CRM).
 * The header is stripped from incoming requests by the middleware, so it can
 * only ever come from a verified bearer.
 */
export const CORTEX_ACTOR_HEADER = "x-cortex-actor";
export const CORTEX_ACTOR_EMAIL_HEADER = "x-cortex-actor-email";

function actorUser(id: string, email: string): User {
  const now = new Date().toISOString();
  return {
    id, email, aud: "authenticated", role: "authenticated",
    app_metadata: { provider: "email", providers: ["email"], cortex: true },
    user_metadata: {}, created_at: now, updated_at: now, email_confirmed_at: now, confirmed_at: now, last_sign_in_at: now,
    identities: [], factors: [], is_anonymous: false,
  } as unknown as User;
}

export async function createClient() {
  const h = await headers();
  const actorId = h.get(CORTEX_ACTOR_HEADER);
  if (actorId && process.env.SUPABASE_SERVICE_ROLE_KEY) {
    const user = actorUser(actorId, h.get(CORTEX_ACTOR_EMAIL_HEADER) ?? "mark@centrefit.com.au");
    const client = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY,
      { cookies: { getAll: () => [], setAll: () => {} } },
    );
    // supabase-js signs every PostgREST call with getSession().access_token, so
    // the pseudo-session must carry the service key (an empty token would send
    // "Bearer " and every table read would come back empty → "Staff only").
    const session = { access_token: process.env.SUPABASE_SERVICE_ROLE_KEY, refresh_token: "", expires_in: 3600, token_type: "bearer", user } as unknown as Session;
    client.auth.getUser = (async () => ({ data: { user }, error: null })) as typeof client.auth.getUser;
    client.auth.getSession = (async () => ({ data: { session }, error: null })) as typeof client.auth.getSession;
    client.auth.mfa.getAuthenticatorAssuranceLevel = (async () => ({
      data: { currentLevel: "aal2", nextLevel: "aal2", currentAuthenticationMethods: [] }, error: null,
    })) as typeof client.auth.mfa.getAuthenticatorAssuranceLevel;
    return client;
  }

  const cookieStore = await cookies();

  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            );
          } catch {
            // Server Component — can't set cookies, safe to ignore
          }
        },
      },
    }
  );
}
