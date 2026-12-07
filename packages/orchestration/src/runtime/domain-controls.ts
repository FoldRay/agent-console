import { ControlInbox } from '../control-inbox.ts';
import type { ControlReceipt, ControlRequest, JsonValue, WorkerLease } from '../control-inbox.ts';
import type { DemoStore } from './demo-store.ts';
import { requestContext } from './request-context.ts';

/** Apply only between engine turns: no async continuation may retain uncommitted run objects. */
export function applyDomainControl(
  store: DemoStore,
  inbox: ControlInbox,
  lease: WorkerLease,
  handler: (request: ControlRequest) => JsonValue,
  authorize: (request: ControlRequest) => void,
): ControlReceipt | null {
  if (store.db !== inbox.db) throw Error('control_database_mismatch');
  const before = structuredClone([...store.runs.entries()]);
  const restore = () => {
    store.runs.clear();
    for (const [id, run] of before) store.runs.set(id, run);
  };
  try {
    const result = inbox.applyNext(lease, request => requestContext.run({
      actor: request.actorId,
      authorize: () => authorize(request),
    }, () => {
      authorize(request);
      return handler(request);
    }));
    if (result?.state === 'rejected') restore();
    return result;
  } catch (error) { restore(); throw error; }
}
