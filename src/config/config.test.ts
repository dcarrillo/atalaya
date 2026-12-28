import { describe, it, expect, vi } from 'vitest';
import { parseConfig } from './config.js';

describe('parseConfig', () => {
  it('parses basic YAML config', () => {
    const yaml = `
settings:
  default_retries: 3
  default_retry_delay_ms: 1000
  default_timeout_ms: 5000
  default_failure_threshold: 2

alerts:
  - name: "test-webhook"
    type: webhook
    url: "https://example.com/hook"
    method: POST
    headers:
      Content-Type: "application/json"
    body_template: '{"msg": "{{monitor.name}}"}'

monitors:
  - name: "test-http"
    type: http
    target: "https://example.com"
    method: GET
    expected_status: 200
    alerts: ["test-webhook"]
`;
    const config = parseConfig(yaml);

    expect(config.settings.defaultRetries).toBe(3);
    expect(config.alerts).toHaveLength(1);
    expect(config.alerts[0].name).toBe('test-webhook');
    expect(config.monitors).toHaveLength(1);
    expect(config.monitors[0].name).toBe('test-http');
  });

  it('applies defaults to monitors', () => {
    const yaml = `
settings:
  default_retries: 5
  default_timeout_ms: 3000

monitors:
  - name: "minimal"
    type: http
    target: "https://example.com"
`;
    const config = parseConfig(yaml);

    expect(config.monitors[0].retries).toBe(5);
    expect(config.monitors[0].timeoutMs).toBe(3000);
  });

  it('interpolates environment variables', () => {
    const yaml = `
alerts:
  - name: "secure"
    type: webhook
    url: "https://example.com"
    method: POST
    headers:
      Authorization: "Bearer \${TEST_SECRET}"
    body_template: "test"
`;
    const config = parseConfig(yaml, { TEST_SECRET: 'my-secret-value' });

    expect(config.alerts[0]).toMatchObject({
      type: 'webhook',
      headers: { Authorization: 'Bearer my-secret-value' },
    });
  });

  it('preserves unset env vars', () => {
    const yaml = `
alerts:
  - name: "test"
    type: webhook
    url: "https://example.com/\${UNDEFINED_VAR}/path"
    method: POST
    body_template: "test"
`;
    const config = parseConfig(yaml, {});

    expect(config.alerts[0]).toMatchObject({
      type: 'webhook',
      url: 'https://example.com/${UNDEFINED_VAR}/path',
    });
  });

  it('defaults webhook method to POST', () => {
    const yaml = `
alerts:
  - name: "test"
    type: webhook
    url: "https://example.com"
    method: POST
    body_template: "test"
`;
    const config = parseConfig(yaml);

    expect(config.alerts[0]).toMatchObject({ type: 'webhook', method: 'POST' });
  });

  it('should interpolate BASIC_AUTH_SECRET from env', () => {
    const yaml = `
alerts:
  - name: "secure"
    type: webhook
    url: "https://example.com"
    method: POST
    headers:
      Authorization: "Basic \${BASIC_AUTH_SECRET}"
    body_template: "test"
`;
    const config = parseConfig(yaml, { BASIC_AUTH_SECRET: 'dXNlcjpwYXNz' });

    expect(config.alerts[0]).toMatchObject({
      type: 'webhook',
      headers: { Authorization: 'Basic dXNlcjpwYXNz' },
    });
  });

  it.each(['ops@example.com', '[ops@example.com, ops@example.com]'])(
    'normalizes email recipients from %s',
    to => {
      const config = parseConfig(
        `
alerts:
  - name: ops
    type: email
    from: '\${EMAIL_FROM}'
    to: ${to}
    subject_template: '{{event}}'
    body_template: '{{monitor.name}}'
`,
        { EMAIL_FROM: 'alerts@example.com' }
      );
      expect(config.alerts).toEqual([
        {
          name: 'ops',
          type: 'email',
          from: 'alerts@example.com',
          to: ['ops@example.com'],
          subjectTemplate: '{{event}}',
          bodyTemplate: '{{monitor.name}}',
        },
      ]);
    }
  );

  it('rejects duplicate webhook names', () => {
    expect(() =>
      parseConfig(`
alerts:
  - name: ops
    type: webhook
    url: https://example.com/first
    method: POST
    body_template: outage
  - name: ops
    type: webhook
    url: https://example.com/second
    method: POST
    body_template: outage
`)
    ).toThrow('Duplicate alert name: ops');
  });

  it.each([
    ['to: []', "requires a valid 'to' address or list"],
    ['to: [ops@example.com, invalid]', "requires a valid 'to' address or list"],
    ['to: ops@example.com\n    subject_template: 123', "requires a 'subject_template'"],
    [
      'to: ops@example.com\n    subject_template: outage\n    body_template: ""',
      "requires a 'body_template'",
    ],
  ])('rejects invalid email config: %s', (fields, message) => {
    expect(() =>
      parseConfig(`
alerts:
  - name: ops
    type: email
    from: alerts@example.com
    ${fields}
`)
    ).toThrow(message);
  });

  it.each(['', 'from: invalid', 'from: [alerts@example.com]'])(
    'rejects a missing or invalid email sender: %s',
    from => {
      expect(() =>
        parseConfig(`
alerts:
  - name: ops
    type: email
    ${from}
    to: ops@example.com
    subject_template: outage
    body_template: test
`)
      ).toThrow("Email alert 'ops' requires a valid 'from' address");
    }
  );

  it('parses monitor headers', () => {
    const yaml = `
monitors:
  - name: "api-with-auth"
    type: http
    target: "https://api.example.com/health"
    headers:
      Authorization: "Bearer my-token"
      Accept: "application/json"
`;
    const config = parseConfig(yaml);

    expect(config.monitors[0].type).toBe('http');
    if (config.monitors[0].type === 'http') {
      expect(config.monitors[0].headers).toEqual({
        Authorization: 'Bearer my-token',
        Accept: 'application/json',
      });
    }
  });

  it('defaults monitor headers to empty object', () => {
    const yaml = `
monitors:
  - name: "no-headers"
    type: http
    target: "https://example.com"
`;
    const config = parseConfig(yaml);

    if (config.monitors[0].type === 'http') {
      expect(config.monitors[0].headers).toEqual({});
    }
  });

  it('interpolates env vars in monitor headers', () => {
    const yaml = `
monitors:
  - name: "secure-api"
    type: http
    target: "https://api.example.com"
    headers:
      Authorization: "Bearer \${API_TOKEN}"
`;
    const config = parseConfig(yaml, { API_TOKEN: 'secret-token' });

    if (config.monitors[0].type === 'http') {
      expect(config.monitors[0].headers.Authorization).toBe('Bearer secret-token');
    }
  });

  it('parses alerts array with webhook type', () => {
    const yaml = `
alerts:
  - name: test-webhook
    type: webhook
    url: https://example.com
    method: POST
    headers: {}
    body_template: 'test'
monitors:
  - name: test
    type: http
    target: https://example.com
    alerts: [test-webhook]
`;
    const config = parseConfig(yaml);
    expect(config.alerts).toHaveLength(1);
    expect(config.alerts[0].type).toBe('webhook');
  });

  it('parses title from settings', () => {
    const yaml = `
settings:
  title: "My Custom Status Page"
  default_retries: 3
  default_retry_delay_ms: 1000
  default_timeout_ms: 5000
  default_failure_threshold: 2

monitors:
  - name: "test-http"
    type: http
    target: "https://example.com"
`;
    const config = parseConfig(yaml);

    expect(config.settings.title).toBe('My Custom Status Page');
  });

  it('makes title optional', () => {
    const yaml = `
settings:
  default_retries: 3
  default_retry_delay_ms: 1000
  default_timeout_ms: 5000
  default_failure_threshold: 2

monitors:
  - name: "test-http"
    type: http
    target: "https://example.com"
`;
    const config = parseConfig(yaml);

    expect(config.settings.title).toBe('Atalaya Uptime Monitor');
  });

  it('handles empty settings with default title', () => {
    const yaml = 'monitors: []';
    const config = parseConfig(yaml);
    expect(config.settings.title).toBe('Atalaya Uptime Monitor');
  });

  it('parses expected_body_contains field', () => {
    const yaml = `
monitors:
  - name: "api-health"
    type: http
    target: "https://api.example.com/health"
    expected_body_contains: "healthy"
`;
    const config = parseConfig(yaml);

    expect(config.monitors).toHaveLength(1);
    if (config.monitors[0].type === 'http') {
      expect(config.monitors[0].expectedBodyContains).toBe('healthy');
    }
  });

  it('defaults expected_body_contains to empty string', () => {
    const yaml = `
monitors:
  - name: "no-body-check"
    type: http
    target: "https://example.com"
`;
    const config = parseConfig(yaml);

    expect(config.monitors).toHaveLength(1);
    if (config.monitors[0].type === 'http') {
      expect(config.monitors[0].expectedBodyContains).toBe('');
    }
  });

  it('parses incident timeline entries', () => {
    const yaml = `
incidents:
  - time: "2026-11-14T10:30:00Z"
    description: "Elevated latency on the API gateway."
  - time: "2026-11-13T08:00:00Z"
    description: "Scheduled database maintenance."
`;
    const config = parseConfig(yaml);

    expect(config.incidents).toHaveLength(2);
    expect(config.incidents[0].time).toBe('2026-11-14T10:30:00Z');
    expect(config.incidents[0].description).toBe('Elevated latency on the API gateway.');
    expect(config.incidents[1].description).toBe('Scheduled database maintenance.');
  });

  it('sorts incidents newest first', () => {
    const yaml = `
incidents:
  - time: "2026-11-12T08:00:00Z"
    description: "Older incident."
  - time: "2026-11-14T10:30:00Z"
    description: "Newer incident."
`;
    const config = parseConfig(yaml);

    expect(config.incidents[0].description).toBe('Newer incident.');
    expect(config.incidents[1].description).toBe('Older incident.');
  });

  it('drops invalid incident entries', () => {
    const yaml = `
incidents:
  - time: "2026-11-14T10:30:00Z"
    description: "Valid."
  - time: "not-a-time"
    description: "Invalid time."
  - time: "2026-11-13T08:00:00"
    description: "Missing Z."
  - time: "2026-11-12T08:00:00Z"
    description: ""
`;
    const config = parseConfig(yaml);

    expect(config.incidents).toHaveLength(1);
    expect(config.incidents[0].description).toBe('Valid.');
  });

  it('defaults incidents to empty array', () => {
    const config = parseConfig('monitors: []');
    expect(config.incidents).toEqual([]);
  });

  it('parses ssl monitors with defaults', () => {
    const config = parseConfig(`
monitors:
  - name: "example-cert"
    type: ssl
    target: "https://example.com"
`);

    expect(config.monitors).toHaveLength(1);
    expect(config.monitors[0]).toMatchObject({
      name: 'example-cert',
      type: 'ssl',
      target: 'https://example.com',
      port: 443,
      warnDaysBeforeExpiry: 14,
    });
  });

  it('parses ssl monitor overrides', () => {
    const config = parseConfig(`
monitors:
  - name: "example-cert"
    type: ssl
    target: "example.com"
    port: 8443
    warn_days_before_expiry: 30
`);

    expect(config.monitors[0]).toMatchObject({
      type: 'ssl',
      port: 8443,
      warnDaysBeforeExpiry: 30,
    });
  });

  it('falls back to defaults for invalid ssl port and warning window', () => {
    const config = parseConfig(`
monitors:
  - name: "bad-port"
    type: ssl
    target: "example.com"
    port: 70000
    warn_days_before_expiry: -5
`);

    expect(config.monitors[0]).toMatchObject({
      type: 'ssl',
      port: 443,
      warnDaysBeforeExpiry: 14,
    });
  });

  it.each([
    ['https://example.com:8443', 8443],
    ['example.com:8443', 8443],
  ])('derives the ssl port from target %s when port is omitted', (target, expectedPort) => {
    const config = parseConfig(`
monitors:
  - name: "cert"
    type: ssl
    target: "${target}"
`);

    expect(config.monitors[0]).toMatchObject({ type: 'ssl', port: expectedPort });
  });

  it('prefers the explicit ssl port over the target port', () => {
    const config = parseConfig(`
monitors:
  - name: "cert"
    type: ssl
    target: "https://example.com:8443"
    port: 443
`);

    expect(config.monitors[0]).toMatchObject({ type: 'ssl', port: 443 });
  });

  it('warns and clears region on ssl monitors', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config = parseConfig(`
monitors:
  - name: "cert"
    type: ssl
    target: "example.com"
    region: "weur"
`);

    expect(config.monitors[0].region).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({ event: 'unsupported_ssl_region', region: 'weur', monitor: 'cert' })
    );
    warn.mockRestore();
  });
});
