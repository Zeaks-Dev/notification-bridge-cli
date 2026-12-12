import {
  BUILTIN_ICONS,
  createPairingCode,
  createWebhook,
  deleteWebhook,
  getAccount,
  listDeliveries,
  listDevices,
  listWebhooks,
  pingDevice,
  resolveWebhook,
  rotateWebhookToken,
  switchOrg,
  updateWebhook,
  WEBHOOK_PRESETS,
} from './api.mjs';

function parseActionsFlag(raw) {
  if (!raw) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('--actions must be valid JSON array (e.g. \'[{"id":"ok","label":"OK"}]\').');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('--actions must be a JSON array.');
  }
  return parsed;
}

function formatWebhookLine(w) {
  const star = w.isDefault ? '*' : ' ';
  const state = w.enabled ? '' : ' [paused]';
  const twoWay = Array.isArray(w.actions) && w.actions.length > 0 ? ' [2-way]' : '';
  const auth = w.auth_secret ? ' [Bearer]' : '';
  return `${star} ${w.name}${twoWay}${auth}${state}\n    id:  ${w.id}\n    url: ${w.webhookUrl}`;
}

export async function runWebhooksCommand(subArgs = [], flags = {}) {
  const sub = subArgs[0] || 'list';

  if (sub === 'list' || sub === 'ls') {
    const webhooks = await listWebhooks();
    if (flags.json) {
      console.log(JSON.stringify({ webhooks }, null, 2));
      return;
    }
    if (webhooks.length === 0) {
      console.log('No webhooks yet. Create one with: nb webhooks create "My Alerts" --preset ai-agent');
      return;
    }
    console.log(`Webhooks (${webhooks.length}) — * marks active default:\n`);
    for (const w of webhooks) {
      console.log(formatWebhookLine(w));
    }
    return;
  }

  if (sub === 'get' || sub === 'show' || sub === 'info') {
    const target = subArgs[1];
    if (!target) {
      throw new Error('Usage: nb webhooks get <name|id> [--show-secret] [--json]');
    }
    const w = await resolveWebhook(target);
    if (flags.json) {
      const out = flags.showSecret ? w : { ...w, auth_secret: w.auth_secret ? '***' : null };
      console.log(JSON.stringify({ webhook: out }, null, 2));
      return;
    }
    console.log(`Name:         ${w.name}${w.isDefault ? ' (default)' : ''}`);
    console.log(`ID:           ${w.id}`);
    console.log(`Status:       ${w.enabled ? 'Enabled' : 'Paused'}`);
    console.log(`URL:          ${w.webhookUrl}`);
    console.log(
      `Bearer auth:  ${
        w.auth_secret ? (flags.showSecret ? w.auth_secret : 'Enabled (use --show-secret to reveal)') : 'None'
      }`
    );
    console.log(`Icon:         ${w.icon}`);
    console.log(`Title tpl:    ${w.title_template}`);
    console.log(`Body tpl:     ${w.body_template}`);
    if (w.click_url_template) console.log(`Click URL:    ${w.click_url_template}`);
    console.log(`Auto-cancel:  ${w.auto_cancel_on_respond ? 'On' : 'Off'}`);
    const actions = Array.isArray(w.actions) ? w.actions : [];
    console.log(
      `Actions:      ${
        actions.length > 0 ? actions.map((a) => `${a.id}="${a.label}"`).join(', ') : '(none — 1-way)'
      }`
    );
    return;
  }

  if (sub === 'create' || sub === 'new' || sub === 'add') {
    const name = subArgs[1] || flags.name;
    if (!name) {
      throw new Error(
        `Usage: nb webhooks create <name> [--preset ${Object.keys(WEBHOOK_PRESETS).join('|')}] [--title <tpl>] [--body <tpl>] [--icon ${BUILTIN_ICONS.join('|')}] [--secret <token|auto>] [--use] [--json]`
      );
    }

    const actions = parseActionsFlag(flags.actions);
    const created = await createWebhook(
      {
        name,
        preset: flags.preset,
        description: flags.description,
        titleTemplate: flags.title,
        bodyTemplate: flags.body,
        icon: flags.icon,
        clickUrlTemplate: flags['click-url'] ?? flags.url,
        actions,
        approveLabel: flags.approve,
        rejectLabel: flags.reject,
        secret: flags.secret,
        autoCancelOnRespond: flags.noAutoCancel ? false : undefined,
        silent: flags.silent ? true : undefined,
        requireInteraction: flags.sticky ? true : undefined,
        setAsDefault: Boolean(flags.use),
      },
      { setAsDefault: Boolean(flags.use) }
    );

    if (flags.json) {
      console.log(JSON.stringify({ webhook: created }, null, 2));
      return;
    }

    console.log(`✓ Created webhook "${created.name}" (${created.id})`);
    console.log(`  URL:    ${created.webhookUrl}`);
    if (created.auth_secret) {
      console.log(`  Secret: ${created.auth_secret}`);
    }
    if (flags.use) {
      console.log('  Active: Set as default CLI webhook.');
    }
    return;
  }

  if (sub === 'update' || sub === 'edit') {
    const target = subArgs[1];
    if (!target) {
      throw new Error(
        'Usage: nb webhooks update <name|id> [--name <new>] [--title <tpl>] [--body <tpl>] [--icon <icon>] [--secret <token|auto|clear>] [--enable|--disable]'
      );
    }
    const actions = parseActionsFlag(flags.actions);
    const enabled = flags.enable ? true : flags.disable ? false : undefined;

    const updated = await updateWebhook(target, {
      name: flags.name,
      description: flags.description,
      titleTemplate: flags.title,
      bodyTemplate: flags.body,
      icon: flags.icon,
      clickUrlTemplate: flags['click-url'] ?? flags.url,
      actions,
      approveLabel: flags.approve,
      rejectLabel: flags.reject,
      secret: flags.secret,
      enabled,
      autoCancelOnRespond: flags.noAutoCancel ? false : undefined,
      silent: flags.silent ? true : undefined,
      requireInteraction: flags.sticky ? true : undefined,
    });

    if (flags.json) {
      console.log(JSON.stringify({ webhook: updated }, null, 2));
      return;
    }
    console.log(`✓ Updated webhook "${updated.name}" (${updated.id})`);
    console.log(`  URL: ${updated.webhookUrl}`);
    if (flags.secret && updated.auth_secret) {
      console.log(`  New secret: ${updated.auth_secret}`);
    } else if (flags.secret === 'clear' || flags.secret === 'none') {
      console.log('  Bearer secret cleared.');
    }
    return;
  }

  if (sub === 'rotate' || sub === 'rotate-token') {
    const target = subArgs[1];
    if (!target) {
      throw new Error('Usage: nb webhooks rotate <name|id> [--json]');
    }
    const rotated = await rotateWebhookToken(target);
    if (flags.json) {
      console.log(JSON.stringify({ webhook: rotated }, null, 2));
      return;
    }
    console.log(`✓ Rotated token for "${rotated.name}".`);
    console.log(`  New URL: ${rotated.webhookUrl}`);
    return;
  }

  if (sub === 'delete' || sub === 'rm' || sub === 'remove') {
    const target = subArgs[1];
    if (!target) {
      throw new Error('Usage: nb webhooks delete <name|id> [--json]');
    }
    const res = await deleteWebhook(target);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`✓ Deleted webhook "${res.deletedName}" (${res.deletedId}).`);
    return;
  }

  throw new Error(
    `Unknown webhooks subcommand "${sub}". Try: list, get, create, update, rotate, delete.`
  );
}

