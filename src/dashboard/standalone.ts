import express from 'express';
import fs from 'fs';
import path from 'path';
import chalk from 'chalk';
import { fork, spawn } from 'child_process';
import { config, profiles } from '../config';
import { AccountRegistry, Account, AUTOMATION_MODULES, defaultAutomationModules, isWarmupOnlyAccount } from '../accounts/registry';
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
  deleteActionJob,
  getProspectStats,
  listProspects,
  countFilteredProspects,
  getProspectFacets,
  getProspectByIdOrUsername,
  listProspectEvents,
  addProspectEvent,
  importProspects,
  updateProspect,
  getPipelineConfig,
  savePipelineConfig,
  getWorkspaceSettings,
  saveWorkspaceSettings,
  getAiRouterConfig,
  saveAiRouterConfig,
  getCrmAnalytics,
  getAccountWarmupBreakdown,
  getAccountAnalytics,
  getReelsWatchedFromLogsByDay,
  exportProspectsCsvString,
  saveDailyCycleStateRaw,
  listHumanInterventionProspects,
  getFleetUnfollowsToday,
} from '../storage/db';
import { QuotaLedger } from '../storage/quota-ledger';
import { ActionQueue } from '../queue/scheduler';
import { AIBrain } from '../ai/brain';
import { modelRouter } from '../ai/model-router';
import { TotpGenerator } from '../utils/totp';
import { BrowserEngine } from '../engine/browser';
import { OutreachEngine } from '../engine/outreach-engine';
import {
  ensureTodayDailyCycle,
  isNowInDailyCycleWindow,
  planDailyCycleTick,
  setDailyCyclePaused,
} from '../engine/daily-cycle';
import { Humanizer } from '../engine/humanizer';
import { Logger } from '../utils/logger';
import { getIstDayKey, getIstWindowStatus, sqlIstDayExpr } from '../utils/time';
import { telemetryBus } from '../utils/event-bus';
import { renderAppointmentScript, extractHumanFirstName } from '../utils/lead-helpers';
import { computeBuildToken } from '../utils/runtime-integrity';

const app = express();
app.use(express.json({ limit: '4mb' }));
const RUNTIME_BUILD_HEADER = computeBuildToken('crm');
app.use((_req, res, next) => {
  res.setHeader('X-Runtime-Build', RUNTIME_BUILD_HEADER);
  next();
});

/** Sync leads_progress.csv on disk cleanly whenever prospects mutate (skips in tests). */
function syncLeadsCsvIfLive(): void {
  if (process.env.NODE_ENV === 'test') return;
  try {
    const csvPath = path.join(config.paths.dataDir, 'leads_progress.csv');
    fs.mkdirSync(path.dirname(csvPath), { recursive: true });
    fs.writeFileSync(csvPath, exportProspectsCsvString(), 'utf8');
  } catch (_) {}
}

/**
 * Universal cookie parser supporting:
 * 1. JSON array of cookies ([{ name, value, ... }]) or { cookies: [...] }
 * 2. Netscape cookies.txt tab-separated lines
 * 3. HTTP Cookie header string ("sessionid=...; ds_user_id=...; csrftoken=...")
 * 4. Raw Instagram sessionid token ("32860750642%3A...")
 */
export function parseFlexibleCookies(input: { cookies?: any; sessionid?: string; fallbackUsername?: string }): {
  cookies: any[];
  sessionid: string | null;
  dsUserId: string | null;
  csrftoken: string | null;
} {
  let finalCookies: any[] = [];
  const rawSession = typeof input.sessionid === 'string' ? input.sessionid.trim() : '';

  if (rawSession && !rawSession.includes(';') && !rawSession.startsWith('[') && !rawSession.startsWith('{')) {
    finalCookies = [
      {
        name: 'sessionid',
        value: rawSession,
        domain: '.instagram.com',
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
      },
      {
        name: 'ds_user_id',
        value: rawSession.split('%3A')[0] || rawSession.split(':')[0] || input.fallbackUsername || '',
        domain: '.instagram.com',
        path: '/',
        secure: true,
      },
    ];
  } else {
    const raw = input.cookies ?? rawSession;
    if (Array.isArray(raw)) {
      finalCookies = raw;
    } else if (raw && typeof raw === 'object' && Array.isArray(raw.cookies)) {
      finalCookies = raw.cookies;
    } else if (typeof raw === 'string' && raw.trim()) {
      const trimmed = raw.trim();
      if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) finalCookies = parsed;
          else if (parsed && Array.isArray(parsed.cookies)) finalCookies = parsed.cookies;
        } catch (_) {}
      } else if (trimmed.includes('\t')) {
        // Netscape cookies.txt
        for (const line of trimmed.split(/\r?\n/)) {
          const t = line.trim();
          if (!t || t.startsWith('#')) continue;
          const parts = t.split('\t');
          if (parts.length >= 7) {
            finalCookies.push({
              domain: parts[0] || '.instagram.com',
              path: parts[2] || '/',
              secure: parts[3].toUpperCase() === 'TRUE',
              expirationDate: Number(parts[4]) || undefined,
              name: parts[5],
              value: parts[6],
              httpOnly: false,
            });
          }
        }
      } else if (trimmed.includes('=')) {
        // Raw Cookie header string: "name=value; name2=value2"
        for (const chunk of trimmed.split(/;\s*/)) {
          const eq = chunk.indexOf('=');
          if (eq <= 0) continue;
          const name = chunk.slice(0, eq).trim();
          const value = chunk.slice(eq + 1).trim();
          if (!name) continue;
          finalCookies.push({
            name,
            value,
            domain: '.instagram.com',
            path: '/',
            secure: true,
            httpOnly: name === 'sessionid' || name === 'mid' || name === 'datr',
            sameSite: 'Lax',
          });
        }
      }
    }
  }

  // Normalize Playwright-compatible cookie attributes
  finalCookies = finalCookies
    .filter(c => c && typeof c.name === 'string' && c.value !== undefined)
    .map(c => ({
      ...c,
      domain: c.domain || '.instagram.com',
      path: c.path || '/',
      sameSite: c.sameSite === 'no_restriction' || !c.sameSite ? 'None' : c.sameSite,
    }));

  const sid = finalCookies.find(c => c.name === 'sessionid')?.value || null;
  const dsUid = finalCookies.find(c => c.name === 'ds_user_id')?.value || (sid ? String(sid).split('%3A')[0] : null);
  const csrf = finalCookies.find(c => c.name === 'csrftoken')?.value || null;

  return { cookies: finalCookies, sessionid: sid, dsUserId: dsUid, csrftoken: csrf };
}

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
    const ws = getWorkspaceSettings();
    const istWin = getIstWindowStatus(ws.outreachStartHourIst, ws.outreachEndHourIst);

    // Ensure every account's daily/hourly quota bucket has rolled over for today's IST day
    // so stopped accounts never pollute today's totals with stale counts from prior days.
    for (const acc of accounts) {
      upsertAccountRow({
        id: acc.id,
        username: acc.username,
        label: acc.label,
        enabled: acc.enabled,
        authenticated: acc.authenticated,
        status: acc.status,
        safetyProfile: acc.safetyProfile,
        accountContext: acc.targeting?.accountContext,
        targetHashtags: acc.targeting?.hashtags,
        proxy: acc.proxy,
        deviceProfile: acc.deviceProfile,
        totpSecret: acc.totpSecret,
        warmupEnabled: acc.warmupEnabled,
        warmupStartedAt: acc.warmupStartedAt,
      });
      QuotaLedger.ensureFresh(acc.id, true);
    }

    const totalLikes = db.prepare('SELECT COALESCE(SUM(likes_today),0) as total FROM quotas WHERE last_reset_day = ?').get(istWin.dayKey) as { total: number };
    const totalComments = db.prepare('SELECT COALESCE(SUM(comments_today),0) as total FROM quotas WHERE last_reset_day = ?').get(istWin.dayKey) as { total: number };
    const totalDMs = db.prepare('SELECT COALESCE(SUM(dms_today),0) as total FROM quotas WHERE last_reset_day = ?').get(istWin.dayKey) as { total: number };

    const queuedJobs = db.prepare("SELECT COUNT(*) as count FROM action_jobs WHERE status = 'QUEUED'").get() as { count: number } | undefined;
    const totalLeads = db.prepare('SELECT COUNT(*) as count FROM leads').get() as { count: number } | undefined;
    const analytics = getCrmAnalytics(14);
    const prospectStats = getProspectStats();

    res.json({
      status: 'ONLINE',
      todayIstKey: istWin.dayKey,
      istWindow: istWin,
      brandName: ws.brandName,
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
        coldDmsToday: prospectStats.coldDmsToday || 0,
        reelsToday: analytics.today?.reelsWatched || 0,
        queuedJobs: queuedJobs?.count || 0,
        totalLeads: totalLeads?.count || 0,
        totalProspects: prospectStats.total || 0,
        qualifiedLeads: (prospectStats.qualified || 0) + (prospectStats.interested || 0),
        callsBooked: prospectStats.callsBooked || 0,
        lifetimeLikes: analytics.lifetime?.likes || 0,
        lifetimeComments: analytics.lifetime?.comments || 0,
        lifetimeColdDms: analytics.lifetime?.coldDms || 0,
      }
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================================================
// 1B. REAL-TIME SSE STREAM & CONSOLIDATED CRM ANALYTICS OVERVIEW
// ============================================================================

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const send = (type: string, data: any) => {
    try {
      res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch (_) {}
  };

  send('connected', { timestamp: new Date().toISOString(), activities: telemetryBus.getAllWorkerActivities() });

  const handler = (evt: any) => send(evt.type, evt);
  telemetryBus.on('telemetry', handler);

  const ping = setInterval(() => {
    try { res.write(': ping\n\n'); } catch (_) {}
  }, 20000);

  req.on('close', () => {
    clearInterval(ping);
    telemetryBus.off('telemetry', handler);
  });
});

