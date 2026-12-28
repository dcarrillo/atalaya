import { checkAuth } from './lib/auth.js';
import { handleAggregation } from './aggregation.js';
import { executeDnsCheck } from './checks/dns.js';
import { executeHttpCheck } from './checks/http.js';
import { executeTcpCheck } from './checks/tcp.js';
import { executeSslCheck } from './checks/ssl.js';
import { parseConfig } from './config/index.js';
import { prepareChecks } from './checker/index.js';
import { processResults } from './processor/index.js';
import { formatWebhookPayload } from './alert/index.js';
import { sendEmail } from './alert/email.js';
import { getMonitorStates, writeCheckResults, updateMonitorStates, recordAlert } from './db.js';
import { interpolateSecrets } from './utils/interpolate.js';
import { isBlockedURL } from './utils/ssrf.js';
import type { Env } from './types.js';
import type { CheckRequest } from './checker/types.js';
import type { AlertCall, CheckResult } from './processor/types.js';
import type { Config, EmailAlert, Monitor, WebhookAlert } from './config/types.js';

const AGGREGATION_CRON = '0 * * * *';
const CHECK_CRON = '* * * * *';
const SSL_CHECK_CRON = '15 3 * * *';

const worker = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const authResponse = await checkAuth(request, env);
    if (authResponse) {
      return authResponse;
    }

    // Try static assets first (CSS, JS, favicon, etc.)
    if (env.ASSETS) {
      const assetResponse = await env.ASSETS.fetch(request);
      if (assetResponse.status !== 404) {
        return assetResponse;
      }
    }

    // Delegate to Astro SSR app for page rendering
    try {
      const astroMod: { default: ExportedHandler } = await import(
        // @ts-expect-error -- build artifact, resolved at bundle time
        '../status-page/dist/server/index.mjs'
      );
      if (astroMod.default.fetch) {
        const response = await astroMod.default.fetch(
          request as unknown as Request<unknown, IncomingRequestCfProperties>,
          env,
          ctx
        );

        if (env.STATUS_PUBLIC === 'true') {
          if (request.method === 'GET' && response.status === 200) {
            const responseWithCache = new Response(response.body, response);
            responseWithCache.headers.set('Cache-Control', 'public, max-age=60');
            return responseWithCache;
          }

          return response;
        }

        // Authenticated response: never let a shared cache store or replay the page.
        const privateResponse = new Response(response.body, response);
        privateResponse.headers.set('Cache-Control', 'private, no-store');
        privateResponse.headers.append('Vary', 'Authorization');
        return privateResponse;
      }

      return new Response('Not Found', { status: 404 });
    } catch (error) {
      console.error(JSON.stringify({ event: 'astro_ssr_error', error: String(error) }));
      return new Response('Internal Server Error', { status: 500 });
    }
  },

  async scheduled(event: ScheduledController, env: Env, _: ExecutionContext): Promise<void> {
    if (event.cron === AGGREGATION_CRON) {
      await handleAggregation(env);
      return;
    }

    if (event.cron !== CHECK_CRON && event.cron !== SSL_CHECK_CRON) {
      console.warn(JSON.stringify({ event: 'unrecognized_cron', cron: event.cron }));
    }

    try {
      const configYaml = interpolateSecrets(env.MONITORS_CONFIG, env);
      const config = parseConfig(configYaml);

      if (config.monitors.length === 0) {
        console.warn(JSON.stringify({ event: 'no_monitors_configured' }));
        return;
      }

      if (event.cron === SSL_CHECK_CRON) {
        // SSL certificate checks run on a dedicated daily cron, not every minute.
        await runChecks(
          config.monitors.filter(m => m.type === 'ssl'),
          config,
          env
        );
        return;
      }

      await runChecks(
        config.monitors.filter(m => m.type !== 'ssl'),
        config,
        env
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'scheduled_error',
          error: error instanceof Error ? error.message : String(error),
        })
      );
      throw error;
    }
  },
} satisfies ExportedHandler<Env>;

export default worker;

async function runChecks(monitors: Monitor[], config: Config, env: Env): Promise<void> {
  const checks = prepareChecks({ ...config, monitors });

  if (checks.length === 0) {
    return;
  }

  const results = await executeAllChecks(checks, env);

  const states = await getMonitorStates(env.DB);
  const actions = processResults(results, states, config);

  await writeCheckResults(env.DB, actions.dbWrites);
  await updateMonitorStates(env.DB, actions.stateUpdates);

  await dispatchAlerts(actions.alerts, config, env);

  console.info(
    JSON.stringify({
      event: 'scheduled_complete',
      checks: checks.length,
      alerts: actions.alerts.length,
    })
  );
}

