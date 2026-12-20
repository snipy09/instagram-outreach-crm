import { BrowserEngine } from '../engine/browser';
import { AIBrain } from '../ai/brain';
import { Storage } from '../utils/storage';
import { Logger } from '../utils/logger';
import { Humanizer } from '../engine/humanizer';
import { DMEngine } from '../engine/dm-engine';
import { QuotaLedger } from '../storage/quota-ledger';
import { upsertAccountRow, updateAccountStatus, recordDailyMetric, getDb, markAccountSessionStart, flushAccountSessionProgress, getWorkspaceSettings, getDailyCycleStateRaw, getAccountWarmupBreakdown, getPipelineConfig, claimNextUnfollowProspect } from '../storage/db';
import { getIstDayKey } from '../utils/time';
import { config, getActiveLimits } from '../config';
import { ActionQueue, ActionJob } from '../queue/scheduler';
import { TotpGenerator } from '../utils/totp';
import { StoryEngine } from '../engine/story-engine';
import { CompetitorSiphon } from '../engine/competitor-siphon';
import { OutreachEngine } from '../engine/outreach-engine';
import { ProspectResearcher } from '../engine/prospect-researcher';
import { FollowUpEngine } from '../engine/followup-engine';
import { DailyStrategyPlanner, type SessionActionCard, type SessionMoodProfile } from '../engine/daily-strategy';
import { detectChallenge, type ChallengeSignal } from '../engine/challenge-detector';
import { Notifier } from '../utils/notifier';
import { AccountRegistry, defaultAutomationModules, isWarmupOnlyAccount } from '../accounts/registry';
import { telemetryBus } from '../utils/event-bus';
import type { Page } from 'patchright';
import fs from 'fs';
import path from 'path';

export class AccountWorker {
    private accountId: string;
    private browserEngine: BrowserEngine;
    private storage: Storage;
    private logger: Logger;
    private brain: AIBrain;
    private isRunning: boolean = false;
    private page: Page | null = null;
    private dmEngine: DMEngine;
    private storyEngine: StoryEngine;
    private competitorSiphon: CompetitorSiphon;
    private safetyProfile: string;
    /** This account's own hashtag set (falls back to global .env). */
    private hashtags: string[];
    /** Recurring actions enabled for this account in the dashboard. */
    private modules: Set<string>;
    /** Rotates DM sweeps and engagement cycles so DMs are never starved. */
    private cycleCount: number = 0;
    private warmedUpSinceWake: boolean = false;
    private readonly accountPaceFactor: number = 0.8 + Math.random() * 0.7; // 0.8x - 1.5x unique per account
    // Per-account randomized daily engagement ceiling ratio so accounts never stop at identical fixed counts
    private readonly dailyLikeRatio: number = 0.55 + Math.random() * 0.45;
    private readonly dailyCommentRatio: number = 0.50 + Math.random() * 0.50;
    private readonly watchCooldownMinSec: number = 150 + Math.floor(Math.random() * 120); // 2.5-4.5 min
    private readonly watchCooldownMaxSec: number = 300 + Math.floor(Math.random() * 240); // 5-9 min
    // Per-account shifted sleep window (-45 to +60 min) so accounts don't wake/sleep in lockstep
    private readonly sleepOffsetMinutes: number = -45 + Math.floor(Math.random() * 106);
    // Session-based scheduling fallback (only used when DailyCycle is disabled)
    private sessionStartedAt: number = Date.now();
    private sessionDurationMs: number = (12 + Math.random() * 8) * 60 * 1000;
    // Organic startup warmup before DMs on every wake-up (6-10 min randomized)
    private readonly startupWarmupMs: number = (6 + Math.random() * 4) * 60 * 1000;
    private workerBootedAt: number = Date.now();
    private totalWarmupBaseSec: number = 0;
    private lastFlushedWarmupSec: number = 0;
    private sessionMood: SessionMoodProfile = DailyStrategyPlanner.createMoodProfile();
    private actionDeck: SessionActionCard[] = [];

    private totpSecret?: string;

    constructor(
        accountId: string,
        browserEngine: BrowserEngine,
        storage: Storage,
        logger: Logger,
        brain: AIBrain,
        safetyProfile: string = config.safety.profile,
        hashtags?: string[],
        totpSecret?: string,
        modules?: string[]
    ) {
        this.accountId = accountId;
        this.browserEngine = browserEngine;
        this.storage = storage;
        this.logger = logger;
        this.brain = brain;
        this.safetyProfile = safetyProfile;
        // Per-account hashtags; fall back to the global .env list.
        this.hashtags = hashtags?.length ? hashtags : config.targeting.hashtags;
        this.modules = new Set(modules ?? defaultAutomationModules());
        this.dmEngine = new DMEngine(accountId, brain, logger, safetyProfile);
        this.storyEngine = new StoryEngine(accountId, logger);
        this.competitorSiphon = new CompetitorSiphon(accountId, logger);
        this.totpSecret = totpSecret;
    }

    public getIsRunning(): boolean {
        return this.isRunning;
    }

    private flushWarmupElapsed(markCompleted: boolean = false): void {
        try {
            const elapsedSec = Math.max(0, Math.floor((Date.now() - this.workerBootedAt) / 1000));
            const deltaSec = Math.max(0, elapsedSec - this.lastFlushedWarmupSec);
            flushAccountSessionProgress(
                this.accountId,
                new Date(this.workerBootedAt).toISOString(),
                elapsedSec,
                deltaSec,
                markCompleted
            );
            this.lastFlushedWarmupSec = Math.max(this.lastFlushedWarmupSec, elapsedSec);
        } catch (_) { }
    }

