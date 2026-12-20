import type { Page } from 'patchright';
import { AIBrain } from '../ai/brain';
import { Humanizer } from './humanizer';
import { Logger } from '../utils/logger';
import { QuotaLedger } from '../storage/quota-ledger';
import { AccountRegistry, isWarmupOnlyAccount } from '../accounts/registry';
import { ProspectResearcher } from './prospect-researcher';
import {
  getDb,
  getPipelineConfig,
  getWorkspaceSettings,
  claimNextProspect,
  claimNextTouch2Prospect,
  claimNextUnfollowProspect,
  updateProspect,
  addProspectEvent,
  listProspectEvents,
  recordDailyMetric,
  type ProspectRow,
} from '../storage/db';
import { FollowUpEngine } from './followup-engine';
import { isNowInDailyCycleWindow } from './daily-cycle';
import { getIstDayKey, getIstWindowStatus, sqlIstDayExpr } from '../utils/time';
import { telemetryBus } from '../utils/event-bus';
import { renderAppointmentScript } from '../utils/lead-helpers';

export interface OutreachResult {
  attempted: boolean;
  username?: string;
  outcome: 'SENT' | 'WARMED_TOUCH_1' | 'DRAFTED_FOR_APPROVAL' | 'SKIPPED_CAP' | 'SKIPPED_EMPTY' | 'FAILED';
  entryPoint?: string;
}

export class OutreachEngine {
  /**
   * Count how many cold DMs this account has sent today so we enforce the
   * strict anti-ban per-account cold DM cap (default 1/day in safe mode).
   */
  static coldDmsSentToday(accountId: string): number {
    const db = getDb();
    const todayIst = getIstDayKey();
    const row = db
      .prepare(
        `SELECT COUNT(*) AS c FROM prospects
         WHERE assigned_account_id = ?
           AND dm_sent_at IS NOT NULL
           AND stage IN ('MESSAGE_SENT','WAITING_FOR_REPLY','REPLIED','INTERESTED','CALL_REQUESTED','CALL_BOOKED','FOLLOW_UP_PENDING')
           AND ${sqlIstDayExpr('dm_sent_at')} = ?`
      )
      .get(accountId, todayIst) as { c: number };
    return row?.c || 0;
  }

  /**
   * Check whether current IST time is inside today's randomized outreach cycle window
   * (or fixed IST hours if dailyCycleEnabled is false).
   */
  static isInOutreachWindow(): boolean {
    try {
      const ws = getWorkspaceSettings();
      if (ws.outreachWindowEnabled === false) return true;
      return isNowInDailyCycleWindow(ws).inWindow;
    } catch {
      return getIstWindowStatus(18, 23).inWindow;
    }
  }

  /**
   * Automatically compute the safe daily Cold DM ceiling from the account's
   * warmup age (daysOld) and recent checkpoint history:
   *  - Any checkpoint/suspension in the last 72h -> 0 (automatic warmup-only)
   *  - Days 1-3: 1/day (or 2/day if explicitly raised in PipelineConfig)
   *  - Days 4-7: 3/day
   *  - Days 8-11: 6/day
   *  - Days 12-14: 10/day
   *  - Day 15+: 15/day
   */
  static resolveColdDmCap(accountId: string, safetyProfile: string, configuredMax: number): number {
    if (isWarmupOnlyAccount(AccountRegistry.getInstance().get(accountId)) || accountId === 'profile_7') {
      return 0;
    }
    const db = getDb();

    // 1. Automatic 72h probation guard after any checkpoint/suspension
    const recentHit = db
      .prepare(
        `SELECT COUNT(*) AS c FROM account_logs
         WHERE account_id = ?
           AND level = 'error'
           AND (message LIKE '%/accounts/suspended/%' OR message LIKE '%Challenge%' OR (message LIKE '%Checkpoint%' AND message NOT LIKE '%accounts/login%'))
           AND created_at >= datetime('now', '-72 hours')`
      )
      .get(accountId) as { c: number };
    if ((recentHit?.c || 0) > 0) {
      return 0;
    }

    // 1.5 Honor explicit per-account manual override (Accounts -> Config -> Cold DMs / Day)
    const customDailyDm = AccountRegistry.getInstance().get(accountId)?.customLimits?.dailyDMs;
    if (typeof customDailyDm === 'number' && Number.isFinite(customDailyDm) && customDailyDm >= 0) {
      return Math.floor(customDailyDm);
    }

    // 2. Compute daysOld from warmup_started_at
    const accRow = db
      .prepare('SELECT warmup_started_at FROM accounts WHERE id = ?')
      .get(accountId) as { warmup_started_at: string | null } | undefined;

    let daysOld = 1;
    if (accRow?.warmup_started_at) {
      const ms = Date.now() - Date.parse(accRow.warmup_started_at);
      if (!isNaN(ms) && ms >= 0) {
        daysOld = Math.floor(ms / 86400000) + 1;
      }
    }

    let autoCap = 1;
    if (daysOld <= 3) autoCap = Math.max(1, Math.min(configuredMax, 4));
    else if (daysOld <= 7) autoCap = Math.max(4, Math.min(configuredMax, 5));
    else if (daysOld <= 11) autoCap = 6;
    else if (daysOld <= 14) autoCap = 10;
    else autoCap = Math.max(15, configuredMax);

    return safetyProfile === 'safe' ? Math.min(autoCap, 10) : autoCap;
  }

