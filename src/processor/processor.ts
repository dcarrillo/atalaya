import type { Config, Monitor } from '../config/types.js';
import type {
  CheckResult,
  MonitorState,
  Actions,
  DbWrite,
  AlertCall,
  StateUpdate,
} from './types.js';
import { isInMaintenance } from '../utils/maintenance.js';

export function processResults(
  results: CheckResult[],
  states: MonitorState[],
  config: Config
): Actions {
  const monitorMap = new Map<string, Monitor>();
  for (const m of config.monitors) {
    monitorMap.set(m.name, m);
  }

  const stateMap = new Map<string, MonitorState>();
  for (const s of states) {
    stateMap.set(s.monitor_name, s);
  }

  const now = Math.floor(Date.now() / 1000);
  const actions: Actions = {
    dbWrites: [],
    alerts: [],
    stateUpdates: [],
  };

  for (const result of results) {
    const monitor = monitorMap.get(result.name);
    if (!monitor) {
      continue;
    }
    // Maintenance check
    const inMaintenance = isInMaintenance(monitor.maintenance, new Date());

    const state = stateMap.get(result.name) ?? {
      monitor_name: result.name,
      current_status: 'up' as const,
      consecutive_failures: 0,
      last_status_change: 0,
      last_checked: 0,
    };

    const dbWrite: DbWrite = {
      monitorName: result.name,
      checkedAt: now,
      status: result.status,
      responseTimeMs: result.responseTimeMs,
      errorMessage: result.error,
      attempts: result.attempts,
    };
    actions.dbWrites.push(dbWrite);

    const newState: StateUpdate = {
      monitorName: result.name,
      currentStatus: inMaintenance ? 'maintenance' : state.current_status,
      consecutiveFailures: state.consecutive_failures,
      lastStatusChange: state.last_status_change,
      lastChecked: now,
    };

    // Only update downtime/failure/recovery/alerts logic if not in maintenance
    if (inMaintenance) {
      // Alert suppression: no alerts for down or recovery
      // But downtime is recorded (dbWrite above)
      // State persists in 'maintenance', reset nothing
      actions.stateUpdates.push(newState);
      continue;
    }

    let alertType: AlertCall['alertType'] | undefined;
    if (result.status === 'down') {
      newState.consecutiveFailures = state.consecutive_failures + 1;
      if (
        newState.consecutiveFailures >= monitor.failureThreshold &&
        state.current_status === 'up'
      ) {
        newState.currentStatus = 'down';
        newState.lastStatusChange = now;

        alertType = 'down';
      }
    } else {
      newState.consecutiveFailures = 0;
      newState.currentStatus = 'up';
      if (state.current_status === 'down') {
        newState.lastStatusChange = now;
        alertType = 'recovery';
      }
    }

    if (alertType) {
      const downtimeDurationSeconds =
        alertType === 'recovery' && state.last_status_change > 0
          ? Math.max(0, now - state.last_status_change)
          : 0;
      for (const alertName of monitor.alerts) {
        actions.alerts.push({
          alertName,
          monitorName: result.name,
          alertType,
          error: alertType === 'down' ? result.error : '',
          timestamp: now,
          responseTimeMs: result.responseTimeMs,
          attempts: result.attempts,
          consecutiveFailures: newState.consecutiveFailures,
          downtimeDurationSeconds,
        });
      }
    }
    actions.stateUpdates.push(newState);
  }

  return actions;
}
