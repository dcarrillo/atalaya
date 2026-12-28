export type Settings = {
  defaultRetries: number;
  defaultRetryDelayMs: number;
  defaultTimeoutMs: number;
  defaultFailureThreshold: number;
  title?: string;
};

export type Incident = {
  /** ISO 8601 UTC timestamp (with trailing 'Z') for this timeline entry. */
  time: string;
  /** Free-text description of the incident. */
  description: string;
};

type AlertBase = { name: string };

export type WebhookAlert = AlertBase & {
  type: 'webhook';
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyTemplate: string;
};

export type EmailAlert = AlertBase & {
  type: 'email';
  from: string;
  to: string[];
  subjectTemplate: string;
  bodyTemplate: string;
};

export type Alert = WebhookAlert | EmailAlert;

interface MonitorBase {
  /**
   * List of maintenance windows. If now is >= start and < end,
   * monitor is treated as "maintenance". Times must be ISO8601 UTC (with 'Z').
   */
  maintenance?: { start: string; end: string }[];
  name: string;
  target: string;
  timeoutMs: number;
  retries: number;
  retryDelayMs: number;
  failureThreshold: number;
  alerts: string[];
  region?: string; // Cloudflare region code for regional checks
}

export interface HttpMonitor extends MonitorBase {
  type: 'http';
  method: string;
  expectedStatus: number;
  expectedBodyContains: string;
  headers: Record<string, string>;
}

export interface TcpMonitor extends MonitorBase {
  type: 'tcp';
}

export interface DnsMonitor extends MonitorBase {
  type: 'dns';
  recordType: string;
  expectedValues: string[];
}

export interface SslMonitor extends MonitorBase {
  type: 'ssl';
  port: number;
  warnDaysBeforeExpiry: number;
}

export type Monitor = HttpMonitor | TcpMonitor | DnsMonitor | SslMonitor;

export type Config = {
  settings: Settings;
  alerts: Alert[];
  monitors: Monitor[];
  incidents: Incident[];
};

export type RawYamlConfig = {
  settings?: {
    default_retries?: number;
    default_retry_delay_ms?: number;
    default_timeout_ms?: number;
    default_failure_threshold?: number;
    title?: string; // New optional field
  };
  alerts?: Array<{
    type?: string;
    name?: string;
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    from?: string;
    to?: string | string[];
    subject_template?: string;
    body_template?: string;
  }>;
  monitors?: Array<{
    name?: string;
    type?: string;
    target?: string;
    method?: string;
    expected_status?: number;
    expected_body_contains?: string;
    headers?: Record<string, string>;
    record_type?: string;
    expected_values?: string[];
    port?: number;
    warn_days_before_expiry?: number;
    timeout_ms?: number;
    retries?: number;
    retry_delay_ms?: number;
    failure_threshold?: number;
    alerts?: string[];
    region?: string; // Cloudflare region code for regional checks
    maintenance?: { start: string; end: string }[];
  }>;
  incidents?: Array<{
    time?: string;
    description?: string;
  }>;
};
