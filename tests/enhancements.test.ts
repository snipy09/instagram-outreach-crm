/**
 * Test suite for system enhancements:
 * - Proxy & Device Profile configuration
 * - Warmup schedule limit calculations
 * - Leads mini-CRM table (upsert, query, status update)
 * - Structured intent classification in AIBrain
 * - ActionQueue per-account job polling
 * - Multi-channel Notifier stability
 */
import fs from 'fs';
import path from 'path';
import os from 'os';

// Setup isolated temp environment
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'igenhance-test-'));

import { config, profiles, getWarmupLimits, warmupPhases } from '../src/config';
(config.paths as any).dataDir = TMP;
(config.paths as any).statsFile = path.join(TMP, 'stats.json');
(config.paths as any).logsFile = path.join(TMP, 'app.log');

import {
  getDb,
  closeDb,
  upsertAccountRow,
  upsertLead,
  getLeads,
  updateLeadStatus,
  importProspects,
  updateProspect,
  claimNextTouch2Prospect,
  getPipelineConfig,
  savePipelineConfig,
} from '../src/storage/db';
import { QuotaLedger } from '../src/storage/quota-ledger';
import { BrowserEngine } from '../src/engine/browser';
import { Humanizer } from '../src/engine/humanizer';
import {
  ensureTodayDailyCycle,
  isNowInDailyCycleWindow,
  planDailyCycleTick,
} from '../src/engine/daily-cycle';
import { DailyStrategyPlanner } from '../src/engine/daily-strategy';
import { OutreachEngine } from '../src/engine/outreach-engine';
import { isWarmupOnlyAccount } from '../src/accounts/registry';
import { getWorkspaceSettings } from '../src/storage/db';
import { AIBrain } from '../src/ai/brain';
import { ActionQueue } from '../src/queue/scheduler';
import { Notifier } from '../src/utils/notifier';
import { AccountRegistry, Account } from '../src/accounts/registry';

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

