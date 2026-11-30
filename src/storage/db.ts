import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { config } from '../config';
import { Logger } from '../utils/logger';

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
    ];
    for (const col of colsToAdd) {
      try {
        db.exec(`ALTER TABLE accounts ADD COLUMN ${col.name} ${col.type}`);
      } catch (_) {
        // Column already exists
      }
    }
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
    account.username,
    account.label ?? null,
    account.enabled === false ? 0 : 1,
    account.authenticated ? 1 : 0,
    account.status ?? 'IDLE',
    account.safetyProfile ?? 'balanced',
    account.accountContext ?? null,
    account.targetHashtags ? JSON.stringify(account.targetHashtags) : null,
    account.proxy ? JSON.stringify(account.proxy) : null,
    account.deviceProfile ? JSON.stringify(account.deviceProfile) : null,
    account.totpSecret ?? null,
    account.warmupEnabled ? 1 : 0,
    account.warmupStartedAt ?? null
  );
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
