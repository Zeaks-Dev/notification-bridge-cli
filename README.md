# notification-bridge (`nb`)

Zero-dependency **CLI (`nb`)**, **JS/TS SDK**, and **built-in MCP server** for [Notification Bridge by Zeaks](https://zeaks.com/notification-bridge/).

Create and manage webhooks, pair phones, inspect delivery logs, send rich push notifications, and wait for **Approve / Reject / Inline Reply** taps — **directly from `localhost`, CI pipelines, shell scripts, or AI agents with zero ngrok**.

---

## Install & Login

Node.js 18+ supports the CLI, MCP server and HTTP SDK. **Use Node.js 22+
for `nb listen` and `connectBridge()`**, which need the built-in WebSocket client.

```bash
# Global install (gives you both `nb` and `notification-bridge`)
npm install -g notification-bridge

# Passwordless 6-digit email login (saves credentials in ~/.notification-bridge/config.json)
nb login
```

> **CI / Headless environments:** You can skip `nb login` and set `NB_WEBHOOK_URL` (and optional `NB_WEBHOOK_SECRET`). Explicit webhook selections take priority over the environment, which takes priority over saved settings. With neither an explicit webhook nor an environment URL, `nb listen` listens to the whole active organization.

---

## CLI Usage (`nb`)

### Send & Control Push Notifications
```bash
# 1-way push notification (uses saved default webhook, or pass --webhook "Name")
nb notify "Build finished" "All 42 integration tests passed in 18s"

# 2-way approval gate from localhost (zero ngrok!)
# Requires CLI 0.4.1+ and an action with ID "approve" (not just that label).
nb ask "Deploy billing-api v2.4.0?" "42/42 tests passed" --require-action approve && ./deploy.sh

# Custom button labels + JSON output
nb ask "Run prod DB migration?" "2 tables altered" --approve "Migrate" --reject "Abort" --json

# Dismiss an active notification across all devices
nb cancel dlv_abc123 --reason "Handled at terminal"

# Real-Time WebSocket Bridge (zero ngrok, zero waiting!)
# Stream live phone replies and POST them straight to your localhost dev server
nb listen --forward http://localhost:3000/hooks/reply
nb listen --webhook "Deploy Gate" --forward http://localhost:3000/api/deploy --forward-secret my-secret
nb listen --exec "node ./on-phone-reply.mjs"
nb listen --json   # stream raw NDJSON events to stdout
```

### Manage Webhooks, Devices, Pairing & Logs
```bash
# List, inspect, create, update, rotate, and delete webhooks
nb webhooks list
nb webhooks create "Stripe Alerts" --preset payment --secret auto --use
nb webhooks create "Deploy Gate" --preset deploy --approve "Ship" --reject "Hold"
nb webhooks get "Stripe Alerts" --show-secret
nb webhooks update "Stripe Alerts" --title "Payment: {{amount}}" --icon payment
nb webhooks rotate "Stripe Alerts"
nb webhooks delete "Stripe Alerts"

# Devices, 5-second phone pairing codes, delivery logs & organizations
nb devices list
nb devices ping "My iPhone"
nb pair
nb logs --limit 10
nb orgs
nb use "Deploy Gate"
nb whoami
nb logout
```

### Approval results

`nb ask` exits 0 only after a response with an action ID. Use `--require-action approve`
for gates: `--fail-on reject` rejects that one action but permits other responses.
Nonzero exits: 1 for dispatch errors or no decision (paused, no devices or no
buttons), 2 for a disallowed action, 3 for remote cancellation, 124 for timeout
and 130 for interruption. Ctrl+C and timeout attempt to dismiss the notification
unless you pass `--no-auto-cancel`.

---

## Built-in MCP Server Add-On (`nb mcp`)

Add Notification Bridge to **Claude Code, Codex, Cursor, Windsurf, or OpenClaw** using the built-in `mcp` subcommand. After running `nb login`, no `env` block is even needed:

```json
{
  "mcpServers": {
    "notification-bridge": {
      "command": "npx",
      "args": ["-y", "notification-bridge", "mcp"]
    }
  }
}
```

### MCP Tools Exposed (11 Tools)
**Push & Reverse Bridge:**
- **`notify_phone`** — Send a one-way push notification (`title`, `message`, optional `webhook`, `url`, `data`).
- **`ask_phone`** — Send an interactive push and wait for a phone response. Cancelling the MCP request stops polling and suppresses the result. By default cancellation and timeout also attempt to dismiss the push.
- **`cancel_notification`** — Silently dismiss an active notification across all targeted devices.

**Webhook, Device & Delivery Management (powered by `nb login`):**
- **`list_webhooks`** — List all org webhooks, live `/hook/:token` URLs, templates, icons, and action buttons.
- **`create_webhook`** — Create a webhook with presets (`ai-agent`, `deploy`, `payment`, `alert`), custom `{{template}}` fields, action buttons, and optional auto-generated Bearer auth.
- **`update_webhook`** — Update templates, icon, actions, enabled state, or Bearer secret by name or ID.
- **`rotate_webhook_token`** — Rotate a webhook's `/hook/:token` URL immediately.
- **`delete_webhook`** — Delete a webhook by name or ID.
- **`list_devices`** — List paired phones and browsers in the active org.
- **`create_pairing_code`** — Generate a 15-minute phone pairing code and direct `/?pair=CODE` URL.
- **`list_deliveries`** — Inspect recent delivery logs, statuses, and phone action responses.

---

## JavaScript / TypeScript SDK

```js
import {
  askPhone,
  sendNotification,
  cancelNotification,
  connectBridge,
  listWebhooks,
  createWebhook,
  listDevices,
  listDeliveries,
} from 'notification-bridge';

// Real-Time Bridge: subscribe to instant phone taps over WebSocket (0ms wait)
const bridge = connectBridge({ webhook: 'Deploy Approvals' });
await bridge.ready;
bridge.on('delivery.responded', (ev) => {
  console.log(ev.actionId, ev.text, ev.payload);
});

// Create a webhook programmatically (after `nb login`)
const hook = await createWebhook({
  name: 'Deploy Approvals',
  preset: 'deploy',
  secret: 'auto',
});

// Send a 2-way approval push and wait for phone tap
const decision = await askPhone({
  webhookUrl: hook.webhookUrl,
  secret: hook.auth_secret,
  title: 'Promote billing-api v2.4.0?',
  message: '42/42 tests passed on main.',
  approveLabel: 'Ship v2.4.0',
  rejectLabel: 'Abort',
  timeoutSeconds: 180,
});

console.log(decision.actionId, decision.text, decision.deviceName);
```

---

## Zero Dependencies

Pure Node.js ESM (`>= 18`) using built-in `fetch` and `node:crypto` — installs in milliseconds with zero transitive dependency bloat.