    /** Begin the action loop: launch browser, verify session, then run cycles. */
    async start(): Promise<void> {
        this.logger.info(`Starting action loop`);
        this.isRunning = true;
        this.workerBootedAt = Date.now();
        this.lastFlushedWarmupSec = 0;
        this.sessionStartedAt = this.workerBootedAt;
        telemetryBus.setSessionBreakAt(this.accountId, new Date(this.sessionStartedAt + this.sessionDurationMs).toISOString());
        telemetryBus.setWorkerActivity(this.accountId, 'STARTING', 'Opening browser & checking login');

        // Mirror this account into SQLite up front without wiping existing fields like warmup_started_at or username.
        try {
            const diskAcc = AccountRegistry.getInstance().get(this.accountId);
            upsertAccountRow({
                id: this.accountId,
                username: diskAcc?.username || this.accountId,
                label: diskAcc?.label,
                safetyProfile: this.safetyProfile,
                accountContext: diskAcc?.targeting?.accountContext,
                targetHashtags: diskAcc?.targeting?.hashtags,
                proxy: diskAcc?.proxy,
                deviceProfile: diskAcc?.deviceProfile,
                totpSecret: diskAcc?.totpSecret,
                warmupEnabled: diskAcc?.warmupEnabled,
                warmupStartedAt: diskAcc?.warmupStartedAt,
                authenticated: true,
                enabled: true,
                status: 'RUNNING',
            });
            this.totalWarmupBaseSec = markAccountSessionStart(this.accountId, new Date(this.workerBootedAt).toISOString());
        } catch (err: any) {
            this.logger.warn(`Account row sync failed: ${err.message}`);
        }

        try {
            if (config.safety.challengeHandoff) {
                this.logger.info('Challenge handoff is ON — browser window will be visible so a human can clear walls.');
            }
            this.page = await this.browserEngine.launch(!config.safety.challengeHandoff);
        } catch (err: any) {
            this.logger.error(`Failed to launch browser: ${err.message}`);
            this.isRunning = false;
            return;
        }

        // Verify session is still valid before entering the loop
        try {
            await this.page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded', timeout: 25000 });
            await Humanizer.randomPause(2, 5);

            // Attempt autonomous 2FA resolution if checkpoint is encountered
            await this.handle2FACheckpoint(this.page);

            // A challenge wall or login redirect at startup means every later action fails silently.
            if (this.isCheckpointUrl(this.page.url())) {
                const hitUrl = this.page.url();
                const isLogin = hitUrl.includes('/accounts/login/');
                const nextStatus = isLogin ? 'AUTH_REQUIRED' : 'CHALLENGE';
                this.logger.error(`Startup verification failed (${nextStatus}: ${hitUrl}). Stopping worker.`);
                try {
                    updateAccountStatus(this.accountId, nextStatus);
                    AccountRegistry.getInstance().update(this.accountId, {
                        status: nextStatus,
                        ...(isLogin ? { authenticated: false } : {}),
                    });
                } catch (_) { }
                telemetryBus.setWorkerActivity(this.accountId, nextStatus, isLogin ? 'Login required — update cookies' : 'Verification / warning detected', { target: hitUrl });
                telemetryBus.publish('account_alert', { accountId: this.accountId, status: nextStatus, url: hitUrl });
                this.isRunning = false;
                return;
            }

            if (await this.detectAndHandleChallenge(this.page, 'during startup')) {
                this.isRunning = false;
                return;
            }

            const loginInput = await this.page.$('input[name="username"], input[name="email"], input[type="password"]');
            const savedSplashBtn = await this.page.$('button:has-text("Use another profile"), div[role="button"]:has-text("Use another profile")');
            if (loginInput || savedSplashBtn) {
                this.logger.error(`Session expired — login prompt detected. Stopping worker.`);
                try {
                    updateAccountStatus(this.accountId, 'AUTH_REQUIRED');
                    AccountRegistry.getInstance().update(this.accountId, {
                        authenticated: false,
                        status: 'AUTH_REQUIRED',
                    });
                } catch (_) { }
                telemetryBus.setWorkerActivity(this.accountId, 'AUTH_REQUIRED', 'Login required — update cookies');
                telemetryBus.publish('account_alert', { accountId: this.accountId, status: 'AUTH_REQUIRED', url: this.page.url() });
                this.isRunning = false;
                return;
            }
        } catch (err: any) {
            if (this.isAuthError(err)) {
                this.logger.error(`Session check failed due to auth error: ${err.message}. Stopping worker.`);
                try {
                    updateAccountStatus(this.accountId, 'AUTH_REQUIRED');
                    AccountRegistry.getInstance().update(this.accountId, { authenticated: false, status: 'AUTH_REQUIRED' });
                } catch (_) { }
                this.isRunning = false;
                return;
            }
            this.logger.error(`Error during initial session check: ${err.message}`);
        }

        try {
            updateAccountStatus(this.accountId, 'IDLE');
            AccountRegistry.getInstance().update(this.accountId, { status: 'IDLE', authenticated: true });
        } catch (_) { }
        this.logger.success(`Session verified. Surfing and engaging...`);

        // Stagger initial requests so multiple workers do not hit Instagram simultaneously.
        const staggerSec = 5 + Math.floor(Math.random() * 30);
        telemetryBus.setWorkerActivity(this.accountId, 'STAGGER', `Starting in ${staggerSec}s`, { delaySec: staggerSec });
        await Humanizer.randomPause(staggerSec, staggerSec + 2);

        // --- MAIN EVENT LOOP ---
        while (this.isRunning) {
            try {
                if (this.isCheckpointUrl(this.page.url())) {
                    const hitUrl = this.page.url();
                    const kind = hitUrl.includes('/accounts/suspended/')
                        ? 'instagram-suspended'
                        : hitUrl.includes('/accounts/login/')
                            ? 'instagram-login'
                            : hitUrl.includes('/accounts/scraping_warning')
                                ? 'instagram-scraping-warning'
                                : 'instagram-checkpoint';
                    const nextStatus = kind === 'instagram-login' ? 'AUTH_REQUIRED' : 'CHALLENGE';
                    this.logger.error(`Checkpoint/verification page detected (${hitUrl}). Stopping worker to protect account.`);
                    try {
                        updateAccountStatus(this.accountId, nextStatus);
                        AccountRegistry.getInstance().update(this.accountId, {
                            status: nextStatus,
                            ...(kind === 'instagram-login' ? { authenticated: false } : {}),
                        });
                    } catch (_) { }
                    telemetryBus.setWorkerActivity(this.accountId, nextStatus, `Stopped on ${kind}`, { target: hitUrl });
                    telemetryBus.publish('account_alert', { accountId: this.accountId, status: nextStatus, url: hitUrl });
                    Notifier.notifyChallenge({
                        accountId: this.accountId,
                        kind,
                        url: hitUrl,
                        evidence: ['isCheckpointUrl'],
                    }).catch(() => { });
                    this.isRunning = false;
                    break;
                }

                // Full check: catches vendor walls (Turnstile, DataDome, ...) that
                // never change the URL, plus unlisted Instagram checkpoints.
                if (await this.detectAndHandleChallenge(this.page, 'during loop')) {
                    this.isRunning = false;
                    break;
                }
                const ws = getWorkspaceSettings();
                const useDailyCycle = ws.dailyCycleEnabled !== false;
                if (useDailyCycle) {
                    const dc = getDailyCycleStateRaw<{ accounts?: Record<string, { sessionEndsAt?: number | null }> }>();
                    const endsAt = dc?.accounts?.[this.accountId]?.sessionEndsAt;
                    if (endsAt) telemetryBus.setSessionBreakAt(this.accountId, new Date(endsAt).toISOString());
                }

                // 1. Per-account sleep cycle check (skipped when DailyCycle owns the schedule)
                if (!useDailyCycle && this.sleepUntilMorning()) {
                    this.logger.info(`Sleep rhythm active. Waiting...`);
                    telemetryBus.setWorkerActivity(this.accountId, 'SLEEPING', 'Offline until morning', { delaySec: 1800 });
                    await Humanizer.randomPause(1800, 3600);
                    this.sessionStartedAt = Date.now();
                    telemetryBus.setSessionBreakAt(this.accountId, new Date(this.sessionStartedAt + this.sessionDurationMs).toISOString());
                    this.warmedUpSinceWake = false;
                    continue;
                }

                // 1b. Internal session break (only when DailyCycle is disabled; DailyCycle closes browser for breaks)
                if (!useDailyCycle && Date.now() - this.sessionStartedAt >= this.sessionDurationMs) {
                    const breakMin = 8 + Math.floor(Math.random() * 11);
                    this.logger.info(`[Session] Active window complete. Taking organic break for ~${breakMin} min...`);
                    telemetryBus.setWorkerActivity(this.accountId, 'SESSION_BREAK', `On break (${breakMin}m)`, { delaySec: breakMin * 60 });
                    await Humanizer.randomPause(breakMin * 60, (breakMin + 3) * 60);
                    this.sessionStartedAt = Date.now();
                    this.sessionDurationMs = (12 + Math.random() * 8) * 60 * 1000;
                    telemetryBus.setSessionBreakAt(this.accountId, new Date(this.sessionStartedAt + this.sessionDurationMs).toISOString());
                    this.warmedUpSinceWake = false;
                    continue;
                }

                this.cycleCount++;

                // 1c. First-Action Reels Gate: whenever starting or waking up from a break/sleep,
                //     the VERY FIRST action MUST scroll randomized 5-9+ Reels organically before anything else.
                if (!this.warmedUpSinceWake) {
                    const hasEngageBudget =
                        QuotaLedger.hasBudget(this.accountId, 'LIKE', this.safetyProfile) ||
                        QuotaLedger.hasBudget(this.accountId, 'COMMENT', this.safetyProfile);
                    await this.runReelsScrollCycle(this.page, !hasEngageBudget, 5, 8);
                    this.warmedUpSinceWake = true;
                    this.flushWarmupElapsed();
                    continue;
                }

                // Startup warmup gate: cleared once mandatory 5-8 startup Reels finish on wake
                // (or 60m daily warmup if not yet warmed up today)
                let todayWarmupSec = 0;
                try {
                    todayWarmupSec = getAccountWarmupBreakdown(
                        this.accountId,
                        getIstDayKey(),
                        true,
                        new Date(this.workerBootedAt).toISOString(),
                        this.totalWarmupBaseSec
                    ).todayElapsedSec;
                } catch (_) { }
                const startupWarmupDone =
                    process.env.IG_PACING_SCALE === '0' ||
                    (this.warmedUpSinceWake && (todayWarmupSec >= 3600 || Date.now() - this.workerBootedAt >= this.startupWarmupMs));

                // Explicit queued manual job always runs cleanly if present
                const queuedJob = ActionQueue.getNextJobForAccount(this.accountId);
                if (queuedJob) {
                    this.logger.action('QueueJob', `Executing job ${queuedJob.id} (${queuedJob.type})`);
                    ActionQueue.updateStatus(queuedJob.id, 'RUNNING', this.accountId);
                    try {
                        await this.executeJob(this.page, queuedJob);
                        ActionQueue.updateStatus(queuedJob.id, 'COMPLETED', this.accountId);
                    } catch (jobErr: any) {
                        this.logger.error(`Job ${queuedJob.id} failed: ${jobErr.message}`);
                        ActionQueue.updateStatus(queuedJob.id, 'FAILED', this.accountId, jobErr.message);
                    }
                    await Humanizer.cooldownPause(delaySec => {
                        telemetryBus.setWorkerActivity(this.accountId, 'COOLDOWN', `Post-job cooldown (${delaySec}s)`, { delaySec });
                    });
                    continue;
                }

                // Stochastic DailyStrategyPlanner Deck — no fixed predictable ordering
                const snap = QuotaLedger.snapshot(this.accountId);
                const effLimits = QuotaLedger.resolveEffectiveLimits(this.accountId, this.safetyProfile);
                const canLike = QuotaLedger.hasBudget(this.accountId, 'LIKE', this.safetyProfile) && snap.likesToday < effLimits.dailyLikes;
                const canComment = QuotaLedger.hasBudget(this.accountId, 'COMMENT', this.safetyProfile) && snap.commentsToday < effLimits.dailyComments;
                const hasEngageBudget = (this.modules.has('hashtagLike') && canLike) || (this.modules.has('hashtagComment') && canComment);
                const watchOnlyMode = !hasEngageBudget;

                const accMeta = AccountRegistry.getInstance().get(this.accountId);
                const warmupOnlyMode = isWarmupOnlyAccount(accMeta);
                const pipeCfg = getPipelineConfig();
                const inWin = OutreachEngine.isInOutreachWindow();
                const coldCap = !warmupOnlyMode ? OutreachEngine.resolveColdDmCap(this.accountId, this.safetyProfile, pipeCfg.maxColdDmsPerDay) : 0;
                const hasColdDmBudget = !warmupOnlyMode && coldCap > 0 && OutreachEngine.coldDmsSentToday(this.accountId) < coldCap;

                if (this.actionDeck.length === 0) {
                    const dueFollowUps = !warmupOnlyMode ? FollowUpEngine.getDueFollowUps(this.accountId, 1) : [];
                    const hasUnfollowEligible = !warmupOnlyMode && Boolean(claimNextUnfollowProspect(this.accountId)) && QuotaLedger.hasUnfollowBudget(this.accountId, ws.maxFleetUnfollowsPerDay ?? 10);
                    const waitingRow = !warmupOnlyMode
                        ? (getDb().prepare("SELECT COUNT(*) AS c FROM prospects WHERE assigned_account_id = ? AND stage = 'WAITING_FOR_REPLY'").get(this.accountId) as { c: number })
                        : { c: 0 };
                    const hasTouch1Budget = !warmupOnlyMode && pipeCfg.twoTouchEnabled && OutreachEngine.hasTouch1Budget(this.accountId, this.safetyProfile);
                    const hasTouch2Ready = !warmupOnlyMode && pipeCfg.twoTouchEnabled && OutreachEngine.hasMaturedTouch2Prospect(this.accountId);
                    this.actionDeck = DailyStrategyPlanner.buildSessionDeck({
                        warmupOnly: warmupOnlyMode,
                        inOutreachWindow: inWin,
                        hasColdDmModule: this.modules.has('coldDm') && startupWarmupDone,
                        hasDmReplyModule: this.modules.has('dmReply') && startupWarmupDone,
                        hasFollowUpDue: dueFollowUps.length > 0 && startupWarmupDone,
                        hasUnfollowEligible,
                        hasWaitingReplies: (waitingRow?.c || 0) > 0,
                        hasColdDmBudget,
                        hasEngageBudget,
                        hasTouch1Budget,
                        hasTouch2Ready,
                    });
                    this.logger.info(`[Strategy:${this.sessionMood.label}] Shuffled deck: ${this.actionDeck.join(' -> ')}`);
                }

                // Randomized inter-action pause + occasional harmless Home tab / misclick detour
                await Humanizer.randomPause(this.sessionMood.interCardDelayMinSec, this.sessionMood.interCardDelayMaxSec);
                await Humanizer.maybeHumanMisclick(this.page, this.sessionMood.misclickProb);

                const nextCard = this.actionDeck.shift() || 'REELS';

                if (nextCard === 'DM_SWEEP' && !warmupOnlyMode && this.modules.has('dmReply') && startupWarmupDone) {
                    await this.runDMCycle(this.page);
                } else if (nextCard === 'WARM_TOUCH_1' && !warmupOnlyMode && this.modules.has('coldDm') && startupWarmupDone) {
                    const touchRes = await OutreachEngine.performTouchOne(
                        this.page,
                        this.accountId,
                        this.safetyProfile,
                        this.brain,
                        this.logger
                    );
                    if (touchRes.attempted && this.isRunning) {
                        const interludeRoll = Math.random();
                        if (interludeRoll < 0.70) {
                            await this.runReelsScrollCycle(this.page, watchOnlyMode, 3, 6);
                        } else {
                            await this.runHomeFeedScrollCycle(this.page, watchOnlyMode);
                        }
                        const pauseSec = 30 + Math.floor(Math.random() * 55);
                        await Humanizer.randomPause(pauseSec, pauseSec + 10);
                    }
                } else if (nextCard === 'COLD_OUTREACH' && !warmupOnlyMode && this.modules.has('coldDm') && startupWarmupDone) {
                    const outRes = await OutreachEngine.processNextProspect(
                        this.page,
                        this.accountId,
                        this.safetyProfile,
                        this.brain,
                        this.logger
                    );
                    if (outRes.attempted && this.isRunning) {
                        const interludeRoll = Math.random();
                        if (interludeRoll < 0.65) {
                            await this.runReelsScrollCycle(this.page, watchOnlyMode, 4, 8);
                        } else if (interludeRoll < 0.90) {
                            await this.runHomeFeedScrollCycle(this.page, watchOnlyMode);
                        } else {
                            await this.runStoryWatchCycle(this.page);
                        }
                        const dmGapSec = outRes.outcome === 'SENT'
                            ? 55 + Math.floor(Math.random() * 95)
                            : 28 + Math.floor(Math.random() * 45);
                        telemetryBus.setWorkerActivity(
                            this.accountId,
                            'DM_INTERVAL',
                            `Browsing cooldown after ${outRes.outcome === 'SENT' ? 'DM' : 'Touch 1'} (${Math.round(dmGapSec / 10) / 10}s)`,
                            { delaySec: dmGapSec }
                        );
                        await Humanizer.randomPause(dmGapSec, dmGapSec + 10);
                    }
                } else if (nextCard === 'FOLLOW_UP' && !warmupOnlyMode && this.modules.has('coldDm') && startupWarmupDone && inWin) {
                    const due = FollowUpEngine.getDueFollowUps(this.accountId, 1);
                    if (due.length > 0) {
                        await OutreachEngine.processDueFollowUp(
                            this.page,
                            this.accountId,
                            this.safetyProfile,
                            this.brain,
                            this.logger,
                            due[0],
                            pipeCfg.followupDelayHours
                        );
                    }
                } else if (nextCard === 'SLOW_UNFOLLOW' && !warmupOnlyMode && startupWarmupDone) {
                    await OutreachEngine.processNextUnfollow(this.page, this.accountId, this.logger);
                } else if (nextCard === 'FEED') {
                    await this.runHomeFeedScrollCycle(this.page, watchOnlyMode);
                } else if (nextCard === 'EXPLORE' && !watchOnlyMode) {
                    await this.runCycle(this.page);
                } else if (nextCard === 'STORIES') {
                    await this.runStoryWatchCycle(this.page);
                } else if (nextCard === 'MICRO_BREAK') {
                    const pauseSec = 45 + Math.floor(Math.random() * 110);
                    telemetryBus.setWorkerActivity(this.accountId, 'COOLDOWN', `Natural pause (${pauseSec}s)`, { delaySec: pauseSec });
                    await Humanizer.randomPause(pauseSec, pauseSec + 15);
                } else {
                    await this.runReelsScrollCycle(this.page, watchOnlyMode, watchOnlyMode ? 4 : 5, watchOnlyMode ? 8 : 12);
                }

                this.flushWarmupElapsed();

                // Variable per-cycle breather scaled by account mood
                const limits = getActiveLimits();
                const cdScale = watchOnlyMode ? 1.15 : 0.75;
                const minCd = Math.round(limits.jitterMinSec * this.accountPaceFactor * cdScale * (0.7 + Math.random() * 0.5));
                const maxCd = Math.round(limits.jitterMaxSec * this.accountPaceFactor * cdScale * (0.8 + Math.random() * 0.5));
                const chosenCd = Math.max(25, minCd + Math.floor(Math.random() * Math.max(15, maxCd - minCd)));
                telemetryBus.setWorkerActivity(this.accountId, 'COOLDOWN', `Waiting ${Math.round(chosenCd / 60 * 10) / 10}m before next activity`, { delaySec: chosenCd });
                await Humanizer.randomPause(chosenCd, chosenCd + 5);
            } catch (err: any) {
                if (this.isAuthError(err)) {
                    this.logger.error(`Auth error detected: ${err.message}. Stopping gracefully.`);
                    try { updateAccountStatus(this.accountId, 'AUTH_REQUIRED'); } catch (_) { }
                    this.isRunning = false;
                    break;
                }
                this.logger.error(`Loop error: ${err.message}. Restarting in 60s...`);
                telemetryBus.setWorkerActivity(this.accountId, 'RECOVERING', 'Waiting 60s before retrying', { delaySec: 60 });
                await Humanizer.randomPause(60, 120);
            }
        }

        // Flush final warmup elapsed seconds and revert RUNNING -> IDLE (preserving CHALLENGE / AUTH_REQUIRED)
        this.flushWarmupElapsed(true);
        try {
            const row = getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(this.accountId) as { status?: string } | undefined;
            if (row?.status === 'RUNNING') updateAccountStatus(this.accountId, 'IDLE');
        } catch (_) { }
        telemetryBus.clearWorkerActivity(this.accountId);
        this.logger.info(`Worker stopped.`);
    }

