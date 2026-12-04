// Bounded process-local cache with single-flight loads; errors are never cached.
const entries = new Map<string, { expires: number; value: Promise<unknown> }>();
export function cached<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
  const old = entries.get(key);
  if (old && old.expires > Date.now()) return old.value as Promise<T>;
  const value = Promise.resolve().then(load);
  const entry = { expires: Infinity, value };
  entries.delete(key); entries.set(key, entry);
  while (entries.size > 256) entries.delete(entries.keys().next().value!);
  value.then(() => { entry.expires = Date.now() + ttl; }, () => { if (entries.get(key) === entry) entries.delete(key); });
  return value;
}

// Like cached, but once a value exists it is returned at once, and an expired one starts one refresh in the
// background. Only the very first load is waited for; a failed refresh keeps the old value.
const staleEntries = new Map<string, { at: number; value: unknown; refreshing: Promise<unknown> | null }>();
export function stale<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
  const entry = staleEntries.get(key);
  const refresh = () => {
    const e = staleEntries.get(key);
    if (e?.refreshing) return e.refreshing as Promise<T>;
    const p = Promise.resolve().then(load).then((value) => {
      staleEntries.set(key, { at: Date.now(), value, refreshing: null });
      return value;
    }, (err) => {
      const cur = staleEntries.get(key);
      if (cur) cur.refreshing = null; else staleEntries.delete(key);
      throw err;
    });
    if (e) e.refreshing = p; else staleEntries.set(key, { at: 0, value: undefined, refreshing: p });
    return p;
  };
  if (!entry || entry.at === 0) return refresh();
  if (Date.now() - entry.at > ttl) refresh().catch(() => {});
  return Promise.resolve(entry.value as T);
}