async function run() {
  console.log('\n==========================================');
  console.log('   RUNNING SYSTEM ENHANCEMENT TESTS');
  console.log('==========================================\n');

  // --- 1. Proxy & Device Profile in BrowserEngine ---
  console.log('--- 1. Proxy & Device Profile Configuration ---');
  const engine = new BrowserEngine(
    'test_proxy_acct',
    { server: 'http://127.0.0.1:8888', username: 'user1', password: 'pw1' },
    { userAgent: 'CustomUA/1.0', viewport: { width: 1440, height: 900 }, locale: 'en-US', timezoneId: 'America/New_York' }
  );
  assert(engine !== null, 'BrowserEngine accepts proxy and device profile');

  // --- 2. Leads Mini-CRM Table ---
  console.log('\n--- 2. Leads Mini-CRM Table ---');
  upsertAccountRow({
    id: 'agency_lead_test',
    username: 'agency_lead_test',
    safetyProfile: 'safe',
    authenticated: true,
  });

  const leadId = upsertLead({
    accountId: 'agency_lead_test',
    instagramUser: 'prospect_ceo',
    intent: 'HOT_LEAD',
    initialMessage: 'We have $10k/mo budget for paid ads, can we talk?',
    extractedBudget: '$10k/mo',
    status: 'NEW'
  });
  assert(typeof leadId === 'string' && leadId.length > 0, 'upsertLead returns a valid ID');

  const leads = getLeads({ accountId: 'agency_lead_test' });
  assert(leads.length === 1, 'getLeads returns the stored lead');
  assert(leads[0].instagram_user === 'prospect_ceo', 'stored lead contains correct username');
  assert(leads[0].intent === 'HOT_LEAD', 'stored lead contains correct intent');
  assert(leads[0].extracted_budget === '$10k/mo', 'stored lead extracted budget accurately');

  const updated = updateLeadStatus(leadId, 'CONTACTED');
  assert(updated === true, 'updateLeadStatus updates row successfully');
  const contactedLeads = getLeads({ status: 'CONTACTED' });
  assert(contactedLeads.some(l => l.id === leadId), 'lead reflects updated status');

  // --- 3. Progressive Account Warmup Engine ---
  console.log('\n--- 3. Progressive Account Warmup Limits ---');
  const phase1 = getWarmupLimits(1, 'active');
  assert(phase1.dailyLikes === warmupPhases.phase1.dailyLikes, 'Day 1 warmup uses phase1 daily likes ceiling');
  assert(phase1.dailyComments === warmupPhases.phase1.dailyComments, 'Day 1 warmup uses phase1 daily comments');
  assert(phase1.dailyDMs === 0, 'Day 1 warmup allows 0 DMs');

  const phase2 = getWarmupLimits(5, 'active');
  assert(phase2.dailyLikes === warmupPhases.phase2.dailyLikes, 'Day 5 warmup uses phase2 daily likes ceiling');
  assert(phase2.dailyComments === warmupPhases.phase2.dailyComments, 'Day 5 warmup uses phase2 daily comments');

  const phase4 = getWarmupLimits(20, 'active');
  assert(phase4.dailyLikes === profiles.active.dailyLikes, 'Day 20 graduates to full profile limits (150 likes)');

  // Verify QuotaLedger respects warmup when enabled on an account
  upsertAccountRow({
    id: 'warmup_account_test',
    username: 'warmup_account_test',
    safetyProfile: 'active',
    authenticated: true,
    warmupEnabled: true,
    warmupStartedAt: new Date().toISOString() // Day 1
  });

  const effectiveLimits = QuotaLedger.resolveEffectiveLimits('warmup_account_test', 'active');
  assert(effectiveLimits.dailyLikes >= 25 && effectiveLimits.dailyLikes <= 42, 'QuotaLedger resolves randomized Phase 1 warmup likes (25-42) instead of active limit (150)');
  assert(effectiveLimits.dailyComments >= 2 && effectiveLimits.dailyComments <= 6, 'QuotaLedger resolves randomized Phase 1 comments (2-6)');

  // Verify manual per-account customLimits override and clear-back-to-auto
  const regInst = AccountRegistry.getInstance();
  regInst.add({
    id: 'warmup_account_test',
    username: 'warmup_account_test',
    label: 'Warmup Test',
    enabled: true,
    authenticated: true,
    status: 'IDLE',
    safetyProfile: 'active',
    timezone: 'UTC',
    modules: ['hashtagLike', 'hashtagComment'],
    targeting: { hashtags: [], accountContext: '' },
    warmupEnabled: true,
    customLimits: { dailyLikes: 77, dailyComments: 9, dailyDMs: 6 },
  });
  const customEff = QuotaLedger.resolveEffectiveLimits('warmup_account_test', 'active');
  assert(customEff.dailyLikes === 77 && customEff.dailyComments === 9 && customEff.dailyDMs === 6,
    'Custom manual limits override auto randomized limits cleanly');
  regInst.update('warmup_account_test', { customLimits: undefined });
  const revertedEff = QuotaLedger.resolveEffectiveLimits('warmup_account_test', 'active');
  assert(revertedEff.dailyLikes === effectiveLimits.dailyLikes, 'Clearing customLimits reverts cleanly to auto randomized limits');

  // --- 4. ActionQueue Per-Account Polling ---
  console.log('\n--- 4. ActionQueue Per-Account Dispatch ---');
  upsertAccountRow({
    id: 'worker_alpha',
    username: 'worker_alpha',
    safetyProfile: 'balanced',
    authenticated: true,
  });

  const targetJobId = ActionQueue.enqueue('POST_ENGAGE', { postId: 'CxSample123' });
  ActionQueue.updateStatus(targetJobId, 'QUEUED', 'worker_alpha');

  const unassignedJobId = ActionQueue.enqueue('HASHTAG_ENGAGE', { hashtag: 'startups' });

  const fetchedJob = ActionQueue.getNextJobForAccount('worker_alpha');
  assert(fetchedJob !== null, 'ActionQueue finds job for worker_alpha');
  assert(fetchedJob?.id === targetJobId, 'ActionQueue prioritizes explicitly assigned job');

  ActionQueue.updateStatus(targetJobId, 'COMPLETED', 'worker_alpha');
  const nextJob = ActionQueue.getNextJobForAccount('worker_alpha');
  assert(nextJob !== null && nextJob.id === unassignedJobId, 'ActionQueue returns unassigned job when assigned queue is empty');

  // --- 5. Notifier Robustness ---
  console.log('\n--- 5. Notifier Multi-Channel Alert ---');
  // With no webhook env vars set, Notifier must gracefully return false without throwing
  const alertSent = await Notifier.notifyHotLead({
    accountId: 'test_acct',
    senderName: 'lead_prospect',
    lastMessage: 'Interested in booking',
    intent: 'HOT_LEAD'
  });
  assert(alertSent === false, 'Notifier safely completes as no-op when webhooks are unconfigured');

  // --- 6. AccountRegistry Proxy & Device Profile Discovery ---
  console.log('\n--- 6. AccountRegistry Proxy & Warmup Persistence ---');
  const registry = AccountRegistry.getInstance();
  const testAccDir = path.join(TMP, 'accounts', 'acc_full_features');
  fs.mkdirSync(path.join(testAccDir, 'profile'), { recursive: true });
  fs.writeFileSync(path.join(testAccDir, 'state.json'), JSON.stringify({
    id: 'acc_full_features',
    username: 'full_featured_user',
    safetyProfile: 'balanced',
    proxy: { server: 'http://proxy.example.com:8080' },
    warmupEnabled: true,
    modules: ['hashtagLike', 'dmReply'],
    targeting: { hashtags: ['tech'], accountContext: 'SaaS testing' }
  }));

  const discovered = registry.discover();
  const found = discovered.find(a => a.id === 'acc_full_features');
  assert(found !== undefined, 'Discovered account with full features');
  assert(found?.proxy?.server === 'http://proxy.example.com:8080', 'Registry correctly discovered proxy');
  assert(found?.warmupEnabled === true, 'Registry correctly discovered warmupEnabled flag');

  // 7. Single-Bubble DM Typing (no raw Enter on newlines)
  console.log('\n--- 7. Single-Bubble DM Typing ---');
  const events: string[] = [];
  const fakePage = {
    keyboard: {
      type: async (ch: string) => { events.push(`type:${ch}`); },
      down: async (key: string) => { events.push(`down:${key}`); },
      press: async (key: string) => { events.push(`press:${key}`); },
      up: async (key: string) => { events.push(`up:${key}`); },
    },
  } as any;
  await Humanizer.typeSingleMessage(fakePage, 'hey\n\nhow are you', { allowShiftEnter: true });
  assert(!events.includes('type:\n'), 'typeSingleMessage never passes raw newline to keyboard.type');
  assert(events.includes('down:Shift') && events.includes('press:Enter') && events.includes('up:Shift'), 'typeSingleMessage uses Shift+Enter for newlines in DM composer');

  events.length = 0;
  await Humanizer.typeSingleMessage(fakePage, 'hey\n\nhow are you', { allowShiftEnter: false });
  assert(!events.includes('press:Enter') && !events.includes('type:\n'), 'Single-line reply mode collapses newlines to spaces without pressing Enter');
  assert(events.join('').includes('type:ytype: type:h'), 'Single-line reply mode inserts space between paragraphs');

  // 8. Randomized 6h Daily Cycle & Crash-Resume
  console.log('\n--- 8. Randomized Daily Cycle & Crash-Resume ---');
  const ws = { ...getWorkspaceSettings(), dailyCycleEnabled: true, dailyCycleJitterMinutes: 20, maxConcurrentPerIp: 2 };
  const fixedNow = Date.UTC(2026, 11, 17, 14, 0, 0); // 19:30 IST
  const cycle1 = ensureTodayDailyCycle(ws, fixedNow);
  const cycle2 = ensureTodayDailyCycle(ws, fixedNow + 60_000); // Simulate reboot 1 min later
  assert(cycle1.windowStartMs === cycle2.windowStartMs && cycle1.windowEndMs === cycle2.windowEndMs, 'Daily cycle persists exact randomized window across restarts');

  assert(isNowInDailyCycleWindow(ws, cycle1.windowStartMs + 60_000).inWindow === true, 'DMs allowed inside today randomized cycle window');
  assert(isNowInDailyCycleWindow(ws, cycle1.windowStartMs - 60_000).inWindow === false, 'DMs blocked before today cycle window opens');
  assert(isNowInDailyCycleWindow(ws, cycle1.windowEndMs + 60_000).inWindow === false, 'DMs blocked after today cycle window closes');

  const tick1 = planDailyCycleTick({
    cycle: { ...cycle1, lastStartAtMs: 0, nextStartStaggerMs: 30_000 },
    ws,
    nowMs: cycle1.windowStartMs + 120_000,
    accounts: [
      { id: 'a1', enabled: true, authenticated: true, hasProxy: false, status: 'IDLE', todayElapsedSec: 1800, hasColdDmBudget: true, isRunning: false },
      { id: 'a2', enabled: true, authenticated: true, hasProxy: false, status: 'IDLE', todayElapsedSec: 0, hasColdDmBudget: false, isRunning: false },
    ],
  });
  assert(tick1.startIds.length === 1 && tick1.startIds[0] === 'a1', 'DailyCycle prioritizes Cold DM budget account on resume and starts 1 per tick');
  assert(Boolean(tick1.updatedCycle.accounts['a1']?.sessionEndsAt), 'DailyCycle assigns randomized session end time');

  // Verify 4 Cold DMs can be consumed without a 1/hr hourly cap blocking
  for (let i = 0; i < 4; i++) {
    assert(QuotaLedger.consumeColdDm('warmup_account_test', 'safe', 4) === true, `Cold DM #${i + 1}/4 allowed without hourly 1/hr cap`);
  }
  assert(QuotaLedger.hasColdDmBudget('warmup_account_test', 'safe', 4) === false, 'Cold DM #5 blocked after reaching 4 DM cap');

  // Verify OutreachEngine.resolveColdDmCap honors customLimits.dailyDMs override
  regInst.update('warmup_account_test', { customLimits: { dailyDMs: 6 } });
  assert(OutreachEngine.resolveColdDmCap('warmup_account_test', 'safe', 4) === 6, 'OutreachEngine.resolveColdDmCap honors manual customLimits.dailyDMs');
  regInst.update('warmup_account_test', { customLimits: undefined });

  // 9. Account Protection (Warmup-Only), Adaptive Closer, Unfollow Cap & Typo Simulation
  console.log('\n--- 9. Strategy, Closer, Unfollow & Humanizer Typo Tests ---');
  assert(isWarmupOnlyAccount({ id: 'warmup_only_test', username: 'sample_warmup', warmupOnly: true }) === true, 'warmupOnly flag locks account strictly to Warmup-Only');
  regInst.add({ id: 'warmup_only_test', username: 'sample_warmup', status: 'IDLE', authenticated: true, safetyProfile: 'safe', modules: ['like', 'comment'], warmupOnly: true });
  assert(OutreachEngine.resolveColdDmCap('warmup_only_test', 'safe', 10) === 0, 'warmupOnly Cold DM cap is strictly 0');
  const fleetUnfollowCap = QuotaLedger.resolveFleetUnfollowDailyLimit(10);
  assert(fleetUnfollowCap >= 4 && fleetUnfollowCap <= 10, `Fleet daily unfollow cap randomized strictly <= 10 (got ${fleetUnfollowCap})`);

  const deckWarmupOnly = DailyStrategyPlanner.buildSessionDeck({
    warmupOnly: true, inOutreachWindow: true, hasColdDmModule: true, hasDmReplyModule: true,
    hasFollowUpDue: true, hasUnfollowEligible: true, hasWaitingReplies: true, hasColdDmBudget: true, hasEngageBudget: true,
  });
  assert(!deckWarmupOnly.some(c => ['DM_SWEEP', 'COLD_OUTREACH', 'FOLLOW_UP', 'SLOW_UNFOLLOW'].includes(c)), 'Warmup-only session deck emits zero DM/follow/unfollow cards');

  const testBrain = new AIBrain({ accountId: 'warmup_account_test', accountContext: 'Coaching content strategy for testimonial' });
  const rWebsite = await testBrain.generateAdaptiveSalesReply('Can you show me your website and case studies?', 'alex_coach');
  assert(rWebsite.action === 'NEEDS_HUMAN', 'Out-of-KB website question pauses for human intervention');
  const rPrice = await testBrain.generateAdaptiveSalesReply("what's the catch why is it free", 'alex_coach');
  assert(rPrice.action === 'SEND_REPLY' && Boolean(rPrice.reply?.includes('testimonial')), 'Price/catch objection returns closer script bridging to call');
  const rYes = await testBrain.generateAdaptiveSalesReply('sure tell me more', 'alex_coach');
  assert(rYes.action === 'SEND_REPLY' && Boolean(rYes.reply?.toLowerCase().includes('awesome, glad')), 'Positive reply sends exact Message 2');
  const rStop = await testBrain.generateAdaptiveSalesReply('not interested stop messaging me', 'alex_coach');
  assert(rStop.action === 'STOP_CONTACT', 'Hostile/decline reply triggers STOP_CONTACT');

  // Verify typo + backspace reconstruction reproduces the exact string
  let typedBuffer = '';
  const typoPage = {
    keyboard: {
      type: async (ch: string) => { typedBuffer += ch; },
      down: async () => {},
      press: async (k: string) => { if (k === 'Backspace') typedBuffer = typedBuffer.slice(0, -1); },
      up: async () => {},
    },
  } as any;
  await Humanizer.typeSingleMessage(typoPage, 'hey alex quick question', { allowShiftEnter: true, typoRate: 1.0 });
  assert(typedBuffer === 'hey alex quick question', 'Humanizer typo+backspace simulator reproduces exact intended string');

  // 10. 2-Touch Warm-Before-DM Scheduling, Account Lock & Patchright Check
  console.log('\n--- 10. 2-Touch Warm-Before-DM & Patchright Verification ---');
  const pipeDefaults = getPipelineConfig();
  assert(pipeDefaults.twoTouchEnabled === true && pipeDefaults.twoTouchWaitHours === 20, '2-Touch Warm-Before-DM defaults to enabled + 20h wait');
  const savedPipe = savePipelineConfig({ twoTouchWaitHours: 500 });
  assert(savedPipe.twoTouchWaitHours === 168, 'savePipelineConfig clamps twoTouchWaitHours safely to <= 168h');
  savePipelineConfig({ twoTouchWaitHours: 20, twoTouchEnabled: true });

  const eligibleAt = OutreachEngine.computeTouch2EligibleAt(20);
  const deltaHrs = (Date.parse(eligibleAt) - Date.now()) / 3600000;
  assert(deltaHrs >= 17.9 && deltaHrs <= 26.1, `computeTouch2EligibleAt(20) falls in 18-26h window (${deltaHrs.toFixed(2)}h)`);

  importProspects([
    { username: 'touch_future_coach', mode: '2B', source: 'manual' },
    { username: 'touch_ready_coach', mode: '2B', source: 'manual' },
  ]);
  const futureIso = new Date(Date.now() + 12 * 3600 * 1000).toISOString();
  const pastIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  updateProspect('touch_future_coach', {
    stage: 'WARMED_TOUCH_1',
    assigned_account_id: 'warmup_account_test',
    touched_at: new Date().toISOString(),
    touch2_eligible_at: futureIso,
  });
  updateProspect('touch_ready_coach', {
    stage: 'WARMED_TOUCH_1',
    assigned_account_id: 'warmup_account_test',
    touched_at: pastIso,
    touch2_eligible_at: pastIso,
  });

  assert(OutreachEngine.hasMaturedTouch2Prospect('warmup_account_test') === true, 'hasMaturedTouch2Prospect detects unlocked Touch 2 lead');
  assert(claimNextTouch2Prospect('different_account_id') === null, 'Different account cannot steal WARMED_TOUCH_1 lead');
  const claimedT2 = claimNextTouch2Prospect('warmup_account_test');
  assert(claimedT2?.username === 'touch_ready_coach', 'claimNextTouch2Prospect claims only matured WARMED_TOUCH_1 lead');
  assert(claimNextTouch2Prospect('warmup_account_test') === null, 'Unmatured WARMED_TOUCH_1 lead waits until touch2_eligible_at');

  const deckWarmupTwoTouch = DailyStrategyPlanner.buildSessionDeck({
    warmupOnly: true, inOutreachWindow: true, hasColdDmModule: true, hasDmReplyModule: true,
    hasFollowUpDue: true, hasUnfollowEligible: true, hasWaitingReplies: true, hasColdDmBudget: true,
    hasEngageBudget: true, hasTouch1Budget: true, hasTouch2Ready: true,
  });
  assert(!deckWarmupTwoTouch.includes('WARM_TOUCH_1'), 'Warmup-only deck still emits zero WARM_TOUCH_1 cards');

  const browserSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'engine', 'browser.ts'), 'utf8');
  assert(
    browserSrc.includes("from 'patchright'") && !browserSrc.includes('playwright-extra') && !browserSrc.includes('stealthPlugin'),
    'BrowserEngine uses standalone patchright without conflicting stealthPlugin'
  );

  console.log('\n==========================================');
  console.log(`   ENHANCEMENTS SUITE: ${passed} PASSED, ${failed} FAILED`);
  console.log('==========================================\n');

  closeDb();
  if (failed > 0) process.exit(1);
}

run().catch((e) => {
  console.error('Fatal error in enhancement tests:', e);
  process.exit(1);
});
