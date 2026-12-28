# SSL Certificate Monitoring — Implementation Plan

> Status: Core implemented (alert-only; Option A for provider failures)
> Scope: Add certificate-expiry monitoring via the free [Domainee](https://domainee.dev/free-apis/ssl-certificate-checker) API, running on a **daily** cadence independent of the current per-minute check schedule.

## Implementation decisions (resolved)

- **Option A** was chosen for provider failures: `executeSslCheck` returns `null` (skip) on Domainee/transport errors, and `executeAllChecks` filters those out so no state change or alert happens.
- **Alert-only:** the optional `ssl_certificates` table and status-page expiry badge (Sections 7 and 9) were deferred. Expiry reasons surface via `check.error` / `{{check.error}}` in alerts.


## 1. Goal

Add a new `ssl` monitor type that checks a host's TLS certificate expiration through an external service (Domainee) and reuses the existing up/down state machine, alerting, and status page. Certificate checks must run **once per day**, not on the current global every-minute schedule.

## 2. Current scheduling model (context)

- `wrangler.toml` `[triggers] crons = ["* * * * *", "0 * * * *"]`.
- `src/index.ts` `scheduled()` branches on `event.cron`:
  - `"0 * * * *"` → `handleAggregation(env)` (hourly rollup + retention).
  - anything else (the every-minute `"* * * * *"`) → run **all** monitors.
- `prepareChecks(config)` maps **every** monitor to a `CheckRequest`; there is no per-monitor cadence. Adding an `ssl` type here would make it run every minute unless it is explicitly excluded.

Therefore we need both (a) a new monitor type and (b) a scheduling split so `ssl` monitors only run daily.

## 3. Design decisions

1. **New monitor type `ssl`** in the existing `Monitor` union, matching the http/tcp/dns pattern.
2. **Dedicated daily cron** for SSL checks (e.g. `15 3 * * *`). The every-minute cron continues to run only non-SSL monitors. This is the minimal, explicit implementation and mirrors the existing "different cron → different behavior" pattern.
3. **Reuse the alert/state pipeline unchanged.** An expiring/expired certificate maps to `status: 'down'`, a valid certificate to `'up'`. The human-readable reason lives in `CheckResult.error`, which already flows into alert templates via `{{check.error}}`. No new alert type is required.
4. **Distinguish "certificate verdict" from "checker availability".** A Domainee outage (network error, 429/5xx) must **not** mark the monitor down or alert, because that would be a false alarm about a certificate. Provider failures are logged and skipped (no state update, no alert). Only a definitive verdict from Domainee (valid / expired / expiring) drives status.

   *Rationale:* the daily cadence makes the existing `failureThreshold`/retry machinery a poor fit for absorbing transient provider failures — a single failed daily run would either false-alert (threshold 1) or delay a genuine cert alert by a full day (threshold 2).

## 4. Configuration schema

### 4.1 `src/config/types.ts`

Add `SslMonitor` and extend the union:

```ts
export interface SslMonitor extends MonitorBase {
  type: 'ssl';
  /** Hostname to check (or a URL, normalized to hostname). */
  // target already provided by MonitorBase
  /** TLS port, default 443. */
  port: number;
  /** Alert when the certificate expires within this many days. Default 14. */
  warnDaysBeforeExpiry: number;
}

export type Monitor = HttpMonitor | TcpMonitor | DnsMonitor | SslMonitor;
```

Add raw YAML fields in `RawYamlConfig.monitors`:

```ts
port?: number;
warn_days_before_expiry?: number;
```

### 4.2 `src/config/config.ts`

- Extend the `type` cast: `(m.type as 'http' | 'tcp' | 'dns' | 'ssl') ?? 'http'`.
- Add an `'ssl'` case in the switch:

```ts
case 'ssl': {
  return {
    ...base,
    type,
    port: m.port ?? 443,
    warnDaysBeforeExpiry: m.warn_days_before_expiry ?? 14,
  };
}
```

- Validate `port` range (1–65535) and `warnDaysBeforeExpiry >= 0`, warning or throwing on invalid input (match existing `console.warn` style for soft validation).

## 5. Check execution

### 5.1 New file `src/checks/ssl.ts`

`export async function executeSslCheck(check: SslCheckRequest): Promise<CheckResult>`.

Behavior:

1. Normalize `check.target` to a hostname:
   - If it parses as a URL (`new URL`), use `url.hostname`.
   - Otherwise use the raw value as hostname.
   - Reject obviously-invalid hosts (empty, contains spaces/scheme leftovers). This host is passed to Domainee, which does the actual connection, so there is no SSRF surface in the Worker itself.
2. Build `https://api.domainee.dev/v1/tools/ssl-check?host=<hostname>:<port>` (Domainee takes the port inside the `host` parameter; there is no separate `port` query parameter).
3. `fetch` with an `AbortController` timeout (`check.timeoutMs`) and up to `check.retries` attempts (recommended `retries: 0` for SSL).
4. Parse `{ ok, data }`:
   - `data.expired: boolean`
   - `data.daysUntilExpiry: number`
   - `data.validTo`, `data.validFrom`, `data.issuer.CN`
5. Map to a verdict:
   - **Expired / expiring** (`expired || daysUntilExpiry <= warnDaysBeforeExpiry`) → `status: 'down'`, `error` like `Certificate for example.com expires in 5 days (2027-02-22)` or `Certificate for example.com expired on 2026-01-01`.
   - **Valid** → `status: 'up'`, `error: ''`.
   - **Provider failure** (`!ok`, non-200, timeout, 429, 5xx, malformed body) → **do not return a normal down result.** Instead signal "skip" so the caller takes no action.

To support the "skip on provider failure" decision, change the return contract for SSL specifically. Two options:

- **Option A (recommended):** give SSL checks a dedicated result type, e.g. `Promise<{ result: CheckResult } | { skipped: true }>`, and handle the skip at the call site. Keeps `CheckResult` clean.
- **Option B:** keep the `CheckResult` shape but mark provider failures with a sentinel `status`/`error`, and filter them out in the processor.

Option A is cleaner and localized to the SSL path.

### 5.2 `src/types.ts`

```ts
export interface SslCheckRequest extends CheckRequestBase {
  type: 'ssl';
  port: number;
  warnDaysBeforeExpiry: number;
}
export type CheckRequest = HttpCheckRequest | TcpCheckRequest | DnsCheckRequest | SslCheckRequest;
```

### 5.3 `src/checker/checker.ts`

Add the `'ssl'` case to `prepareChecks` (map `type`, `port`, `warnDaysBeforeExpiry`), and to the `default:` exhaustive guard.

## 6. Scheduling changes

### 6.1 `src/index.ts`

Refactor the inline "execute + process + persist + dispatch" block in `scheduled()` into a reusable helper, e.g.:

```ts
async function runChecks(monitors: Monitor[], config: Config, env: Env): Promise<void>
```

that calls `executeAllChecks`, `getMonitorStates`, `processResults`, `writeCheckResults`, `updateMonitorStates`, and `dispatchAlerts`.

Branch the handler:

```ts
if (event.cron === '0 * * * *') {
  await handleAggregation(env);
  return;
}

const config = parseConfig(interpolateSecrets(env.MONITORS_CONFIG, env));

if (event.cron === SSL_CHECK_CRON) {
  await runChecks(config.monitors.filter(m => m.type === 'ssl'), config, env);
  return;
}

await runChecks(config.monitors.filter(m => m.type !== 'ssl'), config, env);
```

- `executeLocalCheck` and `src/regional/checker.ts`: add `case 'ssl': return executeSslCheck(check)` (SSL runs against a fixed endpoint, so `region` is effectively ignored — document this).

### 6.2 `wrangler.example.toml`

```toml
[triggers]
crons = ["* * * * *", "0 * * * *", "15 3 * * *"]
```

Add a commented SSL example in `MONITORS_CONFIG`:

```yaml
  - name: "example-com-cert"
    type: ssl
    target: "https://example.com"   # or bare hostname "example.com"
    port: 443
    warn_days_before_expiry: 14
    retries: 0
    failure_threshold: 1
    alerts: ["default"]
```

> Note: the tracked file is `wrangler.example.toml`; the live `wrangler.toml` is git-ignored. Deployment requires adding the third cron to the live config manually (see `AGENTS.md`).

## 7. Data storage (optional, recommended)

Add migration `migrations/0005_ssl_certificates.sql` to persist the latest verdict so the status page can show the expiry date without an extra API call:

```sql
CREATE TABLE ssl_certificates (
  monitor_name TEXT PRIMARY KEY,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  valid_from TEXT,
  valid_to TEXT,
  days_until_expiry INTEGER,
  issuer_cn TEXT,
  checked_at INTEGER NOT NULL
);
```

Upsert from `executeSslCheck` on success (pass through `env.DB`; this makes SSL checks need `env`, unlike the current pure check functions — note this in the plan for `executeLocalCheck`/`executeCheck` signature threading).

If skipped, cert expiry is still surfaced via `check_results.error` and alert `{{check.error}}`, just not as structured data.

## 8. Alerting (no new code needed)

The existing `processResults` state machine and `dispatchAlerts` work unchanged. An SSL monitor listed under `alerts` fires `down` on first detection and `recovery` when the certificate is renewed. Alert templates already interpolate `{{check.error}}`, which will carry the expiry message.

Recommended guidance to document: set `failure_threshold: 1` and `retries: 0` for SSL monitors so a genuine expiry alerts on the first daily check.

## 9. Status page (optional)

- **Basic (no change required):** `src/api/status.ts` and the status page are monitor-type-agnostic — SSL monitors appear automatically with up/down status once `monitor_state` and `check_results` rows exist.
- **Enhanced (optional):** show "expires in N days" as a badge. Requires extending `ApiMonitorStatus` with optional cert fields and joining `ssl_certificates` in `getStatusApiData`, plus a small `MonitorCard.astro` change. Defer until the core feature lands.

## 10. Tests

- `src/checks/ssl.test.ts` — mock `fetch` for: valid cert, expiring cert, expired cert, Domainee `ok:false`, HTTP 500, timeout. Assert status/error and skip behavior.
- `src/config/config.test.ts` — parse an `ssl` monitor (defaults: port 443, warn_days 14; overrides respected).
- `src/checker/checker.test.ts` — `ssl` → `SslCheckRequest` mapping.
- `src/index.test.ts` — `scheduled()` routes the daily cron to SSL-only and the minute cron to non-SSL-only.
- `src/processor/processor.test.ts` — SSL down/recovery transitions (should already pass since the pipeline is type-generic, but add a case for coverage).
- `src/aggregation.test.ts` — confirm daily SSL rows aggregate without issue.

## 11. Documentation

- Update `wrangler.example.toml` example and comments.
- Update the published setup/config guides in `dcarrillo/atalaya-docs` (separate repo).
- Note the "daily SSL cron is required for `ssl` monitors to run" dependency in the config guide.

## 12. Risks & open questions

1. **Domainee free-tier limits** — 30 req/min, 500 req/day **per IP**. Workers share Cloudflare egress IPs, so capacity is shared across tenants. Daily cadence + one request per SSL monitor keeps volume trivial.
2. **No SLA / uptime guarantee** — provider may fail. Mitigated by the "skip on provider failure" design (Section 3.4): outages log and skip, never false-alert.
3. **Provider failure hides a real expiry for up to a day** — acceptable given daily cadence; the next successful check catches it.
4. **Cadence abstraction** — this plan hardcodes one daily cron. If per-monitor intervals are ever needed for *all* types, a generic `interval_minutes` field with D1-based throttling is a follow-up; out of scope here.
5. **`region` on SSL monitors** — ignored (Domainee is a fixed endpoint). Document as unsupported, or reject with a warning like other invalid regions.
6. **Time of day** — `15 3 * * *` is a placeholder; choose a low-traffic UTC hour. Could add jitter by staggering requests inside the run.
