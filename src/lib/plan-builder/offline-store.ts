/**
 * Local copies of plans, kept in IndexedDB so the plan builder survives a lost
 * connection, a closed tab and a cold start with no network (Mitchell,
 * 1 Dec 2026: "make the offline mode happen before I take off").
 *
 * One record per plan, keyed by the plan's id (plan_files.id — the store
 * assigns a UUID the moment a plan is created, so every plan has one). The
 * record holds the full .cfp JSON (same bytes the cloud save uploads), when it
 * was last written here, and whether those bytes are still waiting to reach
 * the cloud (`pendingCloud`). No external dependency — a 60-line promise
 * wrapper is all IndexedDB needs here.
 */

export interface LocalPlanRecord {
  id: string;
  name: string;
  cfp: string;
  /** ISO — last local write (autosave or offline save). */
  updatedAt: string;
  /** True from the first local write after the last successful cloud save. */
  pendingCloud: boolean;
  /** ISO — last time this plan was confirmed saved to the cloud from this device. */
  cloudSavedAt: string | null;
  sizeBytes: number;
  deviceCount: number;
}

/** Everything but the payload — what the Plans page lists. */
export type LocalPlanSummary = Omit<LocalPlanRecord, 'cfp'>;

const DB_NAME = 'cf-plan-builder';
const DB_VERSION = 1;
const STORE = 'plans';

export function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined';
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!hasIndexedDb()) { reject(new Error('IndexedDB unavailable')); return; }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const os = db.createObjectStore(STORE, { keyPath: 'id' });
        os.createIndex('updatedAt', 'updatedAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
    req.onblocked = () => reject(new Error('IndexedDB blocked'));
  });
}

function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T> | Promise<T>): Promise<T> {
  return openDb().then((db) => new Promise<T>((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    let result: T;
    const r = run(store);
    if (r instanceof IDBRequest) {
      r.onsuccess = () => { result = r.result; };
      r.onerror = () => reject(r.error ?? new Error('IndexedDB request failed'));
    } else {
      r.then((v) => { result = v; }).catch(reject);
    }
    t.oncomplete = () => { db.close(); resolve(result); };
    t.onerror = () => { db.close(); reject(t.error ?? new Error('IndexedDB transaction failed')); };
    t.onabort = () => { db.close(); reject(t.error ?? new Error('IndexedDB transaction aborted')); };
  }));
}

export async function getLocalPlan(id: string): Promise<LocalPlanRecord | null> {
  try { return (await tx('readonly', (s) => s.get(id) as IDBRequest<LocalPlanRecord | undefined>)) ?? null; }
  catch { return null; }
}

export async function putLocalPlan(rec: LocalPlanRecord): Promise<void> {
  await tx('readwrite', (s) => s.put(rec));
}

export async function deleteLocalPlan(id: string): Promise<void> {
  try { await tx('readwrite', (s) => s.delete(id)); } catch { /* nothing to lose */ }
}

/** Newest first. Payloads stripped — a plan can be tens of MB. */
export async function listLocalPlans(): Promise<LocalPlanSummary[]> {
  try {
    const all = await tx('readonly', (s) => s.getAll() as IDBRequest<LocalPlanRecord[]>);
    return all
      .map(({ cfp: _cfp, ...rest }) => rest) // eslint-disable-line @typescript-eslint/no-unused-vars
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } catch { return []; }
}

/** The cloud now holds these bytes — keep the local copy as a cache, drop the pending flag. */
export async function markCloudSaved(id: string, cfp?: string): Promise<void> {
  try {
    await tx('readwrite', (s) => new Promise<void>((resolve, reject) => {
      const g = s.get(id) as IDBRequest<LocalPlanRecord | undefined>;
      g.onsuccess = () => {
        const now = new Date().toISOString();
        const prev = g.result;
        const next: LocalPlanRecord | null = prev
          ? { ...prev, pendingCloud: false, cloudSavedAt: now, ...(cfp ? { cfp, sizeBytes: cfp.length, updatedAt: now } : {}) }
          : cfp ? { id, name: '', cfp, updatedAt: now, pendingCloud: false, cloudSavedAt: now, sizeBytes: cfp.length, deviceCount: 0 } : null;
        if (!next) { resolve(); return; }
        const p = s.put(next);
        p.onsuccess = () => resolve();
        p.onerror = () => reject(p.error);
      };
      g.onerror = () => reject(g.error);
    }));
  } catch { /* cache only */ }
}

export async function hasPendingLocalPlans(): Promise<boolean> {
  return (await listLocalPlans()).some((p) => p.pendingCloud);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}
