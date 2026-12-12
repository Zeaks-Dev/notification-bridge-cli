import readline from 'node:readline';
import {
  clearConfig,
  DEFAULT_SERVER_URL,
  environmentWebhookUrl,
  getConfigPath,
  loadConfig,
  saveConfig,
} from './config.mjs';

function createPrompter() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
  });
  const lineQueue = [];
  const waiters = [];
  let closed = false;

  rl.on('line', (line) => {
    if (waiters.length > 0) {
      const next = waiters.shift();
      next(line);
    } else {
      lineQueue.push(line);
    }
  });

  rl.on('close', () => {
    closed = true;
    while (waiters.length > 0) {
      const next = waiters.shift();
      next('');
    }
  });

  return {
    ask(promptText) {
      if (process.stdout.isTTY || !closed) {
        process.stdout.write(promptText);
      }
      if (lineQueue.length > 0) {
        return Promise.resolve(lineQueue.shift());
      }
      if (closed) {
        return Promise.resolve('');
      }
      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    },
    close() {
      rl.close();
    },
  };
}

function normalizeServerUrl(raw) {
  const cleaned = String(raw || DEFAULT_SERVER_URL).trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error(`Invalid server URL: "${cleaned}"`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Server URL must use https:// or http:// (got "${parsed.protocol}")`);
  }
  return parsed.origin;
}

async function apiJson(serverUrl, urlPath, opts = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(opts.cookie ? { Cookie: opts.cookie } : {}),
  };
  const res = await fetch(`${serverUrl}${urlPath}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const setCookie = res.headers.get('set-cookie');
  const cookie = setCookie ? setCookie.split(';')[0] : null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Server returned HTTP ${res.status}`);
  }
  return { data, cookie };
}

