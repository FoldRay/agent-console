import type { DatabaseSync } from 'node:sqlite';

let sequence = 0;
/** A nested domain operation may roll back itself, but never commit its caller's receipt. */
export function beginDomainTransaction(db: DatabaseSync) {
  const savepoint = db.isTransaction ? `fleet_domain_${++sequence}` : null;
  db.exec(savepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
  let active = true;
  return {
    commit() {
      if (!active) throw Error('domain_transaction_closed');
      db.exec(savepoint ? `RELEASE ${savepoint}` : 'COMMIT');
      active = false;
    },
    rollback() {
      if (!active) return;
      if (db.isTransaction) db.exec(savepoint ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
      active = false;
    }
  };
}
