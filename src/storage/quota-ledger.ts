import { getDb, QuotaRow, recordDailyMetric, getAccountFollowsToday, getAccountUnfollowsToday, getFleetUnfollowsToday } from './db';
import { profiles, LimitSet, getRandomizedWarmupLimits } from '../config';
import { AccountRegistry, isWarmupOnlyAccount } from '../accounts/registry';
import { Logger } from '../utils/logger';
import { getIstDayKey, getIstHourKey } from '../utils/time';
import { telemetryBus } from '../utils/event-bus';

export type ActionKind = 'LIKE' | 'COMMENT' | 'DM';

/**
 * Transactional quota + dedupe ledger.
 *
 * This is the module the anti-ban guarantees actually rest on. Before this
 * existed, `quotas` and `interactions` were read by SmartScheduler but never
 * written by anything at runtime, so every quota gate silently passed and the
 * duplicate guard never fired.
 *
 * All mutations are single SQL statements (atomic under better-sqlite3's
 * synchronous driver) or wrapped in explicit transactions, so concurrent
 * account workers cannot interleave a read-modify-write and double-spend quota.
 */

const COLUMN_MAP: Record<ActionKind, { day: keyof QuotaRow; hour: keyof QuotaRow }> = {
  LIKE: { day: 'likes_today', hour: 'likes_this_hour' },
  COMMENT: { day: 'comments_today', hour: 'comments_this_hour' },
  DM: { day: 'dms_today', hour: 'dms_this_hour' },
};

const LIMIT_MAP: Record<ActionKind, { day: 'dailyLikes' | 'dailyComments' | 'dailyDMs'; hour: 'hourlyLikes' | 'hourlyComments' | 'hourlyDMs' }> = {
  LIKE: { day: 'dailyLikes', hour: 'hourlyLikes' },
  COMMENT: { day: 'dailyComments', hour: 'hourlyComments' },
  DM: { day: 'dailyDMs', hour: 'hourlyDMs' },
};

function currentDayKey(): string {
  return getIstDayKey(); // YYYY-MM-DD in Asia/Kolkata (IST)
}

function currentHourKey(): string {
  return getIstHourKey(); // YYYY-MM-DDTHH in Asia/Kolkata (IST)
}

export interface QuotaSnapshot {
  accountId: string;
  likesToday: number;
  commentsToday: number;
  dmsToday: number;
  likesThisHour: number;
  commentsThisHour: number;
  dmsThisHour: number;
}

export class QuotaLedger {
  /**
   * Ensure a quota row exists and that stale day/hour counters are zeroed.
   * Rolling the counters here (rather than on a timer) means a worker that was
   * asleep across midnight still sees a correct budget on its next action.
   *
   * @param soft when true, returns false on a missing accounts row (FK
   *             violation) instead of throwing — used by consume().
   */
  static ensureFresh(accountId: string): QuotaSnapshot;
  static ensureFresh(accountId: string, soft: true): boolean;
  static ensureFresh(accountId: string, soft?: true): QuotaSnapshot | boolean {
    const db = getDb();
    const day = currentDayKey();
    const hour = currentHourKey();

    const tx = db.transaction(() => {
      db.prepare(`
        INSERT INTO quotas (account_id, last_reset_day, last_reset_hour)
        VALUES (?, ?, ?)
        ON CONFLICT(account_id) DO NOTHING
      `).run(accountId, day, hour);

      // Daily rollover: resets both day and hour buckets.
      db.prepare(`
        UPDATE quotas
        SET likes_today = 0, comments_today = 0, dms_today = 0,
            likes_this_hour = 0, comments_this_hour = 0, dms_this_hour = 0,
            last_reset_day = ?, last_reset_hour = ?
        WHERE account_id = ? AND last_reset_day != ?
      `).run(day, hour, accountId, day);

      // Hourly rollover only.
      db.prepare(`
        UPDATE quotas
        SET likes_this_hour = 0, comments_this_hour = 0, dms_this_hour = 0,
            last_reset_hour = ?
        WHERE account_id = ? AND last_reset_hour != ?
      `).run(hour, accountId, hour);
    });

    try {
      tx();
    } catch (err: any) {
      if (soft && String(err.code) === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
        return false;
      }
      throw err;
    }

    return soft ? true : this.snapshot(accountId);
  }

