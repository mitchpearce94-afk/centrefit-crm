import { resolveStockStaff } from "@/lib/inventory/stock-device";
import { StockPair } from "./stock-pair";
import { StockHome } from "./stock-home";

export const dynamic = "force-dynamic";

/**
 * /stock — the Stock app (Sue, 5 Dec 2026; docs/inventory-CONTEXT.md D10).
 * Opens into a QR viewfinder: scan the label on a bin → /stock/<bin code>
 * → take out for a job / put back → the inventory count and the job's next
 * invoice update. Labels also work with the phone's own camera app, which
 * lands on the same URL. Auth is session OR paired-device cookie so the
 * home-screen app never bounces to the CRM login.
 */
export default async function StockPage() {
  const auth = await resolveStockStaff();
  if (!auth) return <StockPair next="/stock" />;
  return <StockHome staffName={auth.staff.display_name} needsPairing={!auth.viaDevice} />;
}