    /**
     * Dispatch an enqueued ActionJob to the appropriate engagement method.
     */
    async executeJob(page: Page, job: ActionJob): Promise<void> {
        this.logger.action('ExecuteJob', `Job ${job.id}: ${job.type}`);
        if (job.type === 'STORY_VIEW' && job.payload?.username) {
            await this.storyEngine.viewUserStory(page, job.payload.username, job.payload.autoLike);
        } else if (job.type === 'COMPETITOR_SIPHON' && job.payload?.competitor) {
            await this.competitorSiphon.siphonProspects(page, job.payload.competitor, job.payload.options);
        } else if (job.type.includes('HASHTAG')) {
            const tag = job.payload?.hashtag || this.hashtags[0] || 'tech';
            await this.runCycle(page, tag);
        } else if (job.type === 'POST_ENGAGE' && job.payload?.postId) {
            await this.engageWithPost(page, job.payload.postId);
        } else if (job.type === 'DM_REPLY') {
            await this.runDMCycle(page);
        } else {
            await this.runCycle(page);
        }
    }

    /**
     * Engage with a specific post by shortcode ID.
     */
    async engageWithPost(page: Page, postId: string): Promise<void> {
        await page.goto(`https://www.instagram.com/p/${postId}/`, { waitUntil: 'domcontentloaded' });
        await Humanizer.randomPause(2, 5);

        const ctx = await this.resolvePostContext(page, postId);
        const username = ctx.username || 'someone';
        let caption = ctx.caption;
        if (!caption) {
            try { caption = await page.locator('h1').innerText(); } catch (_) { }
        }

        if (config.filtering.strictRelevance) {
            const isRelevant = await this.brain.isPostRelevant(caption, username);
            if (!isRelevant) {
                this.logger.warn(`Skipping post /p/${postId}: Not relevant to account context.`);
                return;
            }
        }

        if (this.modules.has('hashtagLike') && QuotaLedger.consume(this.accountId, 'LIKE', this.safetyProfile)) {
            try {
                const likeSvg = page.locator('svg[aria-label="Like"]').first();
                if (await likeSvg.count() > 0) {
                    await likeSvg.click();
                    this.storage.addLike();
                    QuotaLedger.recordInteraction(this.accountId, postId, 'LIKE', {
                        targetUsername: username,
                        targetUrl: `https://www.instagram.com/p/${postId}/`,
                        source: 'Target Post',
                        detail: caption ? caption.slice(0, 140) : `Liked post /p/${postId}`,
                    });
                    this.logger.success(`Liked target post /p/${postId} by @${username}`);
                }
            } catch (_) { }
        }

        if (this.modules.has('hashtagComment')) {
            await this.tryCommentCurrentPost(
                page,
                postId,
                username,
                caption,
                'Target Post',
                `https://www.instagram.com/p/${postId}/`
            );
        }
    }

