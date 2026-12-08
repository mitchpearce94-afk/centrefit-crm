import "server-only";
import {
  mintPairedDevice,
  resolvePairedDeviceStaff,
  resolvePairedStaff,
  type PairedAuth,
  type PairedDeviceConfig,
} from "@/lib/auth/paired-device";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Stock app paired devices (docs/inventory-CONTEXT.md D10). Separate table +
 * cookie from Receipts so a Stock token can only move stock, never upload
 * receipts, and vice versa.
 */
export const STOCK_DEVICE: PairedDeviceConfig = { table: "stock_devices", cookie: "cf-stock-device" };

export const mintStockDevice = (svc: SupabaseClient, staffId: string) => mintPairedDevice(STOCK_DEVICE, svc, staffId);
export const resolveStockDeviceStaff = () => resolvePairedDeviceStaff(STOCK_DEVICE);
export const resolveStockStaff = (): Promise<PairedAuth | null> => resolvePairedStaff(STOCK_DEVICE);
