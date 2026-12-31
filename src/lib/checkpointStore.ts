/**
 * Browser checkpoint of the Studio, kept in IndexedDB with `localStorage` as a fallback.
 * Every copy carries `savedAt`, which only ever grows, and loading always takes the newest copy:
 * a failed IndexedDB write must never bring an older state back.
 */
export interface CheckpointBackend {
  read(): Promise<unknown>;
  write(value: unknown): Promise<void>;
  clear(): Promise<void>;
}

interface Stamped {
  savedAt?: number;
  /** Left behind when a copy could not be deleted, so that it is not restored. */
  cleared?: boolean;
}

export interface CheckpointStore<T extends object> {
  load(): Promise<(T & { savedAt: number }) | null>;
  /** Time of the saved copy, or null when no backend accepted it. */
  save(payload: T): Promise<number | null>;
  clear(): Promise<void>;
}

export function createCheckpointStore<T extends object>(
  primary: CheckpointBackend,
  fallback: CheckpointBackend,
  now: () => number = Date.now
): CheckpointStore<T> {
  let last = 0;
  let queue: Promise<unknown> = Promise.resolve();

  // One operation after the other: a slow old write must not finish after a newer one.
  const inOrder = <R>(work: () => Promise<R>): Promise<R> => {
    const run = queue.then(work, work);
    queue = run.catch(() => undefined);
    return run;
  };
  const tryTo = async (work: () => Promise<void>): Promise<boolean> => {
    try {
      await work();
      return true;
    } catch {
      return false;
    }
  };
  const read = async (backend: CheckpointBackend): Promise<(T & Stamped) | null> => {
    try {
      const value = await backend.read();
      return value && typeof value === 'object' ? (value as T & Stamped) : null;
    } catch {
      return null;
    }
  };
  const nextStamp = () => (last = Math.max(now(), last + 1));

  return {
    load: () =>
      inOrder(async () => {
        const [a, b] = await Promise.all([read(primary), read(fallback)]);
        const newest = (b?.savedAt ?? 0) > (a?.savedAt ?? 0) || !a ? b : a;
        last = Math.max(last, newest?.savedAt ?? 0);
        return newest && !newest.cleared ? { ...newest, savedAt: newest.savedAt ?? 0 } : null;
      }),
    save: (payload) =>
      inOrder(async () => {
        const stamped = { ...payload, savedAt: nextStamp() };
        if (await tryTo(() => primary.write(stamped))) {
          await tryTo(() => fallback.clear());
          return stamped.savedAt;
        }
        return (await tryTo(() => fallback.write(stamped))) ? stamped.savedAt : null;
      }),
    clear: () =>
      inOrder(async () => {
        const marker = { savedAt: nextStamp(), cleared: true };
        const primaryGone = await tryTo(() => primary.clear());
        await tryTo(() => (primaryGone ? fallback.clear() : fallback.write(marker)));
      }),
  };
}

export function indexedDbBackend(dbName: string, storeName: string, key: string): CheckpointBackend {
  const run = <R>(
    mode: IDBTransactionMode,
    work: (store: IDBObjectStore) => IDBRequest<R>
  ): Promise<R> =>
    new Promise((resolve, reject) => {
      const open = window.indexedDB.open(dbName, 1);
      open.onupgradeneeded = () => {
        if (!open.result.objectStoreNames.contains(storeName)) {
          open.result.createObjectStore(storeName);
        }
      };
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const fail = (error: unknown) => {
          db.close();
          reject(error);
        };
        try {
          const tx = db.transaction(storeName, mode);
          const request = work(tx.objectStore(storeName));
          tx.oncomplete = () => {
            db.close();
            resolve(request.result);
          };
          tx.onerror = () => fail(tx.error);
          tx.onabort = () => fail(tx.error);
        } catch (error: unknown) {
          fail(error);
        }
      };
    });
  return {
    read: () => run('readonly', (store) => store.get(key)),
    write: async (value) => void (await run('readwrite', (store) => store.put(value, key))),
    clear: async () => void (await run('readwrite', (store) => store.delete(key))),
  };
}

export function localStorageBackend(key: string): CheckpointBackend {
  return {
    read: async () => JSON.parse(window.localStorage.getItem(key) ?? 'null') as unknown,
    write: async (value) => window.localStorage.setItem(key, JSON.stringify(value)),
    clear: async () => window.localStorage.removeItem(key),
  };
}
