'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePlanStore } from '@/store/planStore';
import { getLocalPlan } from '@/lib/plan-builder/offline-store';

/**
 * /plans/new?local=<id> — open the copy of a plan saved on this device. Used
 * by the Plans page "On this device" list and by the service worker when a
 * /plans/<id> URL is requested offline and was never cached.
 */
export function LocalPlanInit({ localId, children }: { localId: string; children: React.ReactNode }) {
  const [state, setState] = useState<'loading' | 'ready' | 'missing'>('loading');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const store = usePlanStore.getState();
      if (store.planFileId === localId && (store.devices.length > 0 || store.backgroundImage)) { setState('ready'); return; }
      const rec = await getLocalPlan(localId);
      if (cancelled) return;
      if (!rec) { setState('missing'); return; }
      usePlanStore.getState().loadProject(rec.cfp);
      usePlanStore.setState({ planFileId: localId, isDirty: rec.pendingCloud });
      setState('ready');
    })();
    return () => { cancelled = true; };
  }, [localId]);

  if (state === 'loading') {
    return <div className="flex items-center justify-center h-screen bg-gray-950 text-gray-400">Opening the copy on this device…</div>;
  }
  if (state === 'missing') {
    return (
      <div className="flex flex-col items-center justify-center h-screen bg-gray-950 text-gray-400 gap-3">
        <p>No copy of this plan is saved on this device.</p>
        <Link href="/plans" className="text-blue-400 hover:text-blue-300 text-sm">Back to plans</Link>
      </div>
    );
  }
  return <>{children}</>;
}