  /**
   * Automatically prune tonight's Cold DM cap when logging in late in the IST window
   * so we never compress a full day's DMs into the final minutes before 12:00 AM IST.
   */
  static resolveLateLoginCap(
    baseCap: number,
    daysOld: number,
    minutesRemaining: number,
    sentToday: number
  ): number {
    if (baseCap <= 0) return 0;
    // After window close (< 10m left): 0 new DMs, warmup-only
    if (minutesRemaining < 10) return sentToday;
    // Budget remaining DMs to complete tonight's batch cleanly before midnight
    const minGapMin = 8;
    const roomForMore = Math.max(sentToday === 0 ? 1 : 0, Math.floor((minutesRemaining - 5) / minGapMin));
    return Math.min(baseCap, sentToday + roomForMore);
  }

  /**
   * Enforce randomized per-account DM spacing (2-5 min gap on top of
   * randomized Reels/Feed interlude + 1-3m cooldown = ~5-9 min between DMs per account)
   * plus randomized 45-120s global spacing across proxy-less accounts on shared Wi-Fi.
   */
  static hasSafeDmSpacing(accountId: string, daysOld: number, hasProxy: boolean): boolean {
    if (process.env.IG_PACING_SCALE === '0') return true;
    const db = getDb();
    const minAcctMin = 1;
    const maxAcctMin = 2;
    const requiredAcctMin = minAcctMin + Math.random() * (maxAcctMin - minAcctMin);

    const lastAcctRow = db.prepare(`
      SELECT dm_sent_at FROM prospects
      WHERE assigned_account_id = ? AND dm_sent_at IS NOT NULL
      ORDER BY dm_sent_at DESC LIMIT 1
    `).get(accountId) as { dm_sent_at?: string } | undefined;

    if (lastAcctRow?.dm_sent_at) {
      const elapsedMin = (Date.now() - Date.parse(lastAcctRow.dm_sent_at)) / 60000;
      if (!isNaN(elapsedMin) && elapsedMin < requiredAcctMin) {
        return false;
      }
    }

    if (!hasProxy) {
      const globalGapMin = 0.5 + Math.random() * 0.75; // 30-75s randomized across shared IP
      const lastGlobalRow = db.prepare(`
        SELECT dm_sent_at FROM prospects
        WHERE dm_sent_at IS NOT NULL
        ORDER BY dm_sent_at DESC LIMIT 1
      `).get() as { dm_sent_at?: string } | undefined;

      if (lastGlobalRow?.dm_sent_at) {
        const elapsedGlobalMin = (Date.now() - Date.parse(lastGlobalRow.dm_sent_at)) / 60000;
        if (!isNaN(elapsedGlobalMin) && elapsedGlobalMin < globalGapMin) {
          return false;
        }
      }
    }

    return true;
  }

  /**
   * Compute randomized Touch 2 unlock timestamp (default ~18-26h around twoTouchWaitHours).
   */
  static computeTouch2EligibleAt(waitHours: number = 20): string {
    const base = Math.max(1, Number(waitHours) || 20);
    const minH = Math.max(1, base - 2);
    const maxH = base + 6;
    const pickedHours = minH + Math.random() * (maxH - minH);
    return new Date(Date.now() + Math.round(pickedHours * 3600 * 1000)).toISOString();
  }

  /**
   * Count how many prospects this account already warmed in Touch 1 today (IST),
   * so Day-0 follows never spike into an automated-follow flag.
   */
  static touch1WarmedToday(accountId: string): number {
    const db = getDb();
    const todayIst = getIstDayKey();
    const row = db
      .prepare(
        `SELECT COUNT(*) AS c FROM prospects
         WHERE assigned_account_id = ?
           AND touched_at IS NOT NULL
           AND ${sqlIstDayExpr('touched_at')} = ?`
      )
      .get(accountId, todayIst) as { c: number } | undefined;
    return row?.c || 0;
  }

  /**
   * Whether an account has matured WARMED_TOUCH_1 leads ready for Touch 2 Message 1.
   */
  static hasMaturedTouch2Prospect(accountId: string): boolean {
    const db = getDb();
    const row = db
      .prepare(
        `SELECT COUNT(*) AS c FROM prospects
         WHERE stage = 'WARMED_TOUCH_1'
           AND assigned_account_id = ?
           AND touch2_eligible_at IS NOT NULL
           AND datetime(touch2_eligible_at) <= datetime('now')`
      )
      .get(accountId) as { c: number } | undefined;
    return (row?.c || 0) > 0;
  }

