/**
 * Authenticated organization management client for Notification Bridge by Zeaks.
 * Powers `nb webhooks`, `nb devices`, `nb pair`, `nb logs`, `nb orgs`, the JS SDK,
 * and the built-in MCP server (`nb mcp`).
 */
import crypto from 'node:crypto';
import { DEFAULT_SERVER_URL, loadConfig, saveConfig } from './config.mjs';

export const BUILTIN_ICONS = [
  'bell',
  'success',
  'warning',
  'error',
  'rocket',
  'payment',
  'terminal',
  'shield',
];

export const WEBHOOK_PRESETS = {
  'ai-agent': {
    description: 'Two-way Approve / Reject push for AI agents, MCP servers, and CLI scripts.',
    title_template: '{{title | Agent needs approval}}',
    body_template: '{{message | Tap Approve or Reject to continue}}',
    icon: 'terminal',
    click_url_template: '{{url}}',
    auto_cancel_on_respond: true,
    actions: [
      { id: 'approve', label: '{{approve_label | Approve}}', style: 'default' },
      {
        id: 'reject',
        label: '{{reject_label | Reject}}',
        style: 'destructive',
        requiresTextInput: true,
        textInputPlaceholder: 'Optional feedback for the agent…',
      },
    ],
    sample_payload: JSON.stringify(
      {
        title: 'Approve prod DB migration?',
        message: 'Agent wants to run "prisma migrate deploy" on prod-eu-1.',
        approve_label: 'Approve',
        reject_label: 'Reject',
      },
      null,
      2
    ),
  },
  deploy: {
    description: 'CI/CD release gate and deployment notifications.',
    title_template: '{{title | Deploy {{service | app}} {{version | latest}}?}}',
    body_template: '{{message | Build passed — tap to promote or abort.}}',
    icon: 'rocket',
    click_url_template: '{{url}}',
    auto_cancel_on_respond: true,
    actions: [
      { id: 'approve', label: '{{approve_label | Ship it}}', style: 'default' },
      { id: 'reject', label: '{{reject_label | Abort}}', style: 'destructive' },
    ],
    sample_payload: JSON.stringify(
      {
        service: 'billing-api',
        version: 'v2.4.0',
        message: '42/42 tests green on main.',
      },
      null,
      2
    ),
  },
  payment: {
    description: 'Payment, subscription, and billing alerts.',
    title_template: '{{title | Payment: {{amount | $49.00}}}}',
    body_template: '{{message | {{customer | Customer}} completed checkout.}}',
    icon: 'payment',
    click_url_template: '{{url}}',
    auto_cancel_on_respond: true,
    actions: [],
    sample_payload: JSON.stringify(
      {
        amount: '$49.00',
        customer: 'Alex Rivera',
        message: 'Alex Rivera upgraded to Pro.',
      },
      null,
      2
    ),
  },
  alert: {
    description: 'Server, uptime, and error alerts.',
    title_template: '{{title | Alert: {{service | production}}}}',
    body_template: '{{message | An alert was triggered.}}',
    icon: 'error',
    click_url_template: '{{url}}',
    auto_cancel_on_respond: true,
    actions: [],
    sample_payload: JSON.stringify(
      {
        service: 'api-eu-1',
        message: 'HTTP 5xx error rate exceeded 2%.',
      },
      null,
      2
    ),
  },
};

export function generateWebhookSecret() {
  return `nbsec_${crypto.randomBytes(24).toString('hex')}`;
}

export function resolveAuthContext(overrides = {}) {
  const saved = loadConfig();
  const serverUrl = String(overrides.serverUrl || saved?.serverUrl || DEFAULT_SERVER_URL)
    .trim()
    .replace(/\/+$/, '');
  const sessionCookie = String(overrides.sessionCookie || saved?.sessionCookie || '').trim();
  const orgId = String(overrides.orgId || saved?.orgId || '').trim();

  if (!sessionCookie) {
    throw new Error(
      'Not logged in. Run "nb login" first to manage webhooks, devices, and delivery logs.'
    );
  }
  if (!orgId && !overrides.allowMissingOrg) {
    throw new Error('No active organization selected. Run "nb login" or "nb orgs <name>".');
  }

  return { serverUrl, sessionCookie, orgId, saved };
}

