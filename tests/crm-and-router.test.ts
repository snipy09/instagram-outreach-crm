/**
 * Commercial CRM, IST Daily Reset, Universal Cookie Importer & Smart AI Router Tests
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';

process.env.NODE_ENV = 'test';
process.env.IG_PACING_SCALE = '0';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'igcrm-router-test-'));

import { config } from '../src/config';
(config.paths as any).dataDir = TMP;
(config.paths as any).statsFile = path.join(TMP, 'stats.json');
(config.paths as any).logsFile = path.join(TMP, 'app.log');

import { app, parseFlexibleCookies } from '../src/dashboard/standalone';
import { getDb, closeDb, upsertAccountRow, recordDailyMetric, getCrmAnalytics, getWorkspaceSettings } from '../src/storage/db';
import { segregateCoachCategory, cleanRawNiche, parseFollowerCount, renderAppointmentScript } from '../src/utils/lead-helpers';
import { QuotaLedger } from '../src/storage/quota-ledger';
import { OutreachEngine } from '../src/engine/outreach-engine';
import { FollowUpEngine } from '../src/engine/followup-engine';
import { modelRouter } from '../src/ai/model-router';
import { getIstDayKey } from '../src/utils/time';

let passed = 0;
let failed = 0;

function assert(cond: boolean, desc: string) {
  if (cond) {
    console.log(`PASS: ${desc}`);
    passed++;
  } else {
    console.error(`FAIL: ${desc}`);
    failed++;
  }
}

async function reqJson(baseUrl: string, method: string, p: string, body?: any): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const u = new URL(p, baseUrl);
    const req = http.request(u, { method, headers: { 'Content-Type': 'application/json' } }, (res) => {
      let raw = '';
      res.on('data', chunk => (raw += chunk));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode || 200, data: raw ? JSON.parse(raw) : {} });
        } catch {
          resolve({ status: res.statusCode || 200, data: raw });
        }
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

async function run() {
  console.log('\n=================================================');
  console.log('   RUNNING CRM, IST RESET & AI ROUTER TESTS');
  console.log('=================================================\n');

  const server = app.listen(0);
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. IST daily rollover accuracy (stale Dec 14 stopped account must NOT leak into Today)
    console.log('--- 1. IST Daily Rollover Accuracy ---');
    const onboardRes = await reqJson(baseUrl, 'POST', '/api/accounts/onboard', {
      method: 'cookie',
      id: 'acc_stale_stopped',
      username: 'stale_coach_ig',
      sessionid: '32860750642%3Astale_tok_xyz',
      safetyProfile: 'safe',
    });
    assert(onboardRes.status === 201, '1-step cookie onboarding registers account');
    assert(!!onboardRes.data.account?.deviceProfile?.webglRenderer, 'Onboarding locks a unique hardware/WebGL device profile');

    // Seed stale Dec 14 quota row (simulating yesterday/old day before midnight rollover)
    const db = getDb();
    db.prepare(`
      INSERT INTO quotas (account_id, likes_today, comments_today, dms_today, likes_this_hour, comments_this_hour, dms_this_hour, last_reset_day, last_reset_hour)
      VALUES ('acc_stale_stopped', 30, 10, 1, 0, 0, 1, '2024-12-14', '2024-12-14T14')
      ON CONFLICT(account_id) DO UPDATE SET likes_today = 30, comments_today = 10, dms_today = 1, last_reset_day = '2024-12-14'
    `).run();

    const accListRes = await reqJson(baseUrl, 'GET', '/api/accounts');
    const staleAcc = accListRes.data.accounts.find((a: any) => a.id === 'acc_stale_stopped');
    assert(staleAcc?.stats?.likesToday === 0, 'Stopped account with stale 2024-12-14 quota reports 0 likesToday');
    assert(staleAcc?.stats?.commentsToday === 0, 'Stopped account with stale 2024-12-14 quota reports 0 commentsToday');

    const statusRes = await reqJson(baseUrl, 'GET', '/api/status');
    assert(statusRes.data.aggregateStats.likesToday === 0, 'GET /api/status aggregate likesToday excludes stale prior day counts');

    const batchStartEmpty = await reqJson(baseUrl, 'POST', '/api/accounts/batch/start', { accountIds: [] });
    assert(batchStartEmpty.status === 200 && Array.isArray(batchStartEmpty.data.started), 'POST /api/accounts/batch/start routes ahead of :id params cleanly');
    const batchStopEmpty = await reqJson(baseUrl, 'POST', '/api/accounts/batch/stop-organic');
    assert(batchStopEmpty.status === 200 && Array.isArray(batchStopEmpty.data.stopped), 'POST /api/accounts/batch/stop-organic routes cleanly');

    // Record live metric & confirm daily_metrics separation
    recordDailyMetric('acc_stale_stopped', 'likes', 4, '2024-12-14');
    QuotaLedger.consume('acc_stale_stopped', 'LIKE', 'safe');
    const analytics = getCrmAnalytics(14);
    assert(analytics.today.likes === 1, `Today (${getIstDayKey()}) records exactly 1 like separately from prior days`);
    assert(analytics.lifetime.likes >= 5, 'Lifetime total aggregates historical + today metrics accurately');

    // 2. Universal Flexible Cookie Parser
    console.log('\n--- 2. Universal Smart Cookie Parser ---');
    const pJson = parseFlexibleCookies({ cookies: JSON.stringify([{ name: 'sessionid', value: '123%3Aabc', sameSite: 'no_restriction' }]) });
    assert(pJson.cookies.length === 1 && pJson.sessionid === '123%3Aabc' && pJson.dsUserId === '123', 'Parses Cookie-Editor JSON array + normalizes SameSite');

    const pHeader = parseFlexibleCookies({ cookies: 'csrftoken=xyz99; ds_user_id=777888; sessionid=777888%3Atok' });
    assert(pHeader.cookies.length === 3 && pHeader.sessionid === '777888%3Atok' && pHeader.csrftoken === 'xyz99', 'Parses raw HTTP Cookie header string');

    const pNetscape = parseFlexibleCookies({ cookies: '.instagram.com\tTRUE\t/\tTRUE\t1800000000\tsessionid\t555%3Anetscape' });
    assert(pNetscape.sessionid === '555%3Anetscape' && pNetscape.dsUserId === '555', 'Parses Netscape cookies.txt tab-separated format');

    // 3. Full CRM Prospects Dossier, Timeline, Search & CSV Export
    console.log('\n--- 3. Full CRM Prospects Lifecycle & Deduplication ---');
    const imp = await reqJson(baseUrl, 'POST', '/api/prospects/import', {
      usernames: 'https://www.instagram.com/coachedbyryan/?hl=en\n@coachedbyryan\nelysiumcoaching\nhttps://www.instagram.com/p/DgdvOUJuWQy/'
    });
    assert(imp.status === 200 && imp.data.inserted === 2 && imp.data.skippedDuplicates === 1, 'Import normalizes URLs, deduplicates @coachedbyryan, and skips /p/ links');

    const listP = await reqJson(baseUrl, 'GET', '/api/prospects?search=ryan');
    assert(listP.data.count === 1 && listP.data.prospects[0].username === 'coachedbyryan', 'CRM search filters prospects accurately');
    const pid = listP.data.prospects[0].id;

    const patchP = await reqJson(baseUrl, 'PATCH', `/api/prospects/${pid}`, {
      stage: 'INTERESTED',
      priority: 'HIGH',
      deal_value: 2500,
      notes: 'Asked for case studies',
      tags: ['coaching', 'vip'],
    });
    assert(patchP.status === 200 && patchP.data.prospect.stage === 'INTERESTED' && patchP.data.prospect.deal_value === 2500, 'PATCH updates CRM stage, deal_value, notes & tags');
    assert(Array.isArray(patchP.data.events) && patchP.data.events.length >= 2, 'CRM records chronological STAGE_CHANGED + NOTE_UPDATED timeline events');

    const ovRes = await reqJson(baseUrl, 'GET', '/api/crm/overview');
    assert(ovRes.status === 200 && ovRes.data.prospectStats.pipelineValue === 2500, 'Overview aggregates pipelineValue accurately');

    const csvResp = await fetch(`${baseUrl}/api/prospects/export.csv`);
    const csvText = await csvResp.text();
    assert(csvResp.status === 200 && csvText.includes('coachedbyryan') && csvText.includes('2500'), 'CSV export streams complete CRM columns');

    // Verify coldDmsToday uses dm_sent_at (so PATCHing old DMed leads does not count as today) + refundColdDm + reels alignment
    db.prepare(`
      INSERT INTO prospects (id, username, username_norm, stage, assigned_account_id, dm_sent_at, updated_at)
      VALUES ('pros_old_dm', 'old_dm_lead', 'old_dm_lead', 'WAITING_FOR_REPLY', 'acc_stale_stopped', '2024-12-14 10:00:00', '2024-12-14 10:00:00')
    `).run();
    await reqJson(baseUrl, 'PATCH', '/api/prospects/pros_old_dm', { notes: 'Followed up offline' });
    const statsAfterOldEdit = (await reqJson(baseUrl, 'GET', '/api/prospects/stats')).data.stats;
    assert(statsAfterOldEdit.coldDmsToday === 0, 'Editing notes on historical DMed lead does not inflate coldDmsToday');

    QuotaLedger.consumeColdDm('acc_stale_stopped', 'safe', 2);
    QuotaLedger.refundColdDm('acc_stale_stopped');
    const qAfterRefund = QuotaLedger.snapshot('acc_stale_stopped');
    assert(qAfterRefund.dmsToday === 0, 'QuotaLedger.refundColdDm restores dmsToday slot cleanly on pre-send abort');

    db.prepare("INSERT INTO account_logs (account_id, level, message, created_at) VALUES ('acc_stale_stopped', 'info', 'Watched 6 Reels', datetime('now'))").run();
    const accAfterReel = (await reqJson(baseUrl, 'GET', '/api/accounts')).data.accounts.find((a: any) => a.id === 'acc_stale_stopped');
    const ovAfterReel = (await reqJson(baseUrl, 'GET', '/api/crm/overview')).data;
    assert(accAfterReel?.stats?.reelsToday === 6 && ovAfterReel.analytics.today.reelsWatched === 6, 'Overview reelsWatched matches Accounts reelsToday sum');

    // Verify dynamic late-login cap pruner
    assert(OutreachEngine.resolveLateLoginCap(6, 8, 8, 0) === 0, 'After 11:50 PM IST (<10m left): hard cap 0 DMs');
    assert(OutreachEngine.resolveLateLoginCap(6, 8, 35, 0) === 3, '11:25 PM IST (35m left): budgets 3 DMs safely');
    assert(OutreachEngine.resolveLateLoginCap(6, 8, 150, 0) === 6, '9:30 PM IST (150m left): allows full 6-DM target');
    assert(OutreachEngine.resolveLateLoginCap(6, 8, 340, 0) === 6, '6:20 PM IST (340m left): allows full day cap');

    // Verify FollowUpEngine handles ISO timestamps cleanly
    db.prepare(`
      INSERT INTO prospects (id, username, username_norm, stage, assigned_account_id, dm_sent_at, next_followup_at, followup_count)
      VALUES ('pros_fu_due', 'due_fu_lead', 'due_fu_lead', 'WAITING_FOR_REPLY', 'acc_stale_stopped', '2024-12-14T10:00:00.000Z', '2024-12-16T10:00:00.000Z', 0)
    `).run();
    const dueList = FollowUpEngine.getDueFollowUps('acc_stale_stopped', 5);
    assert(dueList.some(p => p.id === 'pros_fu_due'), 'FollowUpEngine.getDueFollowUps detects matured ISO next_followup_at');

    // 4. Smart AI Model Auto-Discovery & Fallback Failover
    console.log('\n--- 4. Smart AI Auto-Discovery & Fallback Failover ---');
    const prevProvider = config.ai.provider;
    const prevModel = config.ai.model;
    const prevKeys = [...config.ai.apiKeys];
    config.ai.provider = 'gemini';
    config.ai.model = 'gemini-3-flash-preview';
    config.ai.apiKeys = ['test_key_alpha'];
    modelRouter.resetRuntimeState();

    // Stub discovery & chat HTTP cleanly
    modelRouter.httpGetImpl = async () => ({
      data: {
        models: [
          { name: 'models/embedding-001', supportedGenerationMethods: ['embedContent'] },
          { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-3-flash-preview', displayName: 'Gemini 3 Flash Preview', supportedGenerationMethods: ['generateContent'] },
        ],
      },
    });

    const discRes = await modelRouter.discoverModels({ provider: 'gemini', force: true });
    assert(discRes.models.length === 2 && discRes.models[0].id === 'gemini-3-flash-preview', 'Auto-discovery filters out embedding models & ranks configured model #1');

    // Simulate primary model returning HTTP 429 quota limit -> automatic fallback to gemini-2.5-flash
    const triedModels: string[] = [];
    modelRouter.httpPostImpl = async (_url, payload) => {
      triedModels.push(payload.model);
      if (payload.model === 'gemini-3-flash-preview') {
        const err: any = new Error('Rate limited');
        err.response = { status: 429 };
        throw err;
      }
      return {
        data: { choices: [{ message: { content: 'Fallback response ok!' } }] },
      };
    };

    const comp = await modelRouter.complete({ system: 'Sys', user: 'Usr', maxTokens: 50 });
    assert(comp.text === 'Fallback response ok!' && comp.fallbackUsed === true && comp.model === 'gemini-2.5-flash',
      'ModelRouter automatically fails over from 429 primary to discovered gemini-2.5-flash');
    assert(triedModels[0] === 'gemini-3-flash-preview' && triedModels[1] === 'gemini-2.5-flash',
      'Candidate execution order respected primary then fallback');

    // Verify real human first-name extraction & fallback to "hey there"
    const { extractHumanFirstName } = require('../src/engine/prospect-researcher');
    assert(extractHumanFirstName('Laura Herring🔹online coach🔹PT🔹Nutrionist.', 'laurasuzannefitness') === 'Laura', 'Extracts Laura from circled header display name');
    assert(extractHumanFirstName('Tracy Norman', 'kindred_life_works_coaching') === 'Tracy', 'Extracts Tracy from display name on branded handle');
    assert(extractHumanFirstName('Karen Thom | Love & Relationships', 'the_foundation_studio') === 'Karen', 'Extracts Karen before pipe separator');
    assert(extractHumanFirstName('Dr. Tonya Cunningham | Menopause Coach', 'drtonyacunningham') === 'Tonya', 'Strips Dr. honorific to extract Tonya');
    assert(extractHumanFirstName('kindred_life_works_coaching', 'kindred_life_works_coaching') === null, 'Rejects handle leaked as display name');
    assert(extractHumanFirstName('The Foundation Studio', 'the_foundation_studio') === null, 'Rejects studio/brand name -> fallback to hey there');
    assert(extractHumanFirstName('⚡️ Amy Leefe Jones | Life Coach', 'coaching.with.amy') === 'Amy', 'Handles leading emoji before name');
    assert(extractHumanFirstName('Caroline’s Integral Coaching', 'caroline_lee_integral_coaching') === 'Caroline', 'Strips possessive apostrophe-s');
    assert(extractHumanFirstName('Christel_Quick_Transformation', 'quickc') === 'Christel', 'Handles underscore-separated display name');
    assert(extractHumanFirstName('NLP Trainer & Coach', 'mindskillsmastery') === null, 'Rejects NLP acronym title -> hey there');
    assert(extractHumanFirstName('Her Wealth Creation | Megan Stewart', 'her_wealth_creation') === 'Megan', 'Skips brand segment to extract Megan');
    assert(extractHumanFirstName('Trinity Healing Braintree Essex', 'robyntrinityhealing') === null, 'Rejects clinic/healing brand name -> hey there');

    // Verify cumulative warmup time & session tracking persistence
    const { markAccountSessionStart, setAccountWarmupSeconds, flushAccountSessionProgress } = require('../src/storage/db');
    const baseWarmupBefore = markAccountSessionStart('acc_stale_stopped', new Date().toISOString());
    assert(baseWarmupBefore === 0, 'Initial baseline warmup seconds is 0');
    setAccountWarmupSeconds('acc_stale_stopped', 1845);
    const accWithWarmup = (await reqJson(baseUrl, 'GET', '/api/accounts')).data.accounts.find((a: any) => a.id === 'acc_stale_stopped');
    assert(accWithWarmup?.stats?.totalWarmupSec === 1845 && accWithWarmup?.stats?.warmupGateRemainingSec === 3600,
      '/api/accounts exposes persistent totalWarmupSec and 1h warmup gate countdown');

    // Verify Individual Account Analytics API, Sessions Tracking, Interaction Metadata & CSV Export
    console.log('\n--- 5. Individual Account Analytics, Warmup Sessions & Interactions ---');
    const sesStartIso = new Date(Date.now() - 420 * 1000).toISOString();
    markAccountSessionStart('acc_stale_stopped', sesStartIso);
    flushAccountSessionProgress('acc_stale_stopped', sesStartIso, 420, 420, true);
    QuotaLedger.recordInteraction('acc_stale_stopped', 'Dxyz9876Ab', 'LIKE', {
      targetUsername: 'coach_maya',
      targetUrl: 'https://www.instagram.com/p/Dxyz9876Ab/',
      source: 'Reels',
      detail: 'Morning habit coaching Reel',
    });
    QuotaLedger.recordInteraction('acc_stale_stopped', 'Dxyz9876Ab', 'COMMENT', {
      targetUsername: 'coach_maya',
      source: 'Reels',
      detail: 'Love how clear you made that morning routine!',
    });

    const an14 = await reqJson(baseUrl, 'GET', '/api/accounts/acc_stale_stopped/analytics?range=14d');
    assert(an14.status === 200, 'GET /api/accounts/:id/analytics?range=14d returns HTTP 200');
    assert(Array.isArray(an14.data.series) && an14.data.series.length === 14, '14d analytics returns 14 daily IST buckets');
    assert(an14.data.summary?.today?.warmupSec >= 420, 'Analytics tracks today warmup elapsed seconds accurately');
    assert(an14.data.warmup?.totalWarmupSec >= 2265, 'Analytics preserves baseline + flushed session seconds');
    assert(Array.isArray(an14.data.sessions) && an14.data.sessions.some((s: any) => s.durationSec >= 420 && s.status === 'COMPLETED'),
      'Analytics returns completed session duration window');
    assert(Array.isArray(an14.data.interactions) && an14.data.interactions.some((i: any) =>
      i.postId === 'Dxyz9876Ab' && i.targetUsername === 'coach_maya' && i.targetUrl === 'https://www.instagram.com/p/Dxyz9876Ab/' && i.source === 'Reels'
    ), 'Analytics returns enriched interaction target metadata and URL');

    const an24 = await reqJson(baseUrl, 'GET', '/api/accounts/acc_stale_stopped/analytics?range=24h');
    assert(an24.status === 200 && Array.isArray(an24.data.series) && an24.data.series.length === 24,
      '24h analytics returns 24 hourly IST buckets');

    const an404 = await reqJson(baseUrl, 'GET', '/api/accounts/nonexistent_id/analytics');
    assert(an404.status === 404, 'GET /api/accounts/:id/analytics returns 404 for unknown account');

    const intCsvRes = await fetch(`${baseUrl}/api/accounts/acc_stale_stopped/interactions.csv`);
    const intCsvText = await intCsvRes.text();
    assert(intCsvRes.status === 200 && intCsvText.includes('coach_maya') && intCsvText.includes('Dxyz9876Ab'),
      'Account interactions CSV export includes enriched interaction targets');

    // --- 6. Lead Segregation, Script Sequence & Follow-Up Dates ---
    assert(cleanRawNiche('0 reviewsSee Full Profile →') === '', 'cleanRawNiche strips scraper review junk');
    assert(cleanRawNiche('Business Coach 8.9') === 'Business Coach', 'cleanRawNiche strips trailing numeric ratings');
    assert(parseFollowerCount('23.9K') === 23900, 'parseFollowerCount parses 23.9K accurately');
    assert(parseFollowerCount('1.2M') === 1200000, 'parseFollowerCount parses 1.2M accurately');
    assert(segregateCoachCategory('Fitness Coach', 'Helping dads lose 20lbs', 'Ryan') === 'Fitness & Nutrition',
      'segregateCoachCategory classifies fitness coach cleanly');
    assert(segregateCoachCategory('', 'ADHD & Executive Function Therapist', 'Dr. Sarah') === 'Therapy & ADHD',
      'segregateCoachCategory classifies ADHD/therapy coach cleanly');

    const ws = getWorkspaceSettings();
    const s1Named = renderAppointmentScript(1, {
      username: 'laurasuzannefitness',
      full_name: 'Laura Herring ◆ online coach ◆ PT',
      category: 'Fitness & Nutrition',
      niche: 'Online Fitness Coach',
    }, ws);
    assert(s1Named.firstName === 'Laura' && s1Named.text.includes('hey Laura,') && s1Named.text.includes('\n\n') && !s1Named.text.includes('laurasuzannefitness'),
      'Message 1 script uses real first name Laura, preserves 3-paragraph spacing, and never leaks handle');

    const s1Brand = renderAppointmentScript(1, {
      username: 'kindred_life_works_coaching',
      full_name: 'Kindred Life Works Coaching',
      category: 'Life & Mindset',
    }, ws);
    assert(s1Brand.firstName === 'there' && s1Brand.text.includes('hey there,'),
      'Message 1 script falls back cleanly to hey there on brand-only account');

    const s2 = renderAppointmentScript(2, { username: 'coachedbyryan', full_name: 'Ryan Carter' }, ws);
    assert(s2.text.includes("awesome, glad you're open to it!") && !s2.text.includes('{{slot1}}'),
      'Message 2 reply script replaces slots and matches Appointment Setter template');

    const s3 = renderAppointmentScript(3, { username: 'coachedbyryan', full_name: 'Ryan Carter' }, ws);
    assert(s3.text.includes('hey Ryan, just bumping this in case it got buried.'),
      'Message 3 follow-up script includes first name and exact bump copy');

    // Import & query paginated + segregated prospects via HTTP API
    const impSeg = await reqJson(baseUrl, 'POST', '/api/prospects/import', {
      source: 'manual',
      leads: [
        { username: 'seg_fit_coach', full_name: 'Maya Patel', niche: 'Strength Coach 9.1', followers: '18.5K', bio: 'Fat loss & strength for women' },
        { username: 'seg_exec_coach', full_name: 'Daniel Brooks', niche: 'Executive Coach', followers: '850', bio: 'Leadership & CEO executive coaching' },
      ],
    });
    assert(impSeg.status === 200, 'Import segregated test leads returns 200');

    const catRes = await reqJson(baseUrl, 'GET', '/api/prospects?source=manual&category=' + encodeURIComponent('Fitness & Nutrition') + '&followerTier=10k&limit=10&offset=0');
    assert(catRes.status === 200 && Array.isArray(catRes.data.prospects) && catRes.data.prospects.some((p: any) => p.username === 'seg_fit_coach')
      && !catRes.data.prospects.some((p: any) => p.username === 'seg_exec_coach'),
      'GET /api/prospects segregates accurately by source, category, and followerTier');
    assert(typeof catRes.data.totalFiltered === 'number' && Array.isArray(catRes.data.facets?.byCategory),
      'GET /api/prospects returns totalFiltered pagination count and category facets');

    const fitLead = catRes.data.prospects.find((p: any) => p.username === 'seg_fit_coach');
    const detailRes = await reqJson(baseUrl, 'GET', `/api/prospects/${encodeURIComponent(fitLead.id)}`);
    assert(detailRes.status === 200 && detailRes.data.scriptPreviews?.firstName === 'Maya'
      && detailRes.data.scriptPreviews?.msg1?.includes('hey Maya,')
      && detailRes.data.scriptPreviews?.msg2?.includes("awesome, glad you're open to it!")
      && detailRes.data.scriptPreviews?.msg3?.includes('hey Maya, just bumping this'),
      'GET /api/prospects/:id returns rendered Msg 1, Msg 2, and Msg 3 scriptPreviews');

    const patchWait = await reqJson(baseUrl, 'PATCH', `/api/prospects/${encodeURIComponent(fitLead.id)}`, {
      stage: 'WAITING_FOR_REPLY',
    });
    assert(patchWait.status === 200 && !!patchWait.data.prospect?.dm_sent_at && !!patchWait.data.prospect?.next_followup_at,
      'PATCH moving lead to WAITING_FOR_REPLY auto-records dm_sent_at and next_followup_at');

    // Verify AUTH_REQUIRED status & checkpoint error logs are preserved across GET /api/accounts
    db.prepare(`INSERT INTO account_logs (account_id, level, message) VALUES ('acc_stale_stopped', 'error', 'Checkpoint/verification page detected (https://www.instagram.com/accounts/login/). Stopping worker to protect account.')`).run();
    const accAfterErr = await reqJson(baseUrl, 'GET', '/api/accounts');
    const staleAfterErr = accAfterErr.data.accounts?.find((a: any) => a.id === 'acc_stale_stopped');
    assert(staleAfterErr?.status === 'AUTH_REQUIRED' && staleAfterErr?.inactiveCode === 'AUTH_REQUIRED' && !!staleAfterErr?.inactiveReason,
      'GET /api/accounts preserves AUTH_REQUIRED status and surfaces inactiveReason on checkpoint/login error');

    const reauthRes = await reqJson(baseUrl, 'POST', '/api/accounts/acc_stale_stopped/login/cookie', {
      sessionid: '12345%3Afreshcookie%3A10%3AAYtest',
    });
    const accAfterCookie = await reqJson(baseUrl, 'GET', '/api/accounts');
    const staleAfterCookie = accAfterCookie.data.accounts?.find((a: any) => a.id === 'acc_stale_stopped');
    assert(reauthRes.status === 200 && staleAfterCookie?.status === 'IDLE' && staleAfterCookie?.inactiveCode !== 'AUTH_REQUIRED',
      'POST /api/accounts/:id/login/cookie immediately clears AUTH_REQUIRED in GET /api/accounts');

    // Restore config
    config.ai.provider = prevProvider;
    config.ai.model = prevModel;
    config.ai.apiKeys = prevKeys;
  } finally {
    server.close();
    closeDb();
  }

  console.log(`\n=================================================`);
  console.log(`   CRM & ROUTER TESTS: ${passed} PASSED, ${failed} FAILED`);
  console.log(`=================================================\n`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error('Fatal CRM test error:', err);
  process.exit(1);
});
