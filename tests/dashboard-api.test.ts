/**
 * Dashboard & Web UI API Test Suite:
 * - Fleet status & accounts CRUD (add, update, delete)
 * - Direct cookie authentication & session verification
 * - Dynamic AI configuration & live studio endpoint
 * - Leads Kanban CRM (create, stage update, delete)
 * - Action queue (enqueue, filter, delete)
 * - Unified logging query
 * - Database retention pruning & WAL truncation
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';

// Setup isolated temp environment
process.env.NODE_ENV = 'test';
process.env.IG_PACING_SCALE = '0';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'igdsh-api-test-'));

import { config } from '../src/config';
(config.paths as any).dataDir = TMP;
(config.paths as any).statsFile = path.join(TMP, 'stats.json');
(config.paths as any).logsFile = path.join(TMP, 'app.log');

import { app } from '../src/dashboard/standalone';
import { closeDb } from '../src/storage/db';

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

async function request(baseUrl: string, method: string, path: string, body?: any): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const req = http.request(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
      }
    }, (res) => {
      let raw = '';
      res.on('data', chunk => raw += chunk);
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
  console.log('\n==========================================');
  console.log('   RUNNING UNIFIED DASHBOARD API TESTS');
  console.log('==========================================\n');

  // Start server on an ephemeral port
  const server = app.listen(0);
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // -----------------------------------------------------------------------
    // 1. Status Overview Endpoint
    // -----------------------------------------------------------------------
    console.log('--- 1. Fleet & System Status ---');
    const statusRes = await request(baseUrl, 'GET', '/api/status');
    assert(statusRes.status === 200, 'GET /api/status returns HTTP 200');
    assert(statusRes.data.status === 'ONLINE', 'System reports ONLINE status');
    assert(typeof statusRes.data.aggregateStats === 'object', 'Status contains aggregate stats');

    // -----------------------------------------------------------------------
    // 2. Account CRUD & Lifecycle
    // -----------------------------------------------------------------------
    console.log('\n--- 2. Account Management CRUD ---');

    // Add Account
    const addRes = await request(baseUrl, 'POST', '/api/accounts', {
      id: 'ui_tester_acct',
      username: 'ui_growth_hacker',
      label: 'Growth Team Account',
      safetyProfile: 'balanced',
      context: 'B2B SaaS outreach generating pipeline',
      hashtags: 'startups, saas, b2b',
      proxy: 'http://user:pass@127.0.0.1:8080',
      warmup: true,
      totpSecret: 'JBSWY3DPEHPK3PXP'
    });
    assert(addRes.status === 201, 'POST /api/accounts registers account (HTTP 201)');
    assert(addRes.data.account?.username === 'ui_growth_hacker', 'Account registered with correct handle');
    assert(addRes.data.account?.warmupEnabled === true, 'Account has warmupEnabled flag persisted');
    assert(addRes.data.account?.totpSecret === 'JBSWY3DPEHPK3PXP', 'Account has TOTP secret registered');

    // List Accounts
    const listRes = await request(baseUrl, 'GET', '/api/accounts');
    assert(listRes.status === 200, 'GET /api/accounts returns HTTP 200');
    assert(Array.isArray(listRes.data.accounts), 'Accounts payload is an array');
    const created = listRes.data.accounts.find((a: any) => a.id === 'ui_tester_acct');
    assert(created !== undefined, 'Registered account is present in fleet list');

    // Single Account Inspection
    const getRes = await request(baseUrl, 'GET', '/api/accounts/ui_tester_acct');
    assert(getRes.status === 200, 'GET /api/accounts/:id returns HTTP 200');
    assert(getRes.data.account?.id === 'ui_tester_acct', 'Retrieved account by ID');

    // Update Account
    const updateRes = await request(baseUrl, 'PATCH', '/api/accounts/ui_tester_acct', {
      context: 'Updated business context for paid client acquisition',
      safetyProfile: 'safe',
      hashtags: 'founders, venture'
    });
    assert(updateRes.status === 200, 'PATCH /api/accounts/:id updates account (HTTP 200)');
    assert(updateRes.data.account?.safetyProfile === 'safe', 'Safety profile updated to safe');
    assert(updateRes.data.account?.targeting?.accountContext.includes('Updated business context'), 'Business context updated');

    // -----------------------------------------------------------------------
    // 3. Direct Session Cookie Authentication
    // -----------------------------------------------------------------------
    console.log('\n--- 3. Direct Cookie Authentication ---');

    // Check pre-auth status (should be false)
    const preAuthRes = await request(baseUrl, 'GET', '/api/accounts/ui_tester_acct/login/status');
    assert(preAuthRes.data.authenticated === false, 'Account starts as unauthenticated');

    // Inject sessionid cookie
    const cookieAuthRes = await request(baseUrl, 'POST', '/api/accounts/ui_tester_acct/login/cookie', {
      sessionid: '9988776655%3Amock_session_token_xyz'
    });
    assert(cookieAuthRes.status === 200, 'POST /api/accounts/:id/login/cookie succeeds (HTTP 200)');
    assert(cookieAuthRes.data.authenticated === true, 'Cookie injection sets authenticated: true');

    // Verify status persists
    const postAuthRes = await request(baseUrl, 'GET', '/api/accounts/ui_tester_acct/login/status');
    assert(postAuthRes.data.authenticated === true, 'GET /api/accounts/:id/login/status confirms authenticated');

    // Logout
    const logoutRes = await request(baseUrl, 'POST', '/api/accounts/ui_tester_acct/logout');
    assert(logoutRes.data.authenticated === false, 'POST /api/accounts/:id/logout revokes authentication');

    // Pre-flight verification flags logged-out account
    const preflightRes = await request(baseUrl, 'POST', '/api/accounts/verify-preflight', {});
    assert(preflightRes.status === 200, 'POST /api/accounts/verify-preflight returns HTTP 200');
    assert(preflightRes.data.readyCount === 0 && preflightRes.data.needsLogin.length === 1, 'Pre-flight detects logged-out account before warmup');

    // -----------------------------------------------------------------------
    // 4. Direct AI Settings & Interactive Studio API
    // -----------------------------------------------------------------------
    console.log('\n--- 4. Direct AI Settings & Studio API ---');

    // Get current AI config
    const aiConfigRes = await request(baseUrl, 'GET', '/api/ai/config');
    assert(aiConfigRes.status === 200, 'GET /api/ai/config returns HTTP 200');
    assert(Array.isArray(aiConfigRes.data.providers), 'Returns list of supported AI providers');

    // Update AI config
    const updateAiRes = await request(baseUrl, 'POST', '/api/ai/config', {
      provider: 'openai',
      model: 'gpt-4o-mini',
      tone: 'Act as a professional startup advisor.'
    });
    assert(updateAiRes.status === 200, 'POST /api/ai/config updates runtime AI settings');
    assert(updateAiRes.data.config.model === 'gpt-4o-mini', 'Runtime AI model updated');

    // -----------------------------------------------------------------------
    // 5. Leads Mini-CRM Pipeline
    // -----------------------------------------------------------------------
    console.log('\n--- 5. Leads Mini-CRM Pipeline ---');

    // Add Lead
    const leadRes = await request(baseUrl, 'POST', '/api/leads', {
      accountId: 'ui_tester_acct',
      instagramUser: 'prospective_founder',
      intent: 'HOT_LEAD',
      initialMessage: 'We have $15,000/month for performance marketing.',
      extractedBudget: '$15,000/mo',
      status: 'NEW'
    });
    assert(leadRes.status === 201, 'POST /api/leads creates lead (HTTP 201)');
    const leadId = leadRes.data.id;

    // Query Leads
    const getLeadsRes = await request(baseUrl, 'GET', '/api/leads?status=NEW');
    assert(getLeadsRes.status === 200, 'GET /api/leads returns HTTP 200');
    assert(getLeadsRes.data.leads.some((l: any) => l.id === leadId), 'Stored lead returned in query');

    // Update Lead Stage
    const patchLeadRes = await request(baseUrl, 'PATCH', `/api/leads/${leadId}`, {
      status: 'CALL_BOOKED'
    });
    assert(patchLeadRes.status === 200, 'PATCH /api/leads/:id updates stage (HTTP 200)');

    // Delete Lead
    const delLeadRes = await request(baseUrl, 'DELETE', `/api/leads/${leadId}`);
    assert(delLeadRes.status === 200, 'DELETE /api/leads/:id deletes lead (HTTP 200)');

    // -----------------------------------------------------------------------
    // 6. Action Queue API
    // -----------------------------------------------------------------------
    console.log('\n--- 6. Central Action Queue API ---');

    // Enqueue Job
    const jobRes = await request(baseUrl, 'POST', '/api/jobs', {
      type: 'STORY_VIEW',
      payload: { username: 'target_creator' },
      accountId: 'ui_tester_acct'
    });
    assert(jobRes.status === 201, 'POST /api/jobs enqueues action (HTTP 201)');
    const jobId = jobRes.data.jobId;

    // List Jobs
    const listJobsRes = await request(baseUrl, 'GET', '/api/jobs');
    assert(listJobsRes.status === 200, 'GET /api/jobs returns HTTP 200');
    assert(listJobsRes.data.jobs.some((j: any) => j.id === jobId), 'Enqueued job present in queue list');

    // Cancel Job
    const delJobRes = await request(baseUrl, 'DELETE', `/api/jobs/${jobId}`);
    assert(delJobRes.status === 200, 'DELETE /api/jobs/:id cancels action job');

    // -----------------------------------------------------------------------
    // 7. System & Database Maintenance
    // -----------------------------------------------------------------------
    console.log('\n--- 7. Database Maintenance Endpoints ---');

    const pruneRes = await request(baseUrl, 'POST', '/api/maintenance/prune', {
      daysLogs: 14,
      daysInteractions: 60
    });
    assert(pruneRes.status === 200, 'POST /api/maintenance/prune succeeds (HTTP 200)');

    const walRes = await request(baseUrl, 'POST', '/api/maintenance/checkpoint');
    assert(walRes.status === 200, 'POST /api/maintenance/checkpoint succeeds (HTTP 200)');

    // -----------------------------------------------------------------------
    // 8. Delete Account Clean Up
    // -----------------------------------------------------------------------
    console.log('\n--- 8. Delete Account Clean Up ---');
    const delAccRes = await request(baseUrl, 'DELETE', '/api/accounts/ui_tester_acct');
    assert(delAccRes.status === 200, 'DELETE /api/accounts/:id removes account permanently');

    console.log('\n==========================================');
    console.log(`   DASHBOARD API TESTS: ${passed} PASSED, ${failed} FAILED`);
    console.log('==========================================\n');

  } finally {
    server.close();
    closeDb();
    if (failed > 0) process.exit(1);
  }
}

run().catch((e) => {
  console.error('Fatal error in dashboard API test suite:', e);
  process.exit(1);
});
