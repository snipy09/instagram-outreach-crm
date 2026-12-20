import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { config } from '../config';
import { Logger } from '../utils/logger';
import { getIstDayKey, getIstHourKey, getRecentIstDayKeys, getRecentIstHourKeys, sqlIstDayExpr, sqlIstHourExpr, toUtcIso } from '../utils/time';
import { cleanRawNiche, parseFollowerCount, segregateCoachCategory } from '../utils/lead-helpers';

export interface AccountRow {
  id: string;
  username: string;
  label: string | null;
  enabled: number;
  authenticated: number;
  status: string | null;
  safety_profile: string;
  account_context: string | null;
  target_hashtags: string | null;
  proxy_config?: string | null;
  device_profile?: string | null;
  totp_secret?: string | null;
  warmup_enabled?: number;
  warmup_started_at?: string | null;
  total_warmup_seconds?: number;
  last_session_started_at?: string | null;
  last_health_check: string | null;
  created_at: string;
}

export interface LeadRow {
  id: string;
  account_id: string;
  instagram_user: string;
  intent: string;
  initial_message: string | null;
  extracted_budget: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface QuotaRow {
  account_id: string;
  likes_today: number;
  comments_today: number;
  dms_today: number;
  likes_this_hour: number;
  comments_this_hour: number;
  dms_this_hour: number;
  last_reset_day: string;
  last_reset_hour: string;
}

export interface ActionJobRow {
  id: string;
  type: string;
  payload: string;
  assigned_account_id: string | null;
  status: string;
  attempts: number;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface InteractionRow {
  account_id: string;
  post_id: string;
  action_type: string;
  interacted_at: string;
  target_username?: string | null;
  target_url?: string | null;
  source?: string | null;
  detail?: string | null;
}

export interface AccountSessionRow {
  id: string;
  account_id: string;
  day_key: string;
  started_at: string;
  ended_at: string | null;
  duration_seconds: number;
  status: string;
}

export interface AccountLogRow {
  id: number;
  account_id: string;
  level: string;
  message: string;
  created_at: string;
}

let _db: Database.Database | null = null;
let _migrated = false;

function getDataDir(): string {
  return path.join(config.paths.dataDir, 'accounts');
}

export function getDb(): Database.Database {
  if (_db) return _db;

  try {
    const dir = getDataDir();
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const dbPath = path.join(dir, 'instagram.db');
    _db = new Database(dbPath);

    _db.pragma('journal_mode = WAL');
    _db.pragma('foreign_keys = ON');
    _db.pragma('busy_timeout = 5000');

    if (!_migrated) {
      _migrated = true;
      runMigrationsInternal(_db);
    }

    Logger.info(`SQLite DB opened: ${dbPath} (WAL mode enabled)`);
    return _db;
  } catch (err: any) {
    Logger.error(`Failed to open SQLite database: ${err.message}`);
    throw err;
  }
}

export function closeDb(): void {
  if (_db) {
    try {
      _db.close();
      Logger.info('SQLite DB closed.');
    } catch (err: any) {
      Logger.error(`Error closing DB: ${err.message}`);
    } finally {
      _db = null;
      _migrated = false;
    }
  }
}

const MIGRATIONS: Record<string, string> = {
  accounts: `
    CREATE TABLE IF NOT EXISTS accounts (
      id              TEXT    PRIMARY KEY,
      username        TEXT    NOT NULL UNIQUE,
      label           TEXT,
      enabled         INTEGER NOT NULL DEFAULT 1,
      authenticated   INTEGER NOT NULL DEFAULT 0,
      status          TEXT,
      safety_profile  TEXT    NOT NULL DEFAULT 'balanced',
      account_context TEXT,
      target_hashtags TEXT,
      last_health_check TEXT,
      created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
    )
  `,
  quotas: `
    CREATE TABLE IF NOT EXISTS quotas (
      account_id            TEXT PRIMARY KEY,
      likes_today           INTEGER NOT NULL DEFAULT 0,
      comments_today        INTEGER NOT NULL DEFAULT 0,
      dms_today             INTEGER NOT NULL DEFAULT 0,
      likes_this_hour       INTEGER NOT NULL DEFAULT 0,
      comments_this_hour    INTEGER NOT NULL DEFAULT 0,
      dms_this_hour         INTEGER NOT NULL DEFAULT 0,
      last_reset_day        TEXT    NOT NULL,
      last_reset_hour       TEXT    NOT NULL DEFAULT '',
      FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
    )
  `,
  action_jobs: `
    CREATE TABLE IF NOT EXISTS action_jobs (
      id                    TEXT PRIMARY KEY,
      type                  TEXT NOT NULL,
      payload               TEXT NOT NULL DEFAULT '{}',
      assigned_account_id   TEXT,
      status                TEXT NOT NULL DEFAULT 'QUEUED',
      attempts              INTEGER NOT NULL DEFAULT 0,
      error_message         TEXT,
      created_at            TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at            TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (assigned_account_id) REFERENCES accounts(id) ON DELETE SET NULL
    )
  `,
  interactions: `
    CREATE TABLE IF NOT EXISTS interactions (
      account_id    TEXT NOT NULL,
      post_id       TEXT NOT NULL,
      action_type   TEXT NOT NULL,
      interacted_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (account_id, post_id, action_type),
      FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
    )
  `,
  account_logs: `
    CREATE TABLE IF NOT EXISTS account_logs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id  TEXT NOT NULL,
      level       TEXT NOT NULL DEFAULT 'info',
      message     TEXT NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
    )
  `,
  leads: `
    CREATE TABLE IF NOT EXISTS leads (
      id               TEXT PRIMARY KEY,
      account_id       TEXT NOT NULL,
      instagram_user   TEXT NOT NULL,
      intent           TEXT NOT NULL,
      initial_message  TEXT,
      extracted_budget TEXT,
      status           TEXT NOT NULL DEFAULT 'NEW',
      created_at       TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at       TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
    )
  `,
  prospects: `
    CREATE TABLE IF NOT EXISTS prospects (
      id                  TEXT PRIMARY KEY,
      username            TEXT NOT NULL,
      username_norm       TEXT NOT NULL UNIQUE,
      profile_url         TEXT,
      full_name           TEXT,
      niche               TEXT,
      followers           TEXT,
      bio                 TEXT,
      category            TEXT,
      website             TEXT,
      source              TEXT DEFAULT 'manual',
      mode                TEXT NOT NULL DEFAULT '2B',
      research_depth      TEXT NOT NULL DEFAULT 'QUICK',
      priority            TEXT NOT NULL DEFAULT 'MEDIUM',
      score               INTEGER NOT NULL DEFAULT 50,
      stage               TEXT NOT NULL DEFAULT 'NEW',
      verified_facts      TEXT DEFAULT '[]',
      assumptions         TEXT DEFAULT '[]',
      opportunity         TEXT,
      entry_point         TEXT DEFAULT 'STANDARD_DM',
      draft_message       TEXT,
      sent_message        TEXT,
      approval_status     TEXT NOT NULL DEFAULT 'PENDING',
      assigned_account_id TEXT,
      next_followup_at    TEXT,
      followup_count      INTEGER NOT NULL DEFAULT 0,
      processing_ms       INTEGER NOT NULL DEFAULT 0,
      last_error          TEXT,
      created_at          TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `,
  pipeline_settings: `
    CREATE TABLE IF NOT EXISTS pipeline_settings (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `,
  daily_metrics: `
    CREATE TABLE IF NOT EXISTS daily_metrics (
      account_id      TEXT NOT NULL,
      day_key         TEXT NOT NULL,
      likes           INTEGER NOT NULL DEFAULT 0,
      comments        INTEGER NOT NULL DEFAULT 0,
      cold_dms        INTEGER NOT NULL DEFAULT 0,
      inbound_replies INTEGER NOT NULL DEFAULT 0,
      reels_watched   INTEGER NOT NULL DEFAULT 0,
      follow_ups      INTEGER NOT NULL DEFAULT 0,
      follows         INTEGER NOT NULL DEFAULT 0,
      saves           INTEGER NOT NULL DEFAULT 0,
      updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (account_id, day_key)
    )
  `,
  prospect_events: `
    CREATE TABLE IF NOT EXISTS prospect_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      prospect_id TEXT NOT NULL,
      account_id  TEXT,
      event_type  TEXT NOT NULL,
      detail      TEXT,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (prospect_id) REFERENCES prospects(id) ON DELETE CASCADE
    )
  `,
  account_sessions: `
    CREATE TABLE IF NOT EXISTS account_sessions (
      id               TEXT PRIMARY KEY,
      account_id       TEXT NOT NULL,
      day_key          TEXT NOT NULL,
      started_at       TEXT NOT NULL,
      ended_at         TEXT,
      duration_seconds INTEGER NOT NULL DEFAULT 0,
      status           TEXT NOT NULL DEFAULT 'ACTIVE',
      FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
    )
  `,
};

function runMigrationsInternal(db: Database.Database): void {
  const tx = db.transaction(() => {
    for (const [name, sql] of Object.entries(MIGRATIONS)) {
      try {
        db.exec(sql);
      } catch (err: any) {
        Logger.error(`Migration failed for ${name}: ${err.message}`);
        throw err;
      }
    }

    // Ensure forward-compatible columns on accounts table
    const colsToAdd = [
      { name: 'proxy_config', type: 'TEXT' },
      { name: 'device_profile', type: 'TEXT' },
      { name: 'totp_secret', type: 'TEXT' },
      { name: 'warmup_enabled', type: 'INTEGER DEFAULT 0' },
      { name: 'warmup_started_at', type: 'TEXT' },
      { name: 'total_warmup_seconds', type: 'INTEGER DEFAULT 0' },
      { name: 'last_session_started_at', type: 'TEXT' },
    ];
    for (const col of colsToAdd) {
      try {
        db.exec(`ALTER TABLE accounts ADD COLUMN ${col.name} ${col.type}`);
      } catch (_) {
        // Column already exists
      }
    }

    // Forward-compatible CRM columns on prospects table
    const prospectCols = [
      { name: 'notes', type: 'TEXT' },
      { name: 'tags', type: "TEXT DEFAULT '[]'" },
      { name: 'deal_value', type: 'INTEGER DEFAULT 0' },
      { name: 'call_booked_at', type: 'TEXT' },
      { name: 'call_url', type: 'TEXT' },
      { name: 'sequence_step', type: 'INTEGER DEFAULT 0' },
      { name: 'last_replied_at', type: 'TEXT' },
      { name: 'dm_sent_at', type: 'TEXT' },
      { name: 'touched_at', type: 'TEXT' },
      { name: 'touch2_eligible_at', type: 'TEXT' },
      { name: 'followers_num', type: 'INTEGER DEFAULT 0' },
      { name: 'followed_at', type: 'TEXT' },
      { name: 'followed_by_account_id', type: 'TEXT' },
      { name: 'unfollow_eligible_at', type: 'TEXT' },
      { name: 'unfollowed_at', type: 'TEXT' },
      { name: 'needs_human_reason', type: 'TEXT' },
    ];
    for (const col of prospectCols) {
      try {
        db.exec(`ALTER TABLE prospects ADD COLUMN ${col.name} ${col.type}`);
      } catch (_) {
        // Column already exists
      }
    }

    // Forward-compatible metadata columns on interactions and daily_metrics
    const interactionCols = [
      { name: 'target_username', type: 'TEXT' },
      { name: 'target_url', type: 'TEXT' },
      { name: 'source', type: 'TEXT' },
      { name: 'detail', type: 'TEXT' },
    ];
    for (const col of interactionCols) {
      try { db.exec(`ALTER TABLE interactions ADD COLUMN ${col.name} ${col.type}`); } catch (_) {}
    }
    try { db.exec('ALTER TABLE daily_metrics ADD COLUMN warmup_seconds INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
    try { db.exec('ALTER TABLE daily_metrics ADD COLUMN unfollows INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
    try { db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_acc_day ON account_sessions(account_id, day_key)'); } catch (_) {}
    try { db.exec('CREATE INDEX IF NOT EXISTS idx_interactions_acc_time ON interactions(account_id, interacted_at)'); } catch (_) {}

    // Backfill dm_sent_at from earliest DM_SENT timeline event or updated_at for existing contacted leads
    try {
      db.exec(`
        UPDATE prospects
        SET dm_sent_at = COALESCE(
          (SELECT created_at FROM prospect_events WHERE prospect_id = prospects.id AND event_type = 'DM_SENT' ORDER BY id ASC LIMIT 1),
          updated_at
        )
        WHERE dm_sent_at IS NULL
          AND stage IN ('MESSAGE_SENT','WAITING_FOR_REPLY','REPLIED','INTERESTED','CALL_REQUESTED','CALL_BOOKED','FOLLOW_UP_PENDING','NOT_INTERESTED')
      `);
      // Backfill next_followup_at (+48h) for any contacted lead waiting for reply whose follow-up date is blank
      db.exec(`
        UPDATE prospects
        SET next_followup_at = datetime(dm_sent_at, '+48 hours')
        WHERE dm_sent_at IS NOT NULL
          AND next_followup_at IS NULL
          AND last_replied_at IS NULL
          AND stage IN ('MESSAGE_SENT','WAITING_FOR_REPLY','FOLLOW_UP_PENDING')
      `);
    } catch (_) {}

    // Backfill normalized category, followers_num, and cleaned niche strings on prospects
    try {
      const toSegregate = db.prepare(`
        SELECT id, niche, bio, full_name, followers, category, followers_num
        FROM prospects
        WHERE category IS NULL OR category = '' OR followers_num IS NULL OR (followers IS NOT NULL AND followers != '' AND followers_num = 0)
           OR (niche LIKE '%See Full Profile%' OR niche LIKE '%0 reviews%')
      `).all() as Array<{ id: string; niche: string | null; bio: string | null; full_name: string | null; followers: string | null; category: string | null; followers_num: number | null }>;
      if (toSegregate.length > 0) {
        const upd = db.prepare('UPDATE prospects SET category = ?, followers_num = ?, niche = ? WHERE id = ?');
        for (const r of toSegregate) {
          const cleanedNiche = cleanRawNiche(r.niche) || null;
          const cat = segregateCoachCategory(cleanedNiche, r.bio, r.full_name);
          const fNum = parseFollowerCount(r.followers);
          upd.run(cat, fNum, cleanedNiche, r.id);
        }
      }
    } catch (_) {}

    // Backfill cold_dms counts from historical prospects timestamps if daily_metrics has no entries for those days yet
    try {
      const dmHist = db.prepare(`
        SELECT assigned_account_id AS acc_id,
               ${sqlIstDayExpr('COALESCE(dm_sent_at, updated_at)')} AS day_key,
               COUNT(*) AS c
        FROM prospects
        WHERE assigned_account_id IS NOT NULL
          AND stage IN ('MESSAGE_SENT','WAITING_FOR_REPLY','REPLIED','INTERESTED','CALL_REQUESTED','CALL_BOOKED')
        GROUP BY assigned_account_id, ${sqlIstDayExpr('COALESCE(dm_sent_at, updated_at)')}
      `).all() as Array<{ acc_id: string; day_key: string; c: number }>;

      const ins = db.prepare(`
        INSERT INTO daily_metrics (account_id, day_key, cold_dms)
        VALUES (?, ?, ?)
        ON CONFLICT(account_id, day_key) DO UPDATE SET
          cold_dms = CASE WHEN daily_metrics.cold_dms < excluded.cold_dms THEN excluded.cold_dms ELSE daily_metrics.cold_dms END
      `);
      for (const r of dmHist) {
        if (r.acc_id && r.day_key) ins.run(r.acc_id, r.day_key, r.c);
      }
    } catch (_) {}

    backfillHistoricalAccountTelemetry(db);
  });
  tx();
}

export function runMigrations(): void {
  const db = getDb();
  runMigrationsInternal(db);
}

/**
 * Mirror a file-discovered account into the `accounts` table.
 *
 * `quotas` and `interactions` both carry a FOREIGN KEY to `accounts(id)` and
 * the connection runs with `foreign_keys = ON`. The registry is file-based, so
 * without this sync any account discovered from disk but missing from SQLite
 * made every quota/interaction write fail with "FOREIGN KEY constraint failed".
 * Call this before touching the quota ledger for an account.
 */
export function upsertAccountRow(account: {
  id: string;
  username: string;
  label?: string | null;
  enabled?: boolean;
  authenticated?: boolean;
  status?: string | null;
  safetyProfile?: string;
  accountContext?: string | null;
  targetHashtags?: string[] | null;
  proxy?: any | null;
  deviceProfile?: any | null;
  totpSecret?: string | null;
  warmupEnabled?: boolean;
  warmupStartedAt?: string | null;
}): void {
  const db = getDb();
  const existing = db.prepare('SELECT * FROM accounts WHERE id = ?').get(account.id) as AccountRow | undefined;

  // Preserve real handle if worker passes account.id as placeholder username
  const resolvedUsername =
    account.username === account.id && existing?.username && existing.username !== account.id
      ? existing.username
      : account.username;

  const hasProxyProp = 'proxy' in account;
  const resolvedProxy = hasProxyProp
    ? (account.proxy ? JSON.stringify(account.proxy) : null)
    : (existing?.proxy_config ?? null);

  db.prepare(`
    INSERT INTO accounts
      (id, username, label, enabled, authenticated, status, safety_profile, account_context, target_hashtags, proxy_config, device_profile, totp_secret, warmup_enabled, warmup_started_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      username          = excluded.username,
      label             = excluded.label,
      enabled           = excluded.enabled,
      authenticated     = excluded.authenticated,
      status            = excluded.status,
      safety_profile    = excluded.safety_profile,
      account_context   = excluded.account_context,
      target_hashtags   = excluded.target_hashtags,
      proxy_config      = excluded.proxy_config,
      device_profile    = excluded.device_profile,
      totp_secret       = excluded.totp_secret,
      warmup_enabled    = excluded.warmup_enabled,
      warmup_started_at = excluded.warmup_started_at
  `).run(
    account.id,
    resolvedUsername,
    account.label !== undefined ? account.label : (existing?.label ?? null),
    account.enabled !== undefined ? (account.enabled === false ? 0 : 1) : (existing?.enabled ?? 1),
    account.authenticated !== undefined ? (account.authenticated ? 1 : 0) : (existing?.authenticated ?? 0),
    account.status !== undefined ? account.status : (existing?.status ?? 'IDLE'),
    account.safetyProfile ?? existing?.safety_profile ?? 'balanced',
    account.accountContext !== undefined ? account.accountContext : (existing?.account_context ?? null),
    account.targetHashtags !== undefined
      ? (account.targetHashtags ? JSON.stringify(account.targetHashtags) : null)
      : (existing?.target_hashtags ?? null),
    resolvedProxy,
    account.deviceProfile !== undefined
      ? (account.deviceProfile ? JSON.stringify(account.deviceProfile) : null)
      : (existing?.device_profile ?? null),
    account.totpSecret !== undefined ? account.totpSecret : (existing?.totp_secret ?? null),
    account.warmupEnabled !== undefined ? (account.warmupEnabled ? 1 : 0) : (existing?.warmup_enabled ?? 0),
    account.warmupStartedAt !== undefined ? account.warmupStartedAt : (existing?.warmup_started_at ?? null)
  );
}

/**
 * Set an account's status without rewriting the rest of its row
 * (e.g. 'CHALLENGE' when the worker hits a wall and parks the account).
 */
export function updateAccountStatus(id: string, status: string): boolean {
  const db = getDb();
  const res = db.prepare('UPDATE accounts SET status = ? WHERE id = ?').run(status, id);
  return res.changes > 0;
}

/**
 * Record when an account worker started its current session, ensure any prior
 * pre-migration session without an account_sessions row is archived, and
 * return the persisted baseline total_warmup_seconds prior to this session.
 */
export function markAccountSessionStart(id: string, startedAtIso: string): number {
  const db = getDb();
  const row = db.prepare(
    'SELECT COALESCE(total_warmup_seconds, 0) AS total, last_session_started_at FROM accounts WHERE id = ?'
  ).get(id) as { total: number; last_session_started_at?: string | null } | undefined;

  const baseFromCol = row?.total || 0;
  const sumExistingRow = db.prepare(
    'SELECT COALESCE(SUM(duration_seconds), 0) AS total FROM account_sessions WHERE account_id = ?'
  ).get(id) as { total: number };
  const existingSessionSum = sumExistingRow?.total || 0;

  // If WorkerManager + AccountWorker both call markAccountSessionStart within seconds of boot,
  // reuse the freshly created empty ACTIVE row instead of spawning a duplicate 0m 00s row.
  const recentEmptyActive = db.prepare(`
    SELECT id, started_at FROM account_sessions
    WHERE account_id = ? AND status = 'ACTIVE' AND duration_seconds = 0
    ORDER BY started_at DESC LIMIT 1
  `).get(id) as { id: string; started_at: string } | undefined;

  if (recentEmptyActive) {
    const ageMs = Math.abs(Date.parse(startedAtIso) - Date.parse(toUtcIso(recentEmptyActive.started_at)));
    if (!isNaN(ageMs) && ageMs < 20_000) {
      return Math.max(baseFromCol, existingSessionSum);
    }
  }

  // Close any lingering ACTIVE session cleanly (removing 0-second phantoms)
  db.prepare(`
    DELETE FROM account_sessions WHERE account_id = ? AND duration_seconds <= 0 AND status = 'ACTIVE'
  `).run(id);
  db.prepare(`
    UPDATE account_sessions
    SET status = 'COMPLETED', ended_at = COALESCE(ended_at, ?)
    WHERE account_id = ? AND status = 'ACTIVE'
  `).run(startedAtIso, id);

  // If previous worker left an untracked session (total_warmup_seconds > recorded sessions), save its window
  if (row?.last_session_started_at && baseFromCol > existingSessionSum) {
    const prevRowExists = db.prepare(
      'SELECT 1 FROM account_sessions WHERE account_id = ? AND started_at = ?'
    ).get(id, row.last_session_started_at);
    if (!prevRowExists) {
      const gapSec = baseFromCol - existingSessionSum;
      const prevStartIso = toUtcIso(row.last_session_started_at);
      const prevEndIso = new Date(Date.parse(prevStartIso) + gapSec * 1000).toISOString();
      const prevDay = getIstDayKey(new Date(prevStartIso));
      const sesId = `ses_prev_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      db.prepare(`
        INSERT INTO account_sessions (id, account_id, day_key, started_at, ended_at, duration_seconds, status)
        VALUES (?, ?, ?, ?, ?, ?, 'COMPLETED')
      `).run(sesId, id, prevDay, prevStartIso, prevEndIso, gapSec);
      recordDailyMetric(id, 'warmup_seconds', gapSec, prevDay);
    }
  }

  const baseline = Math.max(baseFromCol, existingSessionSum);
  const dayKey = getIstDayKey(new Date(startedAtIso));
  const newSesId = `ses_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  db.prepare(`
    INSERT INTO account_sessions (id, account_id, day_key, started_at, ended_at, duration_seconds, status)
    VALUES (?, ?, ?, ?, ?, 0, 'ACTIVE')
  `).run(newSesId, id, dayKey, startedAtIso, startedAtIso);

  db.prepare('UPDATE accounts SET last_session_started_at = ?, total_warmup_seconds = ? WHERE id = ?')
    .run(startedAtIso, baseline, id);

  return baseline;
}

/**
 * Flush live session elapsed duration atomically into accounts, daily_metrics, and account_sessions.
 */
export function flushAccountSessionProgress(
  id: string,
  sessionStartedAtIso: string,
  sessionElapsedSec: number,
  deltaSec: number,
  markCompleted: boolean = false
): void {
  const db = getDb();
  const cleanElapsed = Math.max(0, Math.floor(sessionElapsedSec));
  const cleanDelta = Math.max(0, Math.floor(deltaSec));
  const nowIso = new Date().toISOString();
  const dayKey = getIstDayKey();

  const tx = db.transaction(() => {
    const activeSes = db.prepare(`
      SELECT id FROM account_sessions
      WHERE account_id = ? AND status = 'ACTIVE'
      ORDER BY started_at DESC LIMIT 1
    `).get(id) as { id: string } | undefined;

    if (activeSes) {
      db.prepare(`
        UPDATE account_sessions
        SET duration_seconds = CASE WHEN duration_seconds < ? THEN ? ELSE duration_seconds END,
            ended_at = ?,
            status = ?
        WHERE id = ?
      `).run(cleanElapsed, cleanElapsed, nowIso, markCompleted ? 'COMPLETED' : 'ACTIVE', activeSes.id);
    } else if (cleanElapsed > 0 || markCompleted) {
      const sesId = `ses_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      db.prepare(`
        INSERT INTO account_sessions (id, account_id, day_key, started_at, ended_at, duration_seconds, status)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(sesId, id, getIstDayKey(new Date(sessionStartedAtIso)), sessionStartedAtIso, nowIso, cleanElapsed, markCompleted ? 'COMPLETED' : 'ACTIVE');
    }

    if (cleanDelta > 0) {
      db.prepare('UPDATE accounts SET total_warmup_seconds = COALESCE(total_warmup_seconds, 0) + ? WHERE id = ?')
        .run(cleanDelta, id);
      recordDailyMetric(id, 'warmup_seconds', cleanDelta, dayKey);
    }
  });
  tx();
}

/**
 * Persist total cumulative warmup seconds for an account cleanly without double-counting.
 */
export function setAccountWarmupSeconds(id: string, totalSeconds: number): void {
  const db = getDb();
  const clean = Math.max(0, Math.floor(totalSeconds));
  db.prepare('UPDATE accounts SET total_warmup_seconds = ? WHERE id = ?').run(clean, id);
}

/**
 * Record or update a qualified inbound lead in the mini-CRM database.
 */
export function upsertLead(lead: {
  id?: string;
  accountId: string;
  instagramUser: string;
  intent: string;
  initialMessage?: string | null;
  extractedBudget?: string | null;
  status?: string;
}): string {
  const db = getDb();
  const id = lead.id || `lead_${lead.accountId}_${lead.instagramUser.toLowerCase()}`;
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO leads (id, account_id, instagram_user, intent, initial_message, extracted_budget, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      intent           = excluded.intent,
      initial_message  = COALESCE(excluded.initial_message, leads.initial_message),
      extracted_budget = COALESCE(excluded.extracted_budget, leads.extracted_budget),
      updated_at       = excluded.updated_at
  `).run(
    id,
    lead.accountId,
    lead.instagramUser,
    lead.intent,
    lead.initialMessage ?? null,
    lead.extractedBudget ?? null,
    lead.status || 'NEW',
    now,
    now
  );

  return id;
}

/**
 * Fetch leads with optional account or status filtering.
 */
export function getLeads(filters?: { accountId?: string; status?: string }): LeadRow[] {
  const db = getDb();
  if (filters?.accountId && filters?.status) {
    return db.prepare('SELECT * FROM leads WHERE account_id = ? AND status = ? ORDER BY updated_at DESC')
      .all(filters.accountId, filters.status) as LeadRow[];
  }
  if (filters?.accountId) {
    return db.prepare('SELECT * FROM leads WHERE account_id = ? ORDER BY updated_at DESC')
      .all(filters.accountId) as LeadRow[];
  }
  if (filters?.status) {
    return db.prepare('SELECT * FROM leads WHERE status = ? ORDER BY updated_at DESC')
      .all(filters.status) as LeadRow[];
  }
  return db.prepare('SELECT * FROM leads ORDER BY updated_at DESC LIMIT 200').all() as LeadRow[];
}

/**
 * Update the status of a lead (e.g. NEW, CONTACTED, QUALIFIED, CLOSED, ARCHIVED).
 */
export function updateLeadStatus(id: string, status: string): boolean {
  const db = getDb();
  const res = db.prepare(`
    UPDATE leads SET status = ?, updated_at = datetime('now') WHERE id = ?
  `).run(status, id);
  return res.changes > 0;
}

/**
 * Prune historical logs and interaction deduplication records beyond retention days.
 */
export function pruneOldData(daysToKeepLogs: number = 14, daysToKeepInteractions: number = 60): {
  logsDeleted: number;
  interactionsDeleted: number;
} {
  const db = getDb();
  const logsRes = db.prepare(`
    DELETE FROM account_logs WHERE created_at < datetime('now', '-' || ? || ' days')
  `).run(daysToKeepLogs);

  const interactRes = db.prepare(`
    DELETE FROM interactions WHERE interacted_at < datetime('now', '-' || ? || ' days')
  `).run(daysToKeepInteractions);

  Logger.info(`[DB Maintenance] Pruned ${logsRes.changes} log(s) and ${interactRes.changes} interaction(s)`);
  checkpointWal();

  return {
    logsDeleted: logsRes.changes,
    interactionsDeleted: interactRes.changes,
  };
}

/**
 * Delete a lead by ID.
 */
export function deleteLead(id: string): boolean {
  const db = getDb();
  const res = db.prepare('DELETE FROM leads WHERE id = ?').run(id);
  return res.changes > 0;
}

/**
 * Remove an account row and cascade related records.
 */
export function deleteAccountRow(id: string): boolean {
  const db = getDb();
  const res = db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
  return res.changes > 0;
}

/**
 * Query recent unified logs across accounts with optional filters.
 */
export function getRecentLogs(options?: {
  limit?: number;
  accountId?: string;
  level?: string;
  search?: string;
}): AccountLogRow[] {
  const db = getDb();
  const limit = options?.limit || 150;
  const conditions: string[] = [];
  const params: any[] = [];

  if (options?.accountId) {
    conditions.push('account_id = ?');
    params.push(options.accountId);
  }
  if (options?.level) {
    conditions.push('level = ?');
    params.push(options.level.toLowerCase());
  }
  if (options?.search) {
    conditions.push('message LIKE ?');
    params.push(`%${options.search}%`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const sql = `SELECT * FROM account_logs ${whereClause} ORDER BY created_at DESC LIMIT ?`;
  params.push(limit);

  return db.prepare(sql).all(...params) as AccountLogRow[];
}

/**
 * Query action jobs from the queue with optional status and account filtering.
 */
export function getActionJobs(options?: {
  limit?: number;
  status?: string;
  accountId?: string;
}): ActionJobRow[] {
  const db = getDb();
  const limit = options?.limit || 100;
  const conditions: string[] = [];
  const params: any[] = [];

  if (options?.status) {
    conditions.push('status = ?');
    params.push(options.status.toUpperCase());
  }
  if (options?.accountId) {
    conditions.push('(assigned_account_id = ? OR assigned_account_id IS NULL)');
    params.push(options.accountId);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const sql = `SELECT * FROM action_jobs ${whereClause} ORDER BY created_at DESC LIMIT ?`;
  params.push(limit);

  return db.prepare(sql).all(...params) as ActionJobRow[];
}

/**
 * Delete / cancel a job from the action queue.
 */
export function deleteActionJob(id: string): boolean {
  const db = getDb();
  const res = db.prepare('DELETE FROM action_jobs WHERE id = ?').run(id);
  return res.changes > 0;
}

/**
 * Checkpoint and truncate the SQLite Write-Ahead Log (WAL) to reclaim disk space.
 */
export function checkpointWal(): void {
  const db = getDb();
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
    Logger.info('[DB Maintenance] SQLite WAL checkpointed and truncated');
  } catch (err: any) {
    Logger.warn(`[DB Maintenance] WAL checkpoint warning: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Prospects & V2A / V2B Outreach Pipeline Helpers
// ---------------------------------------------------------------------------

export type ProspectStage =
  | 'NEW'
  | 'DISCOVERED'
  | 'RESEARCHING'
  | 'QUALIFIED'
  | 'READY_FOR_OUTREACH'
  | 'WARMED_TOUCH_1'
  | 'ENGAGEMENT_COMPLETED'
  | 'MESSAGE_DRAFTED'
  | 'MESSAGE_SENT'
  | 'WAITING_FOR_REPLY'
  | 'REPLIED'
  | 'INTERESTED'
  | 'CALL_REQUESTED'
  | 'CALL_BOOKED'
  | 'FOLLOW_UP_PENDING'
  | 'NEEDS_HUMAN'
  | 'NOT_INTERESTED'
  | 'CLOSED'
  | 'FAILED';

export interface ProspectRow {
  id: string;
  username: string;
  username_norm: string;
  profile_url: string | null;
  full_name: string | null;
  niche: string | null;
  followers: string | null;
  followers_num?: number | null;
  bio: string | null;
  category: string | null;
  website: string | null;
  source: string | null;
  mode: string;
  research_depth: string;
  priority: string;
  score: number;
  stage: ProspectStage;
  verified_facts: string;
  assumptions: string;
  opportunity: string | null;
  entry_point: string;
  draft_message: string | null;
  sent_message: string | null;
  approval_status: string;
  assigned_account_id: string | null;
  next_followup_at: string | null;
  followup_count: number;
  processing_ms: number;
  last_error: string | null;
  notes?: string | null;
  tags?: string | null;
  deal_value?: number | null;
  call_booked_at?: string | null;
  call_url?: string | null;
  sequence_step?: number | null;
  last_replied_at?: string | null;
  dm_sent_at?: string | null;
  touched_at?: string | null;
  touch2_eligible_at?: string | null;
  followed_at?: string | null;
  followed_by_account_id?: string | null;
  unfollow_eligible_at?: string | null;
  unfollowed_at?: string | null;
  needs_human_reason?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProspectEventRow {
  id: number;
  prospect_id: string;
  account_id: string | null;
  event_type: string;
  detail: string | null;
  created_at: string;
}

export interface WorkspaceSettings {
  brandName: string;
  brandTagline: string;
  outreachWindowEnabled: boolean;
  outreachStartHourIst: number;
  outreachEndHourIst: number;
  maxConcurrentPerIp: number;
  autoRotateFleet: boolean;
  rotateIntervalMinutes: number;
  dailyCycleEnabled: boolean;
  dailyCycleJitterMinutes: number;
  dailyCycleSessionMinMinutes: number;
  dailyCycleSessionMaxMinutes: number;
  dailyCycleBreakMinMinutes: number;
  dailyCycleBreakMaxMinutes: number;
  dailyCycleMaxActiveMinutes: number;
  unfollowAfterFollowupDays: number;
  maxFleetUnfollowsPerDay: number;
  autoStopOnChallenge: boolean;
  desktopNotifications: boolean;
  reducedMotion: boolean;
  offerSummary: string;
  sequenceMessage1: string;
  sequenceMessage2: string;
  sequenceMessage3: string;
  webhookDiscord: string;
  webhookSlack: string;
  webhookGeneric: string;
}

export interface FallbackProviderEntry {
  id: string;
  provider: 'gemini' | 'openai' | 'openrouter' | 'groq' | 'openclaw' | 'ollama' | 'custom';
  label: string;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  enabled: boolean;
}

export interface AiRouterConfig {
  autoDiscover: boolean;
  autoFallback: boolean;
  preferredModelsByProvider: Record<string, string[]>;
  fallbackProviders: FallbackProviderEntry[];
}

const DEFAULT_WORKSPACE_SETTINGS: WorkspaceSettings = {
  brandName: 'Outreach Studio CRM',
  brandTagline: 'Outreach CRM',
  outreachWindowEnabled: true,
  outreachStartHourIst: 18,
  outreachEndHourIst: 23,
  maxConcurrentPerIp: 4,
  autoRotateFleet: true,
  rotateIntervalMinutes: 45,
  dailyCycleEnabled: true,
  dailyCycleJitterMinutes: 30,
  dailyCycleSessionMinMinutes: 35,
  dailyCycleSessionMaxMinutes: 55,
  dailyCycleBreakMinMinutes: 45,
  dailyCycleBreakMaxMinutes: 90,
  dailyCycleMaxActiveMinutes: 150,
  unfollowAfterFollowupDays: 5,
  maxFleetUnfollowsPerDay: 10,
  autoStopOnChallenge: true,
  desktopNotifications: true,
  reducedMotion: false,
  offerSummary: 'Helping coaches and consultants build tailored content strategies to bring in more leads and booked appointments in exchange for a testimonial.',
  sequenceMessage1: "hey {{firstName}}, i've seen you putting out consistent content {{specificDetail}} to market and sell your offers, that's awesome.\n\ni'm learning content marketing right now and would love to help you out in exchange for a testimonial. i'd build you a tailored content strategy to bring in more leads and booked appointments for your coaching business.\n\nto start, i'd want to understand your offer so the strategy fits it. would you be open to a quick call this week? i can walk you through exactly what we'd do.",
  sequenceMessage2: "awesome, glad you're open to it!\n\nhere's how it works: first we'll get to understand your offer and who you're selling to. then i'll build a content strategy around it and a content plan to help you grow.\n\nthe easiest way to show you exactly what that looks like is a quick call. would {{slot1}} or {{slot2}} work for you?",
  sequenceMessage3: "hey {{firstName}}, just bumping this in case it got buried.\n\nfor context, i help brands and creators with content strategy, audience growth, and monetization. the call would be a quick 10 to 15 minutes to understand your goals, with no commitments.\n\nif you'd rather, i'm happy to answer any questions here first.",
  webhookDiscord: '',
  webhookSlack: '',
  webhookGeneric: '',
};

const DEFAULT_AI_ROUTER_CONFIG: AiRouterConfig = {
  autoDiscover: true,
  autoFallback: true,
  preferredModelsByProvider: {
    gemini: ['gemini-3-flash-preview', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash', 'gemini-2.5-pro'],
    openai: ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4o'],
    groq: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'mixtral-8x7b-32768'],
    openrouter: ['google/gemini-2.5-flash', 'openai/gpt-4o-mini', 'anthropic/claude-3.5-haiku'],
  },
  fallbackProviders: [],
};

export function getWorkspaceSettings(): WorkspaceSettings {
  const db = getDb();
  const row = db.prepare("SELECT value FROM pipeline_settings WHERE key = 'workspace'").get() as { value: string } | undefined;
  if (!row) return { ...DEFAULT_WORKSPACE_SETTINGS };
  try {
    return { ...DEFAULT_WORKSPACE_SETTINGS, ...JSON.parse(row.value) };
  } catch {
    return { ...DEFAULT_WORKSPACE_SETTINGS };
  }
}

export function saveWorkspaceSettings(patch: Partial<WorkspaceSettings>): WorkspaceSettings {
  const db = getDb();
  const next = { ...getWorkspaceSettings(), ...patch };
  db.prepare(`
    INSERT INTO pipeline_settings (key, value, updated_at)
    VALUES ('workspace', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(JSON.stringify(next));
  return next;
}

export function getDailyCycleStateRaw<T = any>(): T | null {
  const db = getDb();
  const row = db.prepare("SELECT value FROM pipeline_settings WHERE key = 'daily_cycle_state'").get() as { value: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return null;
  }
}

export function saveDailyCycleStateRaw<T>(state: T): T {
  const db = getDb();
  db.prepare(`
    INSERT INTO pipeline_settings (key, value, updated_at)
    VALUES ('daily_cycle_state', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(JSON.stringify(state));
  return state;
}

export function getAiRouterConfig(): AiRouterConfig {
  const db = getDb();
  const row = db.prepare("SELECT value FROM pipeline_settings WHERE key = 'ai_router'").get() as { value: string } | undefined;
  if (!row) return { ...DEFAULT_AI_ROUTER_CONFIG, preferredModelsByProvider: { ...DEFAULT_AI_ROUTER_CONFIG.preferredModelsByProvider }, fallbackProviders: [] };
  try {
    const parsed = JSON.parse(row.value);
    return {
      autoDiscover: parsed.autoDiscover !== false,
      autoFallback: parsed.autoFallback !== false,
      preferredModelsByProvider: {
        ...DEFAULT_AI_ROUTER_CONFIG.preferredModelsByProvider,
        ...(parsed.preferredModelsByProvider || {}),
      },
      fallbackProviders: Array.isArray(parsed.fallbackProviders) ? parsed.fallbackProviders : [],
    };
  } catch {
    return { ...DEFAULT_AI_ROUTER_CONFIG, preferredModelsByProvider: { ...DEFAULT_AI_ROUTER_CONFIG.preferredModelsByProvider }, fallbackProviders: [] };
  }
}

export function saveAiRouterConfig(patch: Partial<AiRouterConfig>): AiRouterConfig {
  const db = getDb();
  const cur = getAiRouterConfig();
  const next: AiRouterConfig = {
    autoDiscover: patch.autoDiscover ?? cur.autoDiscover,
    autoFallback: patch.autoFallback ?? cur.autoFallback,
    preferredModelsByProvider: patch.preferredModelsByProvider
      ? { ...cur.preferredModelsByProvider, ...patch.preferredModelsByProvider }
      : cur.preferredModelsByProvider,
    fallbackProviders: patch.fallbackProviders ?? cur.fallbackProviders,
  };
  db.prepare(`
    INSERT INTO pipeline_settings (key, value, updated_at)
    VALUES ('ai_router', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(JSON.stringify(next));
  return next;
}

export interface PipelineConfig {
  mode: '2A' | '2B';
  researchDepth: 'QUICK' | 'STANDARD' | 'DEEP';
  approvalMode: 'MANUAL_APPROVAL' | 'AUTO';
  maxColdDmsPerDay: number;
  reelsMin: number;
  reelsMax: number;
  allowFollow: boolean;
  allowComment: boolean;
  followupDelayHours: number;
  twoTouchEnabled: boolean;
  twoTouchWaitHours: number;
}

const DEFAULT_PIPELINE_CONFIG: PipelineConfig = {
  mode: '2B',
  researchDepth: 'QUICK',
  approvalMode: 'MANUAL_APPROVAL',
  maxColdDmsPerDay: 4,
  reelsMin: 2,
  reelsMax: 5,
  allowFollow: true,
  allowComment: true,
  followupDelayHours: 168,
  twoTouchEnabled: true,
  twoTouchWaitHours: 20,
};

export function getPipelineConfig(): PipelineConfig {
  const db = getDb();
  const row = db.prepare("SELECT value FROM pipeline_settings WHERE key = 'config'").get() as { value: string } | undefined;
  if (!row) return { ...DEFAULT_PIPELINE_CONFIG };
  try {
    return { ...DEFAULT_PIPELINE_CONFIG, ...JSON.parse(row.value) };
  } catch {
    return { ...DEFAULT_PIPELINE_CONFIG };
  }
}

export function savePipelineConfig(patch: Partial<PipelineConfig>): PipelineConfig {
  const db = getDb();
  const sanitized: Partial<PipelineConfig> = { ...patch };
  if (sanitized.twoTouchEnabled !== undefined) {
    sanitized.twoTouchEnabled = Boolean(sanitized.twoTouchEnabled);
  }
  if (sanitized.twoTouchWaitHours !== undefined && !isNaN(Number(sanitized.twoTouchWaitHours))) {
    sanitized.twoTouchWaitHours = Math.max(1, Math.min(168, Math.round(Number(sanitized.twoTouchWaitHours))));
  }
  const next = { ...getPipelineConfig(), ...sanitized };
  db.prepare(`
    INSERT INTO pipeline_settings (key, value, updated_at)
    VALUES ('config', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(JSON.stringify(next));
  return next;
}

export function importProspects(
  items: Array<{
    username: string;
    profile_url?: string;
    full_name?: string;
    niche?: string;
    followers?: string;
    bio?: string;
    category?: string;
    website?: string;
    source?: string;
    mode?: '2A' | '2B';
    research_depth?: 'QUICK' | 'STANDARD' | 'DEEP';
  }>
): { inserted: number; skippedDuplicates: number } {
  const db = getDb();
  let inserted = 0;
  let skippedDuplicates = 0;
  const stmt = db.prepare(`
    INSERT INTO prospects (
      id, username, username_norm, profile_url, full_name, niche, category, followers, followers_num, bio, website,
      source, mode, research_depth, stage, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NEW', datetime('now'), datetime('now'))
    ON CONFLICT(username_norm) DO NOTHING
  `);

  const tx = db.transaction(() => {
    for (const item of items) {
      const clean = (item.username || '').trim().replace(/^@/, '');
      if (!clean) continue;
      const norm = clean.toLowerCase();
      const id = `pros_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const cleanedNiche = cleanRawNiche(item.niche) || null;
      const cat = item.category || segregateCoachCategory(cleanedNiche, item.bio, item.full_name);
      const fNum = parseFollowerCount(item.followers);
      const res = stmt.run(
        id,
        clean,
        norm,
        item.profile_url || `https://www.instagram.com/${clean}/`,
        item.full_name || null,
        cleanedNiche,
        cat,
        item.followers || null,
        fNum,
        item.bio || null,
        item.website || null,
        item.source || 'manual',
        item.mode || '2B',
        item.research_depth || 'QUICK'
      );
      if (res.changes > 0) inserted++;
      else skippedDuplicates++;
    }
  });
  tx();
  return { inserted, skippedDuplicates };
}

export interface ProspectFilterOptions {
  stage?: string;
  search?: string;
  priority?: string;
  assignedAccountId?: string;
  source?: string;
  category?: string;
  followerTier?: string;
  followupDue?: boolean;
  limit?: number;
  offset?: number;
}

function buildProspectWhere(options?: ProspectFilterOptions): { where: string; params: any[] } {
  const conditions: string[] = [];
  const params: any[] = [];

  if (options?.stage) {
    if (options.stage === 'FOLLOWUP_DUE') {
      conditions.push("stage IN ('WAITING_FOR_REPLY', 'FOLLOW_UP_PENDING') AND followup_count < 2 AND next_followup_at IS NOT NULL AND datetime(next_followup_at) <= datetime('now')");
    } else if (options.stage === 'INTERESTED_GROUP') {
      conditions.push("stage IN ('REPLIED', 'INTERESTED', 'CALL_REQUESTED')");
    } else if (options.stage === 'QUEUED') {
      conditions.push("stage IN ('NEW', 'DISCOVERED', 'RESEARCHING', 'QUALIFIED', 'READY_FOR_OUTREACH', 'WARMED_TOUCH_1')");
    } else if (options.stage === 'MESSAGED') {
      conditions.push("stage IN ('MESSAGE_SENT', 'WAITING_FOR_REPLY', 'FOLLOW_UP_PENDING')");
    } else {
      conditions.push('stage = ?');
      params.push(options.stage);
    }
  }
  if (options?.followupDue) {
    conditions.push("stage IN ('WAITING_FOR_REPLY', 'FOLLOW_UP_PENDING') AND followup_count < 2 AND next_followup_at IS NOT NULL AND datetime(next_followup_at) <= datetime('now')");
  }
  if (options?.priority) {
    conditions.push('priority = ?');
    params.push(options.priority);
  }
  if (options?.assignedAccountId) {
    conditions.push('assigned_account_id = ?');
    params.push(options.assignedAccountId);
  }
  if (options?.source) {
    conditions.push('source = ?');
    params.push(options.source);
  }
  if (options?.category) {
    conditions.push('category = ?');
    params.push(options.category);
  }
  if (options?.followerTier) {
    if (options.followerTier === '100k') conditions.push('followers_num >= 100000');
    else if (options.followerTier === '10k') conditions.push('followers_num >= 10000 AND followers_num < 100000');
    else if (options.followerTier === '1k') conditions.push('followers_num >= 1000 AND followers_num < 10000');
    else if (options.followerTier === 'sub1k') conditions.push('followers_num > 0 AND followers_num < 1000');
  }
  if (options?.search && options.search.trim()) {
    const q = `%${options.search.trim().toLowerCase()}%`;
    conditions.push(
      "(LOWER(username) LIKE ? OR LOWER(COALESCE(full_name,'')) LIKE ? OR LOWER(COALESCE(niche,'')) LIKE ? OR LOWER(COALESCE(category,'')) LIKE ? OR LOWER(COALESCE(bio,'')) LIKE ? OR LOWER(COALESCE(notes,'')) LIKE ?)"
    );
    params.push(q, q, q, q, q, q);
  }

  return {
    where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
  };
}

export function countFilteredProspects(options?: ProspectFilterOptions): number {
  const db = getDb();
  const { where, params } = buildProspectWhere(options);
  const row = db.prepare(`SELECT COUNT(*) AS c FROM prospects ${where}`).get(...params) as { c: number };
  return row?.c || 0;
}

export function getProspectFacets(): {
  bySource: Array<{ source: string; count: number }>;
  byCategory: Array<{ category: string; count: number }>;
} {
  const db = getDb();
  const bySource = db
    .prepare("SELECT COALESCE(source, 'manual') AS source, COUNT(*) AS count FROM prospects GROUP BY COALESCE(source, 'manual') ORDER BY count DESC")
    .all() as Array<{ source: string; count: number }>;
  const byCategory = db
    .prepare("SELECT COALESCE(category, 'General Coaching') AS category, COUNT(*) AS count FROM prospects GROUP BY COALESCE(category, 'General Coaching') ORDER BY count DESC")
    .all() as Array<{ category: string; count: number }>;
  return { bySource, byCategory };
}

export function listProspects(options?: ProspectFilterOptions): ProspectRow[] {
  const db = getDb();
  const limit = Math.max(1, Math.min(5000, options?.limit || 500));
  const offset = Math.max(0, options?.offset || 0);
  const { where, params } = buildProspectWhere(options);

  return db
    .prepare(
      `SELECT * FROM prospects ${where}
       ORDER BY
         CASE WHEN stage IN ('CALL_REQUESTED','INTERESTED','REPLIED') THEN 0
              WHEN dm_sent_at IS NOT NULL THEN 1
              WHEN stage = 'READY_FOR_OUTREACH' THEN 2
              ELSE 3 END ASC,
         COALESCE(dm_sent_at, updated_at) DESC,
         followers_num DESC
       LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset) as ProspectRow[];
}

export function getProspectByUsername(username: string): ProspectRow | null {
  const db = getDb();
  const norm = username.trim().replace(/^@/, '').toLowerCase();
  const row = db.prepare('SELECT * FROM prospects WHERE username_norm = ?').get(norm) as ProspectRow | undefined;
  return row ?? null;
}

export function getProspectByIdOrUsername(idOrUsername: string): ProspectRow | null {
  const db = getDb();
  const norm = idOrUsername.trim().replace(/^@/, '').toLowerCase();
  const row = db
    .prepare('SELECT * FROM prospects WHERE id = ? OR username_norm = ?')
    .get(idOrUsername, norm) as ProspectRow | undefined;
  return row ?? null;
}

export function addProspectEvent(prospectId: string, accountId: string | null, eventType: string, detail: string): void {
  try {
    const db = getDb();
    db.prepare('INSERT INTO prospect_events (prospect_id, account_id, event_type, detail) VALUES (?, ?, ?, ?)')
      .run(prospectId, accountId || null, eventType, detail);
  } catch (_) {}
}

export function listProspectEvents(prospectId: string, limit = 50): ProspectEventRow[] {
  const db = getDb();
  return db
    .prepare('SELECT * FROM prospect_events WHERE prospect_id = ? ORDER BY id DESC LIMIT ?')
    .all(prospectId, limit) as ProspectEventRow[];
}

export function updateProspect(idOrUsername: string, patch: Partial<ProspectRow>): void {
  const db = getDb();
  const enrichedPatch: Partial<ProspectRow> = { ...patch };
  if (enrichedPatch.niche !== undefined && enrichedPatch.niche !== null) {
    enrichedPatch.niche = cleanRawNiche(enrichedPatch.niche) || null;
  }
  if (enrichedPatch.followers !== undefined) {
    enrichedPatch.followers_num = parseFollowerCount(enrichedPatch.followers);
  }
  if (enrichedPatch.category === undefined && (enrichedPatch.niche !== undefined || enrichedPatch.bio !== undefined || enrichedPatch.full_name !== undefined)) {
    const cur = db.prepare('SELECT niche, bio, full_name FROM prospects WHERE id = ? OR username_norm = ?')
      .get(idOrUsername, idOrUsername.trim().replace(/^@/, '').toLowerCase()) as { niche?: string; bio?: string; full_name?: string } | undefined;
    enrichedPatch.category = segregateCoachCategory(
      enrichedPatch.niche ?? cur?.niche,
      enrichedPatch.bio ?? cur?.bio,
      enrichedPatch.full_name ?? cur?.full_name
    );
  }

  const allowed: Array<keyof ProspectRow> = [
    'profile_url', 'full_name', 'niche', 'followers', 'followers_num', 'bio', 'category', 'website',
    'mode', 'research_depth', 'priority', 'score', 'stage', 'verified_facts',
    'assumptions', 'opportunity', 'entry_point', 'draft_message', 'sent_message',
    'approval_status', 'assigned_account_id', 'next_followup_at', 'followup_count',
    'processing_ms', 'last_error', 'notes', 'tags', 'deal_value',
    'call_booked_at', 'call_url', 'sequence_step', 'last_replied_at', 'dm_sent_at',
    'touched_at', 'touch2_eligible_at',
    'followed_at', 'followed_by_account_id', 'unfollow_eligible_at', 'unfollowed_at', 'needs_human_reason',
  ];
  const sets: string[] = [];
  const params: any[] = [];
  for (const key of allowed) {
    if (enrichedPatch[key] !== undefined) {
      sets.push(`${key} = ?`);
      params.push(enrichedPatch[key]);
    }
  }
  if (sets.length === 0) return;
  sets.push("updated_at = datetime('now')");
  const norm = idOrUsername.trim().replace(/^@/, '').toLowerCase();
  params.push(idOrUsername, norm);
  db.prepare(`UPDATE prospects SET ${sets.join(', ')} WHERE id = ? OR username_norm = ?`).run(...params);
}

export function getProspectStats(): Record<string, any> {
  const db = getDb();
  const rows = db.prepare('SELECT stage, COUNT(*) AS c FROM prospects GROUP BY stage').all() as Array<{ stage: string; c: number }>;
  const byStage: Record<string, number> = {};
  let total = 0;
  for (const r of rows) {
    byStage[r.stage] = r.c;
    total += r.c;
  }
  const avgRow = db
    .prepare('SELECT AVG(processing_ms) AS avg_ms FROM prospects WHERE processing_ms > 0')
    .get() as { avg_ms: number | null };
  const todayIst = getIstDayKey();
  const coldTodayRow = db
    .prepare(`SELECT COUNT(*) AS c FROM prospects WHERE dm_sent_at IS NOT NULL AND stage IN ('MESSAGE_SENT','WAITING_FOR_REPLY','REPLIED','INTERESTED','CALL_REQUESTED','CALL_BOOKED','FOLLOW_UP_PENDING') AND ${sqlIstDayExpr('dm_sent_at')} = ?`)
    .get(todayIst) as { c: number };
  const pendingApprovalRow = db
    .prepare("SELECT COUNT(*) AS c FROM prospects WHERE stage = 'MESSAGE_DRAFTED' AND approval_status = 'PENDING'")
    .get() as { c: number };
  const needsHumanRow = db
    .prepare("SELECT COUNT(*) AS c FROM prospects WHERE stage = 'NEEDS_HUMAN'")
    .get() as { c: number };
  const dueFollowupsRow = db
    .prepare("SELECT COUNT(*) AS c FROM prospects WHERE stage IN ('WAITING_FOR_REPLY', 'FOLLOW_UP_PENDING') AND followup_count < 1 AND next_followup_at IS NOT NULL AND datetime(next_followup_at) <= datetime('now')")
    .get() as { c: number };
  const dealValRow = db
    .prepare("SELECT COALESCE(SUM(deal_value), 0) AS total_val FROM prospects WHERE stage IN ('INTERESTED', 'CALL_REQUESTED', 'CALL_BOOKED', 'CLOSED')")
    .get() as { total_val: number };

  const queuedReady = (byStage.NEW || 0) + (byStage.DISCOVERED || 0) + (byStage.RESEARCHING || 0) + (byStage.QUALIFIED || 0) + (byStage.READY_FOR_OUTREACH || 0) + (byStage.WARMED_TOUCH_1 || 0);
  const contacted = (byStage.MESSAGE_SENT || 0) + (byStage.WAITING_FOR_REPLY || 0) + (byStage.REPLIED || 0) + (byStage.INTERESTED || 0) + (byStage.CALL_REQUESTED || 0) + (byStage.CALL_BOOKED || 0) + (byStage.FOLLOW_UP_PENDING || 0);
  const replied = (byStage.REPLIED || 0) + (byStage.INTERESTED || 0) + (byStage.CALL_REQUESTED || 0) + (byStage.CALL_BOOKED || 0);
  const interested = (byStage.INTERESTED || 0) + (byStage.CALL_REQUESTED || 0) + (byStage.CALL_BOOKED || 0);
  const inboxActionCount = (pendingApprovalRow?.c || 0) + (needsHumanRow?.c || 0) + (byStage.REPLIED || 0) + (byStage.INTERESTED || 0) + (byStage.CALL_REQUESTED || 0) + (dueFollowupsRow?.c || 0);

  return {
    total,
    byStage,
    queuedReady,
    warmedTouch1: byStage.WARMED_TOUCH_1 || 0,
    researched: (byStage.QUALIFIED || 0) + (byStage.READY_FOR_OUTREACH || 0) + (byStage.WARMED_TOUCH_1 || 0) + (byStage.MESSAGE_DRAFTED || 0) + contacted,
    qualified: (byStage.QUALIFIED || 0) + (byStage.READY_FOR_OUTREACH || 0),
    draftedPendingApproval: pendingApprovalRow,
    pendingApprovalCount: pendingApprovalRow?.c || 0,
    needsHumanCount: needsHumanRow?.c || 0,
    inboxActionCount,
    contacted,
    replied,
    interested,
    callsBooked: byStage.CALL_BOOKED || 0,
    followupsPending: byStage.FOLLOW_UP_PENDING || 0,
    followupsDueNow: dueFollowupsRow?.c || 0,
    pipelineValue: dealValRow?.total_val || 0,
    coldDmsToday: coldTodayRow.c,
    todayIstKey: todayIst,
    avgProcessingSec: avgRow.avg_ms ? Math.round(avgRow.avg_ms / 1000) : 0,
  };
}

export type DailyMetricField = 'likes' | 'comments' | 'cold_dms' | 'inbound_replies' | 'reels_watched' | 'follow_ups' | 'follows' | 'unfollows' | 'saves' | 'warmup_seconds';

export function getFleetUnfollowsToday(dayKey: string = getIstDayKey()): number {
  const db = getDb();
  const row = db
    .prepare('SELECT COALESCE(SUM(unfollows), 0) AS total FROM daily_metrics WHERE day_key = ?')
    .get(dayKey) as { total: number } | undefined;
  return row?.total || 0;
}

export function getAccountFollowsToday(accountId: string, dayKey: string = getIstDayKey()): number {
  const db = getDb();
  const row = db
    .prepare('SELECT COALESCE(follows, 0) AS c FROM daily_metrics WHERE account_id = ? AND day_key = ?')
    .get(accountId, dayKey) as { c: number } | undefined;
  return row?.c || 0;
}

export function getAccountUnfollowsToday(accountId: string, dayKey: string = getIstDayKey()): number {
  const db = getDb();
  const row = db
    .prepare('SELECT COALESCE(unfollows, 0) AS c FROM daily_metrics WHERE account_id = ? AND day_key = ?')
    .get(accountId, dayKey) as { c: number } | undefined;
  return row?.c || 0;
}

export function claimNextUnfollowProspect(accountId: string): ProspectRow | null {
  const db = getDb();
  const tx = db.transaction(() => {
    const row = db
      .prepare(`
        SELECT * FROM prospects
        WHERE followed_by_account_id = ?
          AND followed_at IS NOT NULL
          AND unfollowed_at IS NULL
          AND last_replied_at IS NULL
          AND unfollow_eligible_at IS NOT NULL
          AND datetime(unfollow_eligible_at) <= datetime('now')
          AND stage IN ('WAITING_FOR_REPLY', 'FOLLOW_UP_PENDING')
        ORDER BY datetime(unfollow_eligible_at) ASC
        LIMIT 1
      `)
      .get(accountId) as ProspectRow | undefined;
    return row ?? null;
  });
  return tx();
}

export function listHumanInterventionProspects(limit = 20): ProspectRow[] {
  const db = getDb();
  return db
    .prepare(`
      SELECT * FROM prospects
      WHERE stage = 'NEEDS_HUMAN'
      ORDER BY datetime(updated_at) DESC
      LIMIT ?
    `)
    .all(limit) as ProspectRow[];
}

export function recordDailyMetric(accountId: string, field: DailyMetricField, delta: number = 1, dayKey: string = getIstDayKey()): void {
  if (!accountId || !Number.isFinite(delta) || delta === 0) return;
  const db = getDb();
  db.prepare(`
    INSERT INTO daily_metrics (account_id, day_key, ${field}, updated_at)
    VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(account_id, day_key) DO UPDATE SET
      ${field} = daily_metrics.${field} + ?,
      updated_at = datetime('now')
  `).run(accountId, dayKey, delta, delta);
}

export function getReelsWatchedFromLogsByDay(dayKey: string): Map<string, number> {
  const db = getDb();
  const rows = db.prepare(`
    SELECT account_id, message FROM account_logs
    WHERE ${sqlIstDayExpr('created_at')} = ?
      AND (message LIKE 'Finished organic Reels scroll (%' OR message LIKE 'Watched % Reels')
  `).all(dayKey) as Array<{ account_id: string; message: string }>;
  const map = new Map<string, number>();
  for (const r of rows) {
    const m = r.message.match(/\((\d+)\s+Reels\)/) || r.message.match(/Watched\s+(\d+)\s+Reels/);
    if (m) {
      map.set(r.account_id, (map.get(r.account_id) || 0) + parseInt(m[1], 10));
    }
  }
  return map;
}

export function getCrmAnalytics(
  days: number = 14,
  range: '24h' | '7d' | '14d' | '30d' | 'all' = '14d'
): Record<string, any> {
  const db = getDb();
  const validRange = (['24h', '7d', '14d', '30d', 'all'] as const).includes(range) ? range : '14d';
  const todayKey = getIstDayKey();
  let effectiveDays = validRange === '7d' ? 7 : validRange === '30d' ? 30 : Math.max(1, days);
  if (validRange === 'all') {
    const earliest = db.prepare(`
      SELECT MIN(d) AS min_day FROM (
        SELECT MIN(day_key) AS d FROM daily_metrics
        UNION ALL
        SELECT MIN(day_key) AS d FROM account_sessions
      )
    `).get() as { min_day: string | null };
    if (earliest?.min_day) {
      const diff = Math.ceil((Date.parse(`${todayKey}T00:00:00+05:30`) - Date.parse(`${earliest.min_day}T00:00:00+05:30`)) / 86400000) + 1;
      effectiveDays = Math.max(7, Math.min(90, diff));
    }
  }
  const keys = getRecentIstDayKeys(effectiveDays);
  const yesterdayKey = keys.length >= 2 ? keys[keys.length - 2] : todayKey;

  const rows = db.prepare(`
    SELECT day_key,
           SUM(likes) AS likes,
           SUM(comments) AS comments,
           SUM(cold_dms) AS cold_dms,
           SUM(inbound_replies) AS inbound_replies,
           SUM(reels_watched) AS reels_watched,
           SUM(follow_ups) AS follow_ups,
           SUM(follows) AS follows,
           SUM(saves) AS saves,
           SUM(warmup_seconds) AS warmup_seconds
    FROM daily_metrics
    WHERE day_key >= ?
    GROUP BY day_key
  `).all(keys[0]) as Array<Record<string, any>>;

  const sesByDay = db.prepare(`
    SELECT day_key, COALESCE(SUM(duration_seconds), 0) AS sec
    FROM account_sessions
    WHERE day_key >= ?
    GROUP BY day_key
  `).all(keys[0]) as Array<{ day_key: string; sec: number }>;
  const sesDayMap = new Map<string, number>(sesByDay.map(r => [r.day_key, r.sec || 0]));

  const byDay = new Map<string, Record<string, any>>();
  for (const r of rows) byDay.set(r.day_key, r);

  // Compute exact reels watched per account today using Math.max(daily_metrics, account_logs)
  // so Overview "Reels watched today" always equals the sum of Accounts cards.
  const logReelsToday = getReelsWatchedFromLogsByDay(todayKey);
  const metricReelsTodayRows = db.prepare('SELECT account_id, reels_watched FROM daily_metrics WHERE day_key = ?')
    .all(todayKey) as Array<{ account_id: string; reels_watched: number }>;
  const metricReelsMap = new Map<string, number>(metricReelsTodayRows.map(r => [r.account_id, r.reels_watched || 0]));
  const allTodayReelsAccs = new Set([...metricReelsMap.keys(), ...logReelsToday.keys()]);
  let todayReelsAligned = 0;
  for (const accId of allTodayReelsAccs) {
    todayReelsAligned += Math.max(metricReelsMap.get(accId) || 0, logReelsToday.get(accId) || 0);
  }

  // Also include fresh live quotas for todayKey in case quota updates happened before metric backfill
  const quotaToday = db.prepare(`
    SELECT COALESCE(SUM(likes_today),0) AS likes,
           COALESCE(SUM(comments_today),0) AS comments,
           COALESCE(SUM(dms_today),0) AS dms
    FROM quotas WHERE last_reset_day = ?
  `).get(todayKey) as { likes: number; comments: number; dms: number };

  let cAct = 0, cLikes = 0, cReels = 0, cWarm = 0;
  const dailySeries = keys.map(k => {
    const r = byDay.get(k);
    const isToday = k === todayKey;
    const likes = isToday ? Math.max(r?.likes || 0, quotaToday.likes) : (r?.likes || 0);
    const comments = isToday ? Math.max(r?.comments || 0, quotaToday.comments) : (r?.comments || 0);
    const coldDms = r?.cold_dms || 0;
    const inboundReplies = r?.inbound_replies || 0;
    const reelsWatched = isToday ? Math.max(r?.reels_watched || 0, todayReelsAligned) : (r?.reels_watched || 0);
    const followUps = r?.follow_ups || 0;
    const follows = r?.follows || 0;
    const saves = r?.saves || 0;
    const warmSec = Math.max(r?.warmup_seconds || 0, sesDayMap.get(k) || 0);
    const warmupMinutes = Math.round(warmSec / 60);
    const totalActions = likes + comments + coldDms + inboundReplies + reelsWatched + saves + follows;
    cAct += totalActions;
    cLikes += likes;
    cReels += reelsWatched;
    cWarm += warmupMinutes;
    return {
      key: k,
      dayKey: k,
      label: isToday ? 'Today' : k.slice(5), // MM-DD
      fullLabel: isToday ? `Today (${k})` : k,
      likes,
      comments,
      coldDms,
      inboundReplies,
      reelsWatched,
      followUps,
      follows,
      saves,
      warmupMinutes,
      totalActions,
      cumulativeActions: cAct,
      cumulativeLikes: cLikes,
      cumulativeReels: cReels,
      cumulativeWarmupMinutes: cWarm,
    };
  });

  let series: Array<Record<string, any>> = dailySeries;
  if (validRange === '24h') {
    const hourKeys = getRecentIstHourKeys(24);
    const hMap = new Map<string, Record<string, any>>();
    for (const hk of hourKeys) {
      const hh = hk.slice(11, 13);
      hMap.set(hk, {
        key: hk,
        dayKey: hk.slice(0, 10),
        label: `${hh}:00`,
        fullLabel: `${hk.slice(5, 10)} ${hh}:00 IST`,
        likes: 0, comments: 0, saves: 0, follows: 0, coldDms: 0, inboundReplies: 0, reelsWatched: 0, warmupMinutes: 0, totalActions: 0,
      });
    }
    const intRows = db.prepare(`
      SELECT ${sqlIstHourExpr('interacted_at')} AS hk, action_type, COUNT(*) AS c
      FROM interactions
      WHERE datetime(interacted_at) >= datetime('now', '-25 hours')
      GROUP BY hk, action_type
    `).all() as Array<{ hk: string; action_type: string; c: number }>;
    for (const r of intRows) {
      const b = hMap.get(r.hk);
      if (!b) continue;
      if (r.action_type === 'LIKE') b.likes += r.c;
      else if (r.action_type === 'COMMENT') b.comments += r.c;
      else if (r.action_type === 'SAVE') b.saves += r.c;
      else if (r.action_type === 'FOLLOW') b.follows += r.c;
      else if (r.action_type === 'COLD_DM') b.coldDms += r.c;
    }

    const logs24 = db.prepare(`
      SELECT message, created_at FROM account_logs
      WHERE datetime(created_at) >= datetime('now', '-25 hours')
    `).all() as Array<{ message: string; created_at: string }>;
    const logLikes = new Map<string, number>();
    const logComments = new Map<string, number>();
    const logSaves = new Map<string, number>();
    for (const l of logs24) {
      const parsed = parseLogActionEntry(l.message);
      if (!parsed) continue;
      const hk = getIstHourKey(new Date(toUtcIso(l.created_at)));
      const b = hMap.get(hk);
      if (!b) continue;
      if (parsed.type === 'REELS') b.reelsWatched += parsed.count;
      else if (parsed.type === 'LIKE') logLikes.set(hk, (logLikes.get(hk) || 0) + 1);
      else if (parsed.type === 'COMMENT') logComments.set(hk, (logComments.get(hk) || 0) + 1);
      else if (parsed.type === 'SAVE') logSaves.set(hk, (logSaves.get(hk) || 0) + 1);
    }
    for (const [hk, b] of hMap.entries()) {
      b.likes = Math.max(b.likes, logLikes.get(hk) || 0);
      b.comments = Math.max(b.comments, logComments.get(hk) || 0);
      b.saves = Math.max(b.saves, logSaves.get(hk) || 0);
    }

    const dmRows24 = db.prepare(`
      SELECT dm_sent_at, last_replied_at FROM prospects
      WHERE (dm_sent_at IS NOT NULL AND datetime(dm_sent_at) >= datetime('now', '-25 hours'))
         OR (last_replied_at IS NOT NULL AND datetime(last_replied_at) >= datetime('now', '-25 hours'))
    `).all() as Array<{ dm_sent_at?: string | null; last_replied_at?: string | null }>;
    for (const p of dmRows24) {
      if (p.dm_sent_at) {
        const b = hMap.get(getIstHourKey(new Date(toUtcIso(p.dm_sent_at))));
        if (b) b.coldDms += 1;
      }
      if (p.last_replied_at) {
        const b = hMap.get(getIstHourKey(new Date(toUtcIso(p.last_replied_at))));
        if (b) b.inboundReplies += 1;
      }
    }

    const ses24 = db.prepare(`
      SELECT started_at, ended_at, duration_seconds, status FROM account_sessions
      WHERE datetime(started_at) >= datetime('now', '-30 hours') OR status = 'ACTIVE'
    `).all() as Array<{ started_at: string; ended_at: string | null; duration_seconds: number; status: string }>;
    const sesWindows = ses24.map(s => ({
      startMs: Date.parse(toUtcIso(s.started_at)),
      endMs: s.status === 'ACTIVE'
        ? Date.now()
        : (s.ended_at ? Date.parse(toUtcIso(s.ended_at)) : Date.parse(toUtcIso(s.started_at)) + (s.duration_seconds || 0) * 1000),
    }));
    for (const hk of hourKeys) {
      const b = hMap.get(hk)!;
      const hStart = Date.parse(`${hk}:00:00+05:30`);
      const hEnd = hStart + 3600_000;
      let sec = 0;
      for (const s of sesWindows) {
        const os = Math.max(hStart, s.startMs);
        const oe = Math.min(hEnd, Math.max(s.startMs, s.endMs));
        if (oe > os) sec += (oe - os) / 1000;
      }
      b.warmupMinutes = Math.round(sec / 60);
    }

    let hcAct = 0, hcLikes = 0, hcReels = 0, hcWarm = 0;
    series = hourKeys.map(hk => {
      const b = hMap.get(hk)!;
      b.totalActions = b.likes + b.comments + b.saves + b.follows + b.coldDms + b.inboundReplies + b.reelsWatched;
      hcAct += b.totalActions;
      hcLikes += b.likes;
      hcReels += b.reelsWatched;
      hcWarm += b.warmupMinutes;
      return {
        ...b,
        cumulativeActions: hcAct,
        cumulativeLikes: hcLikes,
        cumulativeReels: hcReels,
        cumulativeWarmupMinutes: hcWarm,
      };
    });
  }

  const lifetimeRow = db.prepare(`
    SELECT COALESCE(SUM(likes),0) AS likes,
           COALESCE(SUM(comments),0) AS comments,
           COALESCE(SUM(cold_dms),0) AS cold_dms,
           COALESCE(SUM(inbound_replies),0) AS inbound_replies,
           COALESCE(SUM(reels_watched),0) AS reels_watched,
           COALESCE(SUM(follow_ups),0) AS follow_ups,
           COALESCE(SUM(follows),0) AS follows,
           COALESCE(SUM(saves),0) AS saves
    FROM daily_metrics
  `).get() as Record<string, number>;

  const perAccountRows = db.prepare(`
    SELECT account_id,
           SUM(likes) AS lifetimeLikes,
           SUM(comments) AS lifetimeComments,
           SUM(cold_dms) AS lifetimeColdDms,
           SUM(inbound_replies) AS lifetimeReplies,
           SUM(reels_watched) AS lifetimeReels
    FROM daily_metrics
    GROUP BY account_id
  `).all() as Array<Record<string, any>>;

  const pStats = getProspectStats();
  const byStage = pStats.byStage || {};
  const funnel = [
    { key: 'QUEUED', label: 'New Leads', count: pStats.queuedReady || 0 },
    { key: 'DRAFTED', label: 'Drafts Ready', count: (byStage.MESSAGE_DRAFTED || 0) },
    { key: 'CONTACTED', label: 'Contacted', count: pStats.contacted || 0 },
    { key: 'REPLIED', label: 'Replied', count: pStats.replied || 0 },
    { key: 'INTERESTED', label: 'Interested', count: pStats.interested || 0 },
    { key: 'CALL_BOOKED', label: 'Calls Booked', count: pStats.callsBooked || 0 },
  ];

  const todayEntry = dailySeries.find(s => s.dayKey === todayKey) || { likes: 0, comments: 0, coldDms: 0, inboundReplies: 0, reelsWatched: 0 };
  const yesterdayEntry = dailySeries.find(s => s.dayKey === yesterdayKey) || { likes: 0, comments: 0, coldDms: 0, inboundReplies: 0, reelsWatched: 0 };

  return {
    todayIstKey: todayKey,
    yesterdayIstKey: yesterdayKey,
    range: validRange,
    today: todayEntry,
    yesterday: yesterdayEntry,
    lifetime: {
      likes: Math.max(lifetimeRow.likes || 0, todayEntry.likes),
      comments: Math.max(lifetimeRow.comments || 0, todayEntry.comments),
      coldDms: Math.max(lifetimeRow.cold_dms || 0, pStats.contacted || 0),
      inboundReplies: lifetimeRow.inbound_replies || 0,
      reelsWatched: Math.max(lifetimeRow.reels_watched || 0, todayEntry.reelsWatched),
      followUps: lifetimeRow.follow_ups || 0,
      follows: lifetimeRow.follows || 0,
      saves: lifetimeRow.saves || 0,
    },
    series,
    funnel,
    perAccount: perAccountRows,
  };
}

export function exportProspectsCsvString(): string {
  const rows = listProspects({ limit: 5000 });
  const esc = (v: any) => `"${String(v ?? '').replace(/\r?\n/g, ' ').replace(/"/g, '""')}"`;
  const header = [
    'username', 'full_name', 'source', 'category', 'niche', 'followers', 'stage', 'priority', 'score', 'assigned_account',
    'entry_point', 'opportunity', 'deal_value', 'first_messaged_at', 'followup_due_at', 'last_replied_at',
    'sent_message', 'draft_message', 'notes', 'profile_url',
  ].join(',');
  const lines = rows.map(p => [
    esc(p.username),
    esc(p.full_name || ''),
    esc(p.source || 'manual'),
    esc(p.category || 'General Coaching'),
    esc(p.niche || ''),
    esc(p.followers || ''),
    esc(p.stage),
    esc(p.priority),
    esc(p.score),
    esc(p.assigned_account_id || ''),
    esc(p.entry_point || ''),
    esc(p.opportunity || ''),
    esc(p.deal_value || 0),
    esc(p.dm_sent_at || ''),
    esc(p.next_followup_at || ''),
    esc(p.last_replied_at || ''),
    esc(p.sent_message || ''),
    esc(p.draft_message || ''),
    esc(p.notes || ''),
    esc(p.profile_url || `https://www.instagram.com/${p.username}/`),
  ].join(','));
  return [header, ...lines].join('\n');
}

/**
 * Atomically claim the next available prospect for an account inside a SQLite
 * transaction so concurrent workers NEVER pick the same prospect.
 */
export function claimNextProspect(accountId: string, opts: { allowApproved?: boolean } = {}): ProspectRow | null {
  const db = getDb();
  const allowApproved = opts.allowApproved !== false;
  const tx = db.transaction((): ProspectRow | null => {
    const sql = allowApproved
      ? `SELECT * FROM prospects
         WHERE (
           (stage = 'MESSAGE_DRAFTED' AND approval_status = 'APPROVED' AND (assigned_account_id IS NULL OR assigned_account_id = ?))
           OR (stage IN ('READY_FOR_OUTREACH', 'QUALIFIED', 'NEW') AND (assigned_account_id IS NULL OR assigned_account_id = ?))
         )
         ORDER BY
           CASE WHEN stage = 'MESSAGE_DRAFTED' THEN 0 ELSE 1 END ASC,
           CASE priority WHEN 'HIGH' THEN 0 WHEN 'MEDIUM' THEN 1 WHEN 'LOW' THEN 2 ELSE 3 END ASC,
           score DESC,
           created_at ASC
         LIMIT 1`
      : `SELECT * FROM prospects
         WHERE stage IN ('READY_FOR_OUTREACH', 'QUALIFIED', 'NEW')
           AND (assigned_account_id IS NULL OR assigned_account_id = ?)
         ORDER BY
           CASE priority WHEN 'HIGH' THEN 0 WHEN 'MEDIUM' THEN 1 WHEN 'LOW' THEN 2 ELSE 3 END ASC,
           score DESC,
           created_at ASC
         LIMIT 1`;
    const row = (allowApproved
      ? db.prepare(sql).get(accountId, accountId)
      : db.prepare(sql).get(accountId)) as ProspectRow | undefined;

    if (!row) return null;

    db.prepare(
      `UPDATE prospects
       SET assigned_account_id = ?,
           stage = CASE WHEN stage = 'MESSAGE_DRAFTED' THEN 'MESSAGE_DRAFTED' ELSE 'ENGAGEMENT_COMPLETED' END,
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(accountId, row.id);

    return row;
  });

  return tx();
}

/**
 * Atomically claim a prospect that finished Touch 1 warmup (follow + engagement)
 * and has crossed its cooldown window (`touch2_eligible_at <= now`) so the
 * SAME assigned account returns ~18-26h later to send Message 1.
 */
export function claimNextTouch2Prospect(accountId: string): ProspectRow | null {
  const db = getDb();
  const tx = db.transaction((): ProspectRow | null => {
    const row = db
      .prepare(
        `SELECT * FROM prospects
         WHERE stage = 'WARMED_TOUCH_1'
           AND assigned_account_id = ?
           AND touch2_eligible_at IS NOT NULL
           AND datetime(touch2_eligible_at) <= datetime('now')
         ORDER BY
           CASE priority WHEN 'HIGH' THEN 0 WHEN 'MEDIUM' THEN 1 WHEN 'LOW' THEN 2 ELSE 3 END ASC,
           score DESC,
           datetime(touch2_eligible_at) ASC
         LIMIT 1`
      )
      .get(accountId) as ProspectRow | undefined;

    if (!row) return null;

    db.prepare(
      `UPDATE prospects
       SET stage = 'ENGAGEMENT_COMPLETED',
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(row.id);

    return row;
  });

  return tx();
}

interface ParsedLogAction {
  type: string;
  count: number;
  source: string;
  detail: string;
  targetUsername: string | null;
  targetUrl: string | null;
  postId: string | null;
}

function parseLogActionEntry(message: string): ParsedLogAction | null {
  if (!message) return null;
  let m = message.match(/Watched\s+(\d+)\s+Reels/i) || message.match(/Finished organic Reels scroll\s*\((\d+)\s+Reels\)/i);
  if (m) {
    return {
      type: 'REELS',
      count: parseInt(m[1], 10) || 1,
      source: 'Reels',
      detail: message,
      targetUsername: null,
      targetUrl: 'https://www.instagram.com/reels/',
      postId: null,
    };
  }
  m = message.match(/Liked target post\s+\/p\/([A-Za-z0-9_-]+)\s+by\s+@([A-Za-z0-9_.]+)/i);
  if (m) {
    return {
      type: 'LIKE',
      count: 1,
      source: 'Target Post',
      detail: message,
      targetUsername: m[2],
      targetUrl: `https://www.instagram.com/p/${m[1]}/`,
      postId: m[1],
    };
  }
  m = message.match(/Liked post by\s+@([A-Za-z0-9_.]+)/i);
  if (m) {
    const cleanUser = m[1] === 'creator' || m[1] === 'someone' ? null : m[1];
    return {
      type: 'LIKE',
      count: 1,
      source: 'Reels / Explore',
      detail: message,
      targetUsername: cleanUser,
      targetUrl: cleanUser ? `https://www.instagram.com/${cleanUser}/` : null,
      postId: null,
    };
  }
  if (/Liked a home feed post/i.test(message)) {
    return {
      type: 'LIKE',
      count: 1,
      source: 'Home Feed',
      detail: 'Liked post on Home Feed',
      targetUsername: null,
      targetUrl: 'https://www.instagram.com/',
      postId: null,
    };
  }
  m = message.match(/Commented on\s+(?:target post\s+\/p\/([A-Za-z0-9_-]+)|@([A-Za-z0-9_.]+))/i);
  if (m) {
    const postId = m[1] || null;
    const uname = m[2] && m[2] !== 'creator' && m[2] !== 'someone' ? m[2] : null;
    return {
      type: 'COMMENT',
      count: 1,
      source: postId ? 'Target Post' : 'Reels / Explore',
      detail: message,
      targetUsername: uname,
      targetUrl: postId ? `https://www.instagram.com/p/${postId}/` : (uname ? `https://www.instagram.com/${uname}/` : null),
      postId,
    };
  }
  if (/Saved post for organic engagement/i.test(message)) {
    return {
      type: 'SAVE',
      count: 1,
      source: 'Reels / Feed',
      detail: 'Bookmarked post during browsing',
      targetUsername: null,
      targetUrl: null,
      postId: null,
    };
  }
  m = message.match(/Finished home feed scroll\s*\((\d+)\s+bursts\)/i);
  if (m) {
    return {
      type: 'HOME_FEED',
      count: 1,
      source: 'Home Feed',
      detail: message,
      targetUsername: null,
      targetUrl: 'https://www.instagram.com/',
      postId: null,
    };
  }
  m = message.match(/Watched\s+(\d+)\s+story slide/i);
  if (m) {
    return {
      type: 'STORY_VIEW',
      count: parseInt(m[1], 10) || 1,
      source: 'Stories',
      detail: message,
      targetUsername: null,
      targetUrl: 'https://www.instagram.com/',
      postId: null,
    };
  }
  return null;
}

/**
 * Reconstruct historical warmup session windows and stats.json shortcodes once cleanly.
 * Runs inside migration transaction and skips clusters overlapping last_session_started_at.
 */
function backfillHistoricalAccountTelemetry(db: Database.Database): void {
  try {
    const flag = db.prepare("SELECT value FROM pipeline_settings WHERE key = 'telemetry_backfilled_v2'").get() as { value: string } | undefined;
    if (flag?.value === '1') return;

    const todayIst = getIstDayKey();

    // Clean any zero-duration completed phantom sessions and fix historical stats.json stamps from today
    db.prepare("DELETE FROM account_sessions WHERE duration_seconds <= 0 AND status != 'ACTIVE'").run();
    db.prepare(`
      UPDATE interactions
      SET interacted_at = '2026-12-16 12:00:00'
      WHERE detail = 'Historical post interaction' AND ${sqlIstDayExpr('interacted_at')} >= ?
    `).run(todayIst);

    const accounts = db.prepare(
      'SELECT id, last_session_started_at, warmup_started_at, COALESCE(total_warmup_seconds, 0) AS total_warmup_seconds FROM accounts'
    ).all() as Array<{ id: string; last_session_started_at?: string | null; warmup_started_at?: string | null; total_warmup_seconds: number }>;

    const insSes = db.prepare(`
      INSERT OR IGNORE INTO account_sessions (id, account_id, day_key, started_at, ended_at, duration_seconds, status)
      VALUES (?, ?, ?, ?, ?, ?, 'HISTORICAL')
    `);
    const upsertDayWarmup = db.prepare(`
      INSERT INTO daily_metrics (account_id, day_key, warmup_seconds, updated_at)
      VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT(account_id, day_key) DO UPDATE SET
        warmup_seconds = CASE
          WHEN daily_metrics.warmup_seconds < excluded.warmup_seconds THEN excluded.warmup_seconds
          ELSE daily_metrics.warmup_seconds
        END
    `);

    const nowMs = Date.now();
    for (const acc of accounts) {
      const existingSes = db.prepare(
        'SELECT started_at, ended_at, duration_seconds, status FROM account_sessions WHERE account_id = ?'
      ).all(acc.id) as Array<{ started_at: string; ended_at: string | null; duration_seconds: number; status: string }>;

      const sesRanges = existingSes.map(s => ({
        sMs: Date.parse(toUtcIso(s.started_at)),
        eMs: s.ended_at ? Date.parse(toUtcIso(s.ended_at)) : Date.parse(toUtcIso(s.started_at)) + (s.duration_seconds || 0) * 1000,
      }));

      const logs = db.prepare(
        'SELECT id, created_at FROM account_logs WHERE account_id = ? ORDER BY id ASC'
      ).all(acc.id) as Array<{ id: number; created_at: string }>;

      const dayWarmupSums = new Map<string, number>();

      if (logs.length > 0) {
        const clusters: Array<{ startMs: number; endMs: number }> = [];
        let curStart = Date.parse(toUtcIso(logs[0].created_at));
        let curEnd = curStart;
        for (let i = 1; i < logs.length; i++) {
          const t = Date.parse(toUtcIso(logs[i].created_at));
          if (!isNaN(t) && !isNaN(curEnd) && t - curEnd >= 0 && t - curEnd <= 35 * 60 * 1000) {
            curEnd = t;
          } else {
            clusters.push({ startMs: curStart, endMs: curEnd });
            curStart = curEnd = t;
          }
        }
        clusters.push({ startMs: curStart, endMs: curEnd });

        for (const cl of clusters) {
          if (isNaN(cl.startMs) || isNaN(cl.endMs)) continue;
          // Skip cluster only if still active very recently or already overlaps a tracked session
          if (nowMs - cl.endMs < 90_000) continue;
          const overlaps = sesRanges.some(r => cl.startMs <= r.eMs + 90_000 && cl.endMs >= r.sMs - 90_000);
          if (overlaps) continue;

          const durSec = Math.max(60, Math.round((cl.endMs - cl.startMs) / 1000));
          const startIso = new Date(cl.startMs).toISOString();
          const endIso = new Date(cl.endMs).toISOString();
          const dayKey = getIstDayKey(new Date(cl.startMs));
          const sesId = `ses_hist_${acc.id}_${cl.startMs}`;

          insSes.run(sesId, acc.id, dayKey, startIso, endIso, durSec);
          sesRanges.push({ sMs: cl.startMs, eMs: cl.endMs });
        }
      }

      // Sync daily_metrics warmup_seconds and accounts.total_warmup_seconds cleanly from non-active sessions
      const allByDay = db.prepare(`
        SELECT day_key, COALESCE(SUM(duration_seconds), 0) AS sec
        FROM account_sessions
        WHERE account_id = ? AND status != 'ACTIVE'
        GROUP BY day_key
      `).all(acc.id) as Array<{ day_key: string; sec: number }>;

      let totalNonActive = 0;
      for (const r of allByDay) {
        dayWarmupSums.set(r.day_key, r.sec);
        totalNonActive += r.sec;
        upsertDayWarmup.run(acc.id, r.day_key, r.sec);
      }
      if (totalNonActive > acc.total_warmup_seconds) {
        db.prepare('UPDATE accounts SET total_warmup_seconds = ? WHERE id = ?').run(totalNonActive, acc.id);
      }

      // Import historical shortcodes from stats.json anchored safely before today
      const statsPath = path.join(getDataDir(), acc.id, 'stats.json');
      if (fs.existsSync(statsPath)) {
        try {
          const statObj = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
          const fallbackIso = '2026-12-16 12:00:00';
          const posts = Array.isArray(statObj?.interactedPosts) ? statObj.interactedPosts : [];
          const insPost = db.prepare(`
            INSERT OR IGNORE INTO interactions (account_id, post_id, action_type, interacted_at, target_url, source, detail)
            VALUES (?, ?, 'LIKE', ?, ?, 'Explore / Feed', 'Historical post interaction')
          `);
          for (const rawCode of posts) {
            const code = String(rawCode || '').trim();
            if (/^[A-Za-z0-9_-]{5,}$/.test(code) && !/unresolved/i.test(code)) {
              insPost.run(acc.id, code, fallbackIso, `https://www.instagram.com/p/${code}/`);
            }
          }
        } catch (_) {}
      }
    }

    db.prepare(`
      INSERT INTO pipeline_settings (key, value, updated_at)
      VALUES ('telemetry_backfilled_v2', '1', datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = datetime('now')
    `).run();
  } catch (_) {}
}

/**
 * Compute authoritative warmup breakdown for an account (this session, today IST, all-time total).
 */
export function getAccountWarmupBreakdown(
  accountId: string,
  todayKey: string,
  isWorkerRunning: boolean,
  liveSessionStartedAt: string | null,
  liveWorkerBaseSec?: number
): {
  sessionElapsedSec: number;
  todayBaseSec: number;
  todayElapsedSec: number;
  totalWarmupBaseSec: number;
  totalWarmupSec: number;
  sessionsCount: number;
} {
  const db = getDb();
  const dbAcc = db.prepare('SELECT COALESCE(total_warmup_seconds, 0) AS total FROM accounts WHERE id = ?')
    .get(accountId) as { total: number } | undefined;
  const dbTotalSec = dbAcc?.total || 0;

  const nonActiveAll = db.prepare(`
    SELECT COALESCE(SUM(duration_seconds), 0) AS s, COUNT(*) AS c
    FROM account_sessions
    WHERE account_id = ? AND status != 'ACTIVE'
  `).get(accountId) as { s: number; c: number };

  const nonActiveToday = db.prepare(`
    SELECT COALESCE(SUM(duration_seconds), 0) AS s
    FROM account_sessions
    WHERE account_id = ? AND day_key = ? AND status != 'ACTIVE'
  `).get(accountId, todayKey) as { s: number };

  const totalSessionsRow = db.prepare('SELECT COUNT(*) AS c FROM account_sessions WHERE account_id = ?')
    .get(accountId) as { c: number };

  const dayMetricRow = db.prepare('SELECT COALESCE(warmup_seconds, 0) AS w FROM daily_metrics WHERE account_id = ? AND day_key = ?')
    .get(accountId, todayKey) as { w: number } | undefined;

  const sessionElapsedSec = isWorkerRunning && liveSessionStartedAt
    ? Math.max(0, Math.floor((Date.now() - Date.parse(liveSessionStartedAt)) / 1000))
    : 0;

  // Exclude active live window if its started_at is already covered by liveSessionStartedAt
  const nonActiveBeforeLive = isWorkerRunning && liveSessionStartedAt
    ? (db.prepare(`
        SELECT COALESCE(SUM(duration_seconds), 0) AS s
        FROM account_sessions
        WHERE account_id = ? AND status != 'ACTIVE' AND started_at < ?
      `).get(accountId, liveSessionStartedAt) as { s: number }).s
    : nonActiveAll.s;

  const nonActiveTodayBeforeLive = isWorkerRunning && liveSessionStartedAt
    ? (db.prepare(`
        SELECT COALESCE(SUM(duration_seconds), 0) AS s
        FROM account_sessions
        WHERE account_id = ? AND day_key = ? AND status != 'ACTIVE' AND started_at < ?
      `).get(accountId, todayKey, liveSessionStartedAt) as { s: number }).s
    : nonActiveToday.s;

  const totalWarmupBaseSec = isWorkerRunning
    ? Math.max(liveWorkerBaseSec ?? 0, nonActiveBeforeLive, Math.max(0, dbTotalSec - sessionElapsedSec))
    : Math.max(dbTotalSec, nonActiveAll.s);

  const todayBaseSec = isWorkerRunning
    ? Math.max(nonActiveTodayBeforeLive, Math.max(0, (dayMetricRow?.w || 0) - sessionElapsedSec))
    : Math.max(dayMetricRow?.w || 0, nonActiveToday.s);

  const liveSessionDay = isWorkerRunning && liveSessionStartedAt ? getIstDayKey(new Date(liveSessionStartedAt)) : todayKey;
  const todayActiveAdd = isWorkerRunning && liveSessionDay === todayKey ? sessionElapsedSec : 0;

  return {
    sessionElapsedSec,
    todayBaseSec,
    todayElapsedSec: todayBaseSec + todayActiveAdd,
    totalWarmupBaseSec,
    totalWarmupSec: totalWarmupBaseSec + sessionElapsedSec,
    sessionsCount: totalSessionsRow?.c || (dbTotalSec > 0 ? 1 : 0),
  };
}

/**
 * Full individual account analytics payload powering the stock-market chart, session duration windows,
 * source mix breakdown, and filterable post/profile interaction feed.
 */
export function getAccountAnalytics(
  accountId: string,
  range: '24h' | '7d' | '14d' | '30d' | 'all' = '14d',
  runtimeOpts?: { isRunning?: boolean; liveSessionStartedAt?: string | null; liveWorkerBaseSec?: number }
): Record<string, any> {
  const db = getDb();
  const validRange = (['24h', '7d', '14d', '30d', 'all'] as const).includes(range) ? range : '14d';
  const todayKey = getIstDayKey();
  const warmup = getAccountWarmupBreakdown(
    accountId,
    todayKey,
    !!runtimeOpts?.isRunning,
    runtimeOpts?.liveSessionStartedAt || null,
    runtimeOpts?.liveWorkerBaseSec
  );

  // Load raw interactions, contacted prospects, logs, and daily_metrics for this account
  const interactions = db.prepare(`
    SELECT account_id, post_id, action_type, interacted_at, target_username, target_url, source, detail
    FROM interactions
    WHERE account_id = ?
    ORDER BY interacted_at DESC
    LIMIT 600
  `).all(accountId) as InteractionRow[];

  const contactedProspects = db.prepare(`
    SELECT id, username, full_name, profile_url, stage, entry_point, sent_message, draft_message,
           dm_sent_at, last_replied_at, updated_at, created_at
    FROM prospects
    WHERE assigned_account_id = ?
    ORDER BY COALESCE(dm_sent_at, updated_at) DESC
    LIMIT 300
  `).all(accountId) as Array<Record<string, any>>;

  const logRows = db.prepare(`
    SELECT id, level, message, created_at
    FROM account_logs
    WHERE account_id = ?
    ORDER BY id DESC
    LIMIT 1200
  `).all(accountId) as Array<{ id: number; level: string; message: string; created_at: string }>;

  const sessionRows = db.prepare(`
    SELECT id, day_key, started_at, ended_at, duration_seconds, status
    FROM account_sessions
    WHERE account_id = ?
    ORDER BY started_at DESC
    LIMIT 40
  `).all(accountId) as AccountSessionRow[];

  // Today summary aligned identically with /api/accounts
  const quotaRow = db.prepare('SELECT * FROM quotas WHERE account_id = ? AND last_reset_day = ?')
    .get(accountId, todayKey) as QuotaRow | undefined;
  const dmTodayRow = db.prepare(`
    SELECT * FROM daily_metrics WHERE account_id = ? AND day_key = ?
  `).get(accountId, todayKey) as Record<string, any> | undefined;
  const reelsFromLogsToday = getReelsWatchedFromLogsByDay(todayKey).get(accountId) || 0;
  const coldDmsTodayFromProspects = db.prepare(`
    SELECT COUNT(*) AS c FROM prospects
    WHERE assigned_account_id = ?
      AND stage IN ('MESSAGE_SENT','WAITING_FOR_REPLY','REPLIED','INTERESTED','CALL_REQUESTED','CALL_BOOKED','FOLLOW_UP_PENDING')
      AND ${sqlIstDayExpr('COALESCE(dm_sent_at, updated_at)')} = ?
  `).get(accountId, todayKey) as { c: number };

  const todaySummary = {
    likes: Math.max(quotaRow?.likes_today || 0, dmTodayRow?.likes || 0),
    comments: Math.max(quotaRow?.comments_today || 0, dmTodayRow?.comments || 0),
    coldDms: Math.max(dmTodayRow?.cold_dms || 0, coldDmsTodayFromProspects?.c || 0),
    inboundReplies: dmTodayRow?.inbound_replies || 0,
    reelsWatched: Math.max(dmTodayRow?.reels_watched || 0, reelsFromLogsToday),
    saves: dmTodayRow?.saves || 0,
    follows: dmTodayRow?.follows || 0,
    warmupSec: warmup.todayElapsedSec,
  };
  const todayTotalActions =
    todaySummary.likes + todaySummary.comments + todaySummary.coldDms + todaySummary.inboundReplies + todaySummary.saves + todaySummary.follows + todaySummary.reelsWatched;

  const lifeRow = db.prepare(`
    SELECT COALESCE(SUM(likes),0) AS likes,
           COALESCE(SUM(comments),0) AS comments,
           COALESCE(SUM(cold_dms),0) AS coldDms,
           COALESCE(SUM(inbound_replies),0) AS inboundReplies,
           COALESCE(SUM(reels_watched),0) AS reelsWatched,
           COALESCE(SUM(follow_ups),0) AS followUps,
           COALESCE(SUM(follows),0) AS follows,
           COALESCE(SUM(saves),0) AS saves
    FROM daily_metrics WHERE account_id = ?
  `).get(accountId) as Record<string, number>;

  const contactedAllCount = db.prepare(`
    SELECT COUNT(*) AS c FROM prospects
    WHERE assigned_account_id = ?
      AND stage IN ('MESSAGE_SENT','WAITING_FOR_REPLY','REPLIED','INTERESTED','CALL_REQUESTED','CALL_BOOKED','FOLLOW_UP_PENDING')
  `).get(accountId) as { c: number };

  const allTimeSummary = {
    likes: Math.max(lifeRow.likes || 0, todaySummary.likes),
    comments: Math.max(lifeRow.comments || 0, todaySummary.comments),
    coldDms: Math.max(lifeRow.coldDms || 0, contactedAllCount?.c || 0),
    inboundReplies: lifeRow.inboundReplies || 0,
    reelsWatched: Math.max(lifeRow.reelsWatched || 0, todaySummary.reelsWatched),
    saves: lifeRow.saves || 0,
    follows: lifeRow.follows || 0,
    warmupSec: warmup.totalWarmupSec,
    sessionsCount: warmup.sessionsCount,
  };
  const allTimeTotalActions =
    allTimeSummary.likes + allTimeSummary.comments + allTimeSummary.coldDms + allTimeSummary.inboundReplies + allTimeSummary.saves + allTimeSummary.follows + allTimeSummary.reelsWatched;

  // --- Build Chart Series ---
  type SeriesPoint = {
    key: string;
    label: string;
    fullLabel: string;
    likes: number;
    comments: number;
    saves: number;
    follows: number;
    coldDms: number;
    inboundReplies: number;
    reelsWatched: number;
    warmupMinutes: number;
    totalActions: number;
    cumulativeActions: number;
    cumulativeLikes: number;
    cumulativeReels: number;
    cumulativeWarmupMinutes: number;
  };

  let series: SeriesPoint[] = [];

  if (validRange === '24h') {
    const hourKeys = getRecentIstHourKeys(24);
    const buckets = new Map<string, Omit<SeriesPoint, 'cumulativeActions' | 'cumulativeLikes' | 'cumulativeReels' | 'cumulativeWarmupMinutes'>>();
    for (const hk of hourKeys) {
      const hh = hk.slice(11, 13);
      buckets.set(hk, {
        key: hk,
        label: `${hh}:00`,
        fullLabel: `${hk.slice(5, 10)} ${hh}:00 IST`,
        likes: 0,
        comments: 0,
        saves: 0,
        follows: 0,
        coldDms: 0,
        inboundReplies: 0,
        reelsWatched: 0,
        warmupMinutes: 0,
        totalActions: 0,
      });
    }

    const intByHour = db.prepare(`
      SELECT ${sqlIstHourExpr('interacted_at')} AS hk, action_type, COUNT(*) AS c
      FROM interactions
      WHERE account_id = ? AND datetime(interacted_at) >= datetime('now', '-25 hours')
      GROUP BY hk, action_type
    `).all(accountId) as Array<{ hk: string; action_type: string; c: number }>;

    const logLikesByHour = new Map<string, number>();
    const logCommentsByHour = new Map<string, number>();
    const logSavesByHour = new Map<string, number>();

    for (const r of logRows) {
      const parsed = parseLogActionEntry(r.message);
      if (!parsed) continue;
      const hk = getIstHourKey(new Date(toUtcIso(r.created_at)));
      const b = buckets.get(hk);
      if (!b) continue;
      if (parsed.type === 'REELS') b.reelsWatched += parsed.count;
      else if (parsed.type === 'LIKE') logLikesByHour.set(hk, (logLikesByHour.get(hk) || 0) + 1);
      else if (parsed.type === 'COMMENT') logCommentsByHour.set(hk, (logCommentsByHour.get(hk) || 0) + 1);
      else if (parsed.type === 'SAVE') logSavesByHour.set(hk, (logSavesByHour.get(hk) || 0) + 1);
    }

    for (const r of intByHour) {
      const b = buckets.get(r.hk);
      if (!b) continue;
      if (r.action_type === 'LIKE') b.likes += r.c;
      else if (r.action_type === 'COMMENT') b.comments += r.c;
      else if (r.action_type === 'SAVE') b.saves += r.c;
      else if (r.action_type === 'FOLLOW') b.follows += r.c;
      else if (r.action_type === 'COLD_DM') b.coldDms += r.c;
    }

    for (const [hk, b] of buckets.entries()) {
      b.likes = Math.max(b.likes, logLikesByHour.get(hk) || 0);
      b.comments = Math.max(b.comments, logCommentsByHour.get(hk) || 0);
      b.saves = Math.max(b.saves, logSavesByHour.get(hk) || 0);
    }

    for (const p of contactedProspects) {
      const dt = p.dm_sent_at || (['MESSAGE_SENT', 'WAITING_FOR_REPLY', 'REPLIED', 'INTERESTED', 'CALL_REQUESTED', 'CALL_BOOKED'].includes(p.stage) ? p.updated_at : null);
      if (dt) {
        const hk = getIstHourKey(new Date(toUtcIso(dt)));
        const b = buckets.get(hk);
        if (b) b.coldDms += 1;
      }
      if (p.last_replied_at) {
        const hkRep = getIstHourKey(new Date(toUtcIso(p.last_replied_at)));
        const bRep = buckets.get(hkRep);
        if (bRep) bRep.inboundReplies += 1;
      }
    }

    // Allocate session durations across IST hour buckets
    const allSesFor24h = sessionRows.map(s => ({
      startMs: Date.parse(toUtcIso(s.started_at)),
      endMs: s.status === 'ACTIVE' && runtimeOpts?.isRunning
        ? Date.now()
        : (s.ended_at ? Date.parse(toUtcIso(s.ended_at)) : Date.parse(toUtcIso(s.started_at)) + (s.duration_seconds || 0) * 1000),
    }));
    if (runtimeOpts?.isRunning && runtimeOpts.liveSessionStartedAt) {
      const liveStartMs = Date.parse(runtimeOpts.liveSessionStartedAt);
      if (!allSesFor24h.some(s => Math.abs(s.startMs - liveStartMs) < 5000)) {
        allSesFor24h.push({ startMs: liveStartMs, endMs: Date.now() });
      }
    }
    for (const hk of hourKeys) {
      const b = buckets.get(hk)!;
      // Convert IST YYYY-MM-DDTHH to UTC window [startMs, endMs)
      const hStartUtcMs = Date.parse(`${hk}:00:00+05:30`);
      const hEndUtcMs = hStartUtcMs + 3600_000;
      let secInHour = 0;
      for (const s of allSesFor24h) {
        const ovStart = Math.max(hStartUtcMs, s.startMs);
        const ovEnd = Math.min(hEndUtcMs, Math.max(s.startMs, s.endMs));
        if (ovEnd > ovStart) secInHour += (ovEnd - ovStart) / 1000;
      }
      b.warmupMinutes = Math.min(60, Math.round(secInHour / 60));
    }

    let cAct = 0, cLikes = 0, cReels = 0, cWarm = 0;
    series = hourKeys.map(hk => {
      const b = buckets.get(hk)!;
      b.totalActions = b.likes + b.comments + b.saves + b.follows + b.coldDms + b.inboundReplies + b.reelsWatched;
      cAct += b.totalActions;
      cLikes += b.likes;
      cReels += b.reelsWatched;
      cWarm += b.warmupMinutes;
      return {
        ...b,
        cumulativeActions: cAct,
        cumulativeLikes: cLikes,
        cumulativeReels: cReels,
        cumulativeWarmupMinutes: cWarm,
      };
    });
  } else {
    let days = validRange === '7d' ? 7 : validRange === '30d' ? 30 : 14;
    if (validRange === 'all') {
      const earliestRow = db.prepare(`
        SELECT MIN(d) AS min_day FROM (
          SELECT MIN(day_key) AS d FROM daily_metrics WHERE account_id = ?
          UNION ALL
          SELECT MIN(day_key) AS d FROM account_sessions WHERE account_id = ?
        )
      `).get(accountId, accountId) as { min_day: string | null };
      if (earliestRow?.min_day) {
        const diffDays = Math.ceil((Date.parse(`${todayKey}T00:00:00+05:30`) - Date.parse(`${earliestRow.min_day}T00:00:00+05:30`)) / 86400000) + 1;
        days = Math.max(7, Math.min(90, diffDays));
      } else {
        days = 14;
      }
    }

    const keys = getRecentIstDayKeys(days);
    const dmRows = db.prepare(`
      SELECT * FROM daily_metrics WHERE account_id = ? AND day_key >= ?
    `).all(accountId, keys[0]) as Array<Record<string, any>>;
    const dmMap = new Map<string, Record<string, any>>(dmRows.map(r => [r.day_key, r]));

    const sesByDay = db.prepare(`
      SELECT day_key, COALESCE(SUM(duration_seconds), 0) AS sec
      FROM account_sessions
      WHERE account_id = ? AND day_key >= ?
      GROUP BY day_key
    `).all(accountId, keys[0]) as Array<{ day_key: string; sec: number }>;
    const sesDayMap = new Map<string, number>(sesByDay.map(r => [r.day_key, r.sec || 0]));

    let cAct = 0, cLikes = 0, cReels = 0, cWarm = 0;
    series = keys.map(dk => {
      const r = dmMap.get(dk);
      const isToday = dk === todayKey;
      const likes = isToday ? todaySummary.likes : (r?.likes || 0);
      const comments = isToday ? todaySummary.comments : (r?.comments || 0);
      const coldDms = isToday ? todaySummary.coldDms : (r?.cold_dms || 0);
      const inboundReplies = isToday ? todaySummary.inboundReplies : (r?.inbound_replies || 0);
      const reelsWatched = isToday ? todaySummary.reelsWatched : (r?.reels_watched || 0);
      const saves = isToday ? todaySummary.saves : (r?.saves || 0);
      const follows = isToday ? todaySummary.follows : (r?.follows || 0);
      const warmSec = isToday ? warmup.todayElapsedSec : Math.max(r?.warmup_seconds || 0, sesDayMap.get(dk) || 0);
      const warmupMinutes = Math.round(warmSec / 60);
      const totalActions = likes + comments + coldDms + inboundReplies + reelsWatched + saves + follows;

      cAct += totalActions;
      cLikes += likes;
      cReels += reelsWatched;
      cWarm += warmupMinutes;

      return {
        key: dk,
        label: isToday ? 'Today' : dk.slice(5),
        fullLabel: isToday ? `Today (${dk})` : dk,
        likes,
        comments,
        saves,
        follows,
        coldDms,
        inboundReplies,
        reelsWatched,
        warmupMinutes,
        totalActions,
        cumulativeActions: cAct,
        cumulativeLikes: cLikes,
        cumulativeReels: cReels,
        cumulativeWarmupMinutes: cWarm,
      };
    });
  }

  // Period Totals & Trend Delta (first half vs second half of selected series)
  const periodTotals = series.reduce(
    (acc, p) => {
      acc.likes += p.likes;
      acc.comments += p.comments;
      acc.saves += p.saves;
      acc.follows += p.follows;
      acc.coldDms += p.coldDms;
      acc.inboundReplies += p.inboundReplies;
      acc.reelsWatched += p.reelsWatched;
      acc.warmupMinutes += p.warmupMinutes;
      acc.totalActions += p.totalActions;
      return acc;
    },
    { likes: 0, comments: 0, saves: 0, follows: 0, coldDms: 0, inboundReplies: 0, reelsWatched: 0, warmupMinutes: 0, totalActions: 0 }
  );

  // --- Sessions Timeline with Action Counts Inside Each Duration Window ---
  const parsedLogsAsc = logRows
    .map(l => ({ ...l, tsMs: Date.parse(toUtcIso(l.created_at)), parsed: parseLogActionEntry(l.message) }))
    .filter(l => !isNaN(l.tsMs));

  const sesList: Array<Record<string, any>> = sessionRows.map(s => {
    const startMs = Date.parse(toUtcIso(s.started_at));
    const isLiveRow = s.status === 'ACTIVE' && !!runtimeOpts?.isRunning;
    const endMs = isLiveRow
      ? Date.now()
      : (s.ended_at ? Date.parse(toUtcIso(s.ended_at)) : startMs + (s.duration_seconds || 0) * 1000);
    const durSec = isLiveRow ? Math.max(0, Math.floor((Date.now() - startMs) / 1000)) : (s.duration_seconds || 0);

    let likes = 0, comments = 0, reels = 0, saves = 0, dms = 0;
    for (const l of parsedLogsAsc) {
      if (l.tsMs >= startMs - 5000 && l.tsMs <= endMs + 5000 && l.parsed) {
        if (l.parsed.type === 'LIKE') likes++;
        else if (l.parsed.type === 'COMMENT') comments++;
        else if (l.parsed.type === 'REELS') reels += l.parsed.count;
        else if (l.parsed.type === 'SAVE') saves++;
      }
    }
    for (const it of interactions) {
      const t = Date.parse(toUtcIso(it.interacted_at));
      if (!isNaN(t) && t >= startMs - 5000 && t <= endMs + 5000) {
        if (it.action_type === 'LIKE' && likes === 0) likes++;
        else if (it.action_type === 'COMMENT' && comments === 0) comments++;
        else if (it.action_type === 'SAVE' && saves === 0) saves++;
      }
    }
    for (const p of contactedProspects) {
      const dt = p.dm_sent_at || p.updated_at;
      const t = dt ? Date.parse(toUtcIso(dt)) : NaN;
      if (!isNaN(t) && t >= startMs - 5000 && t <= endMs + 5000 && p.dm_sent_at) dms++;
    }

    return {
      id: s.id,
      dayKey: s.day_key,
      startedAt: s.started_at,
      endedAt: isLiveRow ? null : s.ended_at,
      durationSec: durSec,
      status: isLiveRow ? 'LIVE' : s.status,
      likes,
      comments,
      reels,
      saves,
      dms,
    };
  });

  // Ensure an active worker without an ACTIVE DB row still surfaces on top of the session list
  if (runtimeOpts?.isRunning && runtimeOpts.liveSessionStartedAt && !sesList.some(s => s.status === 'LIVE')) {
    const startMs = Date.parse(runtimeOpts.liveSessionStartedAt);
    sesList.unshift({
      id: 'live_current',
      dayKey: todayKey,
      startedAt: runtimeOpts.liveSessionStartedAt,
      endedAt: null,
      durationSec: Math.max(0, Math.floor((Date.now() - startMs) / 1000)),
      status: 'LIVE',
      likes: todaySummary.likes,
      comments: todaySummary.comments,
      reels: todaySummary.reelsWatched,
      saves: todaySummary.saves,
      dms: todaySummary.coldDms,
    });
  }

  // --- Merged Interactions Feed (DB interactions + Contacted Prospects + Parsed Logs) ---
  type FeedItem = {
    id: string;
    type: string;
    source: string;
    targetUsername: string | null;
    targetUrl: string | null;
    postId: string | null;
    detail: string;
    timestamp: string;
  };
  const feed: FeedItem[] = [];
  const seenMinuteKeys = new Set<string>();

  for (const it of interactions) {
    const iso = toUtcIso(it.interacted_at);
    const minBucket = iso.slice(0, 16);
    seenMinuteKeys.add(`${it.action_type}_${minBucket}`);
    if (it.post_id) seenMinuteKeys.add(`POST_${it.action_type}_${it.post_id}`);
    feed.push({
      id: `int_${it.post_id}_${it.action_type}_${it.interacted_at}`,
      type: it.action_type,
      source: it.source || (it.post_id.startsWith('reels') ? 'Reels' : 'Instagram'),
      targetUsername: it.target_username || null,
      targetUrl: it.target_url || (/^[A-Za-z0-9_-]{5,}$/.test(it.post_id) && !/unresolved/i.test(it.post_id) ? `https://www.instagram.com/p/${it.post_id}/` : null),
      postId: /^[A-Za-z0-9_-]{5,}$/.test(it.post_id) && !/unresolved/i.test(it.post_id) ? it.post_id : null,
      detail: it.detail || (it.action_type === 'LIKE' ? 'Liked post' : it.action_type === 'COMMENT' ? 'Left AI comment' : it.action_type),
      timestamp: iso,
    });
  }

  for (const p of contactedProspects) {
    if (!p.dm_sent_at && !p.sent_message) continue;
    const iso = toUtcIso(p.dm_sent_at || p.updated_at);
    seenMinuteKeys.add(`COLD_DM_${p.username}`);
    const entryMap: Record<string, string> = {
      EXPLICIT_CTA: 'Explicit CTA',
      ACTIVE_STORY: 'Story Reply',
      RELEVANT_HIGHLIGHT: 'Highlight Reply',
      STANDARD_DM: 'Direct DM',
    };
    feed.push({
      id: `dm_${p.id}`,
      type: 'COLD_DM',
      source: entryMap[p.entry_point] || p.entry_point || 'Direct DM',
      targetUsername: p.username,
      targetUrl: p.profile_url || `https://www.instagram.com/${p.username}/`,
      postId: null,
      detail: p.sent_message ? String(p.sent_message).slice(0, 160) : `Cold outreach (${p.stage})`,
      timestamp: iso,
    });
  }

  for (const l of parsedLogsAsc) {
    if (!l.parsed) continue;
    const iso = toUtcIso(l.created_at);
    const minBucket = iso.slice(0, 16);
    if (l.parsed.type !== 'REELS' && l.parsed.type !== 'HOME_FEED' && l.parsed.type !== 'STORY_VIEW') {
      if (seenMinuteKeys.has(`${l.parsed.type}_${minBucket}`)) continue;
      if (l.parsed.postId && seenMinuteKeys.has(`POST_${l.parsed.type}_${l.parsed.postId}`)) continue;
    }
    feed.push({
      id: `log_${l.id}`,
      type: l.parsed.type,
      source: l.parsed.source,
      targetUsername: l.parsed.targetUsername,
      targetUrl: l.parsed.targetUrl,
      postId: l.parsed.postId,
      detail: l.parsed.detail,
      timestamp: iso,
    });
  }

  feed.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));

  // Source Mix breakdown across feed items
  const sourceCounts = new Map<string, number>();
  for (const item of feed) {
    const src = item.source || 'Instagram';
    sourceCounts.set(src, (sourceCounts.get(src) || 0) + 1);
  }
  const sourceBreakdown = Array.from(sourceCounts.entries())
    .map(([source, count]) => ({ source, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);

  return {
    accountId,
    range: validRange,
    todayIstKey: todayKey,
    warmup,
    summary: {
      today: { ...todaySummary, totalActions: todayTotalActions },
      allTime: { ...allTimeSummary, totalActions: allTimeTotalActions },
      period: periodTotals,
    },
    series,
    sessions: sesList,
    sourceBreakdown,
    interactions: feed.slice(0, 180),
  };
}
