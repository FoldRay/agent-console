// Both the HTML entry point and the browser router accept this set of page paths.
export function isWorkbenchPath(path: string): boolean {
  return path === '/' || /^\/(?:supervisors|workflows|roles|runs|nodes|terminals|run\/[^/\\?#\s]+)\/?$/.test(path);
}
