/**
 * Zero-dependency Real-Time Bridge WebSocket client for Notification Bridge by Zeaks.
 * Connects over outbound WSS to /ws/bridge and streams live phone replies with 0ms wait
 * — plus optional localhost HTTP forwarding (`nb listen --forward http://localhost:3000/...`).
 */
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { authedApiJson, resolveWebhook } from './api.mjs';
import { resolveWebhookConfig } from './client.mjs';
import { environmentWebhookUrl, loadConfig } from './config.mjs';

function toWsOrigin(httpOrigin) {
  const u = new URL(httpOrigin);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return u.origin;
}

export async function requestBridgeTicket(options = {}) {
  const explicitUrl =
    typeof options.webhookUrl === 'string' && options.webhookUrl.trim()
      ? options.webhookUrl.trim()
      : '';
  const webhookArg =
    typeof options.webhook === 'string' && options.webhook.trim() ? options.webhook.trim() : '';

  // Explicit URL or named target wins, then environment, then the saved org.
  const isUrlArg = /^https?:\/\//i.test(webhookArg);
  if (explicitUrl || isUrlArg || (!webhookArg && !options.orgId && environmentWebhookUrl())) {
    const cfg = resolveWebhookConfig({
      webhookUrl: explicitUrl || (isUrlArg ? webhookArg : undefined),
      secret: options.secret,
    });
    const ticketUrl = `${cfg.webhookUrl.replace(/\/+$/, '')}/bridge/ticket`;
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.secret) {
      headers['Authorization'] = `Bearer ${cfg.secret}`;
    }
    const res = await fetch(ticketUrl, { method: 'POST', headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to obtain bridge ticket (HTTP ${res.status})`);
    }
    return {
      wsUrl: `${toWsOrigin(cfg.origin)}${data.wsPath || '/ws/bridge'}?ticket=${encodeURIComponent(data.ticket)}`,
      orgId: data.orgId,
      orgName: data.orgName,
      webhookId: data.webhookId,
      webhookName: data.webhookName,
    };
  }

  // Case 2: Authenticated org session from `nb login` (whole org or single webhook by name/ID)
  let webhookId;
  if (webhookArg) {
    const wh = await resolveWebhook(webhookArg, options);
    webhookId = wh.id;
  }

  const orgId = options.orgId || loadConfig()?.orgId;
  if (!orgId) {
    throw new Error(
      'Not configured yet. Run "nb login" or set NB_WEBHOOK_URL before starting "nb listen".'
    );
  }

  const { data, ctx } = await authedApiJson(`/api/orgs/${encodeURIComponent(orgId)}/bridge/ticket`, {
    ...options,
    orgId,
    method: 'POST',
    body: webhookId ? { webhookId } : {},
  });

  return {
    wsUrl: `${toWsOrigin(ctx.serverUrl)}${data.wsPath || '/ws/bridge'}?ticket=${encodeURIComponent(data.ticket)}`,
    orgId: data.orgId,
    orgName: data.orgName,
    webhookId: data.webhookId,
    webhookName: data.webhookName,
  };
}

export function connectBridge(options = {}) {
  const WebSocketCtor = globalThis.WebSocket;
  if (typeof WebSocketCtor !== 'function') {
    throw new Error(
      'Built-in WebSocket is required for Real-Time Bridge. Please upgrade to Node.js 22+.'
    );
  }

  const emitter = new EventEmitter();
  const autoReconnect = options.autoReconnect !== false;
  let closed = false;
  let activeWs = null;
  let reconnectTimer = null;
  let pingTimer = null;
  let attempt = 0;
  let initialResolved = false;
  let resolveReady;
  let rejectReady;

  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  function clearTimers() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  function scheduleReconnect(reason) {
    if (closed || !autoReconnect) return;
    attempt += 1;
    const delayMs = Math.min(15_000, 1000 * Math.pow(2, Math.min(attempt - 1, 4)));
    emitter.emit('reconnecting', { attempt, delayMs, reason });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void openConnection();
    }, delayMs);
  }

  async function openConnection() {
    if (closed) return;
    let ws;
    try {
      const ticketInfo = await requestBridgeTicket(options);
      if (closed) return;
      ws = new WebSocketCtor(ticketInfo.wsUrl);
    } catch (err) {
      if (closed) return;
      if (!initialResolved) {
        initialResolved = true;
        rejectReady(err);
        return;
      }
      // EventEmitter throws on an unobserved 'error'. A transient outage
      // should not terminate nb listen or an SDK user relying on retries.
      if (emitter.listenerCount('error')) emitter.emit('error', err);
      scheduleReconnect(err instanceof Error ? err.message : String(err));
      return;
    }

    activeWs = ws;

    ws.addEventListener('open', () => {
      clearTimers();
      pingTimer = setInterval(() => {
        if (ws.readyState === WebSocketCtor.OPEN) {
          try {
            ws.send(JSON.stringify({ type: 'ping' }));
          } catch {
            // Will trigger close/reconnect
          }
        }
      }, 30_000);
      if (typeof pingTimer.unref === 'function') pingTimer.unref();
    });

    ws.addEventListener('message', (msgEvent) => {
      let parsed;
      try {
        parsed = JSON.parse(String(msgEvent.data));
      } catch {
        return;
      }
      if (parsed.type === 'pong') return;
      if (parsed.type === 'connected') {
        attempt = 0;
        if (!initialResolved) {
          initialResolved = true;
          resolveReady(parsed);
        }
        emitter.emit('connected', parsed);
        return;
      }
      emitter.emit('event', parsed);
      if (typeof parsed.event === 'string') {
        emitter.emit(parsed.event, parsed);
      }
    });

    ws.addEventListener('error', () => {
      // Wait for close event to handle retry or rejection
    });

    ws.addEventListener('close', (closeEvent) => {
      clearTimers();
      if (activeWs === ws) activeWs = null;
      const reason = closeEvent.reason || `code ${closeEvent.code}`;
      if (!initialResolved && !closed) {
        initialResolved = true;
        rejectReady(new Error(`WebSocket connection closed before handshake (${reason})`));
        return;
      }
      emitter.emit('disconnected', { code: closeEvent.code, reason });
      if (!closed) {
        scheduleReconnect(reason);
      }
    });
  }

  void openConnection();

  emitter.ready = ready;
  emitter.close = () => {
    closed = true;
    clearTimers();
    if (activeWs) {
      try {
        activeWs.close(1000, 'Client closing');
      } catch {
        // ignore
      }
      activeWs = null;
    }
  };

  return emitter;
}

function parseEventFilter(raw, hasForwardOrExec) {
  const cleaned = String(raw || (hasForwardOrExec ? 'responded' : 'all'))
    .trim()
    .toLowerCase();
  if (cleaned === 'all' || cleaned === '*') {
    return new Set(['delivery.created', 'delivery.responded', 'delivery.cancelled']);
  }
  const map = {
    created: 'delivery.created',
    'delivery.created': 'delivery.created',
    responded: 'delivery.responded',
    reply: 'delivery.responded',
    'delivery.responded': 'delivery.responded',
    cancelled: 'delivery.cancelled',
    canceled: 'delivery.cancelled',
    'delivery.cancelled': 'delivery.cancelled',
  };
  const set = new Set();
  for (const part of cleaned.split(',').map((s) => s.trim()).filter(Boolean)) {
    const resolved = map[part];
    if (!resolved) {
      throw new Error(
        `Unknown event filter "${part}". Use: all, responded, created, cancelled.`
      );
    }
    set.add(resolved);
  }
  return set;
}

function formatEventSummary(ev) {
  const ts = new Date().toLocaleTimeString();
  if (ev.event === 'delivery.responded') {
    const reply = ev.text ? ` — "${ev.text}"` : '';
    return `[${ts}] ✓ ${ev.webhookName}: ${ev.actionId} (${ev.actionLabel || ev.actionId})${reply} via ${
      ev.deviceName || 'device'
    } [${ev.deliveryId}]`;
  }
  if (ev.event === 'delivery.cancelled') {
    return `[${ts}] × ${ev.webhookName}: cancelled by ${ev.cancelledBy || 'client'} [${ev.deliveryId}]`;
  }
  return `[${ts}] → ${ev.webhookName}: "${ev.title || '(untitled)'}" (${ev.status}, ${
    ev.delivered ?? 0
  } device(s)${ev.pending ? `, ${ev.pending} pending` : ''}) [${ev.deliveryId}]`;
}

async function forwardEventToUrl(forwardUrl, ev, forwardSecret) {
  const started = Date.now();
  const headers = {
    'Content-Type': 'application/json',
    'X-Notification-Bridge-Event': ev.event || ev.type,
    'X-Notification-Bridge-Delivery-Id': ev.deliveryId || '',
  };
  if (forwardSecret) {
    headers['Authorization'] = `Bearer ${forwardSecret}`;
  }

  const res = await fetch(forwardUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(ev),
    signal: AbortSignal.timeout(15_000),
  });
  const ms = Date.now() - started;
  return { status: res.status, ok: res.ok, ms };
}

function runExecForEvent(cmd, ev, logFn) {
  const child = spawn(cmd, {
    shell: true,
    stdio: ['pipe', 'inherit', 'inherit'],
    env: {
      ...process.env,
      NB_EVENT: String(ev.event || ''),
      NB_DELIVERY_ID: String(ev.deliveryId || ''),
      NB_WEBHOOK_ID: String(ev.webhookId || ''),
      NB_WEBHOOK_NAME: String(ev.webhookName || ''),
      NB_ACTION_ID: String(ev.actionId || ''),
      NB_ACTION_LABEL: String(ev.actionLabel || ''),
      NB_TEXT: String(ev.text || ''),
      NB_DEVICE_NAME: String(ev.deviceName || ''),
    },
  });
  child.stdin.write(`${JSON.stringify(ev)}\n`);
  child.stdin.end();
  child.on('exit', (code) => {
    if (code && code !== 0) {
      logFn(`    ! exec exited with code ${code}`);
    }
  });
}

export async function runListenCommand(flags = {}) {
  const forwardUrl =
    typeof flags.forward === 'string' && flags.forward.trim() ? flags.forward.trim() : '';
  if (forwardUrl) {
    let parsed;
    try {
      parsed = new URL(forwardUrl);
    } catch {
      throw new Error(`Invalid --forward URL: "${forwardUrl}"`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`--forward URL must use http:// or https:// (got "${parsed.protocol}")`);
    }
  }

  const execCmd = typeof flags.exec === 'string' && flags.exec.trim() ? flags.exec.trim() : '';
  const forwardSecret =
    typeof flags['forward-secret'] === 'string' ? flags['forward-secret'].trim() : '';
  const eventFilter = parseEventFilter(flags.events, Boolean(forwardUrl || execCmd));
  const jsonMode = Boolean(flags.json);
  const logStatus = (msg) => {
    if (jsonMode) {
      console.error(msg);
    } else {
      console.log(msg);
    }
  };

  const bridge = connectBridge({
    webhook: typeof flags.webhook === 'string' ? flags.webhook : undefined,
    secret: typeof flags.secret === 'string' ? flags.secret : undefined,
  });

  const info = await bridge.ready;
  const scopeLabel = info.webhookName
    ? `webhook "${info.webhookName}"`
    : `all webhooks in "${info.orgName || info.orgId}"`;

  logStatus(`✓ Real-Time Bridge connected (${scopeLabel})`);
  if (forwardUrl) {
    logStatus(`  Forwarding [${Array.from(eventFilter).join(', ')}] -> POST ${forwardUrl}`);
  }
  if (execCmd) {
    logStatus(`  Executing [${Array.from(eventFilter).join(', ')}] -> ${execCmd}`);
  }
  logStatus('  Listening for live events (Ctrl+C to stop)…');

  bridge.on('reconnecting', ({ attempt, delayMs, reason }) => {
    logStatus(`! Connection lost (${reason}) — reconnecting in ${Math.round(delayMs / 1000)}s (attempt ${attempt})…`);
  });

  bridge.on('connected', () => {
    // The initial connected event was already consumed by bridge.ready.
    logStatus('✓ Reconnected to Real-Time Bridge.');
  });

  bridge.on('event', async (ev) => {
    if (!eventFilter.has(ev.event)) return;

    if (jsonMode) {
      console.log(JSON.stringify(ev));
    } else {
      console.log(formatEventSummary(ev));
    }

    if (forwardUrl) {
      try {
        const res = await forwardEventToUrl(forwardUrl, ev, forwardSecret);
        logStatus(`    ← [${res.status}] POST ${forwardUrl} (${res.ms}ms)`);
      } catch (err) {
        logStatus(
          `    ! Forward failed (${forwardUrl}): ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    if (execCmd) {
      runExecForEvent(execCmd, ev, logStatus);
    }
  });

  await new Promise((resolve) => {
    const shutdown = () => {
      logStatus('\nDisconnecting Real-Time Bridge…');
      bridge.close();
      resolve();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}
