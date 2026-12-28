import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as db from './db.js';
import type { Env } from './types.js';
import { interpolateSecrets } from './utils/interpolate.js';

// Mock Cloudflare-specific modules that can't be resolved in Node.js
vi.mock('cloudflare:sockets', () => ({
  connect: vi.fn(),
}));

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {},
}));

// Mock the auth module
vi.mock('./lib/auth.js', () => ({
  checkAuth: vi.fn().mockResolvedValue(undefined),
}));

// Mock the Astro SSR app (build artifact won't exist during tests)
const astroFetchMock = vi.fn().mockResolvedValue(new Response('<html>OK</html>', { status: 200 }));
vi.mock('../status-page/dist/server/index.mjs', () => ({
  default: {
    fetch: astroFetchMock,
  },
}));

describe('worker fetch handler', () => {
  async function getWorker() {
    const mod = await import('./index.js');
    return mod.default;
  }

  const mockEnv = {
    DB: {},
    ASSETS: {
      fetch: vi.fn().mockResolvedValue(new Response('Not Found', { status: 404 })),
    },
  } as any;

  const mockCtx = {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
    props: vi.fn(),
  } as unknown as ExecutionContext;

  it('should delegate to Astro SSR for GET /', async () => {
    const worker = await getWorker();
    const request = new Request('https://example.com/');
    const response = await worker.fetch(request, mockEnv, mockCtx);

    expect(response.status).toBe(200);
  });

  it('should return 401 when auth fails', async () => {
    const { checkAuth } = await import('./lib/auth.js');
    vi.mocked(checkAuth).mockResolvedValueOnce(
      new Response('Unauthorized', {
        status: 401,
        headers: { 'WWW-Authenticate': 'Basic realm="Status Page"' },
      })
    );

    const worker = await getWorker();
    const request = new Request('https://example.com/');
    const response = await worker.fetch(request, mockEnv, mockCtx);

    expect(response.status).toBe(401);
  });

  describe('caching headers', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('should set Cache-Control: public when STATUS_PUBLIC is true', async () => {
      const worker = await getWorker();
      const request = new Request('https://example.com/');
      const envWithPublic = { ...mockEnv, STATUS_PUBLIC: 'true' };

      const response = await worker.fetch(request, envWithPublic, mockCtx);

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('public, max-age=60');
    });

    it('should set Cache-Control: private when STATUS_PUBLIC is not true', async () => {
      const worker = await getWorker();
      const request = new Request('https://example.com/');
      const envWithoutPublic = { ...mockEnv, STATUS_PUBLIC: 'false' };

      const response = await worker.fetch(request, envWithoutPublic, mockCtx);

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      expect(response.headers.get('Vary')).toBe('Authorization');
    });

    it('should set Cache-Control: private when STATUS_PUBLIC is undefined', async () => {
      const worker = await getWorker();
      const request = new Request('https://example.com/');
      const envWithoutPublic = { ...mockEnv };
      delete envWithoutPublic.STATUS_PUBLIC;

      const response = await worker.fetch(request, envWithoutPublic, mockCtx);

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      expect(response.headers.get('Vary')).toBe('Authorization');
    });

    it('should not set Cache-Control for non-GET requests', async () => {
      const worker = await getWorker();
      const request = new Request('https://example.com/', { method: 'POST' });
      const envWithPublic = { ...mockEnv, STATUS_PUBLIC: 'true' };

      const response = await worker.fetch(request, envWithPublic, mockCtx);

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBeNull();
    });

    it('should not set Cache-Control for error responses', async () => {
      const worker = await getWorker();
      const request = new Request('https://example.com/');
      const envWithPublic = { ...mockEnv, STATUS_PUBLIC: 'true' };

      astroFetchMock.mockResolvedValueOnce(new Response('Error', { status: 500 }));

      const response = await worker.fetch(request, envWithPublic, mockCtx);

      expect(response.status).toBe(500);
      expect(response.headers.get('Cache-Control')).toBeNull();

      astroFetchMock.mockResolvedValue(new Response('<html>OK</html>', { status: 200 }));
    });
  });
});