  static snapshot(accountId: string): QuotaSnapshot {
    const db = getDb();
    const row = db.prepare('SELECT * FROM quotas WHERE account_id = ?')
      .get(accountId) as QuotaRow | undefined;

    return {
      accountId,
      likesToday: row?.likes_today ?? 0,
      commentsToday: row?.comments_today ?? 0,
      dmsToday: row?.dms_today ?? 0,
      likesThisHour: row?.likes_this_hour ?? 0,
      commentsThisHour: row?.comments_this_hour ?? 0,
      dmsThisHour: row?.dms_this_hour ?? 0,
    };
  }

  /**
   * Determine effective limits considering progressive account warmup.
   */
  static resolveEffectiveLimits(accountId: string, safetyProfile: string): LimitSet {
    const db = getDb();
    let base: LimitSet = profiles[safetyProfile] || profiles.balanced;
    try {
      const acc = db.prepare('SELECT warmup_enabled, warmup_started_at, created_at FROM accounts WHERE id = ?')
        .get(accountId) as { warmup_enabled?: number; warmup_started_at?: string; created_at?: string } | undefined;

      if (acc && acc.warmup_enabled) {
        const startIso = acc.warmup_started_at || acc.created_at || new Date().toISOString();
        const elapsedDays = Math.max(1, Math.floor((Date.now() - new Date(startIso).getTime()) / (24 * 3600 * 1000)) + 1);
        base = getRandomizedWarmupLimits(accountId, currentDayKey(), elapsedDays, safetyProfile);
      }
    } catch (_) {}

    const diskAcc = AccountRegistry.getInstance().get(accountId);
    const custom = diskAcc?.customLimits;
    if (custom) {
      const out = { ...base };
      if (typeof custom.dailyLikes === 'number' && Number.isFinite(custom.dailyLikes) && custom.dailyLikes >= 0) {
        out.dailyLikes = Math.floor(custom.dailyLikes);
        out.hourlyLikes = Math.max(out.hourlyLikes, Math.min(out.dailyLikes, Math.max(1, Math.ceil(out.dailyLikes / 3))));
      }
      if (typeof custom.dailyComments === 'number' && Number.isFinite(custom.dailyComments) && custom.dailyComments >= 0) {
        out.dailyComments = Math.floor(custom.dailyComments);
        out.hourlyComments = Math.max(out.hourlyComments, Math.min(out.dailyComments, Math.max(1, Math.ceil(out.dailyComments / 2))));
      }
      if (typeof custom.dailyDMs === 'number' && Number.isFinite(custom.dailyDMs) && custom.dailyDMs >= 0) {
        out.dailyDMs = Math.floor(custom.dailyDMs);
        out.hourlyDMs = Math.max(out.hourlyDMs, Math.min(out.dailyDMs, Math.max(1, Math.ceil(out.dailyDMs / 3))));
      }
      return out;
    }

    return base;
  }

  /**
   * True when the account still has both daily and hourly budget for `kind`.
   */
  static hasBudget(accountId: string, kind: ActionKind, safetyProfile: string): boolean {
    // Fail closed: an unregistered account has no budget rather than crashing.
    if (!this.ensureFresh(accountId, true)) return false;

    const snap = this.snapshot(accountId);
    const limits = this.resolveEffectiveLimits(accountId, safetyProfile);
    const cols = COLUMN_MAP[kind];
    const lim = LIMIT_MAP[kind];

    const usedDay = snap[camel(cols.day)];
    const usedHour = snap[camel(cols.hour)];
    // Do not artificially choke DM replies at 1/hr when spacing is governed by randomized intervals
    const effectiveHourLimit = kind === 'DM' ? Math.max(limits[lim.hour], limits[lim.day]) : limits[lim.hour];

    return usedDay < limits[lim.day] && usedHour < effectiveHourLimit;
  }

