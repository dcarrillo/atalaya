import type { Config, EmailAlert } from '../config/types.js';
import type { AlertCall } from '../processor/types.js';
import type { Env } from '../types.js';
import { createTemplateData, renderTemplate } from './template.js';

const recipientBatchSize = 3;

export async function sendEmail(
  alert: AlertCall,
  email: EmailAlert,
  config: Config,
  env: Env
): Promise<boolean> {
  const context = { alert: alert.alertName, monitor: alert.monitorName };
  const from = env.EMAIL_FROM?.trim();
  const binding = env.EMAIL;
  if (!binding || !from) {
    console.error(JSON.stringify({ event: 'email_not_configured', ...context }));
    return false;
  }

  const monitor = config.monitors.find(m => m.name === alert.monitorName);
  if (!monitor) {
    console.error(JSON.stringify({ event: 'email_monitor_not_found', ...context }));
    return false;
  }

  const data = createTemplateData(monitor, alert);
  const subject = renderTemplate(email.subjectTemplate, data);
  const text = renderTemplate(email.bodyTemplate, data);
  if (!subject.trim() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(subject) || !text.trim()) {
    console.error(JSON.stringify({ event: 'email_invalid_template_output', ...context }));
    return false;
  }

  const messageIds: string[] = [];
  const errorCodes: string[] = [];
  for (let offset = 0; offset < email.to.length; offset += recipientBatchSize) {
    const recipients = email.to.slice(offset, offset + recipientBatchSize);
    const results = await Promise.allSettled(
      recipients.map(async to => binding.send({ from, to, subject, text }))
    );
    for (const result of results) {
      if (result.status === 'fulfilled') {
        messageIds.push(result.value.messageId);
      } else {
        const error: unknown = result.reason;
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        errorCodes.push(typeof code === 'string' ? code : 'unknown');
      }
    }
  }

  const result = {
    ...context,
    accepted: messageIds.length,
    failed: errorCodes.length,
    messageIds,
    errorCodes,
  };
  if (messageIds.length === 0) {
    console.error(JSON.stringify({ event: 'email_send_failed', ...result }));
    return false;
  }
  if (errorCodes.length > 0) {
    console.warn(JSON.stringify({ event: 'email_send_partial', ...result }));
    return false;
  }
  console.info(JSON.stringify({ event: 'email_send_accepted', ...result }));
  return true;
}
