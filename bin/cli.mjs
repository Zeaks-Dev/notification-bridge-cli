#!/usr/bin/env node
import { BUILTIN_ICONS, resolveWebhook } from '../src/api.mjs';
import {
  runLoginCommand,
  runLogoutCommand,
  runUseCommand,
  runWhoamiCommand,
} from '../src/auth-cli.mjs';
import { runListenCommand } from '../src/bridge.mjs';
import { askPhone, cancelNotification, sendNotification } from '../src/client.mjs';
import { environmentWebhookUrl, loadConfig } from '../src/config.mjs';
import {
  runDevicesCommand,
  runLogsCommand,
  runOrgsCommand,
  runPairCommand,
  runWebhooksCommand,
} from '../src/manage-cli.mjs';
import { startMcpServer } from '../src/mcp.mjs';

const HELP = `Notification Bridge CLI (nb) — by Zeaks (https://zeaks.com/notification-bridge/)

Account & Setup:
  nb login    [--server <url>]              Sign in via email 6-digit code & pick default webhook
  nb use      [webhookName]                 Switch your saved default webhook
  nb whoami   [--json]                      Show signed-in account, org & active webhook
  nb orgs     [orgName|id]                  List organizations or switch active org
  nb logout                                 Sign out and remove local credentials

Send & Control Push Notifications:
  nb notify   <title> [message] [options]   Send a one-way push notification
  nb ask      <title> [message] [options]   Send 2-way push & wait for phone tap (zero ngrok)
  nb listen   [--forward <url>] [options]   WebSocket bridge to localhost (Node.js 22+)
  nb cancel   <deliveryId> [options]        Dismiss an active notification on all devices

Manage Webhooks, Devices & Logs (requires 'nb login'):
  nb webhooks list                          List org webhooks (alias: nb wh)
  nb webhooks get    <name|id>              Show webhook URL, templates, actions & auth status
  nb webhooks create <name> [options]       Create a webhook (--preset ai-agent|deploy|payment|alert)
  nb webhooks update <name|id> [options]    Update templates, icon, actions, secret, or enabled state
  nb webhooks rotate <name|id>              Rotate a webhook's /hook/:token URL
  nb webhooks delete <name|id>              Delete a webhook
  nb devices  [list|ping <name|id>]         List paired phones/browsers or send a test ping
  nb pair     [--tags a,b]                  Generate a 15-minute phone pairing code & URL
  nb logs     [--webhook <name>] [--limit]  Inspect recent delivery logs

AI Agents & Snippets:
  nb mcp                                    Start the built-in MCP server (11 tools: push + management)
  nb init                                   Print ready-to-paste CLI, SDK & MCP setup snippets

Common Options:
  --webhook <url|name>    Webhook URL or saved org webhook name (or set NB_WEBHOOK_URL)
  --secret <token|auto>   Bearer secret override (or 'auto' / 'clear' in webhook create/update)
  --preset <name>         Starter preset for 'nb webhooks create' (ai-agent, deploy, payment, alert)
  --title / --body        Template overrides for 'nb webhooks create|update'
  --icon <name>           Built-in icon (${BUILTIN_ICONS.join(', ')})
  --actions <json>        JSON array of phone action buttons for 'nb webhooks create|update'
  --approve / --reject    Custom primary/secondary button labels ('nb ask' & 'nb webhooks create')
  --use                   Set newly created webhook as default ('nb webhooks create')
  --timeout <seconds>     Seconds to wait in 'nb ask' (default: 120, max: 600)
  --fail-on <actionId>    Exit with code 2 if user taps this actionId (e.g. --fail-on reject)
  --require-action <id>   Only succeed on this action (e.g. --require-action approve)
  --forward <url>         POST real-time events to a local HTTP endpoint ('nb listen')
  --forward-secret <tok>  Optional Bearer secret sent to your --forward localhost endpoint
  --exec <command>        Run a local shell command on each event ('nb listen')
  --events <list>         Filter events in 'nb listen': all, responded, created, cancelled
  --no-auto-cancel        Disable auto-dismiss on timeout/Ctrl+C or on webhook create/update
  --json                  Output raw JSON
  -h, --help              Show this help
`;

const BOOLEAN_FLAGS = new Set([
  'help',
  'json',
  'no-auto-cancel',
  'use',
  'enable',
  'disable',
  'silent',
  'sticky',
  'show-secret',
]);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--no-auto-cancel') {
      flags.noAutoCancel = true;
    } else if (arg === '--show-secret') {
      flags.showSecret = true;
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith('--')) {
            flags[key] = next;
            i += 1;
          } else {
            flags[key] = true;
          }
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

async function resolveFlagWebhook(flags) {
  const raw = typeof flags.webhook === 'string' ? flags.webhook.trim() : '';
  if (!raw) return { webhookUrl: undefined, secret: flags.secret };
  if (/^https?:\/\//i.test(raw)) {
    return { webhookUrl: raw, secret: flags.secret };
  }
  const wh = await resolveWebhook(raw);
  return {
    webhookUrl: wh.webhookUrl,
    secret: flags.secret || wh.auth_secret || undefined,
  };
}