    /**
     * Run one DM inbox sweep. All safety gating lives in DMEngine; this method
     * only handles logging and letting auth errors bubble to the main loop.
     */
    async runDMCycle(page: Page): Promise<void> {
        telemetryBus.setWorkerActivity(this.accountId, 'DM_SWEEP', 'Checking inbox replies', { target: 'Direct Inbox' });
        this.logger.action('DM', 'Sweeping inbox for unread messages');
        const result = await this.dmEngine.sweepInbox(page);
        FollowUpEngine.syncInboundReplies(result);

        if (result.replied > 0) this.storage.addDM();
        if (result.escalated > 0) {
            this.logger.success(`${result.escalated} hot lead(s) flagged for human follow-up`);
        }
    }

    /** Signal the worker to stop cleanly and persist up-to-the-second warmup progress. */
    stop(): void {
        this.logger.info(`Stop requested.`);
        this.isRunning = false;
        this.flushWarmupElapsed(true);
    }

    /**
     * Perform one engagement cycle: pick a hashtag, browse posts,
     * check relevance via AIBrain, then like/comment within quota.
     */
    async runCycle(page: Page, specificTag?: string): Promise<void> {
        const hashtags = this.hashtags;
        const tag = specificTag || hashtags[Math.floor(Math.random() * hashtags.length)];
        telemetryBus.setWorkerActivity(this.accountId, 'WARMUP_HASHTAG', `Browsing #${tag}`, { target: `#${tag}` });
        this.logger.action('Explore', `Browsing #${tag}`);

        await page.goto(`https://www.instagram.com/explore/tags/${tag}/`, { waitUntil: 'domcontentloaded' });
        await Humanizer.randomPause(3, 7);

        const posts = await page.$$('article a[href^="/p/"], article a[href^="/reel/"], main a[href^="/p/"], main a[href^="/reel/"], a[href^="/p/"], a[href^="/reel/"]');
        if (posts.length > 0) {
            // Open a random post from the top few
            await posts[Math.floor(Math.random() * Math.min(9, posts.length))].click();
            await Humanizer.randomPause(3, 6);

            const ctx = await this.resolvePostContext(page, tag);
            const username = ctx.username || 'someone';
            const caption = ctx.caption;
            const postId = ctx.postId;

            this.logger.action('AI Reading', `Post by @${username}: "${caption.slice(0, 40)}..."`);

            // --- STRICT RELEVANCE AI CHECK ---
            if (config.filtering.strictRelevance) {
                const isRelevant = await this.brain.isPostRelevant(caption, username);
                if (!isRelevant) {
                    this.logger.warn(`Skipping post by @${username}: Not relevant.`);
                    await page.keyboard.press('Escape');
                    return;
                }
                this.logger.success(`Post is relevant! Generating engagement...`);
            }

            if (QuotaLedger.hasInteracted(this.accountId, postId)) {
                this.logger.info(`Already interacted with ${postId} — skipping`);
                await page.keyboard.press('Escape');
                return;
            }

            // Like action — quota consumed atomically before the click.
            if (this.modules.has('hashtagLike')) {
                await this.tryLikeCurrentPost(page, postId, username, `Hashtag #${tag}`, ctx.postUrl, caption);
            }

            // Comment action (randomized ~55% probability so comments aren't 1:1 with likes)
            if (this.modules.has('hashtagComment') && Math.random() < 0.55) {
                await this.tryCommentCurrentPost(page, postId, username, caption, `Hashtag #${tag}`, ctx.postUrl);
            }

            await page.keyboard.press('Escape');
        } else {
            this.logger.warn(`No posts found for hashtag #${tag}`);
        }
    }

