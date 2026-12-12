/**
 * Lightweight, zero-dependency HTTP client for Notification Bridge by Zeaks.
 * Works from localhost, CI runners, and AI agents behind NAT — zero ngrok required.
 */

import { environmentWebhookUrl, loadConfig } from './config.mjs';

export const DEFAULT_POLL_SLICE_SECONDS = 25;

export function resolveWebhookConfig(overrides = {}) {
  const saved = loadConfig();
  const explicitUrl = String(overrides.webhookUrl || '').trim();
  const envUrl = environmentWebhookUrl();
  const savedUrl = String(saved?.webhookUrl || '').trim();

  const webhookUrl = explicitUrl || envUrl || savedUrl;
  const usingSavedUrl = !explicitUrl && !envUrl && Boolean(savedUrl);

  if (!webhookUrl) {
    throw new Error(
      'Not configured yet. Run "nb login" to sign in and pick a webhook, or set NB_WEBHOOK_URL (from https://notify.zeaks.com).'
    );
  }

  let parsed;
  try {
    parsed = new URL(webhookUrl);
  } catch {
    throw new Error(`Invalid NB_WEBHOOK_URL: "${webhookUrl}"`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Webhook URL must use https:// or http:// (got "${parsed.protocol}")`);
  }

  const explicitSecret = String(overrides.secret || '').trim();
  const envSecret = String(
    process.env.NB_WEBHOOK_SECRET || process.env.NOTIFICATION_BRIDGE_WEBHOOK_SECRET || ''
  ).trim();
  const savedSecret = usingSavedUrl ? String(saved?.webhookSecret || '').trim() : '';
  const secret = explicitSecret || envSecret || savedSecret;

  return {
    webhookUrl: parsed.href,
    origin: parsed.origin,
    secret: secret || null,
    source: explicitUrl ? 'flag' : envUrl ? 'env' : 'config',
  };
}

function buildAuthHeaders(secret, includeJsonContentType = false) {
  const headers = {};
  if (includeJsonContentType) {
    headers['Content-Type'] = 'application/json';
  }
  if (secret) {
    headers['Authorization'] = `Bearer ${secret}`;
  }
  return headers;
}

function resolveRelativeUrl(origin, maybeRelativeUrl) {
  if (!maybeRelativeUrl) return null;
  if (/^https?:\/\//i.test(maybeRelativeUrl)) return maybeRelativeUrl;
  return `${origin}${maybeRelativeUrl.startsWith('/') ? '' : '/'}${maybeRelativeUrl}`;
}

export async function sendNotification({
  title,
  message,
  url,
  approveLabel,
  rejectLabel,
  data,
  webhookUrl,
  secret,
  signal,
}) {
  const cfg = resolveWebhookConfig({ webhookUrl, secret });
  const payload = {
    ...(data && typeof data === 'object' && !Array.isArray(data) ? data : {}),
    ...(title !== undefined ? { title: String(title) } : {}),
    ...(message !== undefined ? { message: String(message) } : {}),
    ...(url ? { url: String(url) } : {}),
    ...(approveLabel ? { approve_label: String(approveLabel) } : {}),
    ...(rejectLabel ? { reject_label: String(rejectLabel) } : {}),
  };

  const res = await fetch(cfg.webhookUrl, {
    method: 'POST',
    headers: buildAuthHeaders(cfg.secret, true),
    body: JSON.stringify(payload),
    signal,
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body.error || `Notification Bridge returned HTTP ${res.status}`);
  }

  return {
    ...body,
    // Paused webhooks return HTTP 202 with skipped/reason instead of status/note.
    ...(body.skipped ? { status: 'skipped', note: body.note || body.reason || 'Webhook is paused.' } : {}),
    origin: cfg.origin,
    absolutePollUrl: resolveRelativeUrl(cfg.origin, body.responsePollUrl),
    absoluteCancelUrl: resolveRelativeUrl(cfg.origin, body.cancelUrl),
  };
}

export async function cancelNotification({
  deliveryId,
  cancelUrl,
  reason,
  cancelledBy,
  webhookUrl,
  secret,
  signal,
}) {
  const cfg = resolveWebhookConfig({ webhookUrl, secret });
  const targetUrl = cancelUrl
    ? resolveRelativeUrl(cfg.origin, cancelUrl)
    : `${cfg.webhookUrl.replace(/\/+$/, '')}/deliveries/${encodeURIComponent(deliveryId)}/cancel`;

  const res = await fetch(targetUrl, {
    method: 'POST',
    headers: buildAuthHeaders(cfg.secret, true),
    body: JSON.stringify({
      reason: reason || 'Cancelled by client',
      cancelledBy: cancelledBy || 'Notification Bridge CLI/MCP',
    }),
    signal,
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body.error || `Cancel failed with HTTP ${res.status}`);
  }
  return body;
}

export async function askPhone({
  title,
  message,
  url,
  approveLabel,
  rejectLabel,
  data,
  timeoutSeconds = 120,
  autoCancelOnTimeout = true,
  webhookUrl,
  secret,
  signal,
  onDispatched,
}) {
  const clampedTimeout = Math.max(5, Math.min(600, Number(timeoutSeconds) || 120));
  signal?.throwIfAborted();
  const sent = await sendNotification({
    title,
    message,
    url,
    approveLabel,
    rejectLabel,
    data,
    webhookUrl,
    secret,
    // A POST already in flight may create a delivery. Get its cancellation URL
    // before handling an interrupt, rather than leaving an orphaned question.
    signal: signal && autoCancelOnTimeout ? AbortSignal.timeout(30_000) : signal,
  });

  if (typeof onDispatched === 'function') onDispatched(sent);

  if (['no_devices', 'skipped', 'failed'].includes(sent.status) || sent.ok === false) {
    return {
      status: sent.status || 'failed',
      deliveryId: sent.deliveryId,
      note: sent.note || sent.reason || (sent.status === 'no_devices'
        ? 'No active devices matched this webhook.' : 'Notification could not be sent.'),
      delivered: sent.delivered ?? 0,
    };
  }

  if (!sent.absolutePollUrl && !signal?.aborted) {
    return {
      status: 'no_actions_configured',
      deliveryId: sent.deliveryId,
      delivered: sent.delivered ?? 0,
      note:
        'This webhook has no Action Buttons configured. Add Approve/Reject buttons or use the AI Agent approval preset.',
    };
  }

  const cfg = resolveWebhookConfig({ webhookUrl, secret });
  const deadline = Date.now() + clampedTimeout * 1000;

  while (!signal?.aborted && Date.now() < deadline) {
    const remainingSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
    const waitSec = Math.min(DEFAULT_POLL_SLICE_SECONDS, remainingSec);
    const pollUrl = `${sent.absolutePollUrl}?wait=${waitSec}`;

    let dataRes;
    try {
      const res = await fetch(pollUrl, {
        method: 'GET',
        headers: buildAuthHeaders(cfg.secret, false),
        signal,
      });
      dataRes = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(dataRes.error || `Response poll failed with HTTP ${res.status}`);
      }
    } catch (err) {
      if (signal?.aborted) break;
      throw err;
    }
    if (signal?.aborted) break;

    if (dataRes.responded) {
      return {
        status: 'responded',
        deliveryId: sent.deliveryId,
        actionId: dataRes.actionId ?? null,
        actionLabel: dataRes.actionLabel ?? null,
        text: dataRes.text ?? null,
        deviceName: dataRes.deviceName ?? null,
        devicePlatform: dataRes.devicePlatform ?? null,
        ownerName: dataRes.ownerName ?? null,
        respondedAt: dataRes.respondedAt ?? null,
      };
    }

    if (dataRes.cancelled) {
      return {
        status: 'cancelled',
        deliveryId: sent.deliveryId,
        cancelledBy: dataRes.cancelledBy ?? null,
        cancelReason: dataRes.cancelReason ?? null,
        cancelledAt: dataRes.cancelledAt ?? null,
      };
    }
  }

  const aborted = Boolean(signal?.aborted);
  let autoCancelled = false;
  if (autoCancelOnTimeout && sent.absoluteCancelUrl) {
    try {
      const result = await cancelNotification({
        cancelUrl: sent.absoluteCancelUrl,
        reason: aborted ? 'Aborted locally' : `Timed out after ${clampedTimeout}s`,
        webhookUrl,
        secret,
        signal: AbortSignal.timeout(5000),
      });
      autoCancelled = result.cancelled === true;
    } catch {
      // Best-effort dismissal; don't turn an interrupt into a transport error.
    }
  }

  return {
    status: aborted ? 'aborted' : 'timeout',
    deliveryId: sent.deliveryId,
    ...(!aborted ? { timeoutSeconds: clampedTimeout } : {}),
    cancelled: autoCancelled,
  };
}