async function createAiAgentWebhook(serverUrl, cookie, orgId) {
  const { data } = await apiJson(serverUrl, `/api/orgs/${encodeURIComponent(orgId)}/webhooks`, {
    method: 'POST',
    cookie,
    body: {
      name: 'AI Agent Approval',
      description: 'Two-way Approve / Reject push for nb CLI & MCP servers.',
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
  });
  return data.webhook;
}

async function pickWebhookInteractively({ prompter, serverUrl, cookie, org, preselectName }) {
  const { data } = await apiJson(
    serverUrl,
    `/api/orgs/${encodeURIComponent(org.id)}/webhooks`,
    { cookie }
  );
  const webhooks = Array.isArray(data.webhooks) ? data.webhooks : [];

  if (preselectName) {
    const lower = preselectName.trim().toLowerCase();
    const match = webhooks.find(
      (w) => w.name.toLowerCase() === lower || w.id === preselectName.trim()
    );
    if (!match) {
      throw new Error(
        `Webhook "${preselectName}" not found in ${org.name}. Available: ${
          webhooks.map((w) => w.name).join(', ') || '(none)'
        }`
      );
    }
    return match;
  }

  const isAdmin = org.role === 'owner' || org.role === 'admin';
  console.log(`\nWebhooks in ${org.name}:`);
  webhooks.forEach((w, idx) => {
    const twoWay = Array.isArray(w.actions) && w.actions.length > 0 ? ' [2-way]' : '';
    const secretTag = w.auth_secret ? ' [Bearer]' : '';
    console.log(`  ${idx + 1}) ${w.name}${twoWay}${secretTag}`);
  });
  if (isAdmin) {
    console.log(`  ${webhooks.length + 1}) + Create new "AI Agent Approval" webhook [2-way]`);
  }

  if (webhooks.length === 0 && !isAdmin) {
    throw new Error(`No webhooks exist in ${org.name} yet. Ask an admin to create one.`);
  }

  const defaultChoice = webhooks.length > 0 ? 1 : 1;
  const answer = (
    await prompter.ask(`Select default webhook [${defaultChoice}]: `)
  ).trim();
  const choice = answer ? Number.parseInt(answer, 10) : defaultChoice;

  if (isAdmin && choice === webhooks.length + 1) {
    const created = await createAiAgentWebhook(serverUrl, cookie, org.id);
    console.log(`Created webhook "${created.name}".`);
    return created;
  }

  const picked = webhooks[(Number.isFinite(choice) ? choice : defaultChoice) - 1] || webhooks[0];
  if (!picked) {
    throw new Error('Invalid webhook selection.');
  }
  return picked;
}

export async function runLoginCommand(flags = {}) {
  const existing = loadConfig();
  const serverUrl = normalizeServerUrl(flags.server || existing?.serverUrl || DEFAULT_SERVER_URL);
  const prompter = createPrompter();

  try {
    console.log(`Signing in to Notification Bridge (${serverUrl})`);

    const rawEmail =
      typeof flags.email === 'string' && flags.email.trim()
        ? flags.email.trim()
        : (await prompter.ask('Email address: ')).trim();
    const email = rawEmail.toLowerCase();
    if (!email || !email.includes('@')) {
      throw new Error('Please enter a valid email address.');
    }

    const reqRes = await apiJson(serverUrl, '/api/auth/email/request', {
      method: 'POST',
      body: { email },
    });
    const modeNote =
      reqRes.data.deliveryMode === 'console'
        ? 'Check the server console for your 6-digit code.'
        : `Sent a 6-digit sign-in code to ${email}.`;
    console.log(modeNote);

    const rawCode =
      typeof flags.code === 'string' && flags.code.trim()
        ? flags.code.trim()
        : (await prompter.ask('6-digit code: ')).trim();
    const code = rawCode.replace(/\D/g, '');
    if (code.length !== 6) {
      throw new Error('Please enter the 6-digit code from your email.');
    }

    const verifyRes = await apiJson(serverUrl, '/api/auth/email/verify', {
      method: 'POST',
      body: { email, code },
    });
    if (!verifyRes.cookie) {
      throw new Error('Login succeeded but server did not return a session cookie.');
    }

    const user = verifyRes.data.user;
    const orgs = Array.isArray(verifyRes.data.orgs) ? verifyRes.data.orgs : [];
    if (orgs.length === 0) {
      throw new Error('Your account has no organizations yet. Create one at ' + serverUrl);
    }

    let selectedOrg = orgs[0];
    if (orgs.length > 1) {
      console.log('\nOrganizations:');
      orgs.forEach((o, idx) => {
        console.log(`  ${idx + 1}) ${o.name} (${o.role}, ${o.plan || 'free'})`);
      });
      const orgAns = (await prompter.ask('Select organization [1]: ')).trim();
      const orgIdx = orgAns ? Number.parseInt(orgAns, 10) - 1 : 0;
      selectedOrg = orgs[orgIdx] || orgs[0];
    }

    const selectedWebhook = await pickWebhookInteractively({
      prompter,
      serverUrl,
      cookie: verifyRes.cookie,
      org: selectedOrg,
      preselectName: typeof flags.webhook === 'string' ? flags.webhook : undefined,
    });

    const webhookUrl = `${serverUrl}/hook/${selectedWebhook.token}`;
    const savedPath = saveConfig({
      serverUrl,
      email: user.email,
      userName: user.name,
      sessionCookie: verifyRes.cookie,
      orgId: selectedOrg.id,
      orgName: selectedOrg.name,
      webhookId: selectedWebhook.id,
      webhookName: selectedWebhook.name,
      webhookUrl,
      webhookSecret: selectedWebhook.auth_secret || null,
      updatedAt: new Date().toISOString(),
    });

    console.log(`\n✓ Logged in as ${user.name} (${user.email})`);
    console.log(`  Organization:    ${selectedOrg.name}`);
    console.log(`  Default webhook: ${selectedWebhook.name}`);
    console.log(`  Saved config:    ${savedPath}`);
    console.log('\nYou can now run:');
    console.log('  nb notify "Hello" "Connected from CLI!"');
    console.log('  nb ask "Deploy to prod?" "42/42 tests passed"');
  } finally {
    prompter.close();
  }
}

export async function runUseCommand(targetName, flags = {}) {
  const saved = loadConfig();
  if (!saved?.sessionCookie || !saved?.serverUrl || !saved?.orgId) {
    throw new Error('Not logged in yet. Run "nb login" first.');
  }

  const prompter = createPrompter();
  try {
    const { data: meData } = await apiJson(saved.serverUrl, '/api/auth/me', {
      cookie: saved.sessionCookie,
    });
    if (!meData.user) {
      throw new Error('Your CLI session expired. Run "nb login" to sign in again.');
    }
    const orgs = Array.isArray(meData.orgs) ? meData.orgs : [];
    const org = orgs.find((o) => o.id === saved.orgId) || orgs[0];
    if (!org) {
      throw new Error('No organization found for this account.');
    }

    const picked = await pickWebhookInteractively({
      prompter,
      serverUrl: saved.serverUrl,
      cookie: saved.sessionCookie,
      org,
      preselectName: targetName || (typeof flags.webhook === 'string' ? flags.webhook : undefined),
    });

    saveConfig({
      ...saved,
      orgId: org.id,
      orgName: org.name,
      webhookId: picked.id,
      webhookName: picked.name,
      webhookUrl: `${saved.serverUrl}/hook/${picked.token}`,
      webhookSecret: picked.auth_secret || null,
      updatedAt: new Date().toISOString(),
    });

    console.log(`✓ Default webhook switched to "${picked.name}" (${org.name}).`);
  } finally {
    prompter.close();
  }
}

export function runWhoamiCommand(flags = {}) {
  const saved = loadConfig();
  const envUrl = environmentWebhookUrl();

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          loggedIn: Boolean(saved?.email),
          configPath: getConfigPath(),
          email: saved?.email || null,
          userName: saved?.userName || null,
          serverUrl: saved?.serverUrl || null,
          orgName: saved?.orgName || null,
          webhookName: saved?.webhookName || null,
          webhookUrl: envUrl || saved?.webhookUrl || null,
          source: envUrl ? 'env' : saved?.webhookUrl ? 'config' : 'none',
        },
        null,
        2
      )
    );
    return;
  }

  if (!saved && !envUrl) {
    console.log('Not logged in. Run "nb login" to authenticate with Notification Bridge.');
    return;
  }

  if (saved) {
    console.log(`Account:         ${saved.userName || ''} <${saved.email || 'unknown'}>`);
    console.log(`Server:          ${saved.serverUrl}`);
    console.log(`Organization:    ${saved.orgName}`);
    console.log(`Default webhook: ${saved.webhookName} (${saved.webhookUrl})`);
    console.log(`Config file:     ${getConfigPath()}`);
  }
  if (envUrl) {
    console.log(`Env override:    NB_WEBHOOK_URL=${envUrl}`);
  }
}

export async function runLogoutCommand() {
  const saved = loadConfig();
  if (saved?.sessionCookie && saved?.serverUrl) {
    await apiJson(saved.serverUrl, '/api/auth/logout', {
      method: 'POST',
      cookie: saved.sessionCookie,
    }).catch(() => {});
  }
  const removed = clearConfig();
  console.log(
    removed
      ? `Logged out and removed ${getConfigPath()}.`
      : 'Already logged out (no saved config found).'
  );
}