    /**
     * Organic Reels scrolling session: watches >=5 Reels (default 6-12 in Session 2+,
     * 10-16 on first startup action) with randomized watch durations, randomized
     * clicks (comment drawer peeks, caption expands, saves, likes, comments), and
     * natural mixed scroll gestures.
     */
    async runReelsScrollCycle(page: Page, watchOnly = false, minReels = 6, maxReels = 12): Promise<void> {
        this.logger.action('Reels', `Watching Reels${watchOnly ? ' (browse only)' : ''}`);
        const effectiveMin = watchOnly ? 4 : Math.max(5, minReels);
        const effectiveMax = watchOnly ? Math.min(8, Math.max(effectiveMin, maxReels)) : Math.max(effectiveMin, maxReels);
        const span = effectiveMax - effectiveMin + 1;
        const reelsToWatch = effectiveMin + Math.floor(Math.random() * span);
        telemetryBus.setWorkerActivity(this.accountId, 'WARMUP_REELS', `Browsing Reels (0/${reelsToWatch})${watchOnly ? ' • passive' : ''}`, { target: 'Reels Feed' });
        await page.goto('https://www.instagram.com/reels/', { waitUntil: 'domcontentloaded' });
        await Humanizer.randomPause(3, 6);

        const likeProb = 0.20 + Math.random() * 0.22;
        const commentProb = 0.10 + Math.random() * 0.12;
        const saveProb = 0.08 + Math.random() * 0.12;
        const drawerPeekProb = 0.16 + Math.random() * 0.10;

        for (let i = 0; i < reelsToWatch && this.isRunning; i++) {
            if (this.isCheckpointUrl(page.url())) {
                this.logger.error(`Verification/warning URL detected during Reels (${page.url()}). Stopping.`);
                this.isRunning = false;
                break;
            }
            telemetryBus.setWorkerActivity(this.accountId, 'WARMUP_REELS', `Watching Reel ${i + 1}/${reelsToWatch}`, { target: 'Reels Feed' });
            // Mix quick skips (3-6s, ~30%) with full watches (9-22s, ~70%)
            if (Math.random() < 0.30) {
                await Humanizer.randomPause(3, 6);
            } else {
                await Humanizer.randomPause(9, 22);
            }

            // Randomized micro-interaction: occasionally open comments drawer & skim, or move mouse naturally
            if (!watchOnly && Math.random() < drawerPeekProb) {
                try {
                    const commIcon = page.locator('svg[aria-label="Comment"]').first();
                    if (await commIcon.isVisible().catch(() => false)) {
                        await Humanizer.humanClick(page, commIcon);
                        await Humanizer.randomPause(1.8, 4.2);
                        await Humanizer.humanScroll(page).catch(() => { });
                        await Humanizer.randomPause(1.0, 2.5);
                        await page.keyboard.press('Escape').catch(() => { });
                        await Humanizer.randomPause(0.8, 1.8);
                    }
                } catch (_) { }
            } else if (Math.random() < 0.18) {
                await Humanizer.humanMove(page, 300 + Math.floor(Math.random() * 400), 250 + Math.floor(Math.random() * 300)).catch(() => { });
            }

            const ctx = await this.resolvePostContext(page, 'reels');
            const postId = ctx.postId;
            const alreadyDone = QuotaLedger.hasInteracted(this.accountId, postId);

            if (!watchOnly && !alreadyDone) {
                const username = ctx.username || 'creator';
                const caption = ctx.caption;

                // Randomized Like (only if budget remains — never log wasted attempts)
                if (this.modules.has('hashtagLike') && QuotaLedger.hasBudget(this.accountId, 'LIKE', this.safetyProfile) && Math.random() < likeProb) {
                    await this.tryLikeCurrentPost(page, postId, username, 'Reels', ctx.postUrl, caption);
                }

                // Randomized Comment (only if budget remains)
                if (this.modules.has('hashtagComment') && QuotaLedger.hasBudget(this.accountId, 'COMMENT', this.safetyProfile) && Math.random() < commentProb) {
                    await this.tryCommentCurrentPost(page, postId, username, caption, 'Reels', ctx.postUrl);
                }

                // Occasional passive Save/Bookmark
                if (Math.random() < saveProb) {
                    await this.trySaveCurrentPost(page, postId, username, 'Reels', ctx.postUrl, caption);
                }
            }

            if (i < reelsToWatch - 1) {
                if (Math.random() < 0.06 && i > 0) {
                    await page.keyboard.press('ArrowUp').catch(() => { });
                    await Humanizer.randomPause(1.5, 3.0);
                }
                if (Math.random() < 0.6) {
                    await page.keyboard.press('ArrowDown').catch(() => { });
                } else {
                    await Humanizer.humanScroll(page);
                }
                await Humanizer.randomPause(1.5, 6.0);
            }
        }
        recordDailyMetric(this.accountId, 'reels_watched', reelsToWatch);
        this.logger.info(`Watched ${reelsToWatch} Reels`);
    }

