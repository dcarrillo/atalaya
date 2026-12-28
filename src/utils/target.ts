export type ParsedSslTarget = {
  hostname: string;
  port?: number;
};

const schemeRegex = /^[a-z][a-z0-9+.-]*:\/\//iu;
const bareHostPortRegex = /^([^:\s/]+):(\d+)$/u;

/**
 * Parse an SSL monitor target into a hostname and optional port.
 *
 * Accepts a URL with an explicit scheme (e.g. `https://example.com:8443`)
 * or a bare host, optionally with a port (e.g. `example.com`,
 * `example.com:8443`). Returns `undefined` for invalid targets.
 */
export function parseSslTarget(target: string): ParsedSslTarget | undefined {
  const trimmed = target.trim();
  if (!trimmed) {
    return undefined;
  }

  if (schemeRegex.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (!url.hostname) {
        return undefined;
      }
      const port = url.port ? Number(url.port) : undefined;
      return {
        hostname: url.hostname,
        port: port !== undefined && Number.isInteger(port) && port > 0 ? port : undefined,
      };
    } catch {
      return undefined;
    }
  }

  const hostPort = bareHostPortRegex.exec(trimmed);
  if (hostPort) {
    const port = Number(hostPort[2]);
    return {
      hostname: hostPort[1],
      port: Number.isInteger(port) && port > 0 ? port : undefined,
    };
  }

  // Bare hostname: reject whitespace, path separators, and stray colons.
  if (/\s|\/|:/u.test(trimmed)) {
    return undefined;
  }

  return { hostname: trimmed };
}
