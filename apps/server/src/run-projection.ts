import type { DemoStore } from './demo-store.ts';

/** The API connection must never become a second owner of mutable run state. */
export function protectRunProjection(store: DemoStore) {
  for (const table of ['node_history_releases','event_retention_policies','event_body_expirations','artifact_expirations','artifact_node_releases','execution_evidence_stream','execution_control_evidence','execution_approval_evidence','observation_source_gap_stream','observation_source_gap_reports','observation_gap_scans','observation_gaps','observation_gap_history','observation_gap_backfill','observation_rechecks','observation_late_transfers','observation_sources','observation_source_history','observation_ranges','observation_seals','observation_incidents','observation_incident_history','demo_runs','demo_attempts','demo_events','demo_recovery_requests','demo_scheduler','external_jobs','external_job_events']) {
    for (const operation of ['INSERT','UPDATE','DELETE']) {
      store.db.exec(`CREATE TEMP TRIGGER api_readonly_${table}_${operation} BEFORE ${operation} ON main.${table}
        BEGIN SELECT RAISE(ABORT,'run_projection_readonly'); END`);
    }
  }
}
