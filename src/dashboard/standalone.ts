import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import chalk from 'chalk';
import { fork, spawn } from 'child_process';
import { config, profiles } from '../config';
import { AccountRegistry, Account } from '../accounts/registry';
import { WorkerManager } from '../workers/manager';
import {
  getDb,
  QuotaRow,
  getLeads,
  upsertLead,
  updateLeadStatus,
  deleteLead,
  deleteAccountRow,
  upsertAccountRow,
  pruneOldData,
  checkpointWal,
  getRecentLogs,
  getActionJobs,
  deleteActionJob
} from '../storage/db';
import { ActionQueue } from '../queue/scheduler';
import { AIBrain } from '../ai/brain';
import { TotpGenerator } from '../utils/totp';
import { BrowserEngine } from '../engine/browser';
import { Humanizer } from '../engine/humanizer';
import { Logger } from '../utils/logger';

const app = express();
app.use(cors());
app.use(express.json());

const publicDir = fs.existsSync(path.join(__dirname, 'public'))
  ? path.join(__dirname, 'public')
  : path.join(__dirname, '../../src/dashboard/public');

app.use(express.static(publicDir));

const registry = AccountRegistry.getInstance();
const workerManager = new WorkerManager();

// ============================================================================
// 1. SYSTEM & FLEET STATUS
// ============================================================================