  /**
   * Daily Touch-1 budget check (kept modest at ~max(4, dmCap * 2) and within follow quota).
   */
  static hasTouch1Budget(accountId: string, safetyProfile: string): boolean {
    if (isWarmupOnlyAccount(AccountRegistry.getInstance().get(accountId)) || accountId === 'profile_7') {
      return false;
    }
    const cfg = getPipelineConfig();
    if (!cfg.twoTouchEnabled) return false;
    const dmCap = this.resolveColdDmCap(accountId, safetyProfile, cfg.maxColdDmsPerDay);
    const maxTouch1 = Math.min(Math.max(dmCap * 2, 4), 10);
    return this.touch1WarmedToday(accountId) < maxTouch1 && QuotaLedger.hasFollowBudget(accountId);
  }

  /**
   * Execute Day-0 Touch 1 warm-up (Inspect + Qualify + Follow + Like 1-2 posts/view Story),
   * saving the lead in WARMED_TOUCH_1 for ~18-26h before sending Message 1.
   */
  static async performTouchOne(
    page: Page,
    accountId: string,
    safetyProfile: string,
    brain: AIBrain,
    logger: Logger
  ): Promise<OutreachResult> {
    if (isWarmupOnlyAccount(AccountRegistry.getInstance().get(accountId)) || accountId === 'profile_7') {
      return { attempted: false, outcome: 'SKIPPED_CAP' };
    }
    const cfg = getPipelineConfig();
    if (!cfg.twoTouchEnabled || !this.hasTouch1Budget(accountId, safetyProfile)) {
      return { attempted: false, outcome: 'SKIPPED_CAP' };
    }
    const target = claimNextProspect(accountId, { allowApproved: false });
    if (!target) {
      return { attempted: false, outcome: 'SKIPPED_EMPTY' };
    }
    return this.runTargetWorkflow(page, accountId, safetyProfile, brain, logger, target, 'TOUCH_1');
  }

  /**
   * Pick and process at most ONE prospect per cycle to keep behavior organic.
   */
  static async processNextProspect(
    page: Page,
    accountId: string,
    safetyProfile: string,
    brain: AIBrain,
    logger: Logger,
    opts: { hasProxy?: boolean } = {}
  ): Promise<OutreachResult> {
    if (!this.isInOutreachWindow()) {
      return { attempted: false, outcome: 'SKIPPED_CAP' };
    }
    if (isWarmupOnlyAccount(AccountRegistry.getInstance().get(accountId)) || accountId === 'profile_7') {
      return { attempted: false, outcome: 'SKIPPED_CAP' };
    }

    const ws = getWorkspaceSettings();
    const cycleWin = isNowInDailyCycleWindow(ws);
    const cfg = getPipelineConfig();
    const db = getDb();

    // Compute account warmup age for ramp & spacing
    const accRow = db.prepare('SELECT warmup_started_at, proxy_config FROM accounts WHERE id = ?')
      .get(accountId) as { warmup_started_at: string | null; proxy_config: string | null } | undefined;
    let daysOld = 1;
    if (accRow?.warmup_started_at) {
      const ms = Date.now() - Date.parse(accRow.warmup_started_at);
      if (!isNaN(ms) && ms >= 0) daysOld = Math.floor(ms / 86400000) + 1;
    }

    // Automatic daysOld-based Cold DM cap + 72h probation + dynamic late-login pruner
    const baseCap = this.resolveColdDmCap(accountId, safetyProfile, cfg.maxColdDmsPerDay);
    const sentToday = this.coldDmsSentToday(accountId);
    const hardCap = ws.outreachWindowEnabled === false
      ? baseCap
      : this.resolveLateLoginCap(baseCap, daysOld, cycleWin.minutesRemaining, sentToday);

    if (hardCap <= 0 || sentToday >= hardCap) {
      return { attempted: false, outcome: 'SKIPPED_CAP' };
    }

    const hasProxy = opts.hasProxy ?? Boolean(accRow?.proxy_config);
    if (!this.hasSafeDmSpacing(accountId, daysOld, hasProxy)) {
      return { attempted: false, outcome: 'SKIPPED_CAP' };
    }

    if (!QuotaLedger.hasColdDmBudget(accountId, safetyProfile, hardCap)) {
      return { attempted: false, outcome: 'SKIPPED_CAP' };
    }

    // 1. Prioritize matured 2-Touch leads assigned to this account before claiming new leads
    const maturedTouch2 = cfg.twoTouchEnabled ? claimNextTouch2Prospect(accountId) : null;
    if (maturedTouch2) {
      return this.runTargetWorkflow(page, accountId, safetyProfile, brain, logger, maturedTouch2, 'DM', hardCap);
    }

    // 2. Otherwise claim APPROVED drafted leads or queued leads (in 2-Touch mode, new leads warm first!)
    const target = claimNextProspect(accountId);
    if (!target) {
      return { attempted: false, outcome: 'SKIPPED_EMPTY' };
    }
    const actionMode: 'TOUCH_1' | 'DM' =
      cfg.twoTouchEnabled && target.stage !== 'MESSAGE_DRAFTED' ? 'TOUCH_1' : 'DM';

    return this.runTargetWorkflow(page, accountId, safetyProfile, brain, logger, target, actionMode, hardCap);
  }