describe('interpolateSecrets', () => {
  it('should interpolate any secret from env object', () => {
    const configYaml = 'auth: ${MY_SECRET}';
    const env = {
      MY_SECRET: 'secret123',
    };

    const result = interpolateSecrets(configYaml, env);
    expect(result).toBe('auth: secret123');
  });

  it('should handle multiple interpolations', () => {
    const configYaml = `
      auth: \${API_KEY}
      url: \${API_URL}
      token: \${ACCESS_TOKEN}
    `;
    const env = {
      API_KEY: 'key123',
      API_URL: 'https://api.example.com',
      ACCESS_TOKEN: 'token456',
    };

    const result = interpolateSecrets(configYaml, env);
    expect(result).toContain('auth: key123');
    expect(result).toContain('url: https://api.example.com');
    expect(result).toContain('token: token456');
  });

  it('should leave unmatched variables as-is', () => {
    const configYaml = 'auth: ${UNKNOWN_SECRET}';
    const env = {
      MY_SECRET: 'secret123',
    };

    const result = interpolateSecrets(configYaml, env);

    expect(result).toBe('auth: ${UNKNOWN_SECRET}');
  });

  it('should handle empty env values', () => {
    const configYaml = 'auth: ${EMPTY_SECRET}';
    const env = {
      EMPTY_SECRET: '',
    };

    const result = interpolateSecrets(configYaml, env);
    expect(result).toBe('auth: ');
  });

  it('should handle undefined env values', () => {
    const configYaml = 'auth: ${UNDEFINED_SECRET}';
    const env = {
      // No UNDEFINED_SECRET key
    };

    const result = interpolateSecrets(configYaml, env);

    expect(result).toBe('auth: ${UNDEFINED_SECRET}');
  });

  it('should handle complex YAML with mixed content', () => {
    const configYaml = `
      monitors:
        - name: API Check
          type: http
          url: \${API_URL}/health
          headers:
            Authorization: Bearer \${API_TOKEN}
          expectedStatus: 200
      notifications:
        - type: webhook
          url: \${WEBHOOK_URL}
          auth: \${WEBHOOK_AUTH}
    `;
    const env = {
      API_URL: 'https://api.example.com',
      API_TOKEN: 'token123',
      WEBHOOK_URL: 'https://hooks.example.com',
      WEBHOOK_AUTH: 'basic auth',
    };

    const result = interpolateSecrets(configYaml, env);
    expect(result).toContain('url: https://api.example.com/health');
    expect(result).toContain('Authorization: Bearer token123');
    expect(result).toContain('url: https://hooks.example.com');
    expect(result).toContain('auth: basic auth');
  });

  it('should handle special characters in variable names', () => {
    const configYaml = 'auth: ${MY-SECRET_KEY}';
    const env = {
      'MY-SECRET_KEY': 'value123',
    };

    const result = interpolateSecrets(configYaml, env);
    expect(result).toBe('auth: value123');
  });
});

