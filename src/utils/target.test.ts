import { describe, it, expect } from 'vitest';
import { parseSslTarget } from './target.js';

describe('parseSslTarget', () => {
  it('extracts the hostname from a URL', () => {
    expect(parseSslTarget('https://example.com/path')).toEqual({
      hostname: 'example.com',
      port: undefined,
    });
  });

  it('keeps an explicit non-default port from a URL', () => {
    expect(parseSslTarget('https://example.com:8443/path')).toEqual({
      hostname: 'example.com',
      port: 8443,
    });
  });

  it('omits the default port that URLs normalize away', () => {
    expect(parseSslTarget('https://example.com:443')).toEqual({
      hostname: 'example.com',
      port: undefined,
    });
  });

  it('accepts a bare hostname', () => {
    expect(parseSslTarget('example.com')).toEqual({ hostname: 'example.com' });
  });

  it('accepts a bare host with a port', () => {
    expect(parseSslTarget('example.com:8443')).toEqual({
      hostname: 'example.com',
      port: 8443,
    });
  });

  it('trims surrounding whitespace', () => {
    expect(parseSslTarget('  example.com  ')).toEqual({ hostname: 'example.com' });
  });

  it.each(['', '   ', 'https://', 'example.com:abc', 'example .com', 'example.com/path'])(
    'rejects invalid target %j',
    target => {
      expect(parseSslTarget(target)).toBeUndefined();
    }
  );
});