  private static async runTargetWorkflow(
    page: Page,
    accountId: string,
    safetyProfile: string,
    brain: AIBrain,
    logger: Logger,
    target: ProspectRow,
    actionMode: 'TOUCH_1' | 'DM',
    hardCap: number = 4
  ): Promise<OutreachResult> {
    const cfg = getPipelineConfig();
    const startedAt = Date.now();
    const wasAlreadyWarmed = Boolean(target.touched_at || target.followed_at);
    const label = actionMode === 'TOUCH_1' ? 'Touch 1 Warm' : wasAlreadyWarmed ? 'Touch 2 DM' : 'Outreach';
    addProspectEvent(target.id, accountId, 'CLAIMED', `Claimed by ${accountId} (${label}: ${cfg.mode}/${cfg.researchDepth})`);
    telemetryBus.setWorkerActivity(accountId, 'OUTREACH_INSPECT', `${label} checking @${target.username}`, { target: `@${target.username}` });
    logger.action(label, `Checking @${target.username}`);

    try {
      const inspection = await ProspectResearcher.inspectProfile(
        page,
        target.username,
        cfg.mode,
        cfg.researchDepth
      );

      if (inspection.unavailable) {
        updateProspect(target.id, {
          stage: 'FAILED',
          last_error: 'Profile unavailable',
          processing_ms: Date.now() - startedAt,
        });
        logger.warn(`[Outreach] @${target.username} unavailable — skipping`);
        return { attempted: true, username: target.username, outcome: 'FAILED' };
      }

      if (inspection.isPrivate) {
        updateProspect(target.id, {
          stage: 'FAILED',
          last_error: 'Private account',
          processing_ms: Date.now() - startedAt,
        });
        logger.info(`[Outreach] @${target.username} is private — skipping`);
        return { attempted: true, username: target.username, outcome: 'FAILED' };
      }

      // Single best entry point: ACTIVE_STORY -> RELEVANT_HIGHLIGHT -> EXPLICIT_CTA -> STANDARD_DM
      const entryPoint: 'ACTIVE_STORY' | 'RELEVANT_HIGHLIGHT' | 'EXPLICIT_CTA' | 'STANDARD_DM' =
        inspection.ctaHint
          ? 'EXPLICIT_CTA'
          : inspection.hasActiveStory
          ? 'ACTIVE_STORY'
          : inspection.hasHighlights
          ? 'RELEVANT_HIGHLIGHT'
          : 'STANDARD_DM';

      // Qualify & draft upfront from live inspection before following/liking so NOT_QUALIFIED accounts are skipped cleanly.
      let messageText = target.draft_message || '';
      const needsFreshDraft = !messageText || (!target.bio && target.approval_status !== 'APPROVED');
      if (needsFreshDraft) {
        const enrichedBio = [
          inspection.bio || target.bio || '',
          inspection.websiteSummary ? `Website: ${inspection.websiteSummary}` : '',
        ].filter(Boolean).join('\n');

        const qual = await brain.qualifyAndDraftOutreach(
          {
            username: target.username,
            fullName: inspection.fullName || target.full_name,
            niche: target.niche,
            bio: enrichedBio,
            recentPosts: inspection.recentPosts,
            entryPoint,
            ctaHint: inspection.ctaHint,
          },
          cfg.mode
        );

        if (qual.priority === 'NOT_QUALIFIED') {
          updateProspect(target.id, {
            priority: 'NOT_QUALIFIED',
            score: qual.score,
            stage: 'CLOSED',
            processing_ms: Date.now() - startedAt,
          });
          return { attempted: true, username: target.username, outcome: 'FAILED' };
        }

        messageText = qual.opener;
        updateProspect(target.id, {
          full_name: inspection.fullName || target.full_name,
          bio: inspection.bio || target.bio,
          category: inspection.category || target.category,
          followers: inspection.followers || target.followers,
          website: inspection.website || target.website,
          priority: qual.priority,
          score: qual.score,
          verified_facts: JSON.stringify(qual.verifiedFacts),
          assumptions: JSON.stringify(qual.assumptions),
          opportunity: qual.opportunity,
          entry_point: entryPoint,
          draft_message: messageText,
        });
      }

      // Randomized pre-DM Follow + Engagement order so Instagram never sees one fixed checklist:
      // Wait & read bio, optionally misclick/hesitate, follow before DMing (skip if already followed in Touch 1),
      // and shuffle whether Follow happens BEFORE or AFTER viewing 1-2 posts.
      await Humanizer.maybeHumanMisclick(page, 0.14);

      const followLeadIfAllowed = async (): Promise<boolean> => {
        if (target.followed_at || !cfg.allowFollow || !QuotaLedger.hasFollowBudget(accountId)) return false;
        const followBtn = page.locator(
          'header button:text-is("Follow"), header button:text-is("Follow Back"), header div[role="button"]:text-is("Follow")'
        ).first();
        if (await followBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
          await Humanizer.randomPause(0.8, 2.4);
          await Humanizer.humanClick(page, followBtn);
          const nowIso = new Date().toISOString();
          recordDailyMetric(accountId, 'follows', 1);
          updateProspect(target.id, {
            followed_at: nowIso,
            followed_by_account_id: accountId,
          });
          QuotaLedger.recordInteraction(accountId, `follow-${target.username}`, 'FOLLOW', {
            targetUsername: target.username,
            targetUrl: target.profile_url || `https://www.instagram.com/${target.username}/`,
            source: 'Profile Outreach',
            detail: `Followed @${target.username} before DM`,
          });
          await Humanizer.randomPause(1.4, 3.6);
          return true;
        }
        return false;
      };

      const followFirstRoll = Math.random() < 0.45;
      let didFollow = false;
      if (followFirstRoll) {
        didFollow = await followLeadIfAllowed();
      }

      const postLinks = page.locator('main a[href*="/p/"], main a[href*="/reel/"]');
      const availablePosts = await postLinks.count();
      const shouldEngagePosts = actionMode === 'TOUCH_1' || !wasAlreadyWarmed || Math.random() < 0.45;
      if (shouldEngagePosts && availablePosts > 0 && Math.random() < 0.85 && QuotaLedger.hasBudget(accountId, 'LIKE', safetyProfile)) {
        const inspectCount = Math.random() < 0.40 ? Math.min(2, availablePosts) : 1;
        const indices = Array.from({ length: Math.min(5, availablePosts) }, (_, idx) => idx)
          .sort(() => Math.random() - 0.5)
          .slice(0, inspectCount);

        for (const postIdx of indices) {
          const postEl = postLinks.nth(postIdx);
          if (!(await postEl.isVisible().catch(() => false))) continue;
          const postHref = await postEl.getAttribute('href').catch(() => null);
          await Humanizer.humanClick(page, postEl);
          await Humanizer.randomPause(2.4, 6.2);
          await Humanizer.maybeHumanMisclick(page, 0.12);

          if (Math.random() < 0.72 && QuotaLedger.consume(accountId, 'LIKE', safetyProfile)) {
            const likeBtn = page.locator('article svg[aria-label="Like"], section svg[aria-label="Like"]').first();
            if (await likeBtn.isVisible().catch(() => false)) {
              await Humanizer.humanClick(page, likeBtn);
              const codeMatch = postHref ? postHref.match(/\/(?:p|reel)\/([A-Za-z0-9_-]{5,})/) : null;
              QuotaLedger.recordInteraction(accountId, codeMatch ? codeMatch[1] : `lead-${target.username}-${postIdx}`, 'LIKE', {
                targetUsername: target.username,
                targetUrl: postHref ? `https://www.instagram.com${postHref}` : target.profile_url || `https://www.instagram.com/${target.username}/`,
                source: 'Profile Outreach',
                detail: `${actionMode === 'TOUCH_1' ? 'Touch 1 warm' : 'Pre-DM engagement'} like on @${target.username}`,
              });
              await Humanizer.randomPause(1.1, 3.2);
            }
          }
          await page.keyboard.press('Escape').catch(() => {});
          await Humanizer.randomPause(1.2, 3.0);
        }
      }

      if (!didFollow) {
        didFollow = await followLeadIfAllowed();
      }

      // Day-0 Touch 1 completes after follow + post/story engagement without sending a DM yet.
      if (actionMode === 'TOUCH_1') {
        const touchedAt = new Date().toISOString();
        const eligibleAt = this.computeTouch2EligibleAt(cfg.twoTouchWaitHours);
        updateProspect(target.id, {
          stage: 'WARMED_TOUCH_1',
          touched_at: touchedAt,
          touch2_eligible_at: eligibleAt,
          processing_ms: Date.now() - startedAt,
        });
        addProspectEvent(
          target.id,
          accountId,
          'TOUCH_1_WARMED',
          `Warmed @${target.username} (${didFollow ? 'followed + ' : ''}engaged); Touch 2 Message 1 unlocks at ${eligibleAt}`
        );
        telemetryBus.publish('prospect_update', {
          id: target.id,
          username: target.username,
          stage: 'WARMED_TOUCH_1',
          accountId,
        });
        logger.success(`[Outreach] Touch 1 warmed @${target.username}; Touch 2 scheduled after ${eligibleAt}`);
        return { attempted: true, username: target.username, outcome: 'WARMED_TOUCH_1', entryPoint };
      }

      updateProspect(target.id, { stage: 'ENGAGEMENT_COMPLETED' });

      // Respect MANUAL_APPROVAL mode unless explicitly approved or AUTO
      if (cfg.approvalMode === 'MANUAL_APPROVAL' && target.approval_status !== 'APPROVED') {
        updateProspect(target.id, {
          stage: 'MESSAGE_DRAFTED',
          approval_status: 'PENDING',
          processing_ms: Date.now() - startedAt,
        });
        addProspectEvent(target.id, accountId, 'DRAFTED', `Drafted via ${entryPoint} (awaiting approval)`);
        telemetryBus.publish('prospect_update', { id: target.id, username: target.username, stage: 'MESSAGE_DRAFTED' });
        logger.info(`[Outreach] Drafted DM for @${target.username} (awaiting approval)`);
        return { attempted: true, username: target.username, outcome: 'DRAFTED_FOR_APPROVAL', entryPoint };
      }

      // Send via best entry point: try ACTIVE_STORY or RELEVANT_HIGHLIGHT reply first,
      // and fall back cleanly to the profile "Message" button if replies are disabled.
      if (!QuotaLedger.consumeColdDm(accountId, safetyProfile, hardCap)) {
        return { attempted: false, outcome: 'SKIPPED_CAP' };
      }
      telemetryBus.setWorkerActivity(accountId, 'OUTREACH_DM', `Sending message to @${target.username}`, { target: `@${target.username}` });

      let dmDidSend = false;
      try {
        let sentViaSpecialEntry = false;
        if (entryPoint === 'ACTIVE_STORY' || entryPoint === 'RELEVANT_HIGHLIGHT') {
          try {
            const trigger = entryPoint === 'ACTIVE_STORY'
              ? page.locator('header canvas, header div[role="button"]:has(img)').first()
              : page.locator('section ul li div[role="button"], ul li img').first();
            if (await trigger.isVisible({ timeout: 2500 }).catch(() => false)) {
              await Humanizer.humanClick(page, trigger);
              await Humanizer.randomPause(2.2, 4.8);
              const replyBox = page.locator('textarea[placeholder*="Reply" i], input[placeholder*="Reply" i]').first();
              if (await replyBox.isVisible({ timeout: 3500 }).catch(() => false)) {
                await replyBox.click();
                await Humanizer.randomPause(0.4, 1.0);
                await Humanizer.typeSingleMessage(page, messageText, { allowShiftEnter: false });
                await Humanizer.randomPause(1.0, 2.4);
                await page.keyboard.press('Enter');
                await Humanizer.randomPause(2.0, 4.0);
                sentViaSpecialEntry = true;
                dmDidSend = true;
              }
              await page.keyboard.press('Escape').catch(() => {});
              await Humanizer.randomPause(1.0, 2.0);
            }
          } catch (_) {
            await page.keyboard.press('Escape').catch(() => {});
          }
        }

        if (!sentViaSpecialEntry) {
          const msgBtn = page.locator('header div[role="button"]:text-is("Message"), header button:text-is("Message")').first();
          if (!(await msgBtn.isVisible().catch(() => false))) {
            QuotaLedger.refundColdDm(accountId);
            updateProspect(target.id, {
              stage: 'FAILED',
              last_error: 'Message button not available',
              processing_ms: Date.now() - startedAt,
            });
            return { attempted: true, username: target.username, outcome: 'FAILED', entryPoint };
          }

          await Humanizer.humanClick(page, msgBtn);
          await Humanizer.randomPause(2.5, 4.5);

          const composer = page
            .locator('div[role="textbox"][contenteditable="true"], textarea[placeholder*="Message"]')
            .last();
          await composer.waitFor({ state: 'visible', timeout: 10000 });
          await composer.click();
          await Humanizer.randomPause(0.4, 1.0);

          await Humanizer.typeSingleMessage(page, messageText, { allowShiftEnter: true });
          await Humanizer.randomPause(1.0, 2.6);
          await page.keyboard.press('Enter');
          dmDidSend = true;
          // Linger 4-10s on the DM thread after sending so we never snap away immediately
          await Humanizer.randomPause(4.0, 10.0);
        }

        // Add +/- 6h jitter around follow-up delay (default 168h = 7 days) so follow-ups don't fire on exact fixed intervals
        const jitterHours = Math.round((Math.random() - 0.5) * 12);
        const nextFollowup = new Date(Date.now() + Math.max(24, cfg.followupDelayHours + jitterHours) * 3600 * 1000).toISOString();
        updateProspect(target.id, {
          stage: 'WAITING_FOR_REPLY',
          sent_message: messageText,
          approval_status: 'SENT',
          sequence_step: 1,
          dm_sent_at: new Date().toISOString(),
          next_followup_at: nextFollowup,
          processing_ms: Date.now() - startedAt,
        });
        addProspectEvent(target.id, accountId, 'DM_SENT', `Sent Message 1 via ${entryPoint}`);
        telemetryBus.publish('prospect_update', { id: target.id, username: target.username, stage: 'WAITING_FOR_REPLY', accountId });

        logger.success(`[Outreach] Sent cold DM to @${target.username} (${entryPoint}): "${messageText}"`);
        return { attempted: true, username: target.username, outcome: 'SENT', entryPoint };
      } catch (sendErr: any) {
        if (!dmDidSend) QuotaLedger.refundColdDm(accountId);
        throw sendErr;
      }
    } catch (err: any) {
      const msg = String(err?.message || err || 'Unknown outreach error');
      const isTransient = /target page, context or browser has been closed|timeout|net::err_|execution context|protocol error|frame was detached/i.test(msg);
      const priorRetries = listProspectEvents(target.id, 20).filter(e => e.event_type === 'REQUEUED').length;

      if (isTransient && priorRetries < 3) {
        const requeueStage = wasAlreadyWarmed ? 'WARMED_TOUCH_1' : 'READY_FOR_OUTREACH';
        updateProspect(target.id, {
          stage: requeueStage,
          assigned_account_id: wasAlreadyWarmed ? accountId : null,
          last_error: `Retry ${priorRetries + 1}/3: ${msg}`,
          processing_ms: Date.now() - startedAt,
        });
        addProspectEvent(target.id, accountId, 'REQUEUED', `Transient error (${msg}) — re-queued to ${requeueStage} (attempt ${priorRetries + 1}/3)`);
        telemetryBus.publish('prospect_update', { id: target.id, username: target.username, stage: requeueStage });
        logger.warn(`[Outreach] Transient error for @${target.username}, re-queued to ${requeueStage} (${priorRetries + 1}/3): ${msg}`);
        return { attempted: true, username: target.username, outcome: 'FAILED' };
      }

      updateProspect(target.id, {
        stage: 'FAILED',
        last_error: msg,
        processing_ms: Date.now() - startedAt,
      });
      addProspectEvent(target.id, accountId, 'FAILED', msg);
      telemetryBus.publish('prospect_update', { id: target.id, username: target.username, stage: 'FAILED' });
      logger.error(`[Outreach] Failed for @${target.username}: ${msg}`);
      return { attempted: true, username: target.username, outcome: 'FAILED' };
    }
  }

