'use client';

import { useEffect, useState } from 'react';
import { usePlanStore } from '@/store/planStore';
import { getLocalPlan, deleteLocalPlan } from '@/lib/plan-builder/offline-store';

/**
 * Loads the plan into the store — from the cloud .cfp when it can be fetched,
 * otherwise from the copy autosaved on this device. A local copy that is
 * still waiting to upload AND newer than the cloud row wins even when online,
 * so work done offline is never silently replaced by the older cloud version.
 */
export function PlanLoader({ planId, cfpUrl, cloudUpdatedAt, children }: { planId: string; cfpUrl: string; cloudUpdatedAt?: string | null; children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    const store = usePlanStore.getState();
    // If the store already has this plan loaded, skip re-fetching
    if (store.planFileId === planId && store.devices.length > 0) {
      setReady(true);
      return;
    }

    let cancelled = false;
    (async () => {
      const local = await getLocalPlan(planId);
      const cloudTs = cloudUpdatedAt ? Date.parse(cloudUpdatedAt) : 0;
      const localNewer = !!local && local.pendingCloud && Date.parse(local.updatedAt) > cloudTs;

      if (local && localNewer) {
        usePlanStore.getState().loadProject(local.cfp);
        usePlanStore.setState({ planFileId: planId, isDirty: true });
        if (!cancelled) { setNote('Restored unsaved changes from this device — Save to upload them.'); setReady(true); }
        return;
      }

      try {
        const res = await fetch(cfpUrl + '?t=' + Date.now());
        if (!res.ok) throw new Error(`cfp ${res.status}`);
        const text = await res.text();
        if (cancelled) return;
        usePlanStore.getState().loadProject(text);
        usePlanStore.setState({ planFileId: planId });
        // The cloud copy is at least as new as anything pending here, so that
        // pending flag is stale (saved from another device, or this one before
        // a failed upload was retried). Drop it so it stops nagging.
        if (local?.pendingCloud) void deleteLocalPlan(planId);
        setReady(true);
      } catch (err) {
        if (cancelled) return;
        if (local) {
          console.warn('[Plan Builder] cloud .cfp unavailable, using the copy on this device:', err);
          usePlanStore.getState().loadProject(local.cfp);
          usePlanStore.setState({ planFileId: planId, isDirty: local.pendingCloud });
          setNote(navigator.onLine ? 'Could not reach the cloud — opened the copy saved on this device.' : 'Offline — opened the copy saved on this device.');
        } else {
          console.error('Failed to load plan:', err);
          setNote(navigator.onLine ? 'Could not load this plan from the cloud.' : 'Offline, and this plan has never been opened on this device — nothing to load.');
        }
        setReady(true);
      }
    })();
    return () => { cancelled = true; };
  }, [planId, cfpUrl, cloudUpdatedAt]);

  if (!ready) {
    return (
      <div className="flex items-center justify-center h-screen bg-gray-950 text-gray-400">
        Loading plan...
      </div>
    );
  }

  return (
    <>
      {note && (
        <div className="flex items-center justify-between gap-3 bg-amber-500/15 border-b border-amber-500/40 px-4 py-1.5 text-xs text-amber-200">
          <span>{note}</span>
          <button type="button" className="text-amber-300 hover:text-white" onClick={() => setNote(null)} aria-label="Dismiss">✕</button>
        </div>
      )}
      {children}
    </>
  );
}
