'use client';

import { useEffect, useState } from 'react';
import { listLocalPlans, deleteLocalPlan, formatBytes, type LocalPlanSummary } from '@/lib/plan-builder/offline-store';
import { useOnline } from '@/lib/use-online';

/**
 * Plans saved on this device (IndexedDB autosave). Shows every local copy
 * while offline — that is the whole list of what can be opened — and only the
 * ones still waiting to upload while online. Opening uses a full navigation
 * so the service worker can serve the editor shell with no network.
 */
export function LocalPlansPanel() {
  const online = useOnline();
  const [plans, setPlans] = useState<LocalPlanSummary[] | null>(null);

  const refresh = () => { void listLocalPlans().then(setPlans); };
  useEffect(() => {
    refresh();
    const onVis = () => { if (document.visibilityState === 'visible') refresh(); };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  if (!plans) return null;
  const shown = online ? plans.filter((p) => p.pendingCloud) : plans;
  if (shown.length === 0 && online) return null;

  const fmt = (iso: string) => new Date(iso).toLocaleString('en-AU', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

  return (
    <div className={`mb-6 rounded-lg border p-4 ${online ? 'border-amber-500/30 bg-amber-500/5' : 'border-sky-500/30 bg-sky-500/5'}`}>
      <div className="flex items-baseline justify-between gap-3 mb-2">
        <p className={`text-xs font-semibold uppercase tracking-wider ${online ? 'text-amber-500' : 'text-sky-400'}`}>
          {online ? `${shown.length} plan${shown.length === 1 ? '' : 's'} saved on this device, not yet uploaded` : 'Offline — plans saved on this device'}
        </p>
        {!online && <p className="text-[11px] text-muted-foreground">Open one to keep working. Saves upload when you&apos;re back online.</p>}
        {online && <p className="text-[11px] text-muted-foreground">Open it and hit Save — the upload runs on its own once the editor is online.</p>}
      </div>
      {shown.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing saved on this device yet. Open a plan while online and it stays available here.</p>
      ) : (
        <ul className="divide-y divide-border">
          {shown.map((p) => (
            <li key={p.id} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <p className="text-sm truncate">{p.name || 'Untitled Plan'}</p>
                <p className="text-[11px] text-muted-foreground">
                  {p.deviceCount} device{p.deviceCount === 1 ? '' : 's'} · {formatBytes(p.sizeBytes)} · saved here {fmt(p.updatedAt)}
                  {p.pendingCloud ? ' · waiting to upload' : p.cloudSavedAt ? ` · in the cloud ${fmt(p.cloudSavedAt)}` : ''}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {/* Plain anchor on purpose: a full navigation lets the service worker serve the shell offline. */}
                <a href={`/plans/new?local=${p.id}`} className="px-2.5 py-1.5 bg-primary/10 text-primary hover:bg-primary/20 rounded text-xs font-medium transition-colors">Open</a>
                {!p.pendingCloud && (
                  <button
                    type="button"
                    onClick={() => { if (confirm(`Remove the copy of "${p.name || 'Untitled Plan'}" from this device? The cloud copy is untouched.`)) void deleteLocalPlan(p.id).then(refresh); }}
                    className="px-2 py-1.5 text-xs text-muted-foreground hover:text-foreground"
                    title="Remove from this device"
                  >Remove</button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