    /**
     * Variable home-feed scrolling session (3-8 randomized scroll bursts with reading
     * pauses, occasional scroll-back, variable likes, and saves).
     */
    async runHomeFeedScrollCycle(page: Page, watchOnly = false): Promise<void> {
        this.logger.action('HomeFeed', `Browsing home feed${watchOnly ? ' (browse only)' : ''}`);
        telemetryBus.setWorkerActivity(this.accountId, 'WARMUP_FEED', `Scrolling Home Feed${watchOnly ? ' • passive' : ''}`, { target: 'Home Feed' });
        await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
        await Humanizer.randomPause(3, 6);

        const bursts = 3 + Math.floor(Math.random() * 6); // 3 to 8 variable bursts
        const likeProb = 0.14 + Math.random() * 0.28;      // Variable per-session 14%-42% like probability
        const saveProb = 0.08 + Math.random() * 0.15;      // Variable 8%-23% save probability
        for (let i = 0; i < bursts && this.isRunning; i++) {
            if (Math.random() < 0.20) {
                // Occasional slight scroll up as if re-reading a post
                await page.mouse.wheel(0, -(Math.floor(Math.random() * 280) + 100));
            } else {
                await Humanizer.humanScroll(page);
            }
            await Humanizer.randomPause(2.5, 9.0);
            if (!watchOnly && this.modules.has('hashtagLike') && Math.random() < likeProb) {
                const likeBtns = page.locator('article div[role="button"]:has(svg[aria-label="Like"]), article button:has(svg[aria-label="Like"])');
                const cnt = await likeBtns.count();
                if (cnt > 0 && QuotaLedger.consume(this.accountId, 'LIKE', this.safetyProfile)) {
                    const idx = Math.floor(Math.random() * Math.min(3, cnt));
                    const feedCtx = await this.resolvePostContext(page, `feed-${Date.now()}`);
                    await Humanizer.humanClick(page, likeBtns.nth(idx));
                    this.storage.addLike();
                    QuotaLedger.recordInteraction(this.accountId, feedCtx.postId, 'LIKE', {
                        targetUsername: feedCtx.username || null,
                        targetUrl: feedCtx.postUrl,
                        source: 'Home Feed',
                        detail: feedCtx.caption ? feedCtx.caption.slice(0, 140) : 'Liked post on Home Feed',
                    });
                    this.logger.success(`Liked post by @${feedCtx.username || 'creator'} on Home Feed`);
                    await Humanizer.randomPause(1, 3.5);
                }
            }
            if (!watchOnly && Math.random() < saveProb) {
                const saveCtx = await this.resolvePostContext(page, `feed-${Date.now()}`);
                await this.trySaveCurrentPost(page, saveCtx.postId, saveCtx.username, 'Home Feed', saveCtx.postUrl, saveCtx.caption);
            }
        }
        this.logger.info(`Finished home feed scroll (${bursts} bursts)`);
    }

    /**
     * Passive story watching session (random tray item, 1-5 slides, random pauses).
     */
    async runStoryWatchCycle(page: Page): Promise<void> {
        telemetryBus.setWorkerActivity(this.accountId, 'WARMUP_STORIES', 'Watching Stories', { target: 'Story Tray' });
        this.logger.action('Stories', `Watching Stories`);
        await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
        await Humanizer.randomPause(2.5, 5.5);

        const storyBtns = page.locator('div[role="button"] canvas, button[aria-label*="Story" i]');
        const available = await storyBtns.count();
        if (available === 0) {
            this.logger.info(`No story tray items visible — skipping`);
            return;
        }
        const pickIdx = Math.floor(Math.random() * Math.min(6, available));
        await Humanizer.humanClick(page, storyBtns.nth(pickIdx));
        const count = 1 + Math.floor(Math.random() * 5); // 1 to 5 slides
        for (let i = 0; i < count && this.isRunning; i++) {
            await Humanizer.randomPause(2.5, 7.5);
            if (Math.random() < 0.15 && i > 0) {
                await page.keyboard.press('ArrowLeft').catch(() => { });
                await Humanizer.randomPause(1.5, 3.5);
            }
            await page.keyboard.press('ArrowRight').catch(() => { });
        }
        await page.keyboard.press('Escape').catch(() => { });
        this.logger.info(`Watched ${count} story slide(s)`);
    }

    /** Passively bookmark/save the currently open post/Reel and log metadata. */
    private async trySaveCurrentPost(
        page: Page,
        postId?: string,
        username?: string,
        source: string = 'Reels / Feed',
        postUrl?: string | null,
        caption?: string
    ): Promise<void> {
        try {
            const saveBtn = page.locator('div[role="button"]:has(svg[aria-label="Save"]), button:has(svg[aria-label="Save"])').first();
            if ((await saveBtn.count()) > 0) {
                await Humanizer.humanClick(page, saveBtn);
                recordDailyMetric(this.accountId, 'saves', 1);
                QuotaLedger.recordInteraction(this.accountId, postId || `save-${Date.now()}`, 'SAVE', {
                    targetUsername: username || null,
                    targetUrl: postUrl || null,
                    source,
                    detail: caption ? caption.slice(0, 140) : 'Saved post during browsing',
                });
                this.logger.info(`Saved post for organic engagement`);
                await Humanizer.randomPause(1, 2);
            }
        } catch { /* non-fatal */ }
    }

