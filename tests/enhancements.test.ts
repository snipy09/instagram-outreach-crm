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

import { getDb, closeDb, upsertAccountRow, upsertLead, getLeads, updateLeadStatus } from '../src/storage/db';
import { QuotaLedger } from '../src/storage/quota-ledger';
import { BrowserEngine } from '../src/engine/browser';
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
  assert(phase1.dailyLikes === warmupPhases.phase1.dailyLikes, 'Day 1 warmup restricts daily likes to 5');
  assert(phase1.dailyComments === 0, 'Day 1 warmup allows 0 comments');
  assert(phase1.dailyDMs === 0, 'Day 1 warmup allows 0 DMs');

  const phase2 = getWarmupLimits(5, 'active');
  assert(phase2.dailyLikes === warmupPhases.phase2.dailyLikes, 'Day 5 warmup restricts daily likes to 15');
  assert(phase2.dailyComments === 5, 'Day 5 warmup allows 5 comments');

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
  assert(effectiveLimits.dailyLikes === 5, 'QuotaLedger resolves Day 1 warmup limit (5) instead of active limit (150)');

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
