import readline from 'node:readline';
import {
  BUILTIN_ICONS,
  createPairingCode,
  createWebhook,
  deleteWebhook,
  listDeliveries,
  listDevices,
  listWebhooks,
  resolveWebhook,
  rotateWebhookToken,
  updateWebhook,
  WEBHOOK_PRESETS,
} from './api.mjs';
import { askPhone, cancelNotification, sendNotification } from './client.mjs';

const SERVER_INFO = {
  name: 'notification-bridge',
  version: '0.4.1',
};

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];

const ACTION_SCHEMA = {
  type: 'object',
  properties: {
    id: {
      type: 'string',
      description: 'Short action identifier returned when tapped (e.g. "approve", "reject").',
    },
    label: {
      type: 'string',
      description: 'Button label shown on phone (supports {{template | fallback}}).',
    },
    style: {
      type: 'string',
      enum: ['default', 'destructive'],
      description: 'Visual style of the action button.',
    },
    requiresTextInput: {
      type: 'boolean',
      description: 'Prompt the user for an optional inline text reply when tapping this button.',
    },
    textInputPlaceholder: {
      type: 'string',
      description: 'Placeholder text for the inline reply input.',
    },
  },
  required: ['id', 'label'],
};

const TOOLS = [
  {
    name: 'notify_phone',
    description:
      'Send an instant push notification to the user’s phone/devices via Notification Bridge by Zeaks (one-way, returns immediately). Use this for task completion alerts, build summaries, or status updates.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Short notification title (e.g. "Build finished" or "Migration complete").',
        },
        message: {
          type: 'string',
          description: 'Notification body message shown on the phone lock screen.',
        },
        url: {
          type: 'string',
          description: 'Optional click-through URL opened when the user taps the notification.',
        },
        data: {
          type: 'object',
          description: 'Optional extra JSON fields available to custom webhook templates.',
        },
        webhook: {
          type: 'string',
          description:
            'Optional webhook name or ID in the logged-in organization (resolves URL & Bearer secret automatically).',
        },
        webhookUrl: {
          type: 'string',
          description: 'Optional explicit webhook URL override.',
        },
      },
      required: ['title', 'message'],
    },
  },
  {
    name: 'ask_phone',
    description:
      'Send an interactive push notification with action buttons (e.g. Approve / Reject / Inline Reply) via Notification Bridge Reverse Bridge and wait cleanly over outbound HTTPS until the user taps a button on their phone (zero ngrok required). Automatically clears stale notifications on timeout.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Question or approval title (e.g. "Approve prod DB migration?").',
        },
        message: {
          type: 'string',
          description: 'Context the user needs on their lock screen to decide.',
        },
        approveLabel: {
          type: 'string',
          description:
            'Optional custom label for the primary button (maps to {{approve_label | Approve}}).',
        },
        rejectLabel: {
          type: 'string',
          description:
            'Optional custom label for the secondary button (maps to {{reject_label | Reject}}).',
        },
        timeoutSeconds: {
          type: 'number',
          description: 'Seconds to wait for a response before timing out (default: 120, max: 600).',
        },
        autoCancelOnTimeout: {
          type: 'boolean',
          description:
            'Automatically dismiss the notification off all devices if timeout expires (default: true).',
        },
        url: {
          type: 'string',
          description: 'Optional click-through URL.',
        },
        data: {
          type: 'object',
          description: 'Optional extra JSON fields for custom webhook templates.',
        },
        webhook: {
          type: 'string',
          description:
            'Optional webhook name or ID in the logged-in organization (resolves URL & Bearer secret automatically).',
        },
        webhookUrl: {
          type: 'string',
          description: 'Optional explicit webhook URL override.',
        },
      },
      required: ['title', 'message'],
    },
  },
  {
    name: 'cancel_notification',
    description:
      'Silently dismiss a previously sent Notification Bridge notification across all targeted phones/devices (e.g. if the user already answered at their keyboard).',
    inputSchema: {
      type: 'object',
      properties: {
        deliveryId: {
          type: 'string',
          description: 'The deliveryId returned by notify_phone or ask_phone.',
        },
        reason: {
          type: 'string',
          description: 'Optional cancellation reason logged in Delivery Logs.',
        },
        webhook: {
          type: 'string',
          description: 'Optional webhook name or ID in the logged-in organization.',
        },
        webhookUrl: {
          type: 'string',
          description: 'Optional explicit webhook URL override.',
        },
      },
      required: ['deliveryId'],
    },
  },
  {
    name: 'list_webhooks',
    description:
      'List all Notification Bridge webhooks in the logged-in organization, including their live /hook/:token URLs, templates, icons, action buttons, and whether Bearer auth is enabled. Requires prior `nb login`.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'create_webhook',
    description:
      'Create a new Notification Bridge webhook in the logged-in organization (supports 1-click presets like "ai-agent", "deploy", "payment", "alert", custom {{template}} fields, action buttons, and optional Bearer auth). Returns the live webhookUrl ready to embed in code or .env. Requires prior `nb login`.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Display name for the webhook (e.g. "Stripe Failed Payments").',
        },
        preset: {
          type: 'string',
          enum: Object.keys(WEBHOOK_PRESETS),
          description: 'Optional starter preset to prefill templates, icon, and actions.',
        },
        description: {
          type: 'string',
          description: 'Optional description of what triggers this webhook.',
        },
        titleTemplate: {
          type: 'string',
          description: 'Push title template (supports {{path.to.field | fallback}}).',
        },
        bodyTemplate: {
          type: 'string',
          description: 'Push body template (supports {{path.to.field | fallback}}).',
        },
        icon: {
          type: 'string',
          enum: BUILTIN_ICONS,
          description: 'Built-in icon preset (included on Free).',
        },
        clickUrlTemplate: {
          type: 'string',
          description: 'Optional click-through URL template (e.g. "{{url}}").',
        },
        actions: {
          type: 'array',
          items: ACTION_SCHEMA,
          description: 'Optional interactive phone action buttons (up to 2 on Free, 3 on Pro/Team).',
        },
        secret: {
          type: 'string',
          description:
            'Optional Bearer auth secret. Pass "auto" to generate a strong random secret, or omit for token-only URL auth.',
        },
        autoCancelOnRespond: {
          type: 'boolean',
          description: 'Auto-dismiss notification on other devices once handled (default: true).',
        },
        silent: {
          type: 'boolean',
          description: 'Deliver silently without sound/vibration.',
        },
        requireInteraction: {
          type: 'boolean',
          description: 'Keep notification sticky until dismissed on supported browsers.',
        },
        setAsDefault: {
          type: 'boolean',
          description: 'Save this webhook as the default for future CLI and MCP calls.',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'update_webhook',
    description:
      'Update an existing Notification Bridge webhook by ID or name (templates, name, icon, action buttons, enabled state, or Bearer secret). Requires prior `nb login`.',
    inputSchema: {
      type: 'object',
      properties: {
        webhook: {
          type: 'string',
          description: 'Webhook ID, token, or exact name to update.',
        },
        name: { type: 'string', description: 'New display name.' },
        description: { type: 'string', description: 'New description.' },
        titleTemplate: { type: 'string', description: 'Updated title template.' },
        bodyTemplate: { type: 'string', description: 'Updated body template.' },
        icon: { type: 'string', enum: BUILTIN_ICONS, description: 'Updated icon preset.' },
        clickUrlTemplate: { type: 'string', description: 'Updated click-through URL template.' },
        actions: {
          type: 'array',
          items: ACTION_SCHEMA,
          description: 'Updated list of interactive action buttons.',
        },
        secret: {
          type: 'string',
          description: 'Set a new Bearer secret, "auto" to generate one, or "clear" to remove it.',
        },
        enabled: {
          type: 'boolean',
          description: 'Enable or pause this webhook.',
        },
        autoCancelOnRespond: {
          type: 'boolean',
          description: 'Toggle auto-dismiss across other devices.',
        },
      },
      required: ['webhook'],
    },
  },
  {
    name: 'rotate_webhook_token',
    description:
      'Rotate a webhook’s /hook/:token URL (invalidates the old URL immediately and keeps local CLI config synced if active). Requires prior `nb login`.',
    inputSchema: {
      type: 'object',
      properties: {
        webhook: {
          type: 'string',
          description: 'Webhook ID, token, or name to rotate.',
        },
      },
      required: ['webhook'],
    },
  },
  {
    name: 'delete_webhook',
    description:
      'Permanently delete a Notification Bridge webhook by ID or name. Requires prior `nb login`.',
    inputSchema: {
      type: 'object',
      properties: {
        webhook: {
          type: 'string',
          description: 'Webhook ID, token, or name to delete.',
        },
      },
      required: ['webhook'],
    },
  },
  {
    name: 'list_devices',
    description:
      'List all paired phones and browsers in the logged-in organization so you can verify where alerts will be delivered. Requires prior `nb login`.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'create_pairing_code',
    description:
      'Generate a 15-minute phone/browser pairing code and direct URL (https://notify.zeaks.com/?pair=CODE) so the user can pair a device in 5 seconds. Requires prior `nb login`.',
    inputSchema: {
      type: 'object',
      properties: {
        defaultTags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional device group tags (Pro/Team plans).',
        },
      },
    },
  },
  {
    name: 'list_deliveries',
    description:
      'Inspect recent Notification Bridge delivery logs (status, rendered title/body, action responses, and error details). Requires prior `nb login`.',
    inputSchema: {
      type: 'object',
      properties: {
        webhook: {
          type: 'string',
          description: 'Optional webhook name or ID to filter deliveries.',
        },
        limit: {
          type: 'number',
          description: 'Max deliveries to return (default: 15).',
        },
      },
    },
  },
];

function writeMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  writeMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  writeMessage({
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  });
}

function jsonText(payload) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

async function resolveTargetWebhook(args) {
  if (args.webhookUrl) {
    return { webhookUrl: args.webhookUrl, secret: undefined };
  }
  if (args.webhook) {
    const wh = await resolveWebhook(args.webhook);
    return { webhookUrl: wh.webhookUrl, secret: wh.auth_secret || undefined };
  }
  return { webhookUrl: undefined, secret: undefined };
}

function summarizeWebhook(w, includeSecret = false) {
  return {
    id: w.id,
    name: w.name,
    description: w.description,
    enabled: Boolean(w.enabled),
    isDefault: Boolean(w.isDefault),
    webhookUrl: w.webhookUrl,
    hasAuthSecret: Boolean(w.auth_secret),
    ...(includeSecret && w.auth_secret ? { authSecret: w.auth_secret } : {}),
    icon: w.icon,
    titleTemplate: w.title_template,
    bodyTemplate: w.body_template,
    clickUrlTemplate: w.click_url_template,
    autoCancelOnRespond: Boolean(w.auto_cancel_on_respond),
    actions: w.actions || [],
  };
}

async function handleToolCall(name, args = {}, signal) {
  if (name === 'notify_phone') {
    const target = await resolveTargetWebhook(args);
    const res = await sendNotification({
      title: args.title,
      message: args.message,
      url: args.url,
      data: args.data,
      webhookUrl: target.webhookUrl,
      secret: target.secret,
    });
    return jsonText({
      ok: res.ok,
      deliveryId: res.deliveryId,
      status: res.status,
      delivered: res.delivered,
      pending: res.pending ?? 0,
      target: res.target,
      cancelUrl: res.cancelUrl,
      note: res.note,
    });
  }

  if (name === 'ask_phone') {
    const target = await resolveTargetWebhook(args);
    const res = await askPhone({
      title: args.title,
      message: args.message,
      approveLabel: args.approveLabel,
      rejectLabel: args.rejectLabel,
      timeoutSeconds: args.timeoutSeconds,
      autoCancelOnTimeout: args.autoCancelOnTimeout ?? true,
      signal,
      url: args.url,
      data: args.data,
      webhookUrl: target.webhookUrl,
      secret: target.secret,
    });
    return jsonText(res);
  }

  if (name === 'cancel_notification') {
    if (!args.deliveryId || typeof args.deliveryId !== 'string') {
      throw new Error('deliveryId is required.');
    }
    const target = await resolveTargetWebhook(args);
    const res = await cancelNotification({
      deliveryId: args.deliveryId,
      reason: args.reason || 'Dismissed via MCP tool',
      cancelledBy: 'MCP Server',
      webhookUrl: target.webhookUrl,
      secret: target.secret,
    });
    return jsonText(res);
  }

  if (name === 'list_webhooks') {
    const webhooks = await listWebhooks();
    return jsonText({
      count: webhooks.length,
      webhooks: webhooks.map((w) => summarizeWebhook(w, false)),
    });
  }

  if (name === 'create_webhook') {
    const created = await createWebhook(
      {
        name: args.name,
        preset: args.preset,
        description: args.description,
        titleTemplate: args.titleTemplate,
        bodyTemplate: args.bodyTemplate,
        icon: args.icon,
        clickUrlTemplate: args.clickUrlTemplate,
        actions: args.actions,
        secret: args.secret,
        autoCancelOnRespond: args.autoCancelOnRespond,
        silent: args.silent,
        requireInteraction: args.requireInteraction,
        setAsDefault: args.setAsDefault,
      },
      { setAsDefault: Boolean(args.setAsDefault) }
    );
    return jsonText({
      ok: true,
      webhook: summarizeWebhook(created, true),
    });
  }

  if (name === 'update_webhook') {
    const updated = await updateWebhook(args.webhook, {
      name: args.name,
      description: args.description,
      titleTemplate: args.titleTemplate,
      bodyTemplate: args.bodyTemplate,
      icon: args.icon,
      clickUrlTemplate: args.clickUrlTemplate,
      actions: args.actions,
      secret: args.secret,
      enabled: args.enabled,
      autoCancelOnRespond: args.autoCancelOnRespond,
    });
    return jsonText({
      ok: true,
      webhook: summarizeWebhook(updated, args.secret !== undefined),
    });
  }

  if (name === 'rotate_webhook_token') {
    const rotated = await rotateWebhookToken(args.webhook);
    return jsonText({
      ok: true,
      webhook: summarizeWebhook(rotated, false),
    });
  }

  if (name === 'delete_webhook') {
    const res = await deleteWebhook(args.webhook);
    return jsonText(res);
  }

  if (name === 'list_devices') {
    const devices = await listDevices();
    return jsonText({
      count: devices.length,
      devices: devices.map((d) => ({
        id: d.id,
        name: d.name,
        platform: d.platform,
        transport: d.transport,
        tags: d.tags || [],
        mutedUntil: d.muted_until || null,
        lastSeenAt: d.last_seen_at || d.created_at,
      })),
    });
  }

  if (name === 'create_pairing_code') {
    const pairing = await createPairingCode({ defaultTags: args.defaultTags });
    return jsonText({
      ok: true,
      code: pairing.code,
      pairUrl: pairing.pairUrl,
      expiresAt: pairing.expires_at,
    });
  }

  if (name === 'list_deliveries') {
    const deliveries = await listDeliveries({
      webhook: args.webhook,
      limit: args.limit ?? 15,
    });
    return jsonText({
      count: deliveries.length,
      deliveries: deliveries.map((d) => ({
        id: d.id,
        webhookId: d.webhook_id,
        status: d.status,
        title: d.rendered_title,
        body: d.rendered_body,
        deliveredCount: d.sent_count ?? 0,
        respondedActionId: d.response_action_id || null,
        respondedText: d.response_text || null,
        respondedDevice: d.response_device_name || null,
        cancelledAt: d.cancelled_at || null,
        createdAt: d.created_at,
      })),
    });
  }

  throw new Error(`Unknown tool: ${name}`);
}

