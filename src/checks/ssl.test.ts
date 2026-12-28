import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SslCheckRequest } from '../types.js';
import { executeSslCheck } from './ssl.js';

const createCheckRequest = (overrides: Partial<SslCheckRequest> = {}): SslCheckRequest => ({
  name: 'example-cert',
  type: 'ssl',
  target: 'https://example.com',
  port: 443,
  warnDaysBeforeExpiry: 14,
  timeoutMs: 5000,
  retries: 0,
  retryDelayMs: 100,
  ...overrides,
});

const jsonResponse = (body: unknown, init: { ok?: boolean; status?: number } = {}) =>
  ({
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: vi.fn().mockResolvedValue(body),
  }) as unknown as Response;

describe('executeSslCheck', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns up when the certificate is valid beyond the warning window', async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse({
        ok: true,
        data: { expired: false, daysUntilExpiry: 70, validTo: '2027-02-22T23:53:08.000Z' },
      })
    );

    const result = await executeSslCheck(createCheckRequest());

    expect(result).toMatchObject({
      name: 'example-cert',
      status: 'up',
      error: '',
      attempts: 1,
    });
    expect(result?.responseTimeMs).toBeGreaterThanOrEqual(0);
  });

  it('returns down when the certificate expires within the warning window', async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse({
        ok: true,
        data: { expired: false, daysUntilExpiry: 5, validTo: '2026-12-19T00:00:00.000Z' },
      })
    );

    const result = await executeSslCheck(createCheckRequest({ warnDaysBeforeExpiry: 14 }));

    expect(result?.status).toBe('down');
    expect(result?.error).toContain('5 day(s)');
    expect(result?.error).toContain('example.com');
  });

  it('treats the warning threshold as inclusive (daysUntilExpiry == threshold is down)', async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse({ ok: true, data: { expired: false, daysUntilExpiry: 14 } })
    );

    const result = await executeSslCheck(createCheckRequest({ warnDaysBeforeExpiry: 14 }));

    expect(result?.status).toBe('down');
  });

  it('returns down when the certificate has expired', async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse({
        ok: true,
        data: { expired: true, daysUntilExpiry: -3, validTo: '2026-12-10T00:00:00.000Z' },
      })
    );

    const result = await executeSslCheck(createCheckRequest());

    expect(result?.status).toBe('down');
    expect(result?.error).toContain('expired');
  });

  it('returns down when expired is true even if daysUntilExpiry is missing', async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse({
        ok: true,
        data: { expired: true, validTo: '2026-12-10T00:00:00.000Z' },
      })
    );

    const result = await executeSslCheck(createCheckRequest());

    expect(result?.status).toBe('down');
    expect(result?.error).toContain('expired');
  });

  it('skips (returns null) when the provider responds with a non-2xx status', async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ ok: false }, { ok: false, status: 503 }));

    const result = await executeSslCheck(createCheckRequest({ retries: 0 }));

    expect(result).toBeNull();
  });

  it('skips (returns null) when the provider reports ok: false', async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse({ ok: false, error: { code: 'host_unreachable', message: 'failed' } })
    );

    const result = await executeSslCheck(createCheckRequest());

    expect(result).toBeNull();
  });

  it('skips (returns null) when the response body is missing cert fields', async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ ok: true, data: { host: 'example.com' } }));

    const result = await executeSslCheck(createCheckRequest());

    expect(result).toBeNull();
  });

  it('skips (returns null) when all attempts fail with a network error', async () => {
    vi.mocked(fetch).mockRejectedValue(new Error('Network error'));

    const result = await executeSslCheck(createCheckRequest({ retries: 2, retryDelayMs: 1 }));

    expect(result).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('retries on provider failure and eventually succeeds', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse({ ok: false }, { ok: false, status: 500 }))
      .mockResolvedValueOnce(
        jsonResponse({ ok: true, data: { expired: false, daysUntilExpiry: 60 } })
      );

    const result = await executeSslCheck(createCheckRequest({ retries: 2, retryDelayMs: 1 }));

    expect(result?.status).toBe('up');
    expect(result?.attempts).toBe(2);
  });

  it('returns down for an invalid target', async () => {
    const result = await executeSslCheck(createCheckRequest({ target: '   ' }));

    expect(result?.status).toBe('down');
    expect(result?.error).toContain('Invalid SSL target');
    expect(result?.attempts).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('normalizes a URL target to its hostname in the request', async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse({ ok: true, data: { expired: false, daysUntilExpiry: 60 } })
    );

    await executeSslCheck(
      createCheckRequest({ target: 'https://example.com/some/path', port: 8443 })
    );

    expect(fetch).toHaveBeenCalledWith(
      'https://api.domainee.dev/v1/tools/ssl-check?host=example.com&port=8443',
      expect.objectContaining({ signal: expect.anything() })
    );
  });

  it('accepts a bare hostname target', async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse({ ok: true, data: { expired: false, daysUntilExpiry: 60 } })
    );

    await executeSslCheck(createCheckRequest({ target: 'sub.example.com' }));

    expect(fetch).toHaveBeenCalledWith(
      'https://api.domainee.dev/v1/tools/ssl-check?host=sub.example.com&port=443',
      expect.anything()
    );
  });

  it('accepts a bare host:port target', async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse({ ok: true, data: { expired: false, daysUntilExpiry: 60 } })
    );

    await executeSslCheck(createCheckRequest({ target: 'example.com:8443', port: 8443 }));

    expect(fetch).toHaveBeenCalledWith(
      'https://api.domainee.dev/v1/tools/ssl-check?host=example.com&port=8443',
      expect.anything()
    );
  });
});