  /**
   * Automatically send Message 3 follow-up for a matured lead (48-72h after Message 1).
   */
  static async processDueFollowUp(
    page: Page,
    accountId: string,
    safetyProfile: string,
    brain: AIBrain,
    logger: Logger,
    prospect: ProspectRow,
    followupDelayHours: number
  ): Promise<OutreachResult> {
    if (isWarmupOnlyAccount(AccountRegistry.getInstance().get(accountId)) || accountId === 'profile_7') {
      return { attempted: false, outcome: 'SKIPPED_CAP' };
    }
    const startedAt = Date.now();
    const nextNum = (prospect.followup_count || 0) + 1;
    telemetryBus.setWorkerActivity(accountId, 'OUTREACH_DM', `Following up with @${prospect.username}`, { target: `@${prospect.username}` });
    logger.action('FollowUp', `Sending follow-up #${nextNum} to @${prospect.username}`);

    try {
      const ws = getWorkspaceSettings();
      const rendered = renderAppointmentScript(3, prospect, ws);
      const msgText = rendered.text;

      if (!msgText) {
        return { attempted: false, outcome: 'SKIPPED_EMPTY' };
      }

      const cfg = getPipelineConfig();
      const hardCap = this.resolveColdDmCap(accountId, safetyProfile, cfg.maxColdDmsPerDay);
      if (!QuotaLedger.consumeColdDm(accountId, safetyProfile, Math.max(hardCap, 1))) {
        return { attempted: false, outcome: 'SKIPPED_CAP' };
      }

      let sent = false;
      try {
        await page.goto(prospect.profile_url || `https://www.instagram.com/${prospect.username}/`, {
          waitUntil: 'domcontentloaded',
          timeout: 30000,
        });
        await Humanizer.randomPause(2.5, 4.5);

        const msgBtn = page.locator('header div[role="button"]:text-is("Message"), header button:text-is("Message")').first();
        if (!(await msgBtn.isVisible({ timeout: 4000 }).catch(() => false))) {
          QuotaLedger.refundColdDm(accountId);
          updateProspect(prospect.id, { next_followup_at: null });
          return { attempted: false, outcome: 'FAILED' };
        }

        await Humanizer.humanClick(page, msgBtn);
        await Humanizer.randomPause(2.5, 4.5);

        const composer = page
          .locator('div[role="textbox"][contenteditable="true"], textarea[placeholder*="Message"]')
          .last();
        await composer.waitFor({ state: 'visible', timeout: 10000 });
        await composer.click();
        await Humanizer.randomPause(0.4, 1.0);

        await Humanizer.typeSingleMessage(page, msgText, { allowShiftEnter: true });
        await Humanizer.randomPause(1.0, 2.5);
        await page.keyboard.press('Enter');
        sent = true;
        await Humanizer.randomPause(4.0, 9.0);
      } catch (err) {
        if (!sent) QuotaLedger.refundColdDm(accountId);
        throw err;
      }

      // Message 3 is the single ~7-day bump in the Appointment Setter Sequence;
      // if followed by this account, schedule slow-unfollow eligibility 4-5 days later (~Day 11-12) if still no reply.
      const unfollowGraceDays = Math.max(3, Number(ws.unfollowAfterFollowupDays ?? 5));
      const unfollowJitterHours = Math.floor(Math.random() * 24);
      const unfollowEligibleAt = prospect.followed_by_account_id === accountId && !prospect.unfollowed_at
        ? new Date(Date.now() + (unfollowGraceDays * 24 + unfollowJitterHours) * 3600 * 1000).toISOString()
        : null;

      updateProspect(prospect.id, {
        stage: 'FOLLOW_UP_PENDING',
        followup_count: nextNum,
        sequence_step: 3,
        next_followup_at: null,
        unfollow_eligible_at: unfollowEligibleAt,
        processing_ms: Date.now() - startedAt,
      });
      recordDailyMetric(accountId, 'follow_ups', 1);
      addProspectEvent(prospect.id, accountId, 'FOLLOW_UP_SENT', `Sent Follow-Up #${nextNum}`);
      telemetryBus.publish('prospect_update', { id: prospect.id, username: prospect.username, stage: 'FOLLOW_UP_PENDING', accountId });

      logger.success(`[FollowUp] Sent follow-up #${nextNum} to @${prospect.username}`);
      return { attempted: true, username: prospect.username, outcome: 'SENT', entryPoint: 'FOLLOW_UP' };
    } catch (err: any) {
      logger.error(`[FollowUp] Failed for @${prospect.username}: ${err.message}`);
      return { attempted: true, username: prospect.username, outcome: 'FAILED' };
    }
  }