  /**
   * Atomically consume one unit of quota. Returns false when the budget is
   * exhausted, in which case nothing is written.
   *
   * The UPDATE carries the limit check in its WHERE clause, so the check and
   * the increment happen in one statement — two workers cannot both pass a
   * check and then both increment past the cap.
   */
  static consume(accountId: string, kind: ActionKind, safetyProfile: string): boolean {
    if (!this.ensureFresh(accountId, true)) {
      Logger.error(`[Quota] Cannot consume ${kind}: account "${accountId}" not registered in SQLite`);
      return false;
    }

    const db = getDb();
    const limits = this.resolveEffectiveLimits(accountId, safetyProfile);
    const cols = COLUMN_MAP[kind];
    const lim = LIMIT_MAP[kind];

    const res = db.prepare(`
      UPDATE quotas
      SET ${cols.day} = ${cols.day} + 1,
          ${cols.hour} = ${cols.hour} + 1
      WHERE account_id = ?
        AND ${cols.day} < ?
        AND ${cols.hour} < ?
    `).run(accountId, limits[lim.day], limits[lim.hour]);

    if (res.changes === 0) {
      Logger.warn(`[Quota] ${accountId} exhausted ${kind} budget (${safetyProfile})`);
      return false;
    }

    // Track cumulative daily/lifetime stats in daily_metrics
    try {
      if (kind === 'LIKE') recordDailyMetric(accountId, 'likes', 1);
      else if (kind === 'COMMENT') recordDailyMetric(accountId, 'comments', 1);
      else if (kind === 'DM') recordDailyMetric(accountId, 'inbound_replies', 1);
      telemetryBus.publish('quota', { accountId, kind, snap: this.snapshot(accountId) });
    } catch (_) {}

    return true;
  }

  /**
   * Check Cold DM outreach budget honoring the configured cold DM cap.
   * Per-DM pacing is governed by randomized ~15 min spacing rather than a rigid 1/hr block.
   */
  static hasColdDmBudget(accountId: string, safetyProfile: string, coldDmCap: number): boolean {
    if (coldDmCap <= 0) return false;
    if (!this.ensureFresh(accountId, true)) return false;

    const snap = this.snapshot(accountId);
    const limits = this.resolveEffectiveLimits(accountId, safetyProfile);
    const dailyCap = Math.max(limits.dailyDMs, coldDmCap);

    return snap.dmsToday < dailyCap;
  }

  /**
   * Atomically consume a Cold DM outreach slot and record it in daily_metrics.
   */
  static consumeColdDm(accountId: string, safetyProfile: string, coldDmCap: number): boolean {
    if (coldDmCap <= 0) return false;
    if (!this.ensureFresh(accountId, true)) {
      Logger.error(`[Quota] Cannot consume Cold DM: account "${accountId}" not registered in SQLite`);
      return false;
    }

    const db = getDb();
    const limits = this.resolveEffectiveLimits(accountId, safetyProfile);
    const dailyCap = Math.max(limits.dailyDMs, coldDmCap);

    const res = db.prepare(`
      UPDATE quotas
      SET dms_today = dms_today + 1,
          dms_this_hour = dms_this_hour + 1
      WHERE account_id = ?
        AND dms_today < ?
    `).run(accountId, dailyCap);

    if (res.changes === 0) {
      Logger.warn(`[Quota] ${accountId} exhausted Cold DM budget (cap=${dailyCap})`);
      return false;
    }

    try {
      recordDailyMetric(accountId, 'cold_dms', 1);
      telemetryBus.publish('quota', { accountId, kind: 'COLD_DM', snap: this.snapshot(accountId) });
    } catch (_) {}

    return true;
  }

  /**
   * Refund a consumed LIKE, COMMENT, or DM slot when the UI action fails or never submits,
   * so dashboard counters always reflect actions that actually happened.
   */
  static refund(accountId: string, kind: ActionKind): void {
    const db = getDb();
    const day = currentDayKey();
    const cols = COLUMN_MAP[kind];
    const metricCol = kind === 'LIKE' ? 'likes' : kind === 'COMMENT' ? 'comments' : 'cold_dms';
    try {
      db.prepare(`
        UPDATE quotas
        SET ${cols.day} = CASE WHEN ${cols.day} > 0 THEN ${cols.day} - 1 ELSE 0 END,
            ${cols.hour} = CASE WHEN ${cols.hour} > 0 THEN ${cols.hour} - 1 ELSE 0 END
        WHERE account_id = ? AND last_reset_day = ?
      `).run(accountId, day);
      db.prepare(`
        UPDATE daily_metrics
        SET ${metricCol} = CASE WHEN ${metricCol} > 0 THEN ${metricCol} - 1 ELSE 0 END,
            updated_at = datetime('now')
        WHERE account_id = ? AND day_key = ?
      `).run(accountId, day);
      telemetryBus.publish('quota', { accountId, kind, snap: this.snapshot(accountId) });
    } catch (_) {}
  }

