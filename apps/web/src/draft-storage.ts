// Keep existing tab drafts and pending request IDs when upgrading from the single local owner.
export const storageKey = (key: string) => 'fleet:owner:local:' + key;
const temporaryEdits = new Map<string,string>();
const storageListeners = new Set<() => void>();
export const temporaryEditsPresent = () => temporaryEdits.size > 0;
export function subscribeToStorage(listener: () => void) {
  storageListeners.add(listener);
  return () => { storageListeners.delete(listener); };
}
function publishStorageChange() {
  queueMicrotask(() => { for (const notify of storageListeners) notify(); });
}
export function readEdit(key: string): string | null {
  const scoped = storageKey(key);
  if (temporaryEdits.has(scoped)) return temporaryEdits.get(scoped)!;
  try { return sessionStorage.getItem(scoped); } catch { return null; }
}
export function persistEdit(key: string, value: string) {
  const scoped = storageKey(key);
  const wasTemporary = temporaryEditsPresent();
  try {
    sessionStorage.setItem(scoped,value);
    temporaryEdits.delete(scoped);
  } catch {
    temporaryEdits.set(scoped,value);
  }
  if (wasTemporary !== temporaryEditsPresent()) publishStorageChange();
}
