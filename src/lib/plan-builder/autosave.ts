/**
 * Autosave the open plan to IndexedDB a few seconds after each change, so a
 * reload, a crash or a dead connection never costs more than that. Reads the
 * same serializer the cloud save uses (`serializeProject`), so what is on
 * disk is exactly what Save would have uploaded.
 */
import { usePlanStore } from '@/store/planStore';
import { putLocalPlan, type LocalPlanRecord } from '@/lib/plan-builder/offline-store';

const DEBOUNCE_MS = 3000;

export function planDisplayName(): string {
  const tb = usePlanStore.getState().titleBlock;
  return [tb.client, tb.projectName, tb.revision].filter(Boolean).join(' - ') || 'Untitled Plan';
}

function buildRecord(pendingCloud: boolean): LocalPlanRecord | null {
  const s = usePlanStore.getState();
  if (!s.planFileId) return null;
  const cfp = s.serializeProject();
  const deviceCount = s.floors.reduce((n, f) => n + (f.id === s.activeFloorId ? s.devices.length : f.devices.length), 0);
  return {
    id: s.planFileId,
    name: planDisplayName(),
    cfp,
    updatedAt: new Date().toISOString(),
    pendingCloud,
    cloudSavedAt: null,
    sizeBytes: cfp.length,
    deviceCount,
  };
}

/** Write the plan to IndexedDB now. `pendingCloud` marks it as not yet uploaded. */
export async function saveLocalNow(pendingCloud = true): Promise<LocalPlanRecord | null> {
  const rec = buildRecord(pendingCloud);
  if (!rec) return null;
  // Keep the cloudSavedAt we already know about — buildRecord can't see it.
  const { getLocalPlan } = await import('@/lib/plan-builder/offline-store');
  const prev = await getLocalPlan(rec.id);
  if (prev?.cloudSavedAt) rec.cloudSavedAt = prev.cloudSavedAt;
  await putLocalPlan(rec);
  return rec;
}

/**
 * Subscribe to the store and autosave on a trailing debounce while the plan
 * is dirty. Returns the unsubscribe. Flushes on tab hide / pagehide so the
 * last few seconds before a close still land.
 */
export function startAutosave(): () => void {
  let timer: number | null = null;
  let lastSeen: unknown[] = [];

  const flush = () => {
    if (timer) { window.clearTimeout(timer); timer = null; }
    if (!usePlanStore.getState().isDirty) return;
    void saveLocalNow(true).catch((err) => console.warn('[Plan Builder] autosave failed:', err));
  };

  const unsub = usePlanStore.subscribe((s) => {
    if (!s.isDirty) return;
    // Only the slices that end up in the .cfp — stage pan/zoom and selection
    // churn constantly and must not trigger a serialize.
    const seen = [s.devices, s.floors, s.titleBlock, s.callouts, s.whitewashRects, s.backgroundImage, s.backgroundOffsetX, s.backgroundOffsetY, s.backgroundScale, s.customDevices, s.revisions, s.clientLogo, s.linkedJobId, s.commsRackId, s.deviceScale, s.activeFloorId];
    if (seen.length === lastSeen.length && seen.every((v, i) => v === lastSeen[i])) return;
    lastSeen = seen;
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(flush, DEBOUNCE_MS);
  });

  const onHide = () => { if (document.visibilityState === 'hidden') flush(); };
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('pagehide', flush);
  return () => {
    unsub();
    document.removeEventListener('visibilitychange', onHide);
    window.removeEventListener('pagehide', flush);
    if (timer) window.clearTimeout(timer);
  };
}
