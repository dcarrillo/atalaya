import yaml from 'js-yaml';
import { isValidRegion } from '../utils/region.js';
import { parseSslTarget } from '../utils/target.js';
import type {
  Config,
  RawYamlConfig,
  Settings,
  Alert,
  Monitor,
  Incident,
  SslMonitor,
} from './types.js';

const envVarRegex = /\$\{([^\}]+)\}/gv;
const emailAddressPattern = /^[^\s\p{C}@<>,;:"()[\]\\]+@[^\s\p{C}@<>,;:"()[\]\\]+$/u;

function interpolateEnv(content: string, envVars: Record<string, string | undefined> = {}): string {
  return content.replaceAll(envVarRegex, (match, varName: string) => {
    const value = envVars[varName];
    return value !== undefined && value !== '' ? value : match;
  });
}

function applyDefaults(raw: RawYamlConfig): Config {
  const settings: Settings = {
    defaultRetries: raw.settings?.default_retries ?? 2,
    defaultRetryDelayMs: raw.settings?.default_retry_delay_ms ?? 1000,
    defaultTimeoutMs: raw.settings?.default_timeout_ms ?? 5000,
    defaultFailureThreshold: raw.settings?.default_failure_threshold ?? 2,
    title: raw.settings?.title ?? 'Atalaya Uptime Monitor',
  };

  const alerts: Alert[] = [];
  if (raw.alerts) {
    for (const a of raw.alerts) {
      if (!a.name) {
        throw new Error(`Alert missing required field 'name': ${JSON.stringify(a)}`);
      }
      if (!a.type) {
        throw new Error(`Alert missing required fields: ${JSON.stringify(a)}`);
      }
      const type = a.type;
      if (alerts.some(alert => alert.name === a.name)) {
        throw new Error(`Duplicate alert name: ${a.name}`);
      }
      if (type === 'email') {
        if (typeof a.from !== 'string' || !emailAddressPattern.test(a.from)) {
          throw new Error(`Email alert '${a.name}' requires a valid 'from' address`);
        }
        const rawRecipients = Array.isArray(a.to) ? a.to : [a.to];
        const recipients = rawRecipients.filter(
          (address): address is string =>
            typeof address === 'string' && emailAddressPattern.test(address)
        );
        if (recipients.length === 0 || recipients.length !== rawRecipients.length) {
          throw new Error(`Email alert '${a.name}' requires a valid 'to' address or list`);
        }
        if (typeof a.subject_template !== 'string' || !a.subject_template.trim()) {
          throw new Error(`Email alert '${a.name}' requires a 'subject_template'`);
        }
        if (typeof a.body_template !== 'string' || !a.body_template.trim()) {
          throw new Error(`Email alert '${a.name}' requires a 'body_template'`);
        }
        alerts.push({
          name: a.name,
          type,
          from: a.from,
          to: [...new Set(recipients)],
          subjectTemplate: a.subject_template,
          bodyTemplate: a.body_template,
        });
        continue;
      }
      if (type !== 'webhook') {
        throw new Error(`Unsupported alert type: ${type}`);
      }
      if (!a.url || !a.method || !a.body_template) {
        throw new Error(`Webhook alert missing required fields: ${a.name}`);
      }
      alerts.push({
        name: a.name,
        type: 'webhook',
        url: a.url,
        method: a.method ?? 'POST',
        headers: a.headers ?? {},
        bodyTemplate: a.body_template,
      });
    }
  }

  const monitors: Monitor[] = (raw.monitors ?? []).map(m => {
    // Validate region if provided
    if (m.region && !isValidRegion(m.region)) {
      console.warn(
        JSON.stringify({
          event: 'invalid_region',
          region: m.region,
          monitor: m.name,
        })
      );
    }

    const base = {
      name: m.name ?? '',
      target: m.target ?? '',
      timeoutMs: m.timeout_ms ?? settings.defaultTimeoutMs,
      retries: m.retries ?? settings.defaultRetries,
      retryDelayMs: m.retry_delay_ms ?? settings.defaultRetryDelayMs,
      failureThreshold: m.failure_threshold ?? settings.defaultFailureThreshold,
      alerts: m.alerts ?? [],
      region: m.region && isValidRegion(m.region) ? m.region : undefined,
      maintenance: Array.isArray(m.maintenance)
        ? m.maintenance.filter((w: any) => {
            if (
              !w ||
              typeof w !== 'object' ||
              typeof w.start !== 'string' ||
              typeof w.end !== 'string'
            )
              return false;
            const startMs = Date.parse(w.start);
            const endMs = Date.parse(w.end);
            if (
              isNaN(startMs) ||
              isNaN(endMs) ||
              !w.start.endsWith('Z') ||
              !w.end.endsWith('Z') ||
              endMs <= startMs
            ) {
              console.warn(
                JSON.stringify({
                  event: 'invalid_maintenance_window',
                  start: w.start,
                  end: w.end,
                  monitor: m.name,
                })
              );
              return false;
            }
            return true;
          })
        : undefined,
    };

    const type = (m.type as 'http' | 'tcp' | 'dns' | 'ssl') ?? 'http';

    switch (type) {
      case 'http': {
        return {
          ...base,
          type,
          method: m.method ?? '',
          expectedStatus: m.expected_status ?? 0,
          expectedBodyContains: m.expected_body_contains ?? '',
          headers: m.headers ?? {},
        };
      }

      case 'tcp': {
        return { ...base, type };
      }

      case 'dns': {
        return {
          ...base,
          type,
          recordType: m.record_type ?? '',
          expectedValues: m.expected_values ?? [],
        };
      }

      case 'ssl': {
        if (base.region) {
          console.warn(
            JSON.stringify({
              event: 'unsupported_ssl_region',
              region: base.region,
              monitor: m.name,
            })
          );
        }
        const targetPort = parseSslTarget(base.target)?.port;
        return {
          ...base,
          region: undefined,
          type,
          port: validPort(m.port ?? targetPort, m.name),
          warnDaysBeforeExpiry: validWarnDays(m.warn_days_before_expiry, m.name),
        } satisfies SslMonitor;
      }

      default: {
        const _exhaustive: never = type;
        throw new Error(`Unknown monitor type: ${String(_exhaustive)}`);
      }
    }
  });

  const incidents: Incident[] = (raw.incidents ?? [])
    .flatMap((entry): Incident[] => {
      const { time, description } = entry;
      if (
        typeof time !== 'string' ||
        time.length === 0 ||
        typeof description !== 'string' ||
        description.length === 0 ||
        !time.endsWith('Z') ||
        Number.isNaN(Date.parse(time))
      ) {
        console.warn(JSON.stringify({ event: 'invalid_incident', time, description }));
        return [];
      }
      return [{ time, description }];
    })
    .toSorted((a, b) => Date.parse(b.time) - Date.parse(a.time));

  return { settings, alerts, monitors, incidents };
}

const DEFAULT_SSL_PORT = 443;
const DEFAULT_SSL_WARN_DAYS = 14;

function validPort(port: number | undefined, monitorName: string | undefined): number {
  if (port === undefined) {
    return DEFAULT_SSL_PORT;
  }
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    console.warn(JSON.stringify({ event: 'invalid_ssl_port', port, monitor: monitorName }));
    return DEFAULT_SSL_PORT;
  }
  return port;
}

function validWarnDays(value: number | undefined, monitorName: string | undefined): number {
  if (value === undefined) {
    return DEFAULT_SSL_WARN_DAYS;
  }
  if (!Number.isFinite(value) || value < 0) {
    console.warn(JSON.stringify({ event: 'invalid_ssl_warn_days', value, monitor: monitorName }));
    return DEFAULT_SSL_WARN_DAYS;
  }
  return value;
}

export function parseConfig(yamlContent: string, env?: Record<string, string | undefined>): Config {
  const interpolated = interpolateEnv(yamlContent, env);
  const raw = yaml.load(interpolated) as RawYamlConfig;
  return applyDefaults(raw);
}