  /**
   * Refund a Cold DM slot when a pre-send failure aborts before any message is typed/sent.
   */
  static refundColdDm(accountId: string): void {
    const db = getDb();
    const day = currentDayKey();
    try {
      db.prepare(`
        UPDATE quotas
        SET dms_today = CASE WHEN dms_today > 0 THEN dms_today - 1 ELSE 0 END,
            dms_this_hour = CASE WHEN dms_this_hour > 0 THEN dms_this_hour - 1 ELSE 0 END
        WHERE account_id = ? AND last_reset_day = ?
      `).run(accountId, day);
      db.prepare(`
        UPDATE daily_metrics
        SET cold_dms = CASE WHEN cold_dms > 0 THEN cold_dms - 1 ELSE 0 END,
            updated_at = datetime('now')
        WHERE account_id = ? AND day_key = ?
      `).run(accountId, day);
      telemetryBus.publish('quota', { accountId, kind: 'COLD_DM', snap: this.snapshot(accountId) });
    } catch (_) {}
  }

  private static seededInt(seed: string, min: number, max: number): number {
    let h = 2166136261;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const norm = (h >>> 0) / 4294967296;
    return min + Math.floor(norm * (max - min + 1));
  }

  /**
   * Randomized safe daily follow cap per account (0 for warmupOnly accounts).
   */
  static resolveFollowDailyLimit(accountId: string): number {
    const acc = AccountRegistry.getInstance().get(accountId);
    if (isWarmupOnlyAccount(acc)) return 0;

    const day = currentDayKey();
    let daysOld = 1;
    if (acc?.warmupStartedAt) {
      const ms = Date.now() - Date.parse(acc.warmupStartedAt);
      if (!isNaN(ms) && ms >= 0) daysOld = Math.floor(ms / 86400000) + 1;
    }
    if (daysOld <= 7) return this.seededInt(`${accountId}:${day}:follow`, 5, 8);
    if (daysOld <= 14) return this.seededInt(`${accountId}:${day}:follow`, 8, 14);
    return this.seededInt(`${accountId}:${day}:follow`, 12, 20);
  }

  static hasFollowBudget(accountId: string): boolean {
    const limit = this.resolveFollowDailyLimit(accountId);
    if (limit <= 0) return false;
    return getAccountFollowsToday(accountId, currentDayKey()) < limit;
  }

  /**
   * Randomized daily fleet unfollow cap — strictly capped at <= maxFleetCap (<= 10/day across all accounts).
   * Individual accounts stay at 0-3/day with randomized intervals so follow:unfollow stays human.
   */
  static resolveFleetUnfollowDailyLimit(maxFleetCap: number = 10): number {
    const hardMax = Math.max(1, Math.min(10, Math.floor(maxFleetCap)));
    const hardMin = Math.min(hardMax, 4);
    return this.seededInt(`fleet:${currentDayKey()}:unfollow`, hardMin, hardMax);
  }

  static hasUnfollowBudget(accountId: string, maxFleetCap: number = 10): boolean {
    const acc = AccountRegistry.getInstance().get(accountId);
    if (isWarmupOnlyAccount(acc)) return false;

    const day = currentDayKey();
    const fleetCap = this.resolveFleetUnfollowDailyLimit(maxFleetCap);
    if (getFleetUnfollowsToday(day) >= fleetCap) return false;

    const perAcctCap = this.seededInt(`${accountId}:${day}:unfollow_acct`, 1, 3);
    if (getAccountUnfollowsToday(accountId, day) >= perAcctCap) return false;

    // Enforce 25-75 min spacing since last unfollow on this account
    if (process.env.IG_PACING_SCALE !== '0') {
      const db = getDb();
      const last = db
        .prepare("SELECT interacted_at FROM interactions WHERE account_id = ? AND action_type = 'UNFOLLOW' ORDER BY interacted_at DESC LIMIT 1")
        .get(accountId) as { interacted_at?: string } | undefined;
      if (last?.interacted_at) {
        const iso = last.interacted_at.includes('T') ? last.interacted_at : last.interacted_at.replace(' ', 'T') + 'Z';
        const minsAgo = (Date.now() - Date.parse(iso)) / 60000;
        const gapMin = this.seededInt(`${accountId}:${day}:uf_gap`, 25, 75);
        if (!isNaN(minsAgo) && minsAgo < gapMin) return false;
      }
    }
    return true;
  }

