/**
 * Test suite for the challenge detector:
 * - URL classification for Instagram walls
 * - DOM marker / embedded asset identification per vendor
 * - Text-only heuristic guard (short interstitials only)
 * - Account parking via updateAccountStatus
 * - Notifier safety when no webhooks are configured
 *
 * Runs against pure functions only; no browser is launched.
 */
import fs from 'fs';
import path from 'path';
import os from 'os';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'igchallenge-test-'));

import { config } from '../src/config';
(config.paths as any).dataDir = TMP;
(config.paths as any).logsFile = path.join(TMP, 'app.log');

import {
  classifyUrl,
  evaluateSnapshot,
  ChallengeDetectedError,
  type PageSnapshot,
} from '../src/engine/challenge-detector';
import { getDb, closeDb, upsertAccountRow, updateAccountStatus } from '../src/storage/db';
import { Notifier } from '../src/utils/notifier';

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

function snapshot(partial: Partial<PageSnapshot> = {}): PageSnapshot {
  return { url: 'https://www.instagram.com/', title: '', text: '', srcs: [], markers: [], ...partial };
}

async function run() {
  console.log('\n==========================================');
  console.log('   RUNNING CHALLENGE DETECTOR TESTS');
  console.log('==========================================\n');

  // --- 1. URL classification ---
  console.log('--- 1. Instagram URL classification ---');
  assert(classifyUrl('https://www.instagram.com/challenge/1234/abcd/') === 'instagram-checkpoint', 'detects /challenge/ URL');
  assert(classifyUrl('https://www.instagram.com/accounts/suspended/?next=%2F') === 'instagram-suspended', 'detects /accounts/suspended/ URL');
  assert(classifyUrl('https://www.instagram.com/auth_platform/') === 'instagram-checkpoint', 'detects /auth_platform/ URL');
  assert(classifyUrl('https://www.instagram.com/accounts/login/') === 'instagram-login', 'detects /accounts/login/ URL');
  assert(classifyUrl('https://www.instagram.com/explore/tags/coaching/') === null, 'leaves normal pages alone');

  // --- 2. URL-only signal is high confidence ---
  console.log('\n--- 2. URL-only signal ---');
  const urlOnly = evaluateSnapshot(snapshot({ url: 'https://www.instagram.com/challenge/999/' }));
  assert(urlOnly !== null, 'returns a signal for a checkpoint URL');
  assert(urlOnly?.kind === 'instagram-checkpoint', 'signal kind is instagram-checkpoint');
  assert(urlOnly?.confidence === 'high', 'URL proof is high confidence');
  assert(urlOnly?.blocking === true, 'signal is blocking');

  // --- 3. Vendor DOM markers ---
  console.log('\n--- 3. Vendor DOM markers ---');
  const recaptcha = evaluateSnapshot(snapshot({ url: 'https://example.com/login', markers: ['recaptcha'] }));
  assert(recaptcha?.kind === 'recaptcha', 'detects reCAPTCHA marker');
  const hcaptcha = evaluateSnapshot(snapshot({ url: 'https://example.com/', srcs: ['https://js.hcaptcha.com/1/api.js'] }));
  assert(hcaptcha?.kind === 'hcaptcha', 'detects hCaptcha script by URL');
  const turnstile = evaluateSnapshot(snapshot({ url: 'https://example.com/', markers: ['turnstile'] }));
  assert(turnstile?.kind === 'turnstile', 'detects Turnstile widget');
  const arkose = evaluateSnapshot(snapshot({ url: 'https://example.com/', srcs: ['https://client-api.arkoselabs.com/v2/abc/api.js'] }));
  assert(arkose?.kind === 'arkose', 'detects Arkose Labs widget');
  const twofa = evaluateSnapshot(snapshot({ url: 'https://www.instagram.com/', markers: ['instagram-2fa'] }));
  assert(twofa?.kind === 'instagram-2fa', 'detects Instagram 2FA checkpoint');

  // --- 4. Cloudflare edge interstitial ---
  console.log('\n--- 4. Cloudflare edge interstitial ---');
  const cf = evaluateSnapshot(snapshot({
    url: 'https://example.com/',
    title: 'Just a moment...',
    srcs: ['https://example.com/cdn-cgi/challenge-platform/h/b/orchestrate/jsch/v1'],
  }));
  assert(cf?.kind === 'cloudflare-edge', 'prefers cloudflare-edge over text-only unknown');
  assert(cf?.confidence === 'high', 'embedded challenge-platform asset is high confidence');

  // --- 5. Text-only rules and the guard ---
  console.log('\n--- 5. Text heuristics ---');
  const datadome = evaluateSnapshot(snapshot({
    url: 'https://example.com/',
    text: 'Please verify you are a human. Press & hold to confirm.',
  }));
  assert(datadome?.kind === 'datadome', 'short interstitial with "Press & hold" maps to DataDome');

  const igLocked = evaluateSnapshot(snapshot({
    url: 'https://www.instagram.com/',
    text: 'We detected unusual activity from your account. Confirm your identity to continue.',
  }));
  assert(igLocked?.kind === 'instagram-checkpoint', 'Instagram "unusual activity" copy maps to checkpoint');
  assert(igLocked?.confidence === 'medium', 'text-only Instagram signal is medium confidence');

  const longFeed = evaluateSnapshot(snapshot({
    url: 'https://www.instagram.com/explore/tags/coaching/',
    text: 'x'.repeat(3000) + ' verify your identity in settings',
  }));
  assert(longFeed === null, 'ignores phrases on long normal pages');

  const clean = evaluateSnapshot(snapshot({ url: 'https://www.instagram.com/', title: 'Instagram', text: 'Feed content here' }));
  assert(clean === null, 'returns null for a clean page');

  // --- 6. Error wrapper ---
  console.log('\n--- 6. ChallengeDetectedError ---');
  const err = new ChallengeDetectedError(urlOnly!);
  assert(err.name === 'ChallengeDetectedError', 'error carries a stable name');
  assert(err.signal.kind === 'instagram-checkpoint', 'error carries the signal');

  // --- 7. Account parking ---
  console.log('\n--- 7. Account parking ---');
  upsertAccountRow({ id: 'challenge_acct', username: 'challenge_acct', authenticated: true, status: 'RUNNING' });
  const parked = updateAccountStatus('challenge_acct', 'CHALLENGE');
  assert(parked === true, 'updateAccountStatus writes the new status');
  const row = getDb().prepare('SELECT status FROM accounts WHERE id = ?').get('challenge_acct') as { status: string };
  assert(row.status === 'CHALLENGE', 'account row reflects CHALLENGE status');
  assert(updateAccountStatus('missing_account', 'CHALLENGE') === false, 'unknown account reports no change');

  // --- 8. Notifier no-op without webhooks ---
  console.log('\n--- 8. Challenge alert without webhooks ---');
  const sent = await Notifier.notifyChallenge({
    accountId: 'challenge_acct',
    kind: 'turnstile',
    url: 'https://example.com/',
    evidence: ['dom marker "turnstile"'],
  });
  assert(sent === false, 'Notifier safely no-ops when no channels are configured');

  console.log('\n==========================================');
  console.log(`   CHALLENGE SUITE: ${passed} PASSED, ${failed} FAILED`);
  console.log('==========================================\n');

  closeDb();
  if (failed > 0) process.exit(1);
}

run().catch((e) => {
  console.error('Fatal error in challenge detector tests:', e);
  process.exit(1);
});
