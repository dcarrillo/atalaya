import type { Config, WebhookAlert } from '../config/types.js';
import type { AlertCall } from '../processor/types.js';
import { createTemplateData, renderTemplate } from './template.js';
import type { WebhookPayload } from './types.js';

function jsonEscape(s: string): string {
  const escaped = JSON.stringify(s);
  return escaped.slice(1, -1);
}

export type FormatWebhookPayloadOptions = AlertCall & {
  config: Config;
};

export function formatWebhookPayload(
  options: FormatWebhookPayloadOptions,
  definition?: WebhookAlert
): WebhookPayload {
  const { alertName, monitorName, config } = options;

  const alert = definition ?? config.alerts.find(a => a.name === alertName && a.type === 'webhook');
  if (!alert || alert.type !== 'webhook') {
    return {
      url: '',
      method: '',
      headers: {},
      body: '',
    };
  }
  const monitor = config.monitors.find(m => m.name === monitorName);
  if (!monitor) {
    return {
      url: '',
      method: '',
      headers: {},
      body: '',
    };
  }

  const data = createTemplateData(monitor, options);
  const body = renderTemplate(alert.bodyTemplate, data, jsonEscape);

  return {
    url: alert.url,
    method: alert.method,
    headers: alert.headers,
    body,
  };
}