export async function authedApiJson(urlPath, opts = {}) {
  const ctx = resolveAuthContext(opts);
  const headers = {
    'Content-Type': 'application/json',
    Cookie: ctx.sessionCookie,
  };
  const res = await fetch(`${ctx.serverUrl}${urlPath}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    throw new Error('Your CLI session expired or is invalid. Run "nb login" to sign in again.');
  }
  if (!res.ok) {
    const planHint =
      data.code === 'PLAN_LIMIT_REACHED' && data.requiredPlan
        ? ` (requires ${String(data.requiredPlan).toUpperCase()} plan)`
        : '';
    throw new Error((data.error || `Server returned HTTP ${res.status}`) + planHint);
  }
  return { data, ctx };
}

function enrichWebhook(serverUrl, webhook, activeWebhookId) {
  return {
    ...webhook,
    webhookUrl: `${serverUrl}/hook/${webhook.token}`,
    isDefault: Boolean(activeWebhookId && webhook.id === activeWebhookId),
  };
}

function syncDefaultConfigIfMatched(saved, serverUrl, updatedWebhook) {
  if (!saved || saved.webhookId !== updatedWebhook.id) return;
  saveConfig({
    ...saved,
    webhookName: updatedWebhook.name,
    webhookUrl: `${serverUrl}/hook/${updatedWebhook.token}`,
    webhookSecret: updatedWebhook.auth_secret || null,
    updatedAt: new Date().toISOString(),
  });
}

export async function getAccount(opts = {}) {
  const { data, ctx } = await authedApiJson('/api/auth/me', {
    ...opts,
    allowMissingOrg: true,
  });
  if (!data.user) {
    throw new Error('Your CLI session expired. Run "nb login" to sign in again.');
  }
  return {
    user: data.user,
    orgs: Array.isArray(data.orgs) ? data.orgs : [],
    activeOrgId: ctx.orgId || null,
    serverUrl: ctx.serverUrl,
  };
}

export async function switchOrg(idOrName, opts = {}) {
  const acct = await getAccount(opts);
  const query = String(idOrName || '').trim().toLowerCase();
  const match = acct.orgs.find(
    (o) =>
      o.id === idOrName ||
      o.slug?.toLowerCase() === query ||
      o.name.toLowerCase() === query
  );
  if (!match) {
    throw new Error(
      `Organization "${idOrName}" not found. Available: ${
        acct.orgs.map((o) => o.name).join(', ') || '(none)'
      }`
    );
  }

  const saved = loadConfig() || {};
  const { data: whData } = await authedApiJson(`/api/orgs/${encodeURIComponent(match.id)}/webhooks`, {
    ...opts,
    orgId: match.id,
  });
  const webhooks = Array.isArray(whData.webhooks) ? whData.webhooks : [];
  const firstWh = webhooks[0] || null;

  saveConfig({
    ...saved,
    serverUrl: acct.serverUrl,
    orgId: match.id,
    orgName: match.name,
    webhookId: firstWh?.id || null,
    webhookName: firstWh?.name || null,
    webhookUrl: firstWh ? `${acct.serverUrl}/hook/${firstWh.token}` : null,
    webhookSecret: firstWh?.auth_secret || null,
    updatedAt: new Date().toISOString(),
  });

  return {
    org: match,
    defaultWebhook: firstWh ? enrichWebhook(acct.serverUrl, firstWh, firstWh.id) : null,
  };
}

export async function listWebhooks(opts = {}) {
  const ctx = resolveAuthContext(opts);
  const { data } = await authedApiJson(`/api/orgs/${encodeURIComponent(ctx.orgId)}/webhooks`, opts);
  const webhooks = Array.isArray(data.webhooks) ? data.webhooks : [];
  return webhooks.map((w) => enrichWebhook(ctx.serverUrl, w, ctx.saved?.webhookId));
}

export async function resolveWebhook(idOrName, opts = {}) {
  const target = String(idOrName || '').trim();
  if (!target) {
    throw new Error('Please specify a webhook name or ID.');
  }
  const webhooks = await listWebhooks(opts);
  const lower = target.toLowerCase();
  const match = webhooks.find(
    (w) => w.id === target || w.token === target || w.name.toLowerCase() === lower
  );
  if (!match) {
    throw new Error(
      `Webhook "${target}" not found. Available: ${webhooks.map((w) => w.name).join(', ') || '(none)'}`
    );
  }
  return match;
}

function normalizeSecretInput(secret) {
  if (secret === undefined) return undefined;
  if (secret === null || secret === '' || secret === 'clear' || secret === 'none') return null;
  if (secret === 'auto') return generateWebhookSecret();
  return String(secret).trim();
}

function buildWebhookPayload(input = {}, isCreate = false) {
  const presetKey = typeof input.preset === 'string' ? input.preset.trim().toLowerCase() : '';
  const preset = presetKey ? WEBHOOK_PRESETS[presetKey] : null;
  if (presetKey && !preset) {
    throw new Error(
      `Unknown preset "${presetKey}". Valid presets: ${Object.keys(WEBHOOK_PRESETS).join(', ')}.`
    );
  }

  const base = isCreate && preset ? { ...preset } : {};
  const payload = { ...base };

  const assignIfDefined = (key, value) => {
    if (value !== undefined) payload[key] = value;
  };

  assignIfDefined('name', input.name);
  assignIfDefined('description', input.description);
  assignIfDefined('title_template', input.title_template ?? input.titleTemplate);
  assignIfDefined('body_template', input.body_template ?? input.bodyTemplate);
  assignIfDefined('icon', input.icon);
  assignIfDefined('custom_icon_url', input.custom_icon_url ?? input.customIconUrl);
  assignIfDefined('click_url_template', input.click_url_template ?? input.clickUrlTemplate);
  assignIfDefined('tag_template', input.tag_template ?? input.tagTemplate);
  assignIfDefined('require_interaction', input.require_interaction ?? input.requireInteraction);
  assignIfDefined('silent', input.silent);
  assignIfDefined('enabled', input.enabled);
  assignIfDefined(
    'auto_cancel_on_respond',
    input.auto_cancel_on_respond ?? input.autoCancelOnRespond
  );
  assignIfDefined('target_mode', input.target_mode ?? input.targetMode);
  assignIfDefined('target_device_ids', input.target_device_ids ?? input.targetDeviceIds);
  assignIfDefined('target_tags', input.target_tags ?? input.targetTags);
  assignIfDefined('target_tag_template', input.target_tag_template ?? input.targetTagTemplate);

  if (input.sample_payload !== undefined || input.samplePayload !== undefined) {
    const rawSample = input.sample_payload ?? input.samplePayload;
    payload.sample_payload =
      typeof rawSample === 'string' ? rawSample : JSON.stringify(rawSample, null, 2);
  }

  const secretVal = normalizeSecretInput(
    input.auth_secret !== undefined ? input.auth_secret : input.secret
  );
  if (secretVal !== undefined) {
    payload.auth_secret = secretVal;
  }

  if (input.actions !== undefined) {
    payload.actions = input.actions;
  } else if (input.approveLabel || input.rejectLabel) {
    payload.actions = [
      {
        id: 'approve',
        label: input.approveLabel || '{{approve_label | Approve}}',
        style: 'default',
      },
      {
        id: 'reject',
        label: input.rejectLabel || '{{reject_label | Reject}}',
        style: 'destructive',
        requiresTextInput: true,
        textInputPlaceholder: 'Optional feedback…',
      },
    ];
  }

  return payload;
}

export async function createWebhook(input = {}, opts = {}) {
  const ctx = resolveAuthContext(opts);
  const payload = buildWebhookPayload(input, true);
  if (!payload.name || !String(payload.name).trim()) {
    throw new Error('Webhook name is required.');
  }

  const { data } = await authedApiJson(`/api/orgs/${encodeURIComponent(ctx.orgId)}/webhooks`, {
    ...opts,
    method: 'POST',
    body: payload,
  });
  const created = data.webhook;

  if (opts.setAsDefault || input.setAsDefault) {
    const saved = loadConfig();
    if (saved) {
      saveConfig({
        ...saved,
        webhookId: created.id,
        webhookName: created.name,
        webhookUrl: `${ctx.serverUrl}/hook/${created.token}`,
        webhookSecret: created.auth_secret || null,
        updatedAt: new Date().toISOString(),
      });
    }
  }

  const activeId =
    opts.setAsDefault || input.setAsDefault ? created.id : ctx.saved?.webhookId;
  return enrichWebhook(ctx.serverUrl, created, activeId);
}

export async function updateWebhook(idOrName, patch = {}, opts = {}) {
  const existing = await resolveWebhook(idOrName, opts);
  const ctx = resolveAuthContext(opts);
  const payload = buildWebhookPayload(patch, false);

  if (Object.keys(payload).length === 0) {
    throw new Error('No update fields provided.');
  }

  const { data } = await authedApiJson(
    `/api/orgs/${encodeURIComponent(ctx.orgId)}/webhooks/${encodeURIComponent(existing.id)}`,
    {
      ...opts,
      method: 'PUT',
      body: payload,
    }
  );
  const updated = data.webhook;
  syncDefaultConfigIfMatched(ctx.saved, ctx.serverUrl, updated);
  return enrichWebhook(ctx.serverUrl, updated, ctx.saved?.webhookId);
}

export async function rotateWebhookToken(idOrName, opts = {}) {
  const existing = await resolveWebhook(idOrName, opts);
  const ctx = resolveAuthContext(opts);

  const { data } = await authedApiJson(
    `/api/orgs/${encodeURIComponent(ctx.orgId)}/webhooks/${encodeURIComponent(existing.id)}/rotate-token`,
    {
      ...opts,
      method: 'POST',
    }
  );
  const updated = data.webhook;
  syncDefaultConfigIfMatched(ctx.saved, ctx.serverUrl, updated);
  return enrichWebhook(ctx.serverUrl, updated, ctx.saved?.webhookId);
}

export async function deleteWebhook(idOrName, opts = {}) {
  const existing = await resolveWebhook(idOrName, opts);
  const ctx = resolveAuthContext(opts);

  await authedApiJson(
    `/api/orgs/${encodeURIComponent(ctx.orgId)}/webhooks/${encodeURIComponent(existing.id)}`,
    {
      ...opts,
      method: 'DELETE',
    }
  );

  if (ctx.saved && ctx.saved.webhookId === existing.id) {
    const remaining = await listWebhooks(opts).catch(() => []);
    const next = remaining[0] || null;
    saveConfig({
      ...ctx.saved,
      webhookId: next?.id || null,
      webhookName: next?.name || null,
      webhookUrl: next ? next.webhookUrl : null,
      webhookSecret: next?.auth_secret || null,
      updatedAt: new Date().toISOString(),
    });
  }

  return { ok: true, deletedId: existing.id, deletedName: existing.name };
}

export async function listDevices(opts = {}) {
  const ctx = resolveAuthContext(opts);
  const { data } = await authedApiJson(`/api/orgs/${encodeURIComponent(ctx.orgId)}/devices`, opts);
  return Array.isArray(data.devices) ? data.devices : [];
}

export async function pingDevice(idOrName, opts = {}) {
  const devices = await listDevices(opts);
  const target = String(idOrName || '').trim();
  const lower = target.toLowerCase();
  const match = devices.find((d) => d.id === target || d.name.toLowerCase() === lower);
  if (!match) {
    throw new Error(
      `Device "${target}" not found. Available: ${devices.map((d) => d.name).join(', ') || '(none)'}`
    );
  }
  const ctx = resolveAuthContext(opts);
  const { data } = await authedApiJson(
    `/api/orgs/${encodeURIComponent(ctx.orgId)}/devices/${encodeURIComponent(match.id)}/ping`,
    {
      ...opts,
      method: 'POST',
    }
  );
  return { device: match, ...data };
}

export async function createPairingCode(opts = {}) {
  const ctx = resolveAuthContext(opts);
  const body =
    Array.isArray(opts.defaultTags) && opts.defaultTags.length > 0
      ? { defaultTags: opts.defaultTags }
      : {};
  const { data } = await authedApiJson(
    `/api/orgs/${encodeURIComponent(ctx.orgId)}/pairing-tokens`,
    {
      ...opts,
      method: 'POST',
      body,
    }
  );
  const pairing = data.pairing;
  return {
    ...pairing,
    pairUrl: `${ctx.serverUrl}/?pair=${encodeURIComponent(pairing.code)}`,
  };
}

export async function listDeliveries(opts = {}) {
  const ctx = resolveAuthContext(opts);
  const params = new URLSearchParams();
  if (opts.webhook) {
    const wh = await resolveWebhook(opts.webhook, opts);
    params.set('webhookId', wh.id);
  } else if (opts.webhookId) {
    params.set('webhookId', opts.webhookId);
  }
  if (opts.limit) {
    params.set('limit', String(opts.limit));
  }
  const qs = params.toString() ? `?${params.toString()}` : '';
  const { data } = await authedApiJson(
    `/api/orgs/${encodeURIComponent(ctx.orgId)}/deliveries${qs}`,
    opts
  );
  return Array.isArray(data.deliveries) ? data.deliveries : [];
}

export async function getDelivery(deliveryId, opts = {}) {
  const ctx = resolveAuthContext(opts);
  const { data } = await authedApiJson(
    `/api/orgs/${encodeURIComponent(ctx.orgId)}/deliveries/${encodeURIComponent(deliveryId)}`,
    opts
  );
  return data.delivery;
}
