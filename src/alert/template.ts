import type { Monitor } from '../config/types.js';
import type { AlertCall } from '../processor/types.js';
import { statusEmoji } from '../utils/status-emoji.js';
import type { TemplateData } from './types.js';

const templateRegex = /\{\{([^\}]+)\}\}/gv;

type Escape = (value: string) => string;

const resolvers = new Map<string, (data: TemplateData, escape: Escape) => string>([
  ['event', (data, escape) => escape(data.event)],
  ['monitor.name', (data, escape) => escape(data.monitor.name)],
  ['monitor.type', (data, escape) => escape(data.monitor.type)],
  ['monitor.target', (data, escape) => escape(data.monitor.target)],
  ['status.current', (data, escape) => escape(data.status.current)],
  ['status.previous', (data, escape) => escape(data.status.previous)],
  ['status.emoji', (data, escape) => escape(statusEmoji(data.status.current))],
  ['status.consecutive_failures', data => String(data.status.consecutiveFailures)],
  ['status.last_status_change', (data, escape) => escape(data.status.lastStatusChange)],
  ['status.downtime_duration_seconds', data => String(data.status.downtimeDurationSeconds)],
  ['check.timestamp', (data, escape) => escape(data.check.timestamp)],
  ['check.response_time_ms', data => String(data.check.responseTimeMs)],
  ['check.attempts', data => String(data.check.attempts)],
  ['check.error', (data, escape) => escape(data.check.error)],
]);

export function createTemplateData(monitor: Monitor, alert: AlertCall): TemplateData {
  const { alertType } = alert;
  // Alerts are emitted by the check that changed the monitor's status.
  const timestamp = new Date(alert.timestamp * 1000).toISOString();
  return {
    event: `monitor.${alertType}`,
    monitor: {
      name: monitor.name,
      type: monitor.type,
      target: monitor.target,
    },
    status: {
      current: alertType,
      previous: alertType === 'down' ? 'up' : 'down',
      consecutiveFailures: alert.consecutiveFailures,
      lastStatusChange: timestamp,
      downtimeDurationSeconds: alert.downtimeDurationSeconds,
    },
    check: {
      timestamp,
      responseTimeMs: alert.responseTimeMs,
      attempts: alert.attempts,
      error: alert.error,
    },
  };
}

export function renderTemplate(
  template: string,
  data: TemplateData,
  escape: Escape = value => value
): string {
  return template.replaceAll(templateRegex, (_match, key: string) => {
    const resolve = resolvers.get(key.trim());
    return resolve ? resolve(data, escape) : '';
  });
}
