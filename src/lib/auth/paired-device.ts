import "server-only";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "crypto";
import { cookies } from "next/headers";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { getCurrentStaff, type CurrentStaff } from "@/lib/auth/current-staff";

/**
 * Paired-device auth, generalised from lib/receipts/snap-device.ts (which
 * stays as-is for Receipts). A home-screen web app lives in its own cookie
 * jar and iOS drops script-set session cookies when the PWA process dies, so
 * a long-lived SERVER-set httpOnly cookie ("<row id>.<secret>") minted once
 * from an MFA-satisfied session (or a passkey tap) stands in for the session
 * on that app's pages and APIs only. Each app has its own table + cookie so
 * a token only ever grants what that app does. Revoke a phone by deleting
 * its row (service-role only tables, RLS on, no policies).
 */
export interface PairedDeviceConfig {
  table: string;
  cookie: string;
}

// Chrome caps cookie lifetime at 400 days; pair endpoints re-stamp the expiry
// on every session-authed open, so an in-use phone never lapses.
export const PAIRED_DEVICE_MAX_AGE_S = 60 * 60 * 24 * 400;
const LAST_SEEN_BUMP_MS = 60 * 60 * 1000;

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

export interface PairedAuth {
  staff: CurrentStaff;
  viaDevice: boolean;
}

export function pairedDeviceCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    maxAge: PAIRED_DEVICE_MAX_AGE_S,
  };
}

/** Mint a device row for this staff member; returns the cookie value. */
export async function mintPairedDevice(cfg: PairedDeviceConfig, svc: SupabaseClient, staffId: string): Promise<string> {
  const id = randomUUID();
  const secret = randomBytes(32).toString("base64url");
  const { error } = await svc.from(cfg.table).insert({ id, staff_id: staffId, token_hash: hashSecret(secret) });
  if (error) throw new Error(`Failed to pair device: ${error.message}`);
  return `${id}.${secret}`;
}

/** The staff member this request's device cookie belongs to, or null. */
export async function resolvePairedDeviceStaff(cfg: PairedDeviceConfig): Promise<CurrentStaff | null> {
  const store = await cookies();
  const raw = store.get(cfg.cookie)?.value;
  if (!raw) return null;
  const dot = raw.indexOf(".");
  if (dot <= 0) return null;
  const id = raw.slice(0, dot);
  const secret = raw.slice(dot + 1);
  if (!/^[0-9a-f-]{36}$/i.test(id) || !secret) return null;

  const svc = createServiceRoleClient();
  // Dynamic table → the typed select parser can't follow the join; type the row by hand.
  const { data: rawRow } = await svc
    .from(cfg.table)
    .select(`token_hash, last_seen_at, staff:staff!${cfg.table}_staff_id_fkey(id, email, display_name, initials, role, is_active)`)
    .eq("id", id)
    .maybeSingle();
  const data = rawRow as unknown as { token_hash: string; last_seen_at: string | null; staff: CurrentStaff | CurrentStaff[] | null } | null;
  if (!data) return null;

  const expected = Buffer.from(data.token_hash, "hex");
  const actual = Buffer.from(hashSecret(secret), "hex");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

  const staff = (Array.isArray(data.staff) ? data.staff[0] : data.staff) ?? null;
  if (!staff?.is_active) return null;

  const lastSeen = data.last_seen_at ? new Date(data.last_seen_at).getTime() : 0;
  if (Date.now() - lastSeen > LAST_SEEN_BUMP_MS) {
    await svc.from(cfg.table).update({ last_seen_at: new Date().toISOString() }).eq("id", id);
  }
  return staff;
}

/**
 * Who is using the app: a live CRM session (must be MFA-satisfied — these
 * pages are public paths in the middleware so the gate lives here), else a
 * paired device. Null → show the pairing screen.
 */
export async function resolvePairedStaff(cfg: PairedDeviceConfig): Promise<PairedAuth | null> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (user) {
    const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    const methods = (aal?.currentAuthenticationMethods ?? []) as Array<string | { method: string }>;
    const passkeyAuthed = methods.some((m) => {
      const name = typeof m === "string" ? m : m?.method ?? "";
      return name.includes("passkey") || name.includes("webauthn");
    });
    if (passkeyAuthed || aal?.currentLevel === "aal2") {
      const staff = await getCurrentStaff();
      if (staff?.is_active) return { staff, viaDevice: false };
    }
  }
  const staff = await resolvePairedDeviceStaff(cfg);
  if (staff) return { staff, viaDevice: true };
  return null;
}