export async function runDevicesCommand(subArgs = [], flags = {}) {
  const sub = subArgs[0] || 'list';

  if (sub === 'list' || sub === 'ls') {
    const devices = await listDevices();
    if (flags.json) {
      console.log(JSON.stringify({ devices }, null, 2));
      return;
    }
    if (devices.length === 0) {
      console.log('No paired devices yet. Run "nb pair" to get a 5-second phone pairing code.');
      return;
    }
    console.log(`Paired devices (${devices.length}):\n`);
    for (const d of devices) {
      const tags = Array.isArray(d.tags) && d.tags.length > 0 ? ` [${d.tags.join(', ')}]` : '';
      const muted = d.muted_until ? ' [muted]' : '';
      console.log(`- ${d.name} (${d.platform}, ${d.transport})${tags}${muted}`);
      console.log(`    id: ${d.id}`);
    }
    return;
  }

  if (sub === 'ping') {
    const target = subArgs[1];
    if (!target) {
      throw new Error('Usage: nb devices ping <name|id> [--json]');
    }
    const res = await pingDevice(target);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`✓ Pinged "${res.device.name}" (sent=${res.sent}, pending=${res.pending ?? 0}, failed=${res.failed}).`);
    return;
  }

  throw new Error(`Unknown devices subcommand "${sub}". Try: list, ping.`);
}

