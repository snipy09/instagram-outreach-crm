/**
 * Advanced Features Test Suite (Tier 2 Improvements):
 * - RFC 6238 TOTP engine (TotpGenerator)
 * - Biometric Bézier physics & micro-tremor curve generator (Humanizer)
 * - Database health, log retention pruning & SQLite WAL checkpointing
 * - Competitor prospect siphoning & automated queue dispatch
 * - Story viewer engine & daily deduplication guard
 * - Multi-process cluster manager isolation & state tracking
 */
import fs from 'fs';
import path from 'path';
import os from 'os';

// Setup isolated temp environment
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'igadvanced-test-'));

import { config } from '../src/config';
(config.paths as any).dataDir = TMP;
(config.paths as any).statsFile = path.join(TMP, 'stats.json');
(config.paths as any).logsFile = path.join(TMP, 'app.log');

import { getDb, closeDb, upsertAccountRow, pruneOldData, checkpointWal } from '../src/storage/db';
import { QuotaLedger } from '../src/storage/quota-ledger';
import { TotpGenerator } from '../src/utils/totp';
import { Humanizer, Point } from '../src/engine/humanizer';
import { StoryEngine } from '../src/engine/story-engine';
import { CompetitorSiphon } from '../src/engine/competitor-siphon';
import { ClusterManager } from '../src/workers/cluster-manager';
import { ActionQueue } from '../src/queue/scheduler';
import { Logger } from '../src/utils/logger';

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
  console.log('   RUNNING TIER 2 ADVANCED FEATURE TESTS');
  console.log('==========================================\n');

  // -------------------------------------------------------------------------
  // 1. RFC 6238 TOTP Engine
  // -------------------------------------------------------------------------
  console.log('--- 1. Autonomous 2FA TOTP Engine ---');

  // Base32 decode test: "JBSWY3DPEE======" is Base32 for "Hello!" in ASCII
  const decoded = TotpGenerator.base32Decode('JBSWY3DPEE======');
  assert(decoded.toString('utf8') === 'Hello!', 'TotpGenerator correctly decodes RFC base32 secret');

  // RFC 6238 standard vector verification:
  // Secret "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" (ASCII: 12345678901234567890)
  // At Unix timestamp 59 seconds (counter 1), 6-digit TOTP is 287082
  const rfcSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const rfcCode = TotpGenerator.generate(rfcSecret, 59 * 1000, 30);
  assert(rfcCode === '287082', `TOTP matches RFC 6238 standard test vector (expected 287082, got ${rfcCode})`);

  // Verify TOTP generation produces a 6-digit string
  const currentCode = TotpGenerator.generate(rfcSecret);
  assert(/^\d{6}$/.test(currentCode), 'TotpGenerator generates valid 6-digit numeric string');

  // Verify code verification window
  const isValid = TotpGenerator.verify(currentCode, rfcSecret);
  assert(isValid === true, 'TotpGenerator.verify validates current time window code');
  const isBogusValid = TotpGenerator.verify('000000', rfcSecret);
  assert(isBogusValid === false, 'TotpGenerator.verify rejects invalid code');

  // -------------------------------------------------------------------------
  // 2. Biometric Bézier Curve Physics
  // -------------------------------------------------------------------------
  console.log('\n--- 2. Biometric Bézier Curve & Fitts Law Trajectory ---');

  const start: Point = { x: 100, y: 150 };
  const end: Point = { x: 600, y: 450 };
  const steps = 25;
  const curve = Humanizer.generateBezierCurve(start, end, steps);

  assert(curve.length === steps, `generateBezierCurve returns requested number of steps (${steps})`);
  assert(curve[curve.length - 1].x === end.x && curve[curve.length - 1].y === end.y, 'Bézier trajectory lands precisely at destination endpoint');

  // Ensure non-linear arc (not a simple straight linear interpolation)
  let nonLinearDeviation = false;
  for (let i = 1; i < steps - 1; i++) {
    const linearX = start.x + ((end.x - start.x) * i) / steps;
    const linearY = start.y + ((end.y - start.y) * i) / steps;
    const diff = Math.hypot(curve[i].x - linearX, curve[i].y - linearY);
    if (diff > 5) {
      nonLinearDeviation = true;
      break;
    }
  }
  assert(nonLinearDeviation, 'Bézier trajectory displays natural curve deviation from straight line');

  // Short distance boundary condition (< 5px)
  const shortCurve = Humanizer.generateBezierCurve({ x: 10, y: 10 }, { x: 12, y: 11 });
  assert(shortCurve.length === 1 && shortCurve[0].x === 12 && shortCurve[0].y === 11, 'Short distance returns destination immediately');

  // -------------------------------------------------------------------------
  // 3. Database Retention Pruning & WAL Checkpoint
  // -------------------------------------------------------------------------
  console.log('\n--- 3. Database Retention Pruning & WAL Checkpointing ---');

  const testAccount = 'maint_test_acct';
  upsertAccountRow({
    id: testAccount,
    username: 'maint_tester',
    safetyProfile: 'balanced',
    authenticated: true,
  });

  const db = getDb();

  // Seed historical logs: 1 old (20 days ago), 1 recent (1 day ago)
  db.prepare(`
    INSERT INTO account_logs (account_id, level, message, created_at)
    VALUES (?, 'INFO', 'Old log', datetime('now', '-20 days')),
           (?, 'INFO', 'Recent log', datetime('now', '-1 days'))
  `).run(testAccount, testAccount);

  // Seed historical interactions: 1 old (80 days ago), 1 recent (2 days ago)
  db.prepare(`
    INSERT INTO interactions (account_id, post_id, action_type, interacted_at)
    VALUES (?, 'old_target', 'LIKE', datetime('now', '-80 days')),
           (?, 'recent_target', 'LIKE', datetime('now', '-2 days'))
  `).run(testAccount, testAccount);

  // Prune with 14-day log retention and 60-day interaction retention
  const pruneResult = pruneOldData(14, 60);
  assert(pruneResult.logsDeleted >= 1, `pruneOldData deleted ${pruneResult.logsDeleted} old log entries`);
  assert(pruneResult.interactionsDeleted >= 1, `pruneOldData deleted ${pruneResult.interactionsDeleted} old interactions`);

  // Verify recent items were preserved
  const remainingLogs = db.prepare('SELECT COUNT(*) as c FROM account_logs WHERE account_id = ?').get(testAccount) as any;
  const remainingInteractions = db.prepare('SELECT COUNT(*) as c FROM interactions WHERE account_id = ?').get(testAccount) as any;
  assert(remainingLogs.c === 1, 'Recent log (1 day old) preserved after pruning');
  assert(remainingInteractions.c === 1, 'Recent interaction (2 days old) preserved after pruning');

  // Test WAL checkpoint execution
  let checkpointError = false;
  try {
    checkpointWal();
  } catch {
    checkpointError = true;
  }
  assert(!checkpointError, 'checkpointWal executes successfully without throwing');

  // -------------------------------------------------------------------------
  // 4. Story Viewer Engine
  // -------------------------------------------------------------------------
  console.log('\n--- 4. Story Viewer Engine & Deduplication ---');

  const testLogger = new Logger(testAccount);
  const storyEngine = new StoryEngine(testAccount, testLogger);

  // Seed an interaction indicating story was already viewed today
  const today = new Date().toISOString().slice(0, 10);
  const dedupeKey = `story_prospect1_${today}`;
  QuotaLedger.recordInteraction(testAccount, dedupeKey, 'STORY_VIEW');

  // Mock page object
  const mockPageAlreadyViewed: any = {
    goto: async () => {},
    url: () => 'https://www.instagram.com/stories/prospect1/',
    locator: () => ({ count: async () => 0 }),
  };

  const dedupeResult = await storyEngine.viewUserStory(mockPageAlreadyViewed, 'prospect1');
  assert(dedupeResult.viewed === false, 'StoryEngine skips already viewed user for the day');
  assert(dedupeResult.reason === 'ALREADY_VIEWED_TODAY', 'StoryEngine returns ALREADY_VIEWED_TODAY reason');

  // Mock page with no active stories (redirected to profile)
  const mockPageNoStories: any = {
    goto: async () => {},
    url: () => 'https://www.instagram.com/prospect2/',
    locator: () => ({ count: async () => 0 }),
  };
  const noStoryResult = await storyEngine.viewUserStory(mockPageNoStories, 'prospect2');
  assert(noStoryResult.viewed === false && noStoryResult.reason === 'NO_ACTIVE_STORIES', 'StoryEngine detects when user has no active stories');

  // Mock page with active story that completes successfully
  const mockPageSuccess: any = {
    goto: async () => {},
    url: () => 'https://www.instagram.com/stories/prospect3/',
    locator: () => ({ count: async () => 0 }),
    keyboard: { press: async () => {} },
  };
  const successResult = await storyEngine.viewUserStory(mockPageSuccess, 'prospect3', false);
  assert(successResult.viewed === true, 'StoryEngine successfully views active story');
  assert(successResult.username === 'prospect3', 'StoryEngine records correct prospect handle');

  // -------------------------------------------------------------------------
  // 5. Competitor Siphon Engine
  // -------------------------------------------------------------------------
  console.log('\n--- 5. Competitor Siphon & Queue Integration ---');

  const siphon = new CompetitorSiphon(testAccount, testLogger);

  // Mock page with competitor posts and comments
  const mockCompetitorPage: any = {
    goto: async () => {},
    waitForSelector: async () => {},
    $$: async (selector: string) => {
      if (selector.includes('article a[href^="/p/"]')) {
        return [{ click: async () => {} }] as any[]; // 1 post element found
      }
      return [];
    },
    evaluate: async (fn: any, arg: any) => {
      // Return 3 commenter usernames
      return ['growth_lead1', 'growth_lead2', 'growth_lead3'];
    },
    click: async () => {},
    keyboard: { press: async () => {} },
    url: () => 'https://www.instagram.com/p/CxMockPost123/',
  };

  const siphonResult = await siphon.siphonProspects(mockCompetitorPage, 'competitor_brand', {
    maxPosts: 1,
    maxProspects: 3,
    autoEnqueue: true,
  });

  assert(siphonResult.postsInspected === 1, 'CompetitorSiphon inspected target post');
  assert(siphonResult.prospectsDiscovered.length === 3, 'CompetitorSiphon discovered 3 prospect commenters');
  assert(siphonResult.jobsEnqueued === 3, 'CompetitorSiphon automatically enqueued 3 action jobs');

  // Check the enqueued jobs in ActionQueue
  const nextJob = ActionQueue.getNextJobForAccount(testAccount);
  assert(nextJob !== null && nextJob.type === 'STORY_VIEW', 'ActionQueue dispatches enqueued STORY_VIEW job');
  assert(nextJob?.payload?.username === 'growth_lead1', 'Dispatched job targets siphoned commenter');

  // -------------------------------------------------------------------------
  // 6. Multi-Process Cluster Manager State
  // -------------------------------------------------------------------------
  console.log('\n--- 6. Multi-Process Cluster Manager ---');

  const cluster = ClusterManager.getInstance();
  assert(cluster !== null && cluster !== undefined, 'ClusterManager singleton instantiates');

  const workers = cluster.listWorkers();
  assert(Array.isArray(workers), 'ClusterManager.listWorkers returns worker status array');

  console.log('\n==========================================');
  console.log(`   ADVANCED FEATURES: ${passed} PASSED, ${failed} FAILED`);
  console.log('==========================================\n');

  closeDb();
  if (failed > 0) process.exit(1);
}

run().catch((e) => {
  console.error('Fatal error in advanced feature tests:', e);
  process.exit(1);
});