app.get('/api/crm/overview', (req, res) => {
  try {
    const accounts = registry.discover();
    for (const acc of accounts) QuotaLedger.ensureFresh(acc.id, true);
    const rangeRaw = String(req.query.range || '14d').toLowerCase();
    const range = (['24h', '7d', '14d', '30d', 'all'] as const).includes(rangeRaw as any)
      ? (rangeRaw as '24h' | '7d' | '14d' | '30d' | 'all')
      : '14d';
    const ws = getWorkspaceSettings();
    const pipeCfg = getPipelineConfig();
    const istWinBase = getIstWindowStatus(ws.outreachStartHourIst, ws.outreachEndHourIst);
    const cycleWin = isNowInDailyCycleWindow(ws);
    const istWindow = ws.dailyCycleEnabled !== false
      ? {
          ...istWinBase,
          inWindow: cycleWin.inWindow,
          minutesUntilOpen: cycleWin.minutesUntilOpen,
          minutesRemaining: cycleWin.minutesRemaining,
        }
      : istWinBase;
    const analytics = getCrmAnalytics(14, range);
    const prospectStats = getProspectStats();
    const aiDiag = modelRouter.getDiagnostics();
    const activeWorkers = workerManager.listWorkers().filter(w => w.status === 'running').length;

    res.json({
      workspace: ws,
      pipelineConfig: pipeCfg,
      istWindow,
      dailyCycle: {
        enabled: ws.dailyCycleEnabled !== false,
        paused: cycleWin.cycle.paused,
        dayKey: cycleWin.cycle.dayKey,
        inWindow: cycleWin.inWindow,
        startLabel: cycleWin.cycle.startLabel,
        endLabel: cycleWin.cycle.endLabel,
        minutesUntilOpen: cycleWin.minutesUntilOpen,
        minutesRemaining: cycleWin.minutesRemaining,
        windowStartMs: cycleWin.cycle.windowStartMs,
        windowEndMs: cycleWin.cycle.windowEndMs,
      },
      accountsCount: accounts.length,
      activeWorkersCount: activeWorkers,
      analytics,
      prospectStats,
      needsHumanLeads: listHumanInterventionProspects(12),
      fleetUnfollowsToday: getFleetUnfollowsToday(),
      aiDiagnostics: aiDiag,
      liveActivities: telemetryBus.getAllWorkerActivities(),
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
    const pipeCfg = getPipelineConfig();
    const ws = getWorkspaceSettings();
    const istWin = getIstWindowStatus(ws.outreachStartHourIst, ws.outreachEndHourIst);
    const inOutreachWindow = ws.outreachWindowEnabled ? istWin.inWindow : true;
    const maxConcurrentPerIp = Math.max(1, ws.maxConcurrentPerIp || 4);
    const runningWithoutProxyCount = accounts.filter(
      a => !a.proxy && workerManager.getWorkerStatus(a.id)?.status === 'running'
    ).length;

    const accountsWithStats = accounts.map(account => {
      const existingDbRow = db.prepare(
        'SELECT status, COALESCE(total_warmup_seconds, 0) AS total_warmup_seconds, last_session_started_at FROM accounts WHERE id = ?'
      ).get(account.id) as { status?: string; total_warmup_seconds?: number; last_session_started_at?: string | null } | undefined;

      const preservedStatus =
        existingDbRow?.status === 'CHALLENGE' || existingDbRow?.status === 'AUTH_REQUIRED'
          ? existingDbRow.status
          : account.status;

      upsertAccountRow({
        id: account.id,
        username: account.username,
        label: account.label,
        enabled: account.enabled,
        authenticated: account.authenticated,
        status: preservedStatus,
        safetyProfile: account.safetyProfile,
        accountContext: account.targeting?.accountContext,
        targetHashtags: account.targeting?.hashtags,
        proxy: account.proxy,
        deviceProfile: account.deviceProfile,
        totpSecret: account.totpSecret,
        warmupEnabled: account.warmupEnabled,
        warmupStartedAt: account.warmupStartedAt,
      });

      // Force rollover check BEFORE reading so stopped accounts show 0 on a new day
      const quotaSnap = QuotaLedger.ensureFresh(account.id, true)
        ? QuotaLedger.snapshot(account.id)
        : { likesToday: 0, commentsToday: 0, dmsToday: 0, likesThisHour: 0, commentsThisHour: 0, dmsThisHour: 0 };

      const workerStatus = workerManager.getWorkerStatus(account.id);
      const logReelsMap = getReelsWatchedFromLogsByDay(istWin.dayKey);
      const reelsTodayFromLogs = logReelsMap.get(account.id) || 0;

      const metricToday = db.prepare(
        'SELECT * FROM daily_metrics WHERE account_id = ? AND day_key = ?'
      ).get(account.id, istWin.dayKey) as Record<string, any> | undefined;

      const contactedRow = db.prepare(
        `SELECT COUNT(*) AS c FROM prospects
         WHERE assigned_account_id = ?
           AND stage IN ('MESSAGE_SENT','WAITING_FOR_REPLY','REPLIED','INTERESTED','CALL_REQUESTED','CALL_BOOKED','FOLLOW_UP_PENDING')`
      ).get(account.id) as { c: number };

      const metricLifetime = db.prepare(
        `SELECT COALESCE(SUM(likes),0) AS likes,
                COALESCE(SUM(comments),0) AS comments,
                COALESCE(SUM(cold_dms),0) AS coldDms,
                COALESCE(SUM(inbound_replies),0) AS inboundReplies,
                COALESCE(SUM(reels_watched),0) AS reelsWatched,
                COALESCE(SUM(follows),0) AS follows,
                COALESCE(SUM(saves),0) AS saves
         FROM daily_metrics WHERE account_id = ?`
      ).get(account.id) as Record<string, number>;

      const reelsToday = Math.max(metricToday?.reels_watched || 0, reelsTodayFromLogs);

      let daysOld = 1;
      if (account.warmupStartedAt) {
        const ms = Date.now() - Date.parse(account.warmupStartedAt);
        if (!isNaN(ms) && ms >= 0) daysOld = Math.floor(ms / 86400000) + 1;
      }
      const coldDmCap = typeof account.customLimits?.dailyDMs === 'number'
        ? account.customLimits.dailyDMs
        : OutreachEngine.resolveColdDmCap(account.id, account.safetyProfile || 'safe', pipeCfg.maxColdDmsPerDay);
      const coldDmsToday = OutreachEngine.coldDmsSentToday(account.id);
      const effLimits = QuotaLedger.resolveEffectiveLimits(account.id, account.safetyProfile || 'safe');
      const liveActivity = telemetryBus.getWorkerActivity(account.id);

      const isWorkerRunning = workerStatus?.status === 'running';
      const dbAccRow = db.prepare(
        'SELECT status, COALESCE(total_warmup_seconds, 0) AS total_warmup_seconds, last_session_started_at FROM accounts WHERE id = ?'
      ).get(account.id) as { status?: string; total_warmup_seconds?: number; last_session_started_at?: string | null } | undefined;

      // Also check if a recent error log recorded a login/checkpoint block after the last verified session
      const lastAuthErr = db.prepare(
        `SELECT id, message, created_at FROM account_logs
         WHERE account_id = ? AND level = 'error'
           AND (message LIKE '%Checkpoint%' OR message LIKE '%accounts/login%' OR message LIKE '%Challenge%' OR message LIKE '%Suspended%' OR message LIKE '%AUTH_REQUIRED%')
         ORDER BY id DESC LIMIT 1`
      ).get(account.id) as { id: number; message: string; created_at: string } | undefined;
      const lastVerified = db.prepare(
        `SELECT id FROM account_logs WHERE account_id = ? AND (message LIKE '%Session verified%' OR message LIKE '%re-authenticated via%') ORDER BY id DESC LIMIT 1`
      ).get(account.id) as { id: number } | undefined;
      const hasUnresolvedAuthLog = !isWorkerRunning && !!lastAuthErr && (!lastVerified || lastAuthErr.id > lastVerified.id);

      let effectiveHealth = dbAccRow?.status === 'CHALLENGE' || dbAccRow?.status === 'AUTH_REQUIRED'
        ? dbAccRow.status
        : account.status;
      if (hasUnresolvedAuthLog && effectiveHealth !== 'CHALLENGE' && effectiveHealth !== 'AUTH_REQUIRED') {
        effectiveHealth = /accounts\/login/i.test(lastAuthErr!.message) ? 'AUTH_REQUIRED' : 'CHALLENGE';
      }

      let inactiveCode: 'RUNNING' | 'CHALLENGE' | 'AUTH_REQUIRED' | 'DISABLED' | 'IP_LIMIT' | 'IDLE' = 'IDLE';
      let inactiveReason: string | null = null;
      if (isWorkerRunning) {
        inactiveCode = 'RUNNING';
      } else if (effectiveHealth === 'CHALLENGE') {
        inactiveCode = 'CHALLENGE';
        inactiveReason = 'Verification checkpoint — resolve & re-verify';
      } else if (effectiveHealth === 'AUTH_REQUIRED' || !account.authenticated) {
        inactiveCode = 'AUTH_REQUIRED';
        inactiveReason = hasUnresolvedAuthLog
          ? 'Session expired (login redirect) — update Cookies'
          : 'Login needed — paste fresh Cookies';
      } else if (!account.enabled) {
        inactiveCode = 'DISABLED';
        inactiveReason = 'Account disabled in Config';
      } else if (!account.proxy && runningWithoutProxyCount >= maxConcurrentPerIp) {
        inactiveCode = 'IP_LIMIT';
        inactiveReason = `IP limit full (${runningWithoutProxyCount}/${maxConcurrentPerIp} active on Wi-Fi)`;
      } else {
        inactiveCode = 'IDLE';
        inactiveReason = 'Idle — ready to start';
      }

      const sessionStartedAt = isWorkerRunning && workerStatus?.startedAt ? workerStatus.startedAt : null;
      const warmup = getAccountWarmupBreakdown(
        account.id,
        istWin.dayKey,
        isWorkerRunning,
        sessionStartedAt,
        workerStatus?.warmupBaseSec
      );
      const warmupGateRemainingSec = isWorkerRunning
        ? Math.max(0, 3600 - Math.max(warmup.sessionElapsedSec, warmup.todayElapsedSec))
        : 3600;

      return {
        ...account,
        status: isWorkerRunning ? 'RUNNING' : effectiveHealth,
        workerStatus: workerStatus ? workerStatus.status : 'stopped',
        inactiveCode,
        inactiveReason,
        lastError: lastAuthErr?.message || null,
        coldDmEnabled: (account.modules || []).includes('coldDm'),
        liveActivity: isWorkerRunning ? (liveActivity || { accountId: account.id, phase: 'ACTIVE', detail: 'Running automation loop' }) : null,
        stats: {
          todayIstKey: istWin.dayKey,
          likesToday: quotaSnap.likesToday,
          commentsToday: quotaSnap.commentsToday,
          dmsToday: quotaSnap.dmsToday,
          reelsToday,
          daysOld,
          coldDmsToday,
          coldDmCap,
          dailyLikesLimit: effLimits.dailyLikes,
          dailyCommentsLimit: effLimits.dailyComments,
          dailyDmsLimit: Math.max(effLimits.dailyDMs, coldDmCap),
          inOutreachWindow,
          likesThisHour: quotaSnap.likesThisHour,
          commentsThisHour: quotaSnap.commentsThisHour,
          sessionStartedAt,
          sessionElapsedSec: warmup.sessionElapsedSec,
          todayBaseSec: warmup.todayBaseSec,
          todayElapsedSec: warmup.todayElapsedSec,
          totalWarmupBaseSec: warmup.totalWarmupBaseSec,
          totalWarmupSec: warmup.totalWarmupSec,
          sessionsCount: warmup.sessionsCount,
          warmupGateRemainingSec,
          lastSessionStartedAt: dbAccRow?.last_session_started_at || null,
          lifetime: {
            likes: Math.max(metricLifetime.likes || 0, quotaSnap.likesToday),
            comments: Math.max(metricLifetime.comments || 0, quotaSnap.commentsToday),
            coldDms: Math.max(metricLifetime.coldDms || 0, contactedRow?.c || 0),
            inboundReplies: metricLifetime.inboundReplies || 0,
            reelsWatched: Math.max(metricLifetime.reelsWatched || 0, reelsToday),
            follows: metricLifetime.follows || 0,
            saves: metricLifetime.saves || 0,
          },
        }
      };
    });

    res.json({ accounts: accountsWithStats, todayIstKey: istWin.dayKey, istWindow: istWin });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Unified 1-Step Account Onboarding (Cookie Paste, Raw Session, Credentials, or Visual Browser)
 */
app.post('/api/accounts/onboard', async (req, res) => {
  try {
    const {
      method = 'cookie',
      id: rawId,
      username: rawUsername,
      label,
      safetyProfile = 'safe',
      context = '',
      hashtags = 'coaching, fitness, entrepreneurship',
      proxy,
      warmup = true,
      totpSecret,
      modules,
      cookies,
      sessionid,
    } = req.body || {};

    registry.discover();
    const existingList = registry.list();

    // Auto-generate sequential profile_N id when user doesn't specify one
    let accountId = (rawId || '').trim();
    if (!accountId) {
      let maxNum = 1;
      for (const a of existingList) {
        const m = a.id.match(/^profile_(\d+)$/);
        if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10) + 1);
      }
      accountId = `profile_${maxNum}`;
    }

    const parsedCookies = method === 'cookie'
      ? parseFlexibleCookies({ cookies, sessionid, fallbackUsername: rawUsername })
      : null;

    if (method === 'cookie' && (!parsedCookies || parsedCookies.cookies.length === 0 || !parsedCookies.sessionid)) {
      return res.status(400).json({
        error: 'Could not detect a valid Instagram sessionid cookie. Paste Cookie-Editor JSON, Netscape cookies.txt, HTTP Cookie string, or raw sessionid.'
      });
    }

    const cleanUsername = (rawUsername || (parsedCookies?.dsUserId ? `ig_${parsedCookies.dsUserId}` : accountId))
      .trim()
      .replace(/^@/, '');

    let proxyConfig: any = undefined;
    if (proxy && typeof proxy === 'string' && proxy.trim()) {
      try {
        const u = new URL(proxy.startsWith('http') ? proxy : `http://${proxy}`);
        proxyConfig = { server: `${u.protocol}//${u.host}`, username: u.username || undefined, password: u.password || undefined };
      } catch (_) {
        proxyConfig = { server: proxy.trim() };
      }
    } else if (proxy && typeof proxy === 'object') {
      proxyConfig = proxy;
    }

    const cleanHashtags = Array.isArray(hashtags)
      ? hashtags
      : typeof hashtags === 'string'
      ? hashtags.split(',').map((h: string) => h.trim().replace(/^#/, '')).filter(Boolean)
      : ['coaching', 'contentstrategy'];

    const resolvedModules = Array.isArray(modules) && modules.length > 0
      ? modules.filter((m: string) => AUTOMATION_MODULES.includes(m as any))
      : ['hashtagLike', 'hashtagComment', 'coldDm'];

    const existingAccount = registry.get(accountId);
    const isAuthNow = method === 'cookie' && Boolean(parsedCookies?.sessionid);

    let finalAccount: Account;
    if (existingAccount) {
      finalAccount = registry.update(accountId, {
        username: cleanUsername,
        label: label?.trim() || existingAccount.label || cleanUsername,
        safetyProfile,
        authenticated: isAuthNow ? true : existingAccount.authenticated,
        status: isAuthNow ? 'IDLE' : existingAccount.status,
        modules: resolvedModules,
        proxy: proxyConfig ?? existingAccount.proxy,
        totpSecret: totpSecret ? totpSecret.trim() : existingAccount.totpSecret,
        warmupEnabled: !!warmup,
        targeting: {
          hashtags: cleanHashtags,
          accountContext: context || existingAccount.targeting?.accountContext || getWorkspaceSettings().offerSummary,
          competitors: existingAccount.targeting?.competitors || [],
        },
      });
    } else {
      finalAccount = registry.add({
        id: accountId,
        username: cleanUsername,
        label: label?.trim() || cleanUsername,
        enabled: true,
        authenticated: isAuthNow,
        status: isAuthNow ? 'IDLE' : 'AUTH_REQUIRED',
        safetyProfile,
        timezone: 'UTC',
        modules: resolvedModules,
        targeting: {
          hashtags: cleanHashtags,
          accountContext: context || getWorkspaceSettings().offerSummary,
          competitors: [],
        },
        proxy: proxyConfig,
        totpSecret: totpSecret ? totpSecret.trim() : undefined,
        warmupEnabled: !!warmup,
        warmupStartedAt: warmup ? new Date().toISOString() : undefined,
        createdAt: new Date().toISOString(),
      });
    }

    if (method === 'cookie' && parsedCookies) {
      const accountDir = path.join(config.paths.dataDir, 'accounts', accountId);
      fs.mkdirSync(accountDir, { recursive: true });
      fs.writeFileSync(
        path.join(accountDir, 'auth.json'),
        JSON.stringify({
          authenticated: true,
          username: finalAccount.username,
          cookies: parsedCookies.cookies,
          savedAt: new Date().toISOString(),
        }, null, 2)
      );
    }

    upsertAccountRow({
      id: finalAccount.id,
      username: finalAccount.username,
      label: finalAccount.label,
      enabled: true,
      authenticated: finalAccount.authenticated,
      status: finalAccount.status,
      safetyProfile: finalAccount.safetyProfile,
      accountContext: finalAccount.targeting.accountContext,
      targetHashtags: finalAccount.targeting.hashtags,
      proxy: finalAccount.proxy,
      deviceProfile: finalAccount.deviceProfile,
      totpSecret: finalAccount.totpSecret,
      warmupEnabled: finalAccount.warmupEnabled,
      warmupStartedAt: finalAccount.warmupStartedAt,
    });

    Logger.success(`[Onboard] Account "${finalAccount.id}" (@${finalAccount.username}) configured via ${method}`);
    res.status(201).json({
      message: isAuthNow
        ? `Account @${finalAccount.username} connected and ready.`
        : `Account @${finalAccount.username} saved.`,
      account: finalAccount,
      detectedFields: parsedCookies
        ? {
            cookieCount: parsedCookies.cookies.length,
            hasSessionId: !!parsedCookies.sessionid,
            hasCsrfToken: !!parsedCookies.csrftoken,
            dsUserId: parsedCookies.dsUserId,
          }
        : undefined,
    });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
});

function inspectFleetPreflight(requestedIds?: string[]) {
  const db = getDb();
  const all = registry.discover().filter(a => a.enabled && (!requestedIds || requestedIds.includes(a.id)));
  const nowSec = Math.floor(Date.now() / 1000);

  const ready: Account[] = [];
  const needsLogin: Array<{ id: string; username: string; label?: string; reason: string }> = [];
  const challenged: Array<{ id: string; username: string; label?: string; reason: string }> = [];

  for (const acc of all) {
    const dbRow = db.prepare('SELECT status FROM accounts WHERE id = ?').get(acc.id) as { status?: string } | undefined;
    const effStatus = dbRow?.status === 'CHALLENGE' || dbRow?.status === 'AUTH_REQUIRED' ? dbRow.status : acc.status;

    if (effStatus === 'CHALLENGE' || acc.status === 'CHALLENGE') {
      challenged.push({ id: acc.id, username: acc.username, label: acc.label, reason: 'Challenge / automated behavior warning' });
      continue;
    }
    if (!acc.authenticated || effStatus === 'AUTH_REQUIRED') {
      needsLogin.push({ id: acc.id, username: acc.username, label: acc.label, reason: 'Session expired or not logged in' });
      continue;
    }

    // Check auth.json for missing or expired sessionid
    const authPath = path.join(config.paths.dataDir, 'accounts', acc.id, 'auth.json');
    if (fs.existsSync(authPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(authPath, 'utf8'));
        const cookies = Array.isArray(parsed?.cookies) ? parsed.cookies : [];
        const sess = cookies.find((c: any) => c.name === 'sessionid');
        const exp = Number(sess?.expires ?? sess?.expirationDate ?? 0);
        if (!sess || !sess.value) {
          needsLogin.push({ id: acc.id, username: acc.username, label: acc.label, reason: 'Missing sessionid cookie' });
          continue;
        }
        if (exp > 0 && exp < nowSec) {
          needsLogin.push({ id: acc.id, username: acc.username, label: acc.label, reason: 'sessionid cookie expired' });
          continue;
        }
      } catch (_) {}
    }

    ready.push(acc);
  }

  return { ready, needsLogin, challenged };
}

/**
 * Pre-flight Account Verification (checks login/cookies/warnings before starting warmup)
 */
app.post('/api/accounts/verify-preflight', (req, res) => {
  try {
    const requestedIds: string[] | undefined = Array.isArray(req.body?.accountIds) ? req.body.accountIds : undefined;
    const report = inspectFleetPreflight(requestedIds);
    res.json({
      totalChecked: report.ready.length + report.needsLogin.length + report.challenged.length,
      readyCount: report.ready.length,
      ready: report.ready.map(a => ({ id: a.id, username: a.username, label: a.label })),
      needsLogin: report.needsLogin,
      challenged: report.challenged,
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Staggered Safe Batch Start (verifies accounts first, prioritizes least-worked, respects maxConcurrentPerIp)
 */
app.post('/api/accounts/batch/start', async (req, res) => {
  try {
    const requestedIds: string[] | undefined = Array.isArray(req.body?.accountIds) ? req.body.accountIds : undefined;
    const ws = getWorkspaceSettings();
    if (ws.dailyCycleEnabled !== false) setDailyCyclePaused(false, ws);
    const maxBatch = Math.max(1, ws.maxConcurrentPerIp || 4);

    const preflight = inspectFleetPreflight(requestedIds);
    const candidates = preflight.ready.slice();

    // Pick up where we left off: prioritize accounts with remaining Cold DM budget,
    // fewest DMs sent today, and least warmup time today.
    const pipeCfg = getPipelineConfig();
    const todayKey = getIstDayKey();
    const workersById = new Map(workerManager.listWorkers().map(w => [w.accountId, w]));
    candidates.sort((a, b) => {
      const aHasDm = (a.modules || []).includes('coldDm');
      const bHasDm = (b.modules || []).includes('coldDm');
      const aCap = aHasDm ? OutreachEngine.resolveColdDmCap(a.id, a.safetyProfile || 'safe', pipeCfg.maxColdDmsPerDay) : 0;
      const bCap = bHasDm ? OutreachEngine.resolveColdDmCap(b.id, b.safetyProfile || 'safe', pipeCfg.maxColdDmsPerDay) : 0;
      const aSent = OutreachEngine.coldDmsSentToday(a.id);
      const bSent = OutreachEngine.coldDmsSentToday(b.id);
      const aBudget = aHasDm && aSent < aCap ? 1 : 0;
      const bBudget = bHasDm && bSent < bCap ? 1 : 0;
      if (aBudget !== bBudget) return bBudget - aBudget;
      if (aSent !== bSent) return aSent - bSent;
      const wa = workersById.get(a.id);
      const wb = workersById.get(b.id);
      const aSec = getAccountWarmupBreakdown(a.id, todayKey, wa?.status === 'running', wa?.startedAt || null).todayElapsedSec;
      const bSec = getAccountWarmupBreakdown(b.id, todayKey, wb?.status === 'running', wb?.startedAt || null).todayElapsedSec;
      return aSec - bSec;
    });

    const alreadyRunning = workerManager.listWorkers().filter(w => w.status === 'running').length;
    const slotsLeft = Math.max(0, maxBatch - alreadyRunning);
    const started: string[] = [];

    for (const acc of candidates) {
      if (!acc.proxy && started.length >= slotsLeft) break;
      const cur = workerManager.getWorkerStatus(acc.id);
      if (cur?.status === 'running') continue;
      await workerManager.startAccount(acc.id);
      started.push(acc.id);
    }

    const blockedCount = preflight.needsLogin.length + preflight.challenged.length;
    const blockedMsg = blockedCount > 0
      ? ` — ${blockedCount} account(s) need attention (${[...preflight.needsLogin, ...preflight.challenged].map(x => '@' + x.username).join(', ')})`
      : '';

    res.json({
      message: `Started ${started.length} account(s) (limit: ${maxBatch} per IP)${blockedMsg}`,
      started,
      needsLogin: preflight.needsLogin,
      challenged: preflight.challenged,
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Organic Staggered Stop All (never kills abruptly; staggers stop calls one by one)
 */
app.post('/api/accounts/batch/stop-organic', async (req, res) => {
  try {
    const ws = getWorkspaceSettings();
    if (ws.dailyCycleEnabled !== false) setDailyCyclePaused(true, ws);
    const running = workerManager.listWorkers().filter(w => w.status === 'running');
    const stopped: string[] = [];
    for (let i = 0; i < running.length; i++) {
      const w = running[i];
      await workerManager.stopAccount(w.accountId);
      stopped.push(w.accountId);
      if (i < running.length - 1 && process.env.NODE_ENV !== 'test') {
        await new Promise(r => setTimeout(r, 2500 + Math.floor(Math.random() * 2500)));
      }
    }
    res.json({ message: `Paused ${stopped.length} active account(s)`, stopped });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/accounts/:id', (req, res) => {
  const { id } = req.params;
  const account = registry.get(id);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const workerStatus = workerManager.getWorkerStatus(id);
  const db = getDb();
  const dbAccRow = db.prepare('SELECT status FROM accounts WHERE id = ?').get(id) as { status?: string } | undefined;
  const effectiveStatus = workerStatus?.status === 'running'
    ? 'RUNNING'
    : (dbAccRow?.status === 'CHALLENGE' || dbAccRow?.status === 'AUTH_REQUIRED' ? dbAccRow.status : account.status);
  res.json({
    account: {
      ...account,
      status: effectiveStatus,
      workerStatus: workerStatus ? workerStatus.status : 'stopped'
    }
  });
});

app.get('/api/accounts/:id/analytics', (req, res) => {
  try {
    const { id } = req.params;
    const account = registry.get(id);
    if (!account) return res.status(404).json({ error: 'Account not found' });

    const rangeRaw = String(req.query.range || '14d').toLowerCase();
    const range = (['24h', '7d', '14d', '30d', 'all'] as const).includes(rangeRaw as any)
      ? (rangeRaw as '24h' | '7d' | '14d' | '30d' | 'all')
      : '14d';

    const db = getDb();
    QuotaLedger.ensureFresh(id, true);
    const pipeCfg = getPipelineConfig();
    const workerStatus = workerManager.getWorkerStatus(id);
    const isWorkerRunning = workerStatus?.status === 'running';
    const sessionStartedAt = isWorkerRunning && workerStatus?.startedAt ? workerStatus.startedAt : null;

    const dbAccRow = db.prepare('SELECT status FROM accounts WHERE id = ?').get(id) as { status?: string } | undefined;
    const effectiveHealth = dbAccRow?.status === 'CHALLENGE' || dbAccRow?.status === 'AUTH_REQUIRED'
      ? dbAccRow.status
      : account.status;

    let daysOld = 1;
    if (account.warmupStartedAt) {
      const ms = Date.now() - Date.parse(account.warmupStartedAt);
      if (!isNaN(ms) && ms >= 0) daysOld = Math.floor(ms / 86400000) + 1;
    }
    const effLimits = QuotaLedger.resolveEffectiveLimits(id, account.safetyProfile || 'safe');
    const coldDmCap = OutreachEngine.resolveColdDmCap(id, account.safetyProfile || 'safe', pipeCfg.maxColdDmsPerDay);
    const analytics = getAccountAnalytics(id, range, {
      isRunning: isWorkerRunning,
      liveSessionStartedAt: sessionStartedAt,
      liveWorkerBaseSec: workerStatus?.warmupBaseSec,
    });

    res.json({
      account: {
        id: account.id,
        username: account.username,
        label: account.label,
        safetyProfile: account.safetyProfile,
        authenticated: account.authenticated,
        status: isWorkerRunning ? 'RUNNING' : effectiveHealth,
        workerStatus: workerStatus ? workerStatus.status : 'stopped',
        liveActivity: isWorkerRunning
          ? (telemetryBus.getWorkerActivity(id) || { accountId: id, phase: 'ACTIVE', detail: 'Running automation loop' })
          : null,
        modules: account.modules,
        targeting: account.targeting,
        deviceProfile: account.deviceProfile,
        warmupEnabled: account.warmupEnabled,
        warmupStartedAt: account.warmupStartedAt,
        daysOld,
        limits: {
          dailyLikes: effLimits.dailyLikes,
          dailyComments: effLimits.dailyComments,
          dailyDms: Math.max(effLimits.dailyDMs, coldDmCap),
          coldDmCap,
          hourlyLikes: effLimits.hourlyLikes,
          hourlyComments: effLimits.hourlyComments,
        },
        sessionStartedAt,
        warmupGateRemainingSec: isWorkerRunning ? Math.max(0, 3600 - (analytics.warmup?.sessionElapsedSec || 0)) : 3600,
      },
      ...analytics,
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/accounts/:id/interactions.csv', (req, res) => {
  try {
    const { id } = req.params;
    const account = registry.get(id);
    if (!account) return res.status(404).json({ error: 'Account not found' });

    const workerStatus = workerManager.getWorkerStatus(id);
    const analytics = getAccountAnalytics(id, 'all', {
      isRunning: workerStatus?.status === 'running',
      liveSessionStartedAt: workerStatus?.startedAt || null,
    });
    const escCsv = (v: any) => `"${String(v ?? '').replace(/\r?\n/g, ' ').replace(/"/g, '""')}"`;
    const header = ['timestamp_utc', 'type', 'source', 'target_username', 'post_id', 'target_url', 'detail'].join(',');
    const lines = (analytics.interactions || []).map((row: any) => [
      escCsv(row.timestamp),
      escCsv(row.type),
      escCsv(row.source),
      escCsv(row.targetUsername || ''),
      escCsv(row.postId || ''),
      escCsv(row.targetUrl || ''),
      escCsv(row.detail || ''),
    ].join(','));

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${account.username.replace(/[^a-zA-Z0-9._-]/g, '_')}-interactions.csv"`);
    res.send([header, ...lines].join('\n'));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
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
      modules: Array.isArray(modules)
        ? modules.filter((module: string) => AUTOMATION_MODULES.includes(module as any))
        : defaultAutomationModules(),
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
      warmupOnly,
      warmupOnlyUntil,
      totpSecret,
      enabled,
      modules,
      customLimits
    } = req.body;

    const updates: Partial<Account> = {};

    if (username) updates.username = username.trim().replace(/^@/, '');
    if (label !== undefined) updates.label = label;
    if (safetyProfile) updates.safetyProfile = safetyProfile;
    if (enabled !== undefined) updates.enabled = !!enabled;
    if (totpSecret !== undefined) updates.totpSecret = totpSecret ? totpSecret.trim() : undefined;
    if (modules !== undefined) {
      if (!Array.isArray(modules) || modules.some((module: string) => !AUTOMATION_MODULES.includes(module as any))) {
        return res.status(400).json({ error: 'modules must contain only hashtagLike, hashtagComment, and dmReply' });
      }
      updates.modules = modules;
    }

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
    if (warmupOnly !== undefined) updates.warmupOnly = !!warmupOnly;
    if (warmupOnlyUntil !== undefined) updates.warmupOnlyUntil = warmupOnlyUntil || null;

    if (customLimits !== undefined) {
      if (customLimits === null) {
        updates.customLimits = undefined;
      } else if (typeof customLimits === 'object') {
        const parseOpt = (v: any): number | undefined => {
          if (v === '' || v === null || v === undefined) return undefined;
          const n = Number(v);
          return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
        };
        const nextCustom = {
          dailyLikes: parseOpt(customLimits.dailyLikes),
          dailyComments: parseOpt(customLimits.dailyComments),
          dailyDMs: parseOpt(customLimits.dailyDMs),
          dailyReels: parseOpt(customLimits.dailyReels),
        };
        const hasAny = Object.values(nextCustom).some(v => v !== undefined);
        updates.customLimits = hasAny ? nextCustom : undefined;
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
 * Direct Cookie / SessionID Import (accepts JSON array, Cookie header string, Netscape txt, or raw sessionid)
 */
app.post('/api/accounts/:id/login/cookie', (req, res) => {
  const { id } = req.params;
  const { sessionid, cookies } = req.body;

  const account = registry.get(id);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  try {
    const parsed = parseFlexibleCookies({ cookies, sessionid, fallbackUsername: account.username });

    if (parsed.cookies.length === 0) {
      return res.status(400).json({ error: 'No valid cookies detected. Paste Cookie-Editor JSON, raw Cookie header string, Netscape cookies.txt, or sessionid.' });
    }

    const accountDir = path.join(config.paths.dataDir, 'accounts', id);
    fs.mkdirSync(accountDir, { recursive: true });
    const authFile = path.join(accountDir, 'auth.json');

    const authData = {
      authenticated: true,
      username: account.username,
      cookies: parsed.cookies,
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
    try {
      getDb().prepare("INSERT INTO account_logs (account_id, level, message) VALUES (?, 'info', ?)").run(
        id,
        `Account re-authenticated via smart cookie injection (${parsed.cookies.length} cookies)`
      );
    } catch (_) {}

    Logger.success(`Account "${id}" authenticated via smart cookie injection (${parsed.cookies.length} cookies)`);
    res.json({
      message: `Saved ${parsed.cookies.length} cookie(s) cleanly. Account is authenticated.`,
      authenticated: true,
      detected: { count: parsed.cookies.length, hasSessionId: !!parsed.sessionid, dsUserId: parsed.dsUserId },
    });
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

    // Input credentials (supports both classic username/password and Meta email/pass forms)
    const userSelector = (await page.locator('input[name="username"]').first().isVisible().catch(() => false))
      ? 'input[name="username"]'
      : 'input[name="email"]';
    const passSelector = (await page.locator('input[name="password"]').first().isVisible().catch(() => false))
      ? 'input[name="password"]'
      : 'input[name="pass"]';
    const userField = page.locator(userSelector).first();
    const passField = page.locator(passSelector).first();

    if (!(await userField.isVisible().catch(() => false)) || !(await passField.isVisible().catch(() => false))) {
      await engine.stop();
      return res.status(400).json({ error: 'Login form not reachable or already authenticated.' });
    }

    await Humanizer.humanType(page, userSelector, targetUser);
    await Humanizer.randomPause(1, 2);
    await Humanizer.humanType(page, passSelector, password);
    await Humanizer.randomPause(1, 2);

    const submitBtn = page.locator('button[type="submit"], div[role="button"]:has-text("Log in"), button:has-text("Log in")').first();
    if (await submitBtn.isVisible().catch(() => false)) {
      await submitBtn.click();
    } else {
      await passField.press('Enter');
    }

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
  const routerCfg = getAiRouterConfig();
  res.json({
    provider: config.ai.provider,
    model: config.ai.model,
    tone: config.ai.tone,
    hasApiKey: !!config.ai.apiKey,
    keyCount: config.ai.apiKeys?.length || (config.ai.apiKey ? 1 : 0),
    providers: ['openai', 'gemini', 'openrouter', 'groq', 'openclaw', 'ollama', 'none'],
    autoDiscover: routerCfg.autoDiscover,
    autoFallback: routerCfg.autoFallback,
    fallbackProviders: (routerCfg.fallbackProviders || []).map(p => ({
      ...p,
      apiKey: p.apiKey ? `${p.apiKey.slice(0, 4)}...${p.apiKey.slice(-4)}` : '',
      hasApiKey: !!p.apiKey,
    })),
    diagnostics: modelRouter.getDiagnostics(),
  });
});

app.post('/api/ai/config', (req, res) => {
  try {
    const { provider, model, apiKey, tone, autoDiscover, autoFallback } = req.body || {};
    if (provider) config.ai.provider = provider.toLowerCase();
    if (model) config.ai.model = model;
    if (apiKey !== undefined && apiKey !== '') {
      config.ai.apiKey = apiKey;
      if (!config.ai.apiKeys.includes(apiKey)) {
        config.ai.apiKeys = [apiKey, ...config.ai.apiKeys];
      }
    }
    if (tone) config.ai.tone = tone;
    if (autoDiscover !== undefined || autoFallback !== undefined) {
      saveAiRouterConfig({
        ...(autoDiscover !== undefined ? { autoDiscover: !!autoDiscover } : {}),
        ...(autoFallback !== undefined ? { autoFallback: !!autoFallback } : {}),
      });
    }

    res.json({
      message: 'AI settings updated cleanly',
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

app.get('/api/ai/diagnostics', (req, res) => {
  try {
    const routerCfg = getAiRouterConfig();
    res.json({
      ...modelRouter.getDiagnostics(),
      autoDiscover: routerCfg.autoDiscover,
      autoFallback: routerCfg.autoFallback,
      preferredModelsByProvider: routerCfg.preferredModelsByProvider,
      fallbackProviders: (routerCfg.fallbackProviders || []).map(p => ({
        ...p,
        apiKey: undefined,
        hasApiKey: !!p.apiKey,
      })),
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/ai/discover', async (req, res) => {
  try {
    const { provider, apiKey, baseUrl, force = true } = req.body || {};
    const result = await modelRouter.discoverModels({ provider, apiKey, baseUrl, force: !!force });
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/ai/router', (req, res) => {
  try {
    const { autoDiscover, autoFallback, preferredModelsByProvider, fallbackProviders } = req.body || {};
    const existing = getAiRouterConfig();
    let mergedFallbacks = existing.fallbackProviders;
    if (Array.isArray(fallbackProviders)) {
      mergedFallbacks = fallbackProviders.map((entry: any) => {
        const prev = existing.fallbackProviders.find(p => p.id === entry.id);
        return {
          id: String(entry.id || `fb_${Date.now().toString(36)}`),
          provider: String(entry.provider || 'openrouter') as any,
          label: String(entry.label || entry.provider || 'Backup'),
          model: String(entry.model || ''),
          baseUrl: entry.baseUrl ? String(entry.baseUrl).trim() : undefined,
          // Preserve stored key when client omits or sends masked placeholder
          apiKey: entry.apiKey && !String(entry.apiKey).includes('...')
            ? String(entry.apiKey).trim()
            : (prev?.apiKey || ''),
          enabled: entry.enabled !== false,
        };
      });
    }
    const saved = saveAiRouterConfig({
      ...(autoDiscover !== undefined ? { autoDiscover: !!autoDiscover } : {}),
      ...(autoFallback !== undefined ? { autoFallback: !!autoFallback } : {}),
      ...(preferredModelsByProvider ? { preferredModelsByProvider } : {}),
      fallbackProviders: mergedFallbacks,
    });
    res.json({ message: 'Model routing and backup settings saved', routerConfig: saved });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/ai/fallback-test', async (req, res) => {
  try {
    const resCompletion = await modelRouter.complete({
      system: 'Respond briefly with OK and 5 friendly words confirming the connection works.',
      user: 'Connection check from CRM settings',
      maxTokens: 64,
      temperature: 0.2,
    });
    res.json(resCompletion);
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
      return res.json({
        task,
        result,
        latencyMs,
        provider: brain.lastExecutionMeta?.provider || config.ai.provider,
        model: brain.lastExecutionMeta?.model || config.ai.model,
        fallbackUsed: brain.lastExecutionMeta?.fallbackUsed || false,
      });
    }

    if (task === 'dm_reply') {
      const reply = await brain.generateDMReply(message || 'Hey what are your prices?', username || 'prospect');
      const latencyMs = Date.now() - start;
      return res.json({
        task,
        reply,
        latencyMs,
        provider: brain.lastExecutionMeta?.provider || config.ai.provider,
        model: brain.lastExecutionMeta?.model || config.ai.model,
        fallbackUsed: brain.lastExecutionMeta?.fallbackUsed || false,
      });
    }

    // Default: comment generation
    const comment = await brain.generateComment(caption || 'Excited to announce our new product launch today!', username || 'founder');
    const latencyMs = Date.now() - start;
    return res.json({
      task: 'comment',
      comment,
      latencyMs,
      provider: brain.lastExecutionMeta?.provider || config.ai.provider,
      model: brain.lastExecutionMeta?.model || config.ai.model,
      fallbackUsed: brain.lastExecutionMeta?.fallbackUsed || false,
    });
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

// ============================================================================
// 7B. V2A / V2B PROSPECT OUTREACH PIPELINE
// ============================================================================

app.get('/api/prospects/stats', (req, res) => {
  try {
    const ws = getWorkspaceSettings();
    const istWindow = getIstWindowStatus(ws.outreachStartHourIst, ws.outreachEndHourIst);
    res.json({
      stats: getProspectStats(),
      facets: getProspectFacets(),
      config: getPipelineConfig(),
      workspace: ws,
      istWindow,
      inOutreachWindow: OutreachEngine.isInOutreachWindow(),
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/prospects/export.csv', (req, res) => {
  try {
    const csv = exportProspectsCsvString();
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="leads_progress_${getIstDayKey()}.csv"`);
    res.send(csv);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/prospects/enrich', (req, res) => {
  try {
    const scriptPath = path.join(process.cwd(), 'scripts', 'enrich_prospects.py');
    if (!fs.existsSync(scriptPath)) {
      return res.status(404).json({ error: 'enrich_prospects.py not found' });
    }
    const child = spawn('python', [scriptPath], { cwd: process.cwd(), detached: true, stdio: 'ignore' });
    child.unref();
    res.json({ message: 'Started background lead enrichment' });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/prospects', (req, res) => {
  try {
    const stage = req.query.stage as string | undefined;
    const priority = req.query.priority as string | undefined;
    const assignedAccountId = req.query.assignedAccountId as string | undefined;
    const source = req.query.source as string | undefined;
    const category = req.query.category as string | undefined;
    const followerTier = req.query.followerTier as string | undefined;
    const followupDue = req.query.followupDue === 'true' || req.query.followupDue === '1';
    const search = req.query.search as string | undefined;
    const limit = parseInt(String(req.query.limit || '100'), 10);
    const offset = parseInt(String(req.query.offset || '0'), 10);
    const filterOpts = {
      stage: stage || undefined,
      priority: priority || undefined,
      assignedAccountId: assignedAccountId || undefined,
      source: source || undefined,
      category: category || undefined,
      followerTier: followerTier || undefined,
      followupDue: followupDue || undefined,
      search: search || undefined,
      limit: isNaN(limit) ? 100 : limit,
      offset: isNaN(offset) ? 0 : offset,
    };
    const prospects = listProspects(filterOpts);
    const totalFiltered = countFilteredProspects(filterOpts);
    res.json({
      prospects,
      count: prospects.length,
      totalFiltered,
      facets: getProspectFacets(),
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/prospects/:id', (req, res) => {
  try {
    const p = getProspectByIdOrUsername(req.params.id);
    if (!p) return res.status(404).json({ error: 'Prospect not found' });
    const events = listProspectEvents(p.id, 60);
    const ws = getWorkspaceSettings();
    const s1 = renderAppointmentScript(1, p, ws);
    const s2 = renderAppointmentScript(2, p, ws);
    const s3 = renderAppointmentScript(3, p, ws);
    res.json({
      prospect: p,
      events,
      scriptPreviews: {
        firstName: extractHumanFirstName(p.full_name, p.username, p.bio) || 'there',
        msg1: s1.text,
        msg2: s2.text,
        msg3: s3.text,
      },
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/prospects/:id', (req, res) => {
  try {
    const p = getProspectByIdOrUsername(req.params.id);
    if (!p) return res.status(404).json({ error: 'Prospect not found' });
    const body = req.body || {};
    const patch: any = {};
    const copyKeys = [
      'full_name', 'niche', 'category', 'followers', 'bio', 'website', 'priority', 'score', 'stage',
      'opportunity', 'entry_point', 'draft_message', 'sent_message', 'approval_status',
      'assigned_account_id', 'dm_sent_at', 'next_followup_at', 'last_replied_at',
      'notes', 'tags', 'deal_value', 'call_booked_at', 'call_url', 'sequence_step',
    ];
    for (const k of copyKeys) {
      if (body[k] !== undefined) patch[k] = body[k];
    }
    if (Array.isArray(patch.tags)) patch.tags = JSON.stringify(patch.tags);

    // Auto-record First Messaged Date & Follow-Up Date (+followupDelayHours) if moved to WAITING_FOR_REPLY manually
    if (body.stage === 'WAITING_FOR_REPLY' && !p.dm_sent_at && !patch.dm_sent_at) {
      const nowMs = Date.now();
      patch.dm_sent_at = new Date(nowMs).toISOString();
      if (!patch.next_followup_at && !p.next_followup_at) {
        const hrs = getPipelineConfig().followupDelayHours || 48;
        patch.next_followup_at = new Date(nowMs + hrs * 3600 * 1000).toISOString();
      }
      if (patch.sequence_step === undefined && !p.sequence_step) patch.sequence_step = 1;
    }

    updateProspect(p.id, patch);

    if (body.stage && body.stage !== p.stage) {
      addProspectEvent(p.id, body.assigned_account_id || p.assigned_account_id, 'STAGE_CHANGED', `${p.stage} → ${body.stage}`);
    }
    if (body.dm_sent_at && body.dm_sent_at !== p.dm_sent_at) {
      addProspectEvent(p.id, patch.assigned_account_id || p.assigned_account_id, 'DM_DATE_SET', `First messaged date updated`);
    }
    if (typeof body.notes === 'string' && body.notes !== p.notes) {
      addProspectEvent(p.id, null, 'NOTE_UPDATED', body.notes.slice(0, 140));
    }
    if (body.call_booked_at && body.call_booked_at !== p.call_booked_at) {
      addProspectEvent(p.id, p.assigned_account_id, 'CALL_BOOKED', `Call scheduled: ${body.call_booked_at}`);
    }

    syncLeadsCsvIfLive();
    const updated = getProspectByIdOrUsername(p.id);
    const ws = getWorkspaceSettings();
    const s1 = updated ? renderAppointmentScript(1, updated, ws) : null;
    const s2 = updated ? renderAppointmentScript(2, updated, ws) : null;
    const s3 = updated ? renderAppointmentScript(3, updated, ws) : null;
    telemetryBus.publish('prospect_update', { id: p.id, username: p.username, stage: updated?.stage });
    res.json({
      message: 'Prospect updated',
      prospect: updated,
      events: listProspectEvents(p.id, 60),
      scriptPreviews: updated ? {
        firstName: extractHumanFirstName(updated.full_name, updated.username, updated.bio) || 'there',
        msg1: s1?.text || '',
        msg2: s2?.text || '',
        msg3: s3?.text || '',
      } : undefined,
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/prospects/:id/redraft', async (req, res) => {
  try {
    const p = getProspectByIdOrUsername(req.params.id);
    if (!p) return res.status(404).json({ error: 'Prospect not found' });
    const step = Number(req.body?.step || 1);
    const ws = getWorkspaceSettings();
    const brain = new AIBrain({ accountContext: ws.offerSummary });

    let draftText = '';
    if (step === 3) {
      draftText = renderAppointmentScript(3, p, ws).text;
    } else if (step === 2) {
      draftText = renderAppointmentScript(2, p, ws).text;
    } else {
      const q = await brain.qualifyAndDraftOutreach({
        username: p.username,
        fullName: p.full_name,
        niche: p.niche,
        bio: p.bio,
        entryPoint: (p.entry_point as any) || 'STANDARD_DM',
      }, (p.mode as any) || '2B');
      draftText = q.opener || renderAppointmentScript(1, p, ws).text;
      updateProspect(p.id, {
        priority: q.priority,
        score: q.score,
        verified_facts: JSON.stringify(q.verifiedFacts),
        assumptions: JSON.stringify(q.assumptions),
        opportunity: q.opportunity,
      });
    }

    if (draftText) {
      updateProspect(p.id, { draft_message: draftText });
      addProspectEvent(p.id, p.assigned_account_id, 'SCRIPT_DRAFTED', `Prepared Message ${step} script`);
    }
    res.json({ message: `Prepared Message ${step} script`, draft_message: draftText, prospect: getProspectByIdOrUsername(p.id) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/prospects/import', (req, res) => {
  try {
    const { usernames, leads, fromCoachCsv, limit } = req.body || {};
    const cfg = getPipelineConfig();
    const items: Array<any> = [];
    const unresolvedPostLinks: string[] = [];

    const extractHandle = (raw: string): string | null => {
      const t = raw.trim().replace(/^@/, '');
      if (!t) return null;
      if (/instagram\.com\/(p|reel|stories|explore)\//i.test(t)) {
        unresolvedPostLinks.push(t);
        return null;
      }
      const igMatch = t.match(/instagram\.com\/([A-Za-z0-9._]+)/i);
      if (igMatch && !['p', 'reel', 'reels', 'explore', 'direct', 'accounts', 'stories'].includes(igMatch[1].toLowerCase())) {
        return igMatch[1];
      }
      return t.replace(/^\/+|\/+$/g, '').split('?')[0];
    };

    if (Array.isArray(leads)) {
      for (const lead of leads) {
        if (!lead || !lead.username) continue;
        const handle = extractHandle(String(lead.username));
        if (!handle) continue;
        items.push({
          ...lead,
          username: handle,
          source: lead.source || req.body?.source || 'manual',
          mode: lead.mode || cfg.mode,
          research_depth: lead.research_depth || cfg.researchDepth,
        });
      }
    } else if (fromCoachCsv) {
      const csvPath = path.resolve(process.cwd(), '../../exports/social_1000/instagram_coaches_new.csv');
      if (!fs.existsSync(csvPath)) {
        return res.status(404).json({ error: `Coach CSV not found at ${csvPath}` });
      }
      const lines = fs.readFileSync(csvPath, 'utf8').split(/\r?\n/).filter(Boolean);
      const maxRows = Math.min(Number(limit) || 25, 200);
      for (let i = 1; i < lines.length && items.length < maxRows; i++) {
        const cols: string[] = [];
        let cur = '';
        let inQ = false;
        for (const ch of lines[i]) {
          if (ch === '"') inQ = !inQ;
          else if (ch === ',' && !inQ) { cols.push(cur); cur = ''; }
          else cur += ch;
        }
        cols.push(cur);
        const handle = (cols[1] || '').trim();
        if (!handle) continue;
        items.push({
          username: handle,
          profile_url: (cols[2] || '').trim(),
          full_name: (cols[3] || '').trim(),
          niche: (cols[4] || '').trim(),
          followers: (cols[5] || '').trim(),
          bio: (cols[6] || '').trim(),
          website: (cols[7] || '').trim(),
          source: 'instagram_coaches_new.csv',
          mode: cfg.mode,
          research_depth: cfg.researchDepth,
        });
      }
    } else if (Array.isArray(usernames)) {
      for (const u of usernames) {
        if (typeof u === 'string') {
          const handle = extractHandle(u);
          if (handle) items.push({ username: handle, source: 'manual', mode: cfg.mode, research_depth: cfg.researchDepth });
        }
      }
    } else if (typeof usernames === 'string') {
      for (const u of usernames.split(/[\s,;]+/)) {
        const cleaned = u.replace(/^\d+\.$/, '').trim();
        const handle = extractHandle(cleaned);
        if (handle && !/^\d+\.?$/.test(handle)) {
          items.push({ username: handle, source: 'manual', mode: cfg.mode, research_depth: cfg.researchDepth });
        }
      }
    }

    const result = importProspects(items);
    syncLeadsCsvIfLive();
    telemetryBus.publish('prospect_update', { imported: result.inserted });
    res.json({ message: 'Import complete', ...result, unresolvedPostLinks });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/prospects/:id/approve', (req, res) => {
  try {
    const { draftMessage } = req.body || {};
    const patch: any = { approval_status: 'APPROVED' };
    if (typeof draftMessage === 'string' && draftMessage.trim()) {
      patch.draft_message = draftMessage.trim();
    }
    updateProspect(req.params.id, patch);
    addProspectEvent(req.params.id, null, 'APPROVED', 'Draft approved for sending');
    syncLeadsCsvIfLive();
    res.json({ message: 'Prospect draft approved', id: req.params.id });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/prospects/:id/skip', (req, res) => {
  try {
    updateProspect(req.params.id, { stage: 'CLOSED', approval_status: 'SKIPPED' });
    addProspectEvent(req.params.id, null, 'SKIPPED', 'Marked closed/skipped by operator');
    syncLeadsCsvIfLive();
    res.json({ message: 'Prospect skipped', id: req.params.id });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/pipeline/config', (req, res) => {
  res.json({ config: getPipelineConfig() });
});

app.post('/api/pipeline/config', (req, res) => {
  try {
    const next = savePipelineConfig(req.body || {});
    res.json({ message: 'Pipeline config saved', config: next });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/settings', (req, res) => {
  try {
    const ws = getWorkspaceSettings();
    const pipe = getPipelineConfig();
    const istWindow = getIstWindowStatus(ws.outreachStartHourIst, ws.outreachEndHourIst);
    res.json({ workspace: ws, pipeline: pipe, istWindow });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/settings', (req, res) => {
  try {
    const { workspace, pipeline } = req.body || {};
    const nextWs = workspace ? saveWorkspaceSettings(workspace) : getWorkspaceSettings();
    const nextPipe = pipeline ? savePipelineConfig(pipeline) : getPipelineConfig();
    res.json({ message: 'Settings saved', workspace: nextWs, pipeline: nextPipe });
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
    res.json({ message: 'Database compacted' });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/system/diagnostics', (req, res) => {
  try {
    const ws = getWorkspaceSettings();
    const dbPath = path.join(config.paths.dataDir, 'accounts', 'instagram.db');
    const dbSizeKb = fs.existsSync(dbPath) ? Math.round(fs.statSync(dbPath).size / 1024) : 0;
    res.json({
      version: '2.0.0-crm',
      nodeVersion: process.version,
      platform: process.platform,
      dataDir: config.paths.dataDir,
      dbSizeKb,
      uptimeSec: Math.round(process.uptime()),
      activeWorkers: workerManager.listWorkers().filter(w => w.status === 'running').length,
      brandName: ws.brandName,
      executableReady: {
        portableDataDirEnv: 'IG_DATA_DIR',
        bindHost: '127.0.0.1',
        port: config.dashboard.port || 3456,
        staticSelfContained: true,
      },
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/system/export-backup', (req, res) => {
  try {
    const accounts = registry.discover().map(a => ({ ...a }));
    const prospects = listProspects({ limit: 5000 });
    const analytics = getCrmAnalytics(30);
    const workspace = getWorkspaceSettings();
    const pipeline = getPipelineConfig();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="crm_backup_${getIstDayKey()}.json"`);
    res.send(JSON.stringify({
      exportedAt: new Date().toISOString(),
      workspace,
      pipeline,
      accounts,
      prospects,
      analytics,
    }, null, 2));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================================================
// ORGANIC 4-ACCOUNT FLEET AUTO-ROTATOR & SERVER LAUNCH
// ============================================================================

let lastFleetRotationAt = Date.now();
let isRotatingFleet = false;

async function rotateFleetBatchIfDue(): Promise<void> {
  if (isRotatingFleet) return;
  try {
    const ws = getWorkspaceSettings();
    if (ws.dailyCycleEnabled !== false) return;
    if (ws.autoRotateFleet === false) return;
    const intervalMin = Math.max(15, Number(ws.rotateIntervalMinutes || 26));

    const running = workerManager.listWorkers().filter(w => w.status === 'running');
    if (running.length === 0) {
      lastFleetRotationAt = Date.now();
      return;
    }

    const db = getDb();
    const pipeCfg = getPipelineConfig();
    const istWin = getIstWindowStatus(ws.outreachStartHourIst, ws.outreachEndHourIst);
    const inOutreachWindow = ws.outreachWindowEnabled ? istWin.inWindow : true;
    const maxBatch = Math.max(1, ws.maxConcurrentPerIp || 4);

    // Rotate early as soon as ALL running Cold-DM accounts reach their daily Cold DM quota
    const allRunningFinishedDms = inOutreachWindow && running.every(w => {
      const a = registry.get(w.accountId);
      if (!a || !(a.modules || []).includes('coldDm')) return true;
      const cap = OutreachEngine.resolveColdDmCap(a.id, a.safetyProfile || 'safe', pipeCfg.maxColdDmsPerDay);
      return OutreachEngine.coldDmsSentToday(a.id) >= cap;
    });

    if (!allRunningFinishedDms && Date.now() - lastFleetRotationAt < intervalMin * 60_000) return;

    const all = registry.discover().filter(a => a.enabled && a.authenticated);
    const runningSet = new Set(running.map(w => w.accountId));

    const waiting = all.filter(a => {
      if (runningSet.has(a.id)) return false;
      const dbRow = db.prepare('SELECT status FROM accounts WHERE id = ?').get(a.id) as { status?: string } | undefined;
      return dbRow?.status !== 'CHALLENGE' && dbRow?.status !== 'AUTH_REQUIRED';
    });

    if (waiting.length === 0) {
      lastFleetRotationAt = Date.now();
      return;
    }

    isRotatingFleet = true;
    Logger.info(`[FleetRotator] ${intervalMin}m cycle complete — rotating up to ${maxBatch} account(s) organically`);

    // Prioritize waiting accounts with remaining Cold DM capacity during outreach hours
    const scoreWaiting = (a: any): number => {
      const hasColdDm = (a.modules || []).includes('coldDm');
      const cap = hasColdDm ? OutreachEngine.resolveColdDmCap(a.id, a.safetyProfile || 'safe', pipeCfg.maxColdDmsPerDay) : 0;
      const sent = OutreachEngine.coldDmsSentToday(a.id);
      const needsDm = inOutreachWindow && hasColdDm && sent < cap ? 1 : 0;
      const row = db.prepare('SELECT last_session_started_at FROM accounts WHERE id = ?').get(a.id) as { last_session_started_at?: string | null } | undefined;
      const lastTs = row?.last_session_started_at ? Date.parse(row.last_session_started_at) : 0;
      return needsDm * 1e13 - (isNaN(lastTs) ? 0 : lastTs);
    };
    waiting.sort((a, b) => scoreWaiting(b) - scoreWaiting(a));

    const runningProxyless = running.filter(w => {
      const a = registry.get(w.accountId);
      return !a?.proxy;
    });
    const toStopCount = Math.min(runningProxyless.length, waiting.length);
    if (toStopCount > 0) {
      // Stop oldest running proxy-less workers organically one-by-one
      runningProxyless.sort((a, b) => Date.parse(a.startedAt || '0') - Date.parse(b.startedAt || '0'));
      const stopBatch = runningProxyless.slice(0, toStopCount);
      for (let i = 0; i < stopBatch.length; i++) {
        await workerManager.stopAccount(stopBatch[i].accountId);
        if (i < stopBatch.length - 1) {
          await new Promise(r => setTimeout(r, 2500 + Math.floor(Math.random() * 2000)));
        }
      }
      await new Promise(r => setTimeout(r, 2000));
      const startBatch = waiting.slice(0, toStopCount);
      for (let i = 0; i < startBatch.length; i++) {
        await workerManager.startAccount(startBatch[i].id);
        if (i < startBatch.length - 1) {
          await new Promise(r => setTimeout(r, 3000 + Math.floor(Math.random() * 2000)));
        }
      }
      Logger.success(`[FleetRotator] Rotated out [${stopBatch.map(s => s.accountId).join(', ')}] -> started [${startBatch.map(s => s.id).join(', ')}]`);
      telemetryBus.publish('worker_status', {
        fleetRotated: true,
        stopped: stopBatch.map(s => s.accountId),
        started: startBatch.map(s => s.id),
      });
    }
    lastFleetRotationAt = Date.now();
  } catch (e: any) {
    Logger.warn(`[FleetRotator] Rotation error: ${e.message}`);
  } finally {
    isRotatingFleet = false;
  }
}

let isTickingDailyCycle = false;

async function runDailyCycleTick(): Promise<void> {
  if (isTickingDailyCycle) return;
  try {
    const ws = getWorkspaceSettings();
    if (ws.dailyCycleEnabled === false) return;

    isTickingDailyCycle = true;
    const cycle = ensureTodayDailyCycle(ws);
    const db = getDb();
    const pipeCfg = getPipelineConfig();
    const all = registry.discover();
    const todayKey = getIstDayKey();
    const workersById = new Map(workerManager.listWorkers().map(w => [w.accountId, w]));

    const inputs = all.map(acc => {
      const dbRow = db.prepare('SELECT status FROM accounts WHERE id = ?').get(acc.id) as { status?: string } | undefined;
      const w = workersById.get(acc.id);
      const isRunning = w?.status === 'running';
      const warmup = getAccountWarmupBreakdown(acc.id, todayKey, isRunning, w?.startedAt || null);
      const warmupOnly = isWarmupOnlyAccount(acc);
      const hasColdDm = !warmupOnly && (acc.modules || []).includes('coldDm');
      const cap = hasColdDm ? OutreachEngine.resolveColdDmCap(acc.id, acc.safetyProfile || 'safe', pipeCfg.maxColdDmsPerDay) : 0;
      const sent = OutreachEngine.coldDmsSentToday(acc.id);
      return {
        id: acc.id,
        enabled: acc.enabled,
        authenticated: acc.authenticated,
        hasProxy: Boolean(acc.proxy),
        status: dbRow?.status || acc.status,
        todayElapsedSec: warmup.todayElapsedSec,
        hasColdDmBudget: hasColdDm && sent < cap,
        isRunning,
      };
    });

    const plan = planDailyCycleTick({ cycle, ws, accounts: inputs });
    saveDailyCycleStateRaw(plan.updatedCycle);

    for (let i = 0; i < plan.stopIds.length; i++) {
      const id = plan.stopIds[i];
      await workerManager.stopAccount(id);
      Logger.info(`[DailyCycle] Put @${registry.get(id)?.username || id} on offline break (${plan.reason})`);
      if (i < plan.stopIds.length - 1) {
        await new Promise(r => setTimeout(r, 2500 + Math.floor(Math.random() * 2000)));
      }
    }

    for (const id of plan.startIds) {
      await workerManager.startAccount(id);
      Logger.success(`[DailyCycle] Resumed/started @${registry.get(id)?.username || id} for organic session (${cycle.startLabel} – ${cycle.endLabel})`);
    }
  } catch (e: any) {
    Logger.warn(`[DailyCycle] Tick error: ${e.message}`);
  } finally {
    isTickingDailyCycle = false;
  }
}

export { app };

const PORT = config.dashboard.port || 3456;
if (process.env.NODE_ENV !== 'test') {
  setTimeout(() => { runDailyCycleTick().catch(() => {}); }, 8_000);
  setInterval(() => { runDailyCycleTick().catch(() => {}); }, 30_000);
  setInterval(() => { rotateFleetBatchIfDue().catch(() => {}); }, 60_000);
  // Keep account/session controls on this computer. This dashboard has no
  // user sign-in, so it must not listen on a LAN or public interface.
  app.listen(PORT, '127.0.0.1', () => {
    console.log(chalk.green(`
===================================================
OUTREACH STUDIO CRM SERVER RUNNING
===================================================
Local UI: http://127.0.0.1:${PORT}/
REST API: http://127.0.0.1:${PORT}/api/status

- Web CRM: Leads, Inbox, Accounts, Messaging, Activity
- Automatic model routing with backup providers
- Local SQLite storage and browser profiles
`));
  });
}
