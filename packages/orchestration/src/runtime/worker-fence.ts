import type { ControlInbox, WorkerLease } from '../control-inbox.ts';
import type { DemoCall } from '@agent-console/contracts';
import type { EngineRpc, ExecutionGatewayPort } from './ports.ts';

const identifier = (name: string) => '"' + name.replaceAll('"', '""') + '"';

/** Connection-local guards protect every existing domain table, including indirect SQL writes. */
export function installWorkerWriteFence(inbox: ControlInbox, lease: WorkerLease, now = Date.now) {
  // These TEMP triggers belong only to the worker connection. API connections still enqueue controls.
  inbox.assertLease(lease);
  const db = inbox.db;
  db.function('fleet_worker_clock', now);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('orchestration_controls','orchestration_worker_lease')").all();
  const triggers: string[] = [];
  for (const row of tables) for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
    const trigger = `fleet_worker_guard_${String(row.name)}_${operation}`;
    // owner was validated by acquire(), but bind it via a SQL literal without assuming the caller.
    const owner = "'" + lease.owner.replaceAll("'", "''") + "'";
    if (!Number.isSafeInteger(lease.epoch) || lease.epoch < 1) throw Error('invalid_worker_epoch');
    db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS ${identifier(trigger)} BEFORE ${operation} ON main.${identifier(String(row.name))}
      BEGIN SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM orchestration_worker_lease WHERE singleton=1 AND owner=${owner}
        AND epoch=${lease.epoch} AND expires_at>fleet_worker_clock()
      ) THEN RAISE(ABORT,'worker_lease_lost') END; END`);
    triggers.push(trigger);
  }
  return () => { for (const trigger of triggers) db.exec(`DROP TRIGGER IF EXISTS temp.${identifier(trigger)}`); };
}

export function fenceEngineRpc(inbox: ControlInbox, lease: WorkerLease, rpc: EngineRpc): EngineRpc {
  return {
    online: () => { inbox.assertLease(lease); return rpc.online(); },
    async call(input: DemoCall) {
      inbox.assertLease(lease);
      const result = await rpc.call(input);
      inbox.assertLease(lease);
      return result;
    },
  };
}

export function fenceExecutionGateway(inbox: ControlInbox, lease: WorkerLease, gateway: ExecutionGatewayPort): ExecutionGatewayPort {
  return {
    online: (team, device) => { inbox.assertLease(lease); return gateway.online(team, device); },
    status: (team, device) => { inbox.assertLease(lease); return gateway.status(team, device); },
    async call(team, device, input) {
      inbox.assertLease(lease);
      const result = await gateway.call(team, device, input);
      inbox.assertLease(lease);
      return result;
    },
  };
}
