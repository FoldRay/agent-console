import { useSyncExternalStore } from "react";
import { isWorkbenchPath } from "@agent-console/contracts";

const changed = "fleet-route-change";
export const currentPath = () => location.pathname + location.search;
const currentRoute = () => (location.pathname.slice(1).replace(/\/$/, "") || "supervisors") + location.search;
export function subscribeRoute(listener: () => void) {
  window.addEventListener(changed, listener);
  return () => window.removeEventListener(changed, listener);
}
export const useWorkbenchRoute = () => useSyncExternalStore(subscribeRoute, currentRoute);

// Accept a local page and its query only, including a bookmark made by the old router.
function workbenchPath(value: string): string | null {
  const path = value.startsWith("#") ? "/" + value.slice(1) : value;
  if (!isWorkbenchPath(path.split("?")[0]!) || path.includes("#")) return null;
  const url = new URL(path, location.origin);
  return url.origin === location.origin && isWorkbenchPath(url.pathname) ? url.pathname + url.search : null;
}

let lastPath: string | undefined;
function publishLocation() {
  const path = currentPath();
  if (path === lastPath) return;
  lastPath = path;
  window.dispatchEvent(new Event(changed));
}

function navigate(path: string, replace: boolean, state: unknown) {
  const target = workbenchPath(path);
  if (!target || target === currentPath() && !location.hash) return;
  if (replace) history.replaceState(state, "", target);
  else history.pushState(state, "", target);
  publishLocation();
}
export function pushRoute(route: string) { navigate("/" + route, false, null); }
export function replaceRoute(route: string) { navigate("/" + route, true, history.state); }
export function openRunRoute(route: string) {
  navigate("/" + route, false, {fleetSource: currentRoute().split("?")[0]});
}

export function installWorkbenchRouting() {
  function locationChanged() {
    const legacy = location.hash && workbenchPath(location.hash);
    if (legacy) history.replaceState(history.state, "", legacy);
    publishLocation();
  }
  locationChanged();
  window.addEventListener("popstate", locationChanged);
  window.addEventListener("hashchange", locationChanged);
  document.addEventListener("click", event => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!(link instanceof HTMLAnchorElement) || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
    const url = new URL(link.href);
    if (url.origin !== location.origin || url.hash || !isWorkbenchPath(url.pathname)) return;
    event.preventDefault();
    const route = url.pathname.slice(1) + url.search;
    if (url.pathname.startsWith("/run/")) openRunRoute(route);
    else pushRoute(route);
  });
}

export function taskTerminalPath(runId:string,taskId:string,attemptId?:string) {
  const query = new URLSearchParams({task:taskId,view:'terminal'});
  if (attemptId) query.set('attempt',attemptId);
  return '/run/'+encodeURIComponent(runId)+'?'+query;
}

export function runIdFromRoute(base: string) {
  if (!base.startsWith("run/")) return "";
  const segment = base.slice(4);
  try { return decodeURIComponent(segment); }
  catch { return segment; }
}

export function runSource(): string | undefined {
  return history.state?.fleetSource;
}

export function setPageFilter(route: string, query: URLSearchParams, key: string, value: string, defaultValue: string) {
  if (key !== "page") query.delete("page");
  if (value === defaultValue) query.delete(key);
  else query.set(key, value);
  replaceRoute(query.size ? `${route}?${query}` : route);
}
