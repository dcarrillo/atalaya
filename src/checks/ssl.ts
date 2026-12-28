import type { SslCheckRequest, CheckResult } from '../types.js';
import { sleep } from './utils.js';

type DomaineeResponse = {
  ok?: boolean;
  data?: {
    host?: string;
    port?: number;
    authorized?: boolean;
    expired?: boolean;
    daysUntilExpiry?: number;
    validFrom?: string;
    validTo?: string;
    issuer?: { CN?: string };
    subject?: { CN?: string };
  };
  error?: { code?: string; message?: string };
};

function normalizeHostname(target: string): string | undefined {
  const trimmed = target.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    const url = new URL(trimmed);
    return url.hostname || undefined;
  } catch {
    // Treat as a bare hostname. Reject obvious junk (whitespace, path separators).
    if (/\s|\//u.test(trimmed)) {
      return undefined;
    }
    return trimmed;
  }
}

/**
 * Check a host's TLS certificate expiry using the Domainee API.
 *
 * Returns `null` when the verdict cannot be determined (provider/transport
 * failure). Callers must treat `null` as "skip": a provider outage must not
 * mark the monitor down or fire alerts.
 */
export async function executeSslCheck(check: SslCheckRequest): Promise<CheckResult | null> {
  const startTime = Date.now();
  let attempts = 0;

  const hostname = normalizeHostname(check.target);
  if (!hostname) {
    return {
      name: check.name,
      status: 'down',
      responseTimeMs: 0,
      error: `Invalid SSL target: ${check.target}`,
      attempts: 1,
    };
  }

  const endpoint =
    `https://api.domainee.dev/v1/tools/ssl-check` +
    `?host=${encodeURIComponent(hostname)}&port=${check.port}`;

  for (let i = 0; i <= check.retries; i++) {
    attempts++;
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;

    try {
      timeout = setTimeout(() => {
        controller.abort();
      }, check.timeoutMs);

      const response = await fetch(endpoint, { signal: controller.signal });

      clearTimeout(timeout);
      timeout = undefined;

      if (!response.ok) {
        if (i < check.retries) {
          await sleep(check.retryDelayMs);
          continue;
        }
        console.warn(
          JSON.stringify({
            event: 'ssl_check_provider_error',
            monitor: check.name,
            status: response.status,
          })
        );
        return null;
      }

      const body = (await response.json()) as DomaineeResponse;
      const data = body.data;

      if (
        !body.ok ||
        !data ||
        typeof data.expired !== 'boolean' ||
        typeof data.daysUntilExpiry !== 'number'
      ) {
        if (i < check.retries) {
          await sleep(check.retryDelayMs);
          continue;
        }
        console.warn(
          JSON.stringify({
            event: 'ssl_check_invalid_response',
            monitor: check.name,
          })
        );
        return null;
      }

      const responseTime = Date.now() - startTime;
      const validTo = data.validTo ?? '';

      if (data.expired) {
        return {
          name: check.name,
          status: 'down',
          responseTimeMs: responseTime,
          error: `Certificate for ${hostname} has expired${validTo ? ` (${validTo})` : ''}`,
          attempts,
        };
      }

      if (data.daysUntilExpiry <= check.warnDaysBeforeExpiry) {
        return {
          name: check.name,
          status: 'down',
          responseTimeMs: responseTime,
          error:
            `Certificate for ${hostname} expires in ${data.daysUntilExpiry} day(s)` +
            `${validTo ? ` (${validTo})` : ''}`,
          attempts,
        };
      }

      return {
        name: check.name,
        status: 'up',
        responseTimeMs: responseTime,
        error: '',
        attempts,
      };
    } catch (error) {
      if (timeout) {
        clearTimeout(timeout);
        timeout = undefined;
      }

      if (i < check.retries) {
        await sleep(check.retryDelayMs);
      } else {
        console.warn(
          JSON.stringify({
            event: 'ssl_check_provider_error',
            monitor: check.name,
            error: error instanceof Error ? error.message : String(error),
          })
        );
      }
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  }

  return null;
}