function printInitSnippets(webhookUrl) {
  const sampleUrl = webhookUrl || 'https://notify.zeaks.com/hook/wh_YOUR_TOKEN';
  console.log(`=== 1. Terminal / CI approval gate (zero ngrok) ===
nb login   # or export NB_WEBHOOK_URL="${sampleUrl}"
nb ask "Deploy billing-api to prod?" "42/42 tests passed" --require-action approve && ./deploy.sh

=== 2. Built-in MCP server (Claude Code / Cursor / Codex — 11 tools) ===
{
  "mcpServers": {
    "notification-bridge": {
      "command": "npx",
      "args": ["-y", "notification-bridge", "mcp"]
    }
  }
}
`);
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];

  if (!cmd || flags.help || cmd === 'help') {
    console.log(HELP);
    process.exit(0);
  }

  if (cmd === 'login') {
    await runLoginCommand(flags);
    return;
  }

  if (cmd === 'use') {
    await runUseCommand(positionals[1], flags);
    return;
  }

  if (cmd === 'whoami') {
    runWhoamiCommand(flags);
    return;
  }

  if (cmd === 'logout') {
    await runLogoutCommand();
    return;
  }

  if (cmd === 'webhooks' || cmd === 'webhook' || cmd === 'wh') {
    await runWebhooksCommand(positionals.slice(1), flags);
    return;
  }

  if (cmd === 'devices' || cmd === 'device') {
    await runDevicesCommand(positionals.slice(1), flags);
    return;
  }

  if (cmd === 'pair') {
    await runPairCommand(flags);
    return;
  }

  if (cmd === 'logs' || cmd === 'deliveries') {
    await runLogsCommand(flags);
    return;
  }

  if (cmd === 'orgs' || cmd === 'org') {
    await runOrgsCommand(positionals.slice(1), flags);
    return;
  }

  if (cmd === 'listen' || cmd === 'bridge') {
    await runListenCommand(flags);
    return;
  }

  if (cmd === 'mcp') {
    startMcpServer();
    return;
  }

  if (cmd === 'init') {
    const saved = loadConfig();
    printInitSnippets(flags.webhook || environmentWebhookUrl() || saved?.webhookUrl);
    return;
  }

  if (cmd === 'notify') {
    const title = positionals[1];
    const message = positionals[2] ?? '';
    if (!title) {
      console.error('Error: nb notify requires a <title>. Run "nb --help" for usage.');
      process.exit(1);
    }
    const target = await resolveFlagWebhook(flags);
    const res = await sendNotification({
      title,
      message,
      url: flags.url,
      webhookUrl: target.webhookUrl,
      secret: target.secret,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.status === 'skipped') {
      console.log(`Skipped: ${res.note} [deliveryId=${res.deliveryId}]`);
    } else {
      console.log(
        `Sent (${res.status}) -> delivered to ${res.delivered ?? 0} device(s)${res.pending ? `, ${res.pending} pending` : ''} [deliveryId=${res.deliveryId}]`
      );
    }
    return;
  }

  if (cmd === 'ask') {
    const title = positionals[1];
    const message = positionals[2] ?? '';
    if (!title) {
      console.error('Error: nb ask requires a <title>. Run "nb --help" for usage.');
      process.exit(1);
    }

    for (const option of ['require-action', 'fail-on']) {
      if (flags[option] !== undefined && (typeof flags[option] !== 'string' || !flags[option].trim())) {
        throw new Error(`--${option} requires an action ID.`);
      }
    }
    const target = await resolveFlagWebhook(flags);
    const controller = new AbortController();
    const onInterrupt = () => controller.abort();
    process.once('SIGINT', onInterrupt);
    process.once('SIGTERM', onInterrupt);

    let res;
    try {
      res = await askPhone({
        title,
        message,
        url: flags.url,
        approveLabel: flags.approve,
        rejectLabel: flags.reject,
        timeoutSeconds: flags.timeout ? Number(flags.timeout) : 120,
        autoCancelOnTimeout: !flags.noAutoCancel,
        ...target,
        signal: controller.signal,
        onDispatched: (sent) => {
          if (!flags.json && sent.ok !== false && sent.absolutePollUrl && !controller.signal.aborted) {
            console.error(
              `Dispatched to ${(sent.delivered ?? 0) + (sent.pending ?? 0)} device(s). Waiting for phone response (Ctrl+C to stop)…`
            );
          }
        },
      });
    } catch (err) {
      if (!controller.signal.aborted) throw err;
      res = { status: 'aborted', cancelled: false };
    } finally {
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', onInterrupt);
    }

    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.status === 'responded') {
      const replyPart = res.text ? ` — "${res.text}"` : '';
      console.log(
        `${res.actionId} (${res.actionLabel || res.actionId})${replyPart} [via ${res.deviceName || 'device'}]`
      );
    } else if (res.status === 'timeout') {
      console.error(`Timed out after ${res.timeoutSeconds}s (auto-cancelled: ${res.cancelled}).`);
    } else if (res.status === 'cancelled') {
      console.error(`Cancelled (${res.cancelReason || 'no reason'}).`);
    } else {
      console.error(res.note || `Status: ${res.status}`);
    }

    if (controller.signal.aborted) process.exitCode = 130;
    else if (res.status === 'timeout') process.exitCode = 124;
    else if (res.status === 'cancelled') process.exitCode = 3;
    else if (res.status !== 'responded' || typeof res.actionId !== 'string' || !res.actionId.trim()) {
      process.exitCode = 1;
    } else if (res.actionId === flags['fail-on'] ||
      (flags['require-action'] && res.actionId !== flags['require-action'])) {
      process.exitCode = 2;
    }
    return;
  }

  if (cmd === 'cancel') {
    const deliveryId = positionals[1];
    if (!deliveryId) {
      console.error('Error: nb cancel requires a <deliveryId>.');
      process.exit(1);
    }
    const target = await resolveFlagWebhook(flags);
    const res = await cancelNotification({
      deliveryId,
      reason: flags.reason,
      webhookUrl: target.webhookUrl,
      secret: target.secret,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Cancelled ${res.deliveryId} on ${res.cancelledDevices ?? 0} device(s).`);
    }
    return;
  }

  console.error(`Unknown command: "${cmd}". Run "nb --help" for usage.`);
  process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