describe('scheduled email alerts', () => {
  const config = `
settings:
  default_retries: 0
alerts:
  - name: ops
    type: email
    from: alerts@example.com
    to: [first@example.com, second@example.com]
    subject_template: '{{event}}: {{monitor.name}}'
    body_template: |
      {{monitor.name}}
      {{check.error}}
      {{status.consecutive_failures}} failures, {{check.attempts}} attempts, {{check.response_time_ms}} ms
      {{status.last_status_change}} ({{status.downtime_duration_seconds}} seconds down)
  - name: webhook
    type: webhook
    url: https://hooks.example.com/alert
    method: POST
    body_template: |
      {"monitor":"{{monitor.name}}","failures":{{status.consecutive_failures}},"attempts":{{check.attempts}},"responseTimeMs":{{check.response_time_ms}},"changedAt":"{{status.last_status_change}}","downtime":{{status.downtime_duration_seconds}}}
monitors:
  - name: 'API "public"'
    target: https://example.com/health
    alerts: [ops, webhook]
`;
  const immediateConfig = config.replace(
    '  default_retries: 0',
    '  default_retries: 0\n  default_failure_threshold: 1'
  );
  const monitorName = 'API "public"';
  const send = vi.fn();
  const fetchMock = vi.fn();
  const env: Env = {
    DB: {} as D1Database,
    MONITORS_CONFIG: config,
    EMAIL: { send },
  };
  const scheduled = { cron: '* * * * *', scheduledTime: 0, noRetry: vi.fn() };
  const ctx = {} as ExecutionContext;

  beforeEach(() => {
    send.mockReset().mockResolvedValue({ messageId: 'message-id' });
    fetchMock.mockReset().mockImplementation((url: string) => {
      const status = url === 'https://example.com/health' ? 503 : 200;
      return Promise.resolve(new Response(null, { status }));
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(db, 'getMonitorStates').mockResolvedValue([]);
    vi.spyOn(db, 'writeCheckResults').mockResolvedValue(undefined);
    vi.spyOn(db, 'updateMonitorStates').mockResolvedValue(undefined);
    vi.spyOn(db, 'recordAlert').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses the failure threshold and sends outage and recovery notices alongside webhooks', async () => {
    const { default: worker } = await import('./index.js');
    let now = Date.parse('2026-12-13T12:00:00Z');
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    fetchMock.mockImplementation((url: string) => {
      if (url === 'https://example.com/health') {
        now += 37;
        return Promise.resolve(new Response(null, { status: 503 }));
      }
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    await worker.scheduled(scheduled, env, ctx);
    expect(send).not.toHaveBeenCalled();
    expect(db.recordAlert).not.toHaveBeenCalled();

    vi.mocked(db.getMonitorStates).mockResolvedValue([
      {
        monitor_name: monitorName,
        current_status: 'up',
        consecutive_failures: 1,
        last_status_change: 0,
        last_checked: 0,
      },
    ]);
    await worker.scheduled(scheduled, env, ctx);
    const outageText = `${monitorName}
Expected 2xx/3xx status, got 503
2 failures, 1 attempts, 37 ms
2026-12-13T12:00:00.000Z (0 seconds down)
`;
    expect(send.mock.calls).toEqual([
      [
        {
          from: 'alerts@example.com',
          to: 'first@example.com',
          subject: `monitor.down: ${monitorName}`,
          text: outageText,
        },
      ],
      [
        {
          from: 'alerts@example.com',
          to: 'second@example.com',
          subject: `monitor.down: ${monitorName}`,
          text: outageText,
        },
      ],
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://hooks.example.com/alert',
      expect.objectContaining({
        body: `${JSON.stringify({
          monitor: monitorName,
          failures: 2,
          attempts: 1,
          responseTimeMs: 37,
          changedAt: '2026-12-13T12:00:00.000Z',
          downtime: 0,
        })}\n`,
      })
    );
    expect(db.recordAlert).toHaveBeenCalledWith(env.DB, monitorName, 'down', 'ops', true);
    expect(db.recordAlert).toHaveBeenCalledWith(env.DB, monitorName, 'down', 'webhook', true);

    vi.mocked(db.getMonitorStates).mockResolvedValue([
      {
        monitor_name: monitorName,
        current_status: 'down',
        consecutive_failures: 2,
        last_status_change: Math.floor(now / 1000),
        last_checked: 0,
      },
    ]);
    now += 60_000;
    fetchMock.mockImplementationOnce(() => {
      now += 18;
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    await worker.scheduled(scheduled, env, ctx);
    expect(send).toHaveBeenCalledTimes(4);
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        subject: `monitor.recovery: ${monitorName}`,
        text: `${monitorName}

0 failures, 1 attempts, 18 ms
2026-12-13T12:01:00.000Z (60 seconds down)
`,
      })
    );
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://hooks.example.com/alert',
      expect.objectContaining({
        body: `${JSON.stringify({
          monitor: monitorName,
          failures: 0,
          attempts: 1,
          responseTimeMs: 18,
          changedAt: '2026-12-13T12:01:00.000Z',
          downtime: 60,
        })}\n`,
      })
    );
    expect(db.recordAlert).toHaveBeenCalledWith(env.DB, monitorName, 'recovery', 'ops', true);
  });

  it('logs and records an undefined alert without interrupting other alerts', async () => {
    const { default: worker } = await import('./index.js');
    const log = vi.spyOn(console, 'error');
    const missingAlertConfig = immediateConfig.replace('[ops, webhook]', '[missing, ops, webhook]');
    await worker.scheduled(scheduled, { ...env, MONITORS_CONFIG: missingAlertConfig }, ctx);

    expect(log).toHaveBeenCalledWith(
      JSON.stringify({ event: 'alert_not_found', alert: 'missing', monitor: monitorName })
    );
    expect(db.recordAlert).toHaveBeenCalledWith(env.DB, monitorName, 'down', 'missing', false);
    expect(db.recordAlert).toHaveBeenCalledWith(env.DB, monitorName, 'down', 'ops', true);
    expect(db.recordAlert).toHaveBeenCalledWith(env.DB, monitorName, 'down', 'webhook', true);
  });

  it('sends recipients concurrently in batches and logs partial acceptance', async () => {
    const { default: worker } = await import('./index.js');
    const log = vi.spyOn(console, 'warn');
    let startedInFirstBatch = 0;
    send.mockImplementationOnce(async () => {
      await Promise.resolve();
      startedInFirstBatch = send.mock.calls.length;
      throw Object.assign(new Error('Unverified: first@example.com'), {
        code: 'E_RECIPIENT_PLAN_RESTRICTED',
      });
    });
    const fourRecipients = immediateConfig.replace(
      'second@example.com]',
      'second@example.com, third@example.com, fourth@example.com]'
    );
    await worker.scheduled(scheduled, { ...env, MONITORS_CONFIG: fourRecipients }, ctx);

    expect(startedInFirstBatch).toBe(3);
    expect(send).toHaveBeenCalledTimes(4);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ to: 'fourth@example.com' }));
    expect(db.recordAlert).toHaveBeenCalledWith(env.DB, monitorName, 'down', 'ops', false);
    expect(db.recordAlert).toHaveBeenCalledWith(env.DB, monitorName, 'down', 'webhook', true);
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'email_send_partial',
        alert: 'ops',
        monitor: monitorName,
        accepted: 3,
        failed: 1,
        messageIds: ['message-id', 'message-id', 'message-id'],
        errorCodes: ['E_RECIPIENT_PLAN_RESTRICTED'],
      })
    );
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('first@example.com'));
  });

  it('records an unexpected email dispatch error and continues with later alerts', async () => {
    const email = await import('./alert/email.js');
    vi.spyOn(email, 'sendEmail').mockRejectedValueOnce(new Error('Unexpected render error'));
    const log = vi.spyOn(console, 'error');
    const { default: worker } = await import('./index.js');
    const twoMonitors = `${immediateConfig}  - name: Backup API
    target: https://example.com/health
    alerts: [ops]
`;
    await worker.scheduled(scheduled, { ...env, MONITORS_CONFIG: twoMonitors }, ctx);

    expect(log).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'email_dispatch_error',
        alert: 'ops',
        monitor: monitorName,
        error: 'Unexpected render error',
      })
    );
    expect(db.recordAlert).toHaveBeenCalledWith(env.DB, monitorName, 'down', 'ops', false);
    expect(db.recordAlert).toHaveBeenCalledWith(env.DB, 'Backup API', 'down', 'ops', true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('uses the sender configured for each email alert', async () => {
    const { default: worker } = await import('./index.js');
    const twoSenders = immediateConfig
      .replace(
        '  - name: webhook',
        `  - name: backup
    type: email
    from: backup@example.com
    to: backup-ops@example.com
    subject_template: '{{event}}'
    body_template: '{{monitor.name}}'
  - name: webhook`
      )
      .replace('[ops, webhook]', '[ops, backup, webhook]');
    await worker.scheduled(scheduled, { ...env, MONITORS_CONFIG: twoSenders }, ctx);

    expect(send.mock.calls.map(([message]) => [message.from, message.to])).toEqual([
      ['alerts@example.com', 'first@example.com'],
      ['alerts@example.com', 'second@example.com'],
      ['backup@example.com', 'backup-ops@example.com'],
    ]);
  });

  it('records a failed email alert when the email binding is missing', async () => {
    const { default: worker } = await import('./index.js');
    await worker.scheduled(
      scheduled,
      { ...env, EMAIL: undefined, MONITORS_CONFIG: immediateConfig },
      ctx
    );

    expect(send).not.toHaveBeenCalled();
    expect(db.recordAlert).toHaveBeenCalledWith(env.DB, monitorName, 'down', 'ops', false);
    expect(db.recordAlert).toHaveBeenCalledWith(env.DB, monitorName, 'down', 'webhook', true);
  });

  it('rejects a multiline rendered subject without sending mail', async () => {
    const { default: worker } = await import('./index.js');
    const multilineConfig = immediateConfig.replace(
      "'{{event}}: {{monitor.name}}'",
      '"{{event}}\\n{{monitor.name}}"'
    );
    await worker.scheduled(scheduled, { ...env, MONITORS_CONFIG: multilineConfig }, ctx);

    expect(send).not.toHaveBeenCalled();
    expect(db.recordAlert).toHaveBeenCalledWith(env.DB, monitorName, 'down', 'ops', false);
  });
});