app.get('/api/status', (req, res) => {
  try {
    const accounts = registry.discover();
    const db = getDb();

    const totalLikes = db.prepare('SELECT SUM(likes_today) as total FROM quotas').get() as { total: number } | undefined;
    const totalComments = db.prepare('SELECT SUM(comments_today) as total FROM quotas').get() as { total: number } | undefined;
    const totalDMs = db.prepare('SELECT SUM(dms_today) as total FROM quotas').get() as { total: number } | undefined;

    const queuedJobs = db.prepare("SELECT COUNT(*) as count FROM action_jobs WHERE status = 'QUEUED'").get() as { count: number } | undefined;
    const totalLeads = db.prepare('SELECT COUNT(*) as count FROM leads').get() as { count: number } | undefined;

    res.json({
      status: 'ONLINE',
      config: {
        ai_provider: config.ai.provider,
        ai_model: config.ai.model,
        safety_profile: config.safety.profile,
        sleep_hours: `${config.safety.sleepStart}:00 - ${config.safety.sleepEnd}:00`
      },
      accountsCount: accounts.length,
      activeWorkersCount: workerManager.listWorkers().filter(w => w.status === 'running').length,
      aggregateStats: {
        likesToday: totalLikes?.total || 0,
        commentsToday: totalComments?.total || 0,
        dmsToday: totalDMs?.total || 0,
        queuedJobs: queuedJobs?.count || 0,
        totalLeads: totalLeads?.count || 0,
      }
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================================================
// 2. ACCOUNT MANAGEMENT CRUD & CONTROL
// ============================================================================

app.get('/api/accounts', (req, res) => {
  try {
    const accounts = registry.discover();
    const db = getDb();

    const accountsWithStats = accounts.map(account => {
      const quotaRow = db.prepare('SELECT * FROM quotas WHERE account_id = ?').get(account.id) as QuotaRow | undefined;
      const workerStatus = workerManager.getWorkerStatus(account.id);

      return {
        ...account,
        workerStatus: workerStatus ? workerStatus.status : 'stopped',
        stats: {
          likesToday: quotaRow ? quotaRow.likes_today : 0,
          commentsToday: quotaRow ? quotaRow.comments_today : 0,
          dmsToday: quotaRow ? quotaRow.dms_today : 0,
          likesThisHour: quotaRow ? quotaRow.likes_this_hour : 0,
          commentsThisHour: quotaRow ? quotaRow.comments_this_hour : 0
        }
      };
    });

    res.json({ accounts: accountsWithStats });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/accounts/:id', (req, res) => {
  const { id } = req.params;
  const account = registry.get(id);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const workerStatus = workerManager.getWorkerStatus(id);
  res.json({
    account: {
      ...account,
      workerStatus: workerStatus ? workerStatus.status : 'stopped'
    }
  });
});

app.post('/api/accounts', (req, res) => {
  try {
    const {
      id,
      username,
      label,
      safetyProfile,
      context,
      hashtags,
      proxy,
      warmup,
      totpSecret,
      modules
    } = req.body;

    if (!id || !username) {
      return res.status(400).json({ error: 'id and username are required' });
    }

    const cleanHashtags = Array.isArray(hashtags)
      ? hashtags
      : typeof hashtags === 'string'
      ? hashtags.split(',').map((h: string) => h.trim().replace(/^#/, '')).filter(Boolean)
      : ['tech', 'startups'];

    let proxyConfig = undefined;
    if (proxy && typeof proxy === 'string' && proxy.trim()) {
      try {
        const u = new URL(proxy.startsWith('http') ? proxy : `http://${proxy}`);
        proxyConfig = {
          server: `${u.protocol}//${u.host}`,
          username: u.username || undefined,
          password: u.password || undefined,
        };
      } catch (_) {
        proxyConfig = { server: proxy.trim() };
      }
    } else if (proxy && typeof proxy === 'object') {
      proxyConfig = proxy;
    }

    const newAccount: Account = {
      id: id.trim(),
      username: username.trim().replace(/^@/, ''),
      label: label?.trim() || username.trim(),
      enabled: true,
      authenticated: false,
      status: 'AUTH_REQUIRED',
      safetyProfile: safetyProfile || 'balanced',
      timezone: 'UTC',
      modules: Array.isArray(modules) && modules.length > 0 ? modules : ['hashtagLike', 'hashtagComment', 'dmReply'],
      targeting: {
        hashtags: cleanHashtags,
        accountContext: context || '',
        competitors: []
      },
      proxy: proxyConfig,
      totpSecret: totpSecret ? totpSecret.trim() : undefined,
      warmupEnabled: !!warmup,
      warmupStartedAt: warmup ? new Date().toISOString() : undefined,
      createdAt: new Date().toISOString(),
    };

    const added = registry.add(newAccount);

    // Sync to SQLite accounts table for foreign key relationships
    upsertAccountRow({
      id: added.id,
      username: added.username,
      label: added.label,
      enabled: true,
      authenticated: false,
      status: 'AUTH_REQUIRED',
      safetyProfile: added.safetyProfile,
      accountContext: added.targeting.accountContext,
      targetHashtags: added.targeting.hashtags,
      proxy: added.proxy,
      totpSecret: added.totpSecret,
      warmupEnabled: added.warmupEnabled,
      warmupStartedAt: added.warmupStartedAt
    });

    res.status(201).json({ message: 'Account registered successfully', account: added });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
});

app.patch('/api/accounts/:id', (req, res) => {
  try {
    const { id } = req.params;
    const existing = registry.get(id);
    if (!existing) return res.status(404).json({ error: 'Account not found' });

    const {
      username,
      label,
      safetyProfile,
      context,
      hashtags,
      proxy,
      warmupEnabled,
      totpSecret,
      enabled,
      modules
    } = req.body;

    const updates: Partial<Account> = {};

    if (username) updates.username = username.trim().replace(/^@/, '');
    if (label !== undefined) updates.label = label;
    if (safetyProfile) updates.safetyProfile = safetyProfile;
    if (enabled !== undefined) updates.enabled = !!enabled;
    if (totpSecret !== undefined) updates.totpSecret = totpSecret ? totpSecret.trim() : undefined;
    if (modules && Array.isArray(modules)) updates.modules = modules;

    if (context !== undefined || hashtags !== undefined) {
      const currentTargeting = existing.targeting || { hashtags: [], accountContext: '' };
      updates.targeting = {
        ...currentTargeting,
        accountContext: context !== undefined ? context : currentTargeting.accountContext,
        hashtags: hashtags !== undefined
          ? (Array.isArray(hashtags) ? hashtags : hashtags.split(',').map((h: string) => h.trim().replace(/^#/, '')).filter(Boolean))
          : currentTargeting.hashtags
      };
    }

    if (proxy !== undefined) {
      if (proxy === null || proxy === '') {
        updates.proxy = undefined;
      } else if (typeof proxy === 'string') {
        try {
          const u = new URL(proxy.startsWith('http') ? proxy : `http://${proxy}`);
          updates.proxy = {
            server: `${u.protocol}//${u.host}`,
            username: u.username || undefined,
            password: u.password || undefined,
          };
        } catch (_) {
          updates.proxy = { server: proxy.trim() };
        }
      } else {
        updates.proxy = proxy;
      }
    }

    if (warmupEnabled !== undefined) {
      updates.warmupEnabled = !!warmupEnabled;
      if (warmupEnabled && !existing.warmupStartedAt) {
        updates.warmupStartedAt = new Date().toISOString();
      }
    }

    const updated = registry.update(id, updates);

    // Sync to SQLite
    upsertAccountRow({
      id: updated.id,
      username: updated.username,
      label: updated.label,
      enabled: updated.enabled,
      authenticated: updated.authenticated,
      status: updated.status,
      safetyProfile: updated.safetyProfile,
      accountContext: updated.targeting.accountContext,
      targetHashtags: updated.targeting.hashtags,
      proxy: updated.proxy,
      totpSecret: updated.totpSecret,
      warmupEnabled: updated.warmupEnabled,
      warmupStartedAt: updated.warmupStartedAt
    });

    res.json({ message: 'Account updated successfully', account: updated });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/accounts/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const existing = registry.get(id);
    if (!existing) return res.status(404).json({ error: 'Account not found' });

    // Stop worker if running
    try {
      await workerManager.stopAccount(id);
    } catch (_) {}

    // Remove from disk and registry
    registry.remove(id);

    // Remove from SQLite
    deleteAccountRow(id);

    res.json({ message: `Account "${id}" removed permanently` });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/accounts/:id/start', async (req, res) => {
  const { id } = req.params;
  try {
    const worker = await workerManager.startAccount(id);
    res.json({ message: `Worker for "${id}" started`, status: worker.getState().status });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/accounts/:id/stop', async (req, res) => {
  const { id } = req.params;
  try {
    await workerManager.stopAccount(id);
    res.json({ message: `Worker for "${id}" stopped` });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/accounts/:id/restart', async (req, res) => {
  const { id } = req.params;
  try {
    await workerManager.stopAccount(id);
    const worker = await workerManager.startAccount(id);
    res.json({ message: `Worker for "${id}" restarted`, status: worker.getState().status });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================================================
// 3. COMPLETE LOGIN & AUTHENTICATION MANAGER
// ============================================================================

/**
 * Direct Cookie / SessionID Import
 * Pasting raw sessionid or JSON cookies array instantly authenticates account without headed browser.
 */
app.post('/api/accounts/:id/login/cookie', (req, res) => {
  const { id } = req.params;
  const { sessionid, cookies } = req.body;

  const account = registry.get(id);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  try {
    let finalCookies: any[] = [];

    if (sessionid && typeof sessionid === 'string' && sessionid.trim()) {
      const cleanSession = sessionid.trim();
      finalCookies = [
        {
          name: 'sessionid',
          value: cleanSession,
          domain: '.instagram.com',
          path: '/',
          httpOnly: true,
          secure: true,
          sameSite: 'Lax',
        },
        {
          name: 'ds_user_id',
          value: cleanSession.split('%3A')[0] || account.username,
          domain: '.instagram.com',
          path: '/',
          secure: true,
        }
      ];
    } else if (cookies) {
      if (Array.isArray(cookies)) {
        finalCookies = cookies;
      } else if (typeof cookies === 'string') {
        try {
          const parsed = JSON.parse(cookies);
          finalCookies = Array.isArray(parsed) ? parsed : [];
        } catch (_) {
          return res.status(400).json({ error: 'Invalid cookies format. Expecting JSON array or sessionid.' });
        }
      }
    } else {
      return res.status(400).json({ error: 'sessionid or cookies array is required' });
    }

    if (finalCookies.length === 0) {
      return res.status(400).json({ error: 'No valid cookies provided' });
    }

    const accountDir = path.join(config.paths.dataDir, 'accounts', id);
    fs.mkdirSync(accountDir, { recursive: true });
    const authFile = path.join(accountDir, 'auth.json');

    const authData = {
      authenticated: true,
      username: account.username,
      cookies: finalCookies,
      savedAt: new Date().toISOString()
    };

    fs.writeFileSync(authFile, JSON.stringify(authData, null, 2));

    registry.update(id, { authenticated: true, status: 'IDLE' });
    upsertAccountRow({
      id: account.id,
      username: account.username,
      authenticated: true,
      status: 'IDLE'
    });

    Logger.success(`Account "${id}" authenticated via direct cookie injection`);
    res.json({ message: 'Session cookies saved successfully. Account is authenticated.', authenticated: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Automated Credential Login with 2FA TOTP resolution
 */
app.post('/api/accounts/:id/login/credentials', async (req, res) => {
  const { id } = req.params;
  const { username, password, totpCode } = req.body;

  const account = registry.get(id);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const targetUser = username || account.username;
  if (!targetUser || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  let engine: BrowserEngine | null = null;
  try {
    Logger.info(`[AuthManager] Attempting automated credential login for "${id}" (@${targetUser})...`);
    engine = new BrowserEngine(id, account.proxy, account.deviceProfile);
    const page = await engine.launch(true); // Headless

    await page.goto('https://www.instagram.com/accounts/login/', {
      waitUntil: 'domcontentloaded',
      timeout: 35000,
    });
    await Humanizer.randomPause(2, 4);

    // Accept cookies prompt if visible
    const acceptCookies = page.locator('button:has-text("Allow all cookies"), button:has-text("Decline optional cookies")').first();
    if (await acceptCookies.isVisible().catch(() => false)) {
      await acceptCookies.click().catch(() => {});
      await Humanizer.randomPause(1, 2);
    }

    // Input credentials
    const userField = page.locator('input[name="username"]').first();
    const passField = page.locator('input[name="password"]').first();

    if (!(await userField.isVisible().catch(() => false))) {
      await engine.stop();
      return res.status(400).json({ error: 'Login form not reachable or already authenticated.' });
    }

    await Humanizer.humanType(page, 'input[name="username"]', targetUser);
    await Humanizer.randomPause(1, 2);
    await Humanizer.humanType(page, 'input[name="password"]', password);
    await Humanizer.randomPause(1, 2);

    const submitBtn = page.locator('button[type="submit"]').first();
    await submitBtn.click();

    // Wait for response navigation or challenge
    await Humanizer.randomPause(4, 7);

    // Check for 2FA verification challenge
    const otpField = page.locator('input[name="verificationCode"], input[aria-label="Security Code"], input[type="tel"]').first();
    const is2FA = await otpField.isVisible().catch(() => false);

    if (is2FA) {
      let codeToUse = totpCode;
      if (!codeToUse && account.totpSecret) {
        codeToUse = TotpGenerator.generate(account.totpSecret);
        Logger.info(`[AuthManager] 2FA detected — generated TOTP from stored secret: ${codeToUse}`);
      }

      if (codeToUse) {
        await otpField.fill(codeToUse);
        await Humanizer.randomPause(1, 2);
        const confirmBtn = page.locator('button:has-text("Confirm"), button:has-text("Submit"), button[type="button"]').first();
        await confirmBtn.click().catch(() => {});
        await Humanizer.randomPause(4, 7);
      } else {
        await engine.stop();
        return res.status(200).json({
          status: '2FA_REQUIRED',
          message: 'Two-Factor Authentication is required for this account. Provide totpCode or configure totpSecret.'
        });
      }
    }

    // Check if error message appeared
    const errorNotice = page.locator('#slfErrorAlert, div[role="alert"]').first();
    if (await errorNotice.isVisible().catch(() => false)) {
      const errText = await errorNotice.innerText().catch(() => 'Invalid username or password');
      await engine.stop();
      return res.status(401).json({ error: `Instagram login rejected: ${errText}` });
    }

    // Check session health
    const isAuth = await engine.checkSessionHealth();
    if (isAuth) {
      await engine.saveSessionCookies();
      registry.update(id, { authenticated: true, status: 'IDLE' });
      upsertAccountRow({ id, username: targetUser, authenticated: true, status: 'IDLE' });
      await engine.stop();
      return res.json({ message: 'Login successful. Account authenticated and session saved.', authenticated: true });
    } else {
      await engine.stop();
      return res.status(401).json({ error: 'Session could not be verified after credential submission.' });
    }
  } catch (err: any) {
    if (engine) await engine.stop().catch(() => {});
    res.status(500).json({ error: `Login failed: ${err.message}` });
  }
});

/**
 * Visual Headed Browser Login Trigger
 */
app.post('/api/accounts/:id/login/browser', (req, res) => {
  const { id } = req.params;
  const account = registry.get(id);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  try {
    const isTs = __filename.endsWith('.ts');
    const helperScript = path.join(__dirname, '..', isTs ? 'login-helper.ts' : 'login-helper.js');
    const execArgv = isTs ? ['-r', 'ts-node/register'] : [];

    fork(helperScript, ['--account', id], {
      execArgv,
      detached: true,
      stdio: 'ignore'
    }).unref();

    res.json({ message: `Visual browser login opened for "${id}". Log in and close browser when done.` });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Session verification & logout
 */
app.get('/api/accounts/:id/login/status', (req, res) => {
  const { id } = req.params;
  const account = registry.get(id);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  const isAuth = registry.checkAuthentication(id);
  res.json({ accountId: id, authenticated: isAuth });
});

app.post('/api/accounts/:id/logout', (req, res) => {
  const { id } = req.params;
  const account = registry.get(id);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const accountDir = path.join(config.paths.dataDir, 'accounts', id);
  const authFile = path.join(accountDir, 'auth.json');
  if (fs.existsSync(authFile)) {
    fs.writeFileSync(authFile, JSON.stringify({ authenticated: false, username: account.username }, null, 2));
  }

  registry.update(id, { authenticated: false, status: 'AUTH_REQUIRED' });
  upsertAccountRow({ id, username: account.username, authenticated: false, status: 'AUTH_REQUIRED' });

  res.json({ message: `Account "${id}" logged out successfully.`, authenticated: false });
});

// ============================================================================
// 4. DIRECT AI SETTINGS & INTERACTIVE AI TEST STUDIO
// ============================================================================

app.get('/api/ai/config', (req, res) => {
  res.json({
    provider: config.ai.provider,
    model: config.ai.model,
    tone: config.ai.tone,
    hasApiKey: !!config.ai.apiKey,
    providers: ['openai', 'gemini', 'openrouter', 'openclaw', 'ollama', 'none']
  });
});

app.post('/api/ai/config', (req, res) => {
  try {
    const { provider, model, apiKey, tone } = req.body;
    if (provider) config.ai.provider = provider.toLowerCase();
    if (model) config.ai.model = model;
    if (apiKey !== undefined && apiKey !== '') config.ai.apiKey = apiKey;
    if (tone) config.ai.tone = tone;

    res.json({
      message: 'AI settings updated in runtime',
      config: {
        provider: config.ai.provider,
        model: config.ai.model,
        tone: config.ai.tone,
        hasApiKey: !!config.ai.apiKey
      }
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Direct AI API test endpoint for live previewing comments, intent classification, or custom prompts
 */
app.post('/api/ai/test', async (req, res) => {
  try {
    const { task, caption, username, message, context, tone } = req.body;
    const start = Date.now();

    const brain = new AIBrain({
      accountContext: context || config.targeting.accountContext,
      tone: tone || config.ai.tone
    });

    if (task === 'classify_dm') {
      const result = await brain.classifyDMIntentDetailed(
        message || 'We need help scaling our lead pipeline',
        username || 'prospect'
      );
      const latencyMs = Date.now() - start;
      return res.json({ task, result, latencyMs, provider: config.ai.provider, model: config.ai.model });
    }

    if (task === 'dm_reply') {
      const reply = await brain.generateDMReply(message || 'Hey what are your prices?', username || 'prospect');
      const latencyMs = Date.now() - start;
      return res.json({ task, reply, latencyMs, provider: config.ai.provider, model: config.ai.model });
    }

    // Default: comment generation
    const comment = await brain.generateComment(caption || 'Excited to announce our new product launch today!', username || 'founder');
    const latencyMs = Date.now() - start;
    return res.json({ task: 'comment', comment, latencyMs, provider: config.ai.provider, model: config.ai.model });
  } catch (e: any) {
    res.status(500).json({ error: `AI test execution error: ${e.message}` });
  }
});

// ============================================================================
// 5. UNIFIED REAL-TIME LOGS
// ============================================================================

app.get('/api/logs', (req, res) => {
  try {
    const { accountId, level, search, limit } = req.query;
    const parsedLimit = limit ? parseInt(limit as string, 10) : 100;
    const logs = getRecentLogs({
      limit: isNaN(parsedLimit) ? 100 : parsedLimit,
      accountId: accountId as string | undefined,
      level: level as string | undefined,
      search: search as string | undefined
    });
    res.json({ logs, count: logs.length });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/accounts/:id/logs', (req, res) => {
  const { id } = req.params;
  const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 50;

  try {
    const dbLogs = getRecentLogs({ accountId: id, limit: isNaN(limit) ? 50 : limit });
    if (dbLogs.length > 0) {
      return res.json({
        logs: dbLogs.map(l => `[${l.created_at}] [${l.level.toUpperCase()}] ${l.message}`)
      });
    }

    const accountLogFile = path.join(config.paths.dataDir, 'accounts', id, 'app.log');
    if (fs.existsSync(accountLogFile)) {
      const data = fs.readFileSync(accountLogFile, 'utf8');
      const lines = data.split('\n').filter(l => l.trim().length > 0).slice(-limit);
      return res.json({ logs: lines });
    }

    res.json({ logs: [] });
  } catch (e: any) {
    res.json({ logs: [] });
  }
});

// ============================================================================
// 6. ACTION JOBS & QUEUE
// ============================================================================

app.get('/api/jobs', (req, res) => {
  try {
    const { status, accountId, limit } = req.query;
    const parsedLimit = limit ? parseInt(limit as string, 10) : 100;
    const jobs = getActionJobs({
      status: status as string | undefined,
      accountId: accountId as string | undefined,
      limit: isNaN(parsedLimit) ? 100 : parsedLimit
    });
    res.json({ jobs, count: jobs.length });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/jobs', (req, res) => {
  try {
    const { type, payload, accountId } = req.body;
    if (!type) return res.status(400).json({ error: 'type is required' });
    const jobId = ActionQueue.enqueue(type, payload || {});
    if (accountId) {
      ActionQueue.updateStatus(jobId, 'QUEUED', accountId);
    }
    res.status(201).json({ message: 'Job enqueued', jobId });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/jobs/:id', (req, res) => {
  try {
    const { id } = req.params;
    const ok = deleteActionJob(id);
    if (!ok) return res.status(404).json({ error: 'Job not found' });
    res.json({ message: 'Job cancelled/deleted', id });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================================================
// 7. LEADS MINI-CRM & DM ENGINE
// ============================================================================

app.get('/api/leads', (req, res) => {
  try {
    const accountId = req.query.accountId as string | undefined;
    const status = req.query.status as string | undefined;
    const leads = getLeads({ accountId, status });
    res.json({ leads, count: leads.length });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/leads', (req, res) => {
  try {
    const { accountId, instagramUser, intent, initialMessage, extractedBudget, status } = req.body;
    if (!accountId || !instagramUser || !intent) {
      return res.status(400).json({ error: 'accountId, instagramUser, and intent are required' });
    }
    const id = upsertLead({
      accountId,
      instagramUser,
      intent,
      initialMessage,
      extractedBudget,
      status: status || 'NEW'
    });
    res.status(201).json({ message: 'Lead recorded', id });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/leads/:id', (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    if (!status) return res.status(400).json({ error: 'status is required' });
    const ok = updateLeadStatus(id, status);
    if (!ok) return res.status(404).json({ error: 'Lead not found' });
    res.json({ message: 'Lead updated', id, status });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/leads/:id', (req, res) => {
  try {
    const { id } = req.params;
    const ok = deleteLead(id);
    if (!ok) return res.status(404).json({ error: 'Lead not found' });
    res.json({ message: 'Lead deleted', id });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/dm/escalations', (req, res) => {
  try {
    const db = getDb();
    const rows = db.prepare(`
      SELECT account_id, message, created_at FROM account_logs
      WHERE message LIKE '[DM:ESCALATED_HOT_LEAD]%'
      ORDER BY created_at DESC LIMIT 100
    `).all();
    res.json({ escalations: rows, count: rows.length });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/dm/activity', (req, res) => {
  try {
    const db = getDb();
    const rows = db.prepare(`
      SELECT account_id, level, message, created_at FROM account_logs
      WHERE message LIKE '[DM:%'
      ORDER BY created_at DESC LIMIT 200
    `).all();
    res.json({ activity: rows, count: rows.length });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================================================
// 8. DATABASE & SYSTEM MAINTENANCE
// ============================================================================

app.post('/api/maintenance/prune', (req, res) => {
  try {
    const daysLogs = typeof req.body?.daysLogs === 'number' ? req.body.daysLogs : 14;
    const daysInteractions = typeof req.body?.daysInteractions === 'number' ? req.body.daysInteractions : 60;
    const result = pruneOldData(daysLogs, daysInteractions);
    res.json({ message: 'Database retention maintenance completed', ...result });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/maintenance/checkpoint', (req, res) => {
  try {
    checkpointWal();
    res.json({ message: 'SQLite WAL checkpointed and truncated' });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================================================
// SERVER LAUNCH
// ============================================================================

export { app };

const PORT = config.dashboard.port || 3456;
if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => {
    console.log(chalk.green(`
===================================================
🌐 INSTAGRAM MULTI-ACCOUNT CONTROL CENTER RUNNING
===================================================
Local UI: http://localhost:${PORT}
REST API: http://localhost:${PORT}/api/status

- Complete Web UI: Login, Accounts, Logs, CRM, AI
- Direct AI API integration with live preview studio
- Clean, minimal, self-contained dashboard
`));
  });
}