  /**
   * Slowly unfollow a single non-responder 4-5 days after Message 3 follow-up (<= 10/day across fleet).
   * Skips anyone who replied or shows "Follows you", and mixes organic scrolling/reading pauses.
   */
  static async processNextUnfollow(
    page: Page,
    accountId: string,
    logger: Logger
  ): Promise<{ attempted: boolean; username?: string; outcome: 'UNFOLLOWED' | 'KEPT_MUTUAL' | 'SKIPPED' | 'FAILED' }> {
    const acc = AccountRegistry.getInstance().get(accountId);
    if (isWarmupOnlyAccount(acc) || accountId === 'profile_7') {
      return { attempted: false, outcome: 'SKIPPED' };
    }

    const ws = getWorkspaceSettings();
    if (!QuotaLedger.hasUnfollowBudget(accountId, ws.maxFleetUnfollowsPerDay ?? 10)) {
      return { attempted: false, outcome: 'SKIPPED' };
    }

    const target = claimNextUnfollowProspect(accountId);
    if (!target) {
      return { attempted: false, outcome: 'SKIPPED' };
    }

    try {
      telemetryBus.setWorkerActivity(accountId, 'SLOW_UNFOLLOW', `Checking follow status for @${target.username}`, { target: `@${target.username}` });
      await page.goto(target.profile_url || `https://www.instagram.com/${target.username}/`, {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
      });
      await Humanizer.randomPause(2.5, 5.5);
      await Humanizer.maybeHumanMisclick(page, 0.15);

      const profileState = await page.evaluate(() => {
        const body = document.body.innerText || '';
        const followsBack = /\bfollows you\b/i.test(body);
        return { followsBack };
      });

      if (profileState.followsBack) {
        updateProspect(target.id, { unfollow_eligible_at: null });
        addProspectEvent(target.id, accountId, 'KEPT_FOLLOW', `@${target.username} follows back — kept follow`);
        logger.info(`[SlowUnfollow] @${target.username} follows back — skipping unfollow`);
        return { attempted: true, username: target.username, outcome: 'KEPT_MUTUAL' };
      }

      const followingBtn = page.locator(
        'header button:has-text("Following"), header button:has-text("Requested"), header div[role="button"]:has-text("Following")'
      ).first();

      if (!(await followingBtn.isVisible({ timeout: 3000 }).catch(() => false))) {
        updateProspect(target.id, { unfollowed_at: new Date().toISOString(), unfollow_eligible_at: null });
        return { attempted: false, username: target.username, outcome: 'SKIPPED' };
      }

      await Humanizer.humanClick(page, followingBtn);
      await Humanizer.randomPause(1.0, 2.5);

      const confirmUnfollow = page.locator(
        'div[role="dialog"] button:text-is("Unfollow"), div[role="dialog"] div[role="button"]:text-is("Unfollow"), button:text-is("Unfollow")'
      ).first();
      if (await confirmUnfollow.isVisible({ timeout: 3500 }).catch(() => false)) {
        await Humanizer.humanClick(page, confirmUnfollow);
        await Humanizer.randomPause(1.5, 3.5);
      }

      const nowIso = new Date().toISOString();
      recordDailyMetric(accountId, 'unfollows', 1);
      QuotaLedger.recordInteraction(accountId, `unfollow-${target.username}`, 'UNFOLLOW', {
        targetUsername: target.username,
        targetUrl: target.profile_url || `https://www.instagram.com/${target.username}/`,
        source: 'Slow Unfollow',
        detail: `Slow unfollowed non-responder @${target.username}`,
      });
      updateProspect(target.id, {
        unfollowed_at: nowIso,
        unfollow_eligible_at: null,
        stage: 'CLOSED',
      });
      addProspectEvent(target.id, accountId, 'UNFOLLOWED', `Slowly unfollowed after non-response`);
      telemetryBus.publish('prospect_update', { id: target.id, username: target.username, stage: 'CLOSED', accountId });
      logger.info(`[SlowUnfollow] Unfollowed non-responder @${target.username}`);
      return { attempted: true, username: target.username, outcome: 'UNFOLLOWED' };
    } catch (err: any) {
      logger.warn(`[SlowUnfollow] Failed for @${target.username}: ${err.message}`);
      return { attempted: true, username: target.username, outcome: 'FAILED' };
    }
  }
}
