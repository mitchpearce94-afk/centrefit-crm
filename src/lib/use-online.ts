'use client';
import { useEffect, useState } from 'react';

/** navigator.onLine, kept live. True during SSR so nothing flashes "offline". */
export function useOnline(): boolean {
  const [online, setOnline] = useState(true);
  useEffect(() => {
    const sync = () => setOnline(navigator.onLine);
    sync();
    window.addEventListener('online', sync);
    window.addEventListener('offline', sync);
    return () => { window.removeEventListener('online', sync); window.removeEventListener('offline', sync); };
  }, []);
  return online;
}

export const isOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

/** fetch/Supabase failures that mean "no network", not "server said no". */
export function isNetworkError(err: unknown): boolean {
  if (isOffline()) return true;
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : (err as { message?: string } | null)?.message ?? '';
  return /failed to fetch|networkerror|network request failed|load failed|fetch failed|ERR_INTERNET_DISCONNECTED|ERR_NETWORK/i.test(msg);
}