    /** Like the currently open post/Reel if quota allows, storing target metadata. */
    private async tryLikeCurrentPost(
        page: Page,
        postId: string,
        username: string,
        source: string = 'Instagram',
        postUrl?: string | null,
        caption?: string
    ): Promise<void> {
        if (QuotaLedger.consume(this.accountId, 'LIKE', this.safetyProfile)) {
            try {
                const likeBtn = page.locator('div[role="button"]:has(svg[aria-label="Like"]), button:has(svg[aria-label="Like"]), svg[aria-label="Like"]').first();
                if (await likeBtn.count() > 0) {
                    const clicked = await Humanizer.humanClick(page, likeBtn);
                    if (!clicked) {
                        await likeBtn.scrollIntoViewIfNeeded().catch(() => { });
                        await likeBtn.click({ force: true, timeout: 8000 });
                    }
                    this.storage.addLike();
                    QuotaLedger.recordInteraction(this.accountId, postId, 'LIKE', {
                        targetUsername: username,
                        targetUrl: postUrl || null,
                        source,
                        detail: caption ? caption.slice(0, 140) : `Liked post by @${username || 'creator'}`,
                    });
                    this.logger.success(`Liked post by @${username || 'creator'}`);
                    await Humanizer.randomPause(1, 3);
                }
            } catch (e: any) {
                this.logger.warn(`Like failed: ${e.message}`);
            }
        } else {
            this.logger.info(`Like quota exhausted — skipping like`);
        }
    }

    /** Generate and submit an AI comment on the currently open post/Reel ONLY if it actually submits. */
    private async tryCommentCurrentPost(
        page: Page,
        postId: string,
        username: string,
        caption: string,
        source: string = 'Instagram',
        postUrl?: string | null
    ): Promise<void> {
        if (!QuotaLedger.hasBudget(this.accountId, 'COMMENT', this.safetyProfile)) {
            this.logger.info(`Comment quota exhausted — skipping comment`);
            return;
        }

        const cleanUser = username || 'creator';
        const boxSel = 'textarea[aria-label*="comment" i], textarea[placeholder*="comment" i], textarea';
        let commentBox = page.locator(boxSel).first();
        let consumed = false;

        try {
            // On Reels the comment drawer is collapsed by default — open it before looking for the textarea
            if (!(await commentBox.isVisible({ timeout: 1000 }).catch(() => false))) {
                const openCommentsBtn = page.locator('svg[aria-label="Comment"]').first();
                if (await openCommentsBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
                    await Humanizer.humanClick(page, openCommentsBtn).catch(() => {});
                    await Humanizer.randomPause(1.0, 2.0);
                    commentBox = page.locator(boxSel).first();
                }
            }

            if (!(await commentBox.isVisible({ timeout: 2500 }).catch(() => false))) {
                this.logger.warn(`Comment box not visible on ${postId} (${source}) — skipped without counting`);
                return;
            }

            const generatedComment = await this.brain.generateComment(caption, cleanUser);
            if (!generatedComment || !generatedComment.trim()) {
                return;
            }

            this.logger.info(`AI drafted comment: "${generatedComment}"`);
            await commentBox.click({ timeout: 3000 });
            await Humanizer.randomPause(0.3, 0.7);
            await page.keyboard.type(generatedComment, { delay: 35 + Math.floor(Math.random() * 35) });
            await Humanizer.randomPause(0.4, 0.9);

            const postBtn = page.locator('div[role="button"]:text-is("Post"), button:text-is("Post"), div[role="button"]:has-text("Post")').first();
            const postVisible = await postBtn.isVisible({ timeout: 1500 }).catch(() => false);
            if (!postVisible) {
                this.logger.warn(`Post button not visible on ${postId} (${source}) — skipped without counting`);
                return;
            }

            if (!QuotaLedger.consume(this.accountId, 'COMMENT', this.safetyProfile)) {
                this.logger.info(`Comment quota exhausted — skipping comment`);
                return;
            }
            consumed = true;

            if (!(await Humanizer.humanClick(page, postBtn))) {
                await postBtn.click();
            }
            await Humanizer.randomPause(1.8, 3.0);

            // Verify submission: textarea should clear and no error banner should appear
            const remainingText = await commentBox.inputValue({ timeout: 2000 }).catch(() => '');
            const errorToastVisible = await page
                .locator('text=/couldn.?t post|try again later|action blocked/i')
                .first()
                .isVisible({ timeout: 500 })
                .catch(() => false);

            if (errorToastVisible || (remainingText && remainingText.trim().length > 0)) {
                QuotaLedger.refund(this.accountId, 'COMMENT');
                consumed = false;
                this.logger.warn(`Comment on ${postId} did not confirm submit (toast=${errorToastVisible}, remaining=${remainingText.length}) — refunded quota`);
                return;
            }

            this.storage.addComment(postId);
            QuotaLedger.recordInteraction(this.accountId, postId, 'COMMENT', {
                targetUsername: cleanUser,
                targetUrl: postUrl || null,
                source,
                detail: generatedComment,
            });
            this.logger.success(`Commented on @${cleanUser}'s post!`);
        } catch (e: any) {
            if (consumed) {
                QuotaLedger.refund(this.accountId, 'COMMENT');
            }
            this.logger.warn(`Could not post comment on ${postId}: ${e?.message || 'Box closed or disabled'} — quota unchanged`);
        }
    }

    /**
     * Resolve shortcode, post URL, creator handle, and caption snippet from the currently visible post/Reel.
     */
    private async resolvePostContext(page: Page, fallbackTag: string): Promise<{
        postId: string;
        postUrl: string | null;
        username: string;
        caption: string;
    }> {
        const postId = await this.currentPostId(page, fallbackTag);
        let postUrl: string | null = /^[A-Za-z0-9_-]{5,}$/.test(postId) && !/unresolved/i.test(postId) && !postId.startsWith('feed-')
            ? `https://www.instagram.com/p/${postId}/`
            : null;
        let username = '';
        let caption = '';

        try {
            const rawUser = await page.locator('header a[href^="/"] span, header span a, a[role="link"] span').first().innerText({ timeout: 2200 });
            const clean = String(rawUser || '').replace(/^@/, '').split(/\s+/)[0].trim();
            if (clean && clean.length >= 2 && clean.length <= 40 && !/^(explore|reels|direct|stories|home)$/i.test(clean)) {
                username = clean;
            }
        } catch { }

        try {
            const rawCap = await page.locator('h1, article span[dir="auto"], span[dir="auto"]').first().innerText({ timeout: 2200 });
            caption = String(rawCap || '').replace(/\s+/g, ' ').trim().slice(0, 180);
        } catch { }

        if (!postUrl && username) {
            postUrl = `https://www.instagram.com/${username}/`;
        }

        return { postId, postUrl, username, caption };
    }

    /**
     * Resolve the Instagram shortcode of the currently open post, e.g. "Cx1Ab2".
     * Checks URL first, then visible permalink anchors in DOM before falling back.
     */
    private async currentPostId(page: Page, tag: string): Promise<string> {
        try {
            const url = page.url();
            const m = url.match(/\/(?:p|reel|reels)\/([A-Za-z0-9_-]{5,})/);
            if (m) return m[1];
            const href = await page.locator('a[href*="/reel/"], a[href*="/p/"]').first().getAttribute('href', { timeout: 1200 }).catch(() => null);
            if (href) {
                const dm = href.match(/\/(?:p|reel)\/([A-Za-z0-9_-]{5,})/);
                if (dm) return dm[1];
            }
        } catch { /* fall through to marker */ }
        return `${tag}-unresolved`;
    }