describe('scheduled SSL check routing', () => {
  const SSL_CRON = '15 3 * * *';
  const DOMAINEE_URL = 'https://api.domainee.dev/v1/tools/ssl-check?host=cert.example.com&port=443';

  const config = `
settings:
  default_retries: 0
  default_failure_threshold: 1
alerts:
  - name: webhook
    type: webhook
    url: https://hooks.example.com/alert
    method: POST
    body_template: '{"monitor":"{{monitor.name}}"}'
monitors:
  - name: http-check
    type: http
    target: https://http.example.com/
    method: GET
    expected_status: 200
    alerts: [webhook]
  - name: cert-check
    type: ssl
    target: https://cert.example.com
    port: 443
    warn_days_before_expiry: 14
    retries: 0
    failure_threshold: 1
    alerts: [webhook]
`;

  const env: Env = {
    DB: {} as D1Database,
    MONITORS_CONFIG: config,
  };
  const ctx = {} as ExecutionContext;
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset().mockImplementation((url: string) => {
      if (url.startsWith('https://api.domainee.dev/')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              data: { expired: false, daysUntilExpiry: 60, validTo: '2026-02-22T00:00:00.000Z' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      }
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(db, 'getMonitorStates').mockResolvedValue([]);
    vi.spyOn(db, 'writeCheckResults').mockResolvedValue(undefined);
    vi.spyOn(db, 'updateMonitorStates').mockResolvedValue(undefined);
    vi.spyOn(db, 'recordAlert').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('runs only SSL monitors on the daily SSL cron', async () => {
    const { default: worker } = await import('./index.js');
    await worker.scheduled({ cron: SSL_CRON, scheduledTime: 0, noRetry: vi.fn() }, env, ctx);

    const urls = fetchMock.mock.calls.map(([url]) => url as string);
    expect(urls).toContain(DOMAINEE_URL);
    expect(urls).not.toContain('https://http.example.com/');
  });

  it('runs only non-SSL monitors on the every-minute cron', async () => {
    const { default: worker } = await import('./index.js');
    await worker.scheduled({ cron: '* * * * *', scheduledTime: 0, noRetry: vi.fn() }, env, ctx);

    const urls = fetchMock.mock.calls.map(([url]) => url as string);
    expect(urls).toContain('https://http.example.com/');
    expect(urls).not.toContain(DOMAINEE_URL);
  });

  it('skips without writing results or alerting when the SSL provider fails', async () => {
    const { default: worker } = await import('./index.js');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('https://api.domainee.dev/')) {
        return Promise.resolve(new Response(null, { status: 500 }));
      }
      return Promise.resolve(new Response(null, { status: 200 }));
    });

    await worker.scheduled({ cron: SSL_CRON, scheduledTime: 0, noRetry: vi.fn() }, env, ctx);

    expect(db.writeCheckResults).toHaveBeenCalledWith(env.DB, []);
    expect(db.recordAlert).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'checks_skipped', skipped: 1 }));
    const urls = fetchMock.mock.calls.map(([url]) => url as string);
    expect(urls).not.toContain('https://hooks.example.com/alert');
  });
});