  /**
   * Record an interaction so the same target is never actioned twice.
   * Returns false when this (account, target, action) was already recorded.
   *
   * A dedupe/audit write must never crash a running worker, so a missing
   * accounts row (FK violation) is logged and reported as "not recorded"
   * rather than thrown. Callers treat false as "already seen / unavailable".
   */
  static recordInteraction(
    accountId: string,
    targetId: string,
    actionType: string,
    meta?: { targetUsername?: string | null; targetUrl?: string | null; source?: string | null; detail?: string | null }
  ): boolean {
    const db = getDb();
    try {
      const cleanUser = meta?.targetUsername ? String(meta.targetUsername).replace(/^@/, '').trim() : null;
      const resolvedUrl = meta?.targetUrl
        || (/^[A-Za-z0-9_-]{5,}$/.test(targetId) && !/unresolved/i.test(targetId)
          ? `https://www.instagram.com/p/${targetId}/`
          : (cleanUser && cleanUser !== 'creator' && cleanUser !== 'someone'
            ? `https://www.instagram.com/${cleanUser}/`
            : null));
      const detailClean = meta?.detail ? String(meta.detail).slice(0, 400) : null;
      const res = db.prepare(`
        INSERT INTO interactions (account_id, post_id, action_type, target_username, target_url, source, detail)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, post_id, action_type) DO NOTHING
      `).run(
        accountId,
        targetId,
        actionType,
        cleanUser,
        resolvedUrl,
        meta?.source || null,
        detailClean
      );

      if (res.changes === 0 && (cleanUser || resolvedUrl || meta?.source || detailClean)) {
        db.prepare(`
          UPDATE interactions
          SET target_username = COALESCE(target_username, ?),
              target_url = COALESCE(target_url, ?),
              source = COALESCE(source, ?),
              detail = COALESCE(detail, ?)
          WHERE account_id = ? AND post_id = ? AND action_type = ?
        `).run(cleanUser, resolvedUrl, meta?.source || null, detailClean, accountId, targetId, actionType);
      }

      return res.changes > 0;
    } catch (err: any) {
      if (String(err.code) === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
        Logger.error(
          `[Quota] Cannot record interaction: account "${accountId}" is not registered in SQLite. ` +
          `Call upsertAccountRow() before engaging.`
        );
        return false;
      }
      Logger.error(`[Quota] recordInteraction failed: ${err.message}`);
      return false;
    }
  }

  static hasInteracted(accountId: string, targetId: string, actionType?: string): boolean {
    const db = getDb();
    const row = actionType
      ? db.prepare('SELECT 1 FROM interactions WHERE account_id = ? AND post_id = ? AND action_type = ?')
          .get(accountId, targetId, actionType)
      : db.prepare('SELECT 1 FROM interactions WHERE account_id = ? AND post_id = ?')
          .get(accountId, targetId);
    return !!row;
  }

  /**
   * Timestamp of the most recent interaction of this type, or null.
   * Used by the DM engine to enforce a per-thread reply cooldown.
   */
  static lastInteractionAt(accountId: string, targetId: string, actionType: string): Date | null {
    const db = getDb();
    const row = db.prepare(`
      SELECT interacted_at FROM interactions
      WHERE account_id = ? AND post_id = ? AND action_type = ?
    `).get(accountId, targetId, actionType) as { interacted_at: string } | undefined;

    if (!row) return null;
    // SQLite datetime('now') is UTC; append Z so Date parses it as such.
    const iso = row.interacted_at.includes('T')
      ? row.interacted_at
      : row.interacted_at.replace(' ', 'T') + 'Z';
    const d = new Date(iso);
    return isNaN(d.getTime()) ? null : d;
  }
}

/** Map a snake_case QuotaRow column to its QuotaSnapshot camelCase key. */
function camel(col: keyof QuotaRow): keyof Omit<QuotaSnapshot, 'accountId'> {
  const map: Record<string, keyof Omit<QuotaSnapshot, 'accountId'>> = {
    likes_today: 'likesToday',
    comments_today: 'commentsToday',
    dms_today: 'dmsToday',
    likes_this_hour: 'likesThisHour',
    comments_this_hour: 'commentsThisHour',
    dms_this_hour: 'dmsThisHour',
  };
  return map[col as string];
}