    /**
     * Detect a challenge wall and either hand it to the operator or park the account.
     * Returns true when the caller must stop the worker.
     *
     * Instagram 2FA is the one recoverable case: if the account has a TOTP
     * secret, the existing resolver gets one shot before anything else happens.
     *
     * With CHALLENGE_HANDOFF=true the browser runs visibly, the operator is
     * alerted, and the worker waits for the wall to be cleared by hand instead
     * of stopping. Nothing here solves or bypasses a challenge automatically.
     */
    private async detectAndHandleChallenge(page: Page, phase: string): Promise<boolean> {
        let signal: ChallengeSignal | null = null;
        try {
            signal = await detectChallenge(page);
        } catch (err: any) {
            this.logger.warn(`Challenge probe failed ${phase}: ${err.message}`);
            return false;
        }

        if (!signal || !signal.blocking) return false;

        if (signal.kind === 'instagram-2fa' && this.totpSecret) {
            this.logger.action('Challenge', `2FA checkpoint ${phase} — attempting TOTP resolution`);
            if (await this.handle2FACheckpoint(page)) {
                const recheck = await detectChallenge(page).catch(() => null);
                if (!recheck) return false;
                signal = recheck;
            }
        }

        this.logger.error(
            `Challenge "${signal.kind}" detected ${phase} ` +
            `(${signal.confidence} confidence, ${signal.url}) — ` +
            `evidence: ${signal.evidence.join('; ') || 'none'}.`
        );

        const handoff = config.safety.challengeHandoff;
        const screenshotPath = handoff ? await this.saveChallengeScreenshot(page, signal.kind) : null;

        try {
            updateAccountStatus(this.accountId, 'CHALLENGE');
        } catch (err: any) {
            this.logger.warn(`Could not persist CHALLENGE status: ${err.message}`);
        }

        try {
            const sent = await Notifier.notifyChallenge({
                accountId: this.accountId,
                kind: signal.kind,
                url: signal.url,
                evidence: signal.evidence,
                screenshotPath,
            });
            if (sent) this.logger.info('Challenge alert dispatched to operator channels');
        } catch (err: any) {
            this.logger.warn(`Challenge alert failed: ${err.message}`);
        }

        if (handoff) {
            const cleared = await this.waitForManualClear(page, signal, screenshotPath);
            if (cleared) {
                try {
                    updateAccountStatus(this.accountId, 'RUNNING');
                } catch (_) { /* status is best-effort */ }
                return false;
            }
        }

        this.logger.error(`Parking account @${this.accountId}.`);
        return true;
    }

    /** Persist a screenshot of the wall so the alert shows what the operator must clear. */
    private async saveChallengeScreenshot(page: Page, kind: string): Promise<string | null> {
        try {
            const dir = config.paths.challengesDir;
            fs.mkdirSync(dir, { recursive: true });
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            const file = path.join(dir, `${this.accountId}-${kind}-${stamp}.png`);
            await page.screenshot({ path: file });
            this.logger.info(`Challenge screenshot saved: ${file}`);
            return file;
        } catch (err: any) {
            this.logger.warn(`Challenge screenshot failed: ${err.message}`);
            return null;
        }
    }

    /**
     * Wait for a human to clear the wall in the visible browser window.
     * Polls the same detector every 10-20 s; returns true once the page is clean.
     */
    private async waitForManualClear(
        page: Page,
        signal: ChallengeSignal,
        screenshotPath: string | null
    ): Promise<boolean> {
        const minutes = Math.max(1, config.safety.challengeHandoffTimeoutMin);
        const deadline = Date.now() + minutes * 60 * 1000;

        this.logger.warn(
            `Handoff: clear the "${signal.kind}" wall in the visible browser window for @${this.accountId}. ` +
            `Waiting up to ${minutes} min.` +
            (screenshotPath ? ` Screenshot: ${screenshotPath}` : '')
        );

        while (this.isRunning && Date.now() < deadline) {
            await Humanizer.randomPause(10, 20);

            const still = await detectChallenge(page).catch(() => signal);
            if (!still) {
                this.logger.success(`Handoff: wall cleared for @${this.accountId} — resuming automation.`);
                return true;
            }
        }

        if (!this.isRunning) {
            this.logger.info(`Handoff cancelled: worker for @${this.accountId} was stopped.`);
        } else {
            this.logger.error(`Handoff timed out for @${this.accountId} after ${minutes} min.`);
        }
        return false;
    }

    /** Detect Instagram checkpoint, suspension, scraping warning, or login walls so the worker halts immediately. */
    private isCheckpointUrl(url: string): boolean {
        return (
            url.includes('/accounts/suspended/') ||
            url.includes('/accounts/disabled/') ||
            url.includes('/accounts/scraping_warning') ||
            url.includes('/challenge/') ||
            url.includes('/auth_platform/') ||
            url.includes('/accounts/login/')
        );
    }

    /** Check if the current time falls within the account's jittered sleep window (when enabled). */
    private sleepUntilMorning(): boolean {
        if (!config.safety.respectSleepWindow) return false;
        const now = new Date();
        const curMin = now.getHours() * 60 + now.getMinutes();
        const startMin = ((config.safety.sleepStart * 60 + this.sleepOffsetMinutes) % 1440 + 1440) % 1440;
        const endMin = ((config.safety.sleepEnd * 60 + this.sleepOffsetMinutes) % 1440 + 1440) % 1440;

        if (startMin > endMin) {
            return curMin >= startMin || curMin < endMin;
        }
        return curMin >= startMin && curMin < endMin;
    }

    /**
     * Autonomous 2FA checkpoint resolution using configured TOTP secret.
     */
    async handle2FACheckpoint(page: Page): Promise<boolean> {
        if (!this.totpSecret) return false;
        try {
            const codeInput = page.locator('input[name="verificationCode"], input[name="security_code"]').first();
            if (await codeInput.count() > 0 && await codeInput.isVisible()) {
                this.logger.action('2FA', 'Two-factor checkpoint detected — resolving via TOTP secret');
                const token = TotpGenerator.generate(this.totpSecret);
                await Humanizer.humanType(page, 'input[name="verificationCode"], input[name="security_code"]', token);
                const submitBtn = page.locator('button[type="button"]:has-text("Confirm"), button:has-text("Submit"), button[type="submit"]').first();
                if (await submitBtn.count() > 0) {
                    await submitBtn.click();
                    await Humanizer.randomPause(3, 6);
                    this.logger.success('2FA challenge submitted automatically');
                    return true;
                }
            }
        } catch (e: any) {
            this.logger.warn(`2FA auto-resolution error: ${e.message}`);
        }
        return false;
    }

    /** Detect session expiry / auth errors from error messages. */
    private isAuthError(err: any): boolean {
        const msg = (err.message || '').toLowerCase();
        return msg.includes('login')
            || msg.includes('auth')
            || msg.includes('session')
            || msg.includes('checkpoint')
            || msg.includes('please log in');
    }
}