export function startMcpServer() {
  const pendingAsks = new Map();
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', async (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;

    let req;
    try {
      req = JSON.parse(line);
    } catch {
      sendError(null, -32700, 'Parse error');
      return;
    }

    const { id, method, params } = req;

    // Notifications (no id) require no response
    if (id === undefined || id === null) {
      if (method === 'notifications/cancelled') {
        pendingAsks.get(params?.requestId)?.abort();
      }
      return;
    }

    try {
      if (method === 'initialize') {
        const requestedVersion = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
          ? requestedVersion
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        sendResult(id, {
          protocolVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: SERVER_INFO,
        });
        return;
      }

      if (method === 'ping') {
        sendResult(id, {});
        return;
      }

      if (method === 'tools/list') {
        sendResult(id, { tools: TOOLS });
        return;
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        const controller = toolName === 'ask_phone' ? new AbortController() : null;
        if (controller) pendingAsks.set(id, controller);
        try {
          const result = await handleToolCall(toolName, toolArgs, controller?.signal);
          if (!controller?.signal.aborted) sendResult(id, result);
        } catch (err) {
          if (controller?.signal.aborted) return;
          sendResult(id, {
            isError: true,
            content: [
              {
                type: 'text',
                text: err instanceof Error ? err.message : String(err),
              },
            ],
          });
        } finally {
          if (controller) pendingAsks.delete(id);
        }
        return;
      }

      sendError(id, -32601, `Method not found: ${method}`);
    } catch (err) {
      sendError(id, -32603, err instanceof Error ? err.message : 'Internal error');
    }
  });
}
