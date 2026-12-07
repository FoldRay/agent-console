import { useEffect, useMemo, useSyncExternalStore } from "react";
import { api, errorText } from "./lib.ts";

export function createWorkbenchResource<T>(path: string) {
  let snapshot: { value: T | null; error: string } = { value: null, error: "" };
  let serialized: string | undefined;
  let sequence = 0;
  const listeners = new Set<() => void>();

  function publish(value: T | null, error: string) {
    if (value === snapshot.value && error === snapshot.error) return;
    snapshot = { value, error };
    for (const listener of listeners) listener();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    invalidate() { sequence++; },
    async refresh() {
      const request = ++sequence;
      try {
        const next = await api<T>(path);
        if (request !== sequence) return;
        const content = JSON.stringify(next);
        const value = content === serialized ? snapshot.value : next;
        serialized = content;
        publish(value, "");
      } catch (cause) {
        if (request === sequence) publish(snapshot.value, errorText(cause));
      }
    },
  };
}

export function useWorkbenchResource<T>(path: string, enabled = true, intervalMs = 1800) {
  const resource = useMemo(() => createWorkbenchResource<T>(path), [path]);
  const snapshot = useSyncExternalStore(resource.subscribe, resource.getSnapshot);
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await resource.refresh();
      if (!stopped) timer = setTimeout(poll, document.hidden ? Math.max(10000, intervalMs) : intervalMs);
    }
    void poll();
    return () => { stopped = true; resource.invalidate(); clearTimeout(timer); };
  }, [resource, enabled, intervalMs]);
  return { ...snapshot, refresh: resource.refresh };
}