async function dispatchAlerts(alerts: AlertCall[], config: Config, env: Env): Promise<void> {
  const definitions = new Map(config.alerts.map(definition => [definition.name, definition]));
  const emails: { alert: AlertCall; definition: EmailAlert }[] = [];
  const pendingAlerts: Promise<void>[] = [];
  for (const alert of alerts) {
    const definition = definitions.get(alert.alertName);
    if (!definition) {
      console.error(
        JSON.stringify({
          event: 'alert_not_found',
          alert: alert.alertName,
          monitor: alert.monitorName,
        })
      );
      pendingAlerts.push(
        recordAlert(env.DB, alert.monitorName, alert.alertType, alert.alertName, false)
      );
    } else if (definition.type === 'email') {
      emails.push({ alert, definition });
    } else {
      pendingAlerts.push(
        sendWebhook(alert, definition, config).then(success =>
          recordAlert(env.DB, alert.monitorName, alert.alertType, alert.alertName, success)
        )
      );
    }
  }

  await Promise.all([...pendingAlerts, sendEmailAlerts(emails, config, env)]);
}

async function sendEmailAlerts(
  emails: { alert: AlertCall; definition: EmailAlert }[],
  config: Config,
  env: Env
): Promise<void> {
  // Process one email alert at a time so recipient batches don't overlap.
  for (const { alert, definition } of emails) {
    let success = false;
    try {
      success = await sendEmail(alert, definition, config, env);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'email_dispatch_error',
          alert: alert.alertName,
          monitor: alert.monitorName,
          error: error instanceof Error ? error.message : String(error),
        })
      );
    }
    await recordAlert(env.DB, alert.monitorName, alert.alertType, alert.alertName, success);
  }
}

async function executeAllChecks(checks: CheckRequest[], env: Env): Promise<CheckResult[]> {
  const promises = checks.map(async check => executeCheck(check, env));
  const results = await Promise.all(promises);
  const skipped = results.filter(result => result === null).length;
  if (skipped > 0) {
    console.warn(JSON.stringify({ event: 'checks_skipped', skipped }));
  }
  return results.filter((result): result is CheckResult => result !== null);
}

async function executeCheck(check: CheckRequest, env: Env): Promise<CheckResult | null> {
  // SSL checks use a fixed external endpoint; regional routing does not apply.
  if (check.type === 'ssl') {
    return executeLocalCheck(check);
  }

  // If region is specified and we have Durable Object binding, run check from that region
  if (check.region && env.REGIONAL_CHECKER_DO) {
    try {
      console.info(
        JSON.stringify({ event: 'regional_check_start', monitor: check.name, region: check.region })
      );

      // Create Durable Object ID from monitor name
      const doId = env.REGIONAL_CHECKER_DO.idFromName(check.name);
      const doStub = env.REGIONAL_CHECKER_DO.get(doId, {
        locationHint: check.region as DurableObjectLocationHint,
      });

      type RegionalCheckerStub = {
        runCheck: (check: CheckRequest) => Promise<CheckResult>;
        kill: () => Promise<void>;
      };

      const typedStub = doStub as unknown as RegionalCheckerStub;
      const result = await typedStub.runCheck(check);

      // Kill the Durable Object to save resources
      try {
        await typedStub.kill();
      } catch {
        // Ignore kill errors - Durable Object will be garbage collected
      }

      console.info(
        JSON.stringify({
          event: 'regional_check_complete',
          monitor: check.name,
          region: check.region,
          status: result.status,
        })
      );
      return result;
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'regional_check_error',
          monitor: check.name,
          region: check.region,
          error: error instanceof Error ? error.message : String(error),
        })
      );

      // Fall back to local check
      console.warn(JSON.stringify({ event: 'regional_check_fallback', monitor: check.name }));
      return executeLocalCheck(check);
    }
  } else {
    // Run check locally (current behavior)
    return executeLocalCheck(check);
  }
}

async function executeLocalCheck(check: CheckRequest): Promise<CheckResult | null> {
  console.info(JSON.stringify({ event: 'local_check_start', monitor: check.name }));
  switch (check.type) {
    case 'http': {
      return executeHttpCheck(check);
    }

    case 'tcp': {
      return executeTcpCheck(check);
    }

    case 'dns': {
      return executeDnsCheck(check);
    }

    case 'ssl': {
      return executeSslCheck(check);
    }
  }
}

async function sendWebhook(
  alert: AlertCall,
  definition: WebhookAlert,
  config: Config
): Promise<boolean> {
  try {
    const payload = formatWebhookPayload({ ...alert, config }, definition);

    if (!payload.url) {
      console.error(JSON.stringify({ event: 'webhook_not_found', alert: alert.alertName }));
      return false;
    }

    const blockedReason = isBlockedURL(payload.url);
    if (blockedReason) {
      console.error(
        JSON.stringify({
          event: 'webhook_ssrf_blocked',
          alert: alert.alertName,
          reason: blockedReason,
        })
      );
      return false;
    }

    const response = await fetch(payload.url, {
      method: payload.method,
      headers: payload.headers,
      body: payload.body,
    });

    return response.ok;
  } catch (error_) {
    console.error(
      JSON.stringify({
        event: 'webhook_failed',
        alert: alert.alertName,
        error: error_ instanceof Error ? error_.message : String(error_),
      })
    );
    return false;
  }
}

export { RegionalChecker } from './regional/checker.js';