export async function runPairCommand(flags = {}) {
  const tags =
    typeof flags.tags === 'string' && flags.tags.trim()
      ? flags.tags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : undefined;
  const pairing = await createPairingCode({ defaultTags: tags });
  if (flags.json) {
    console.log(JSON.stringify({ pairing }, null, 2));
    return;
  }
  console.log('Phone / Browser Pairing Code (valid 15 minutes):');
  console.log(`  Code: ${pairing.code}`);
  console.log(`  URL:  ${pairing.pairUrl}`);
  console.log('\nOpen the URL on your phone or enter the code at https://notify.zeaks.com.');
}

export async function runLogsCommand(flags = {}) {
  const limit = flags.limit ? Number.parseInt(String(flags.limit), 10) : 15;
  const deliveries = await listDeliveries({
    webhook: typeof flags.webhook === 'string' ? flags.webhook : undefined,
    limit: Number.isFinite(limit) && limit > 0 ? limit : 15,
  });

  if (flags.json) {
    console.log(JSON.stringify({ deliveries }, null, 2));
    return;
  }

  if (deliveries.length === 0) {
    console.log('No deliveries logged yet.');
    return;
  }

  console.log(`Recent deliveries (${deliveries.length}):\n`);
  for (const d of deliveries) {
    const resp = d.response_action_id
      ? ` -> ${d.response_action_id}${d.response_text ? ` ("${d.response_text}")` : ''} via ${
          d.response_device_name || 'device'
        }`
      : d.cancelled_at
      ? ' -> cancelled'
      : '';
    console.log(`[${d.status}] ${d.rendered_title || '(untitled)'}${resp}`);
    console.log(`    id: ${d.id}  at: ${d.created_at}  delivered: ${d.sent_count ?? 0}`);
  }
}

export async function runOrgsCommand(subArgs = [], flags = {}) {
  const target = subArgs[0];
  if (target) {
    const switched = await switchOrg(target);
    if (flags.json) {
      console.log(JSON.stringify(switched, null, 2));
      return;
    }
    console.log(`✓ Switched active organization to "${switched.org.name}" (${switched.org.role}).`);
    if (switched.defaultWebhook) {
      console.log(`  Default webhook: ${switched.defaultWebhook.name}`);
    }
    return;
  }

  const acct = await getAccount();
  if (flags.json) {
    console.log(JSON.stringify(acct, null, 2));
    return;
  }
  console.log(`Organizations for ${acct.user.email} — * marks active:\n`);
  for (const o of acct.orgs) {
    const star = o.id === acct.activeOrgId ? '*' : ' ';
    console.log(`${star} ${o.name} (${o.role}, ${o.plan || 'free'}) [${o.id}]`);
  }
}
