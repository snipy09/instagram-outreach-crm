import { BrowserEngine } from '../engine/browser';
import { Logger } from '../utils/logger';
import { getDb, AccountRow, upsertAccountRow, updateAccountStatus, markAccountSessionStart } from '../storage/db';
import { AccountWorker as EngineWorker } from './worker';
import { AccountRegistry as FileRegistry } from '../accounts/registry';
import { AIBrain } from '../ai/brain';
import { Storage } from '../utils/storage';
import { config } from '../config';
import { telemetryBus } from '../utils/event-bus';
import path from 'path';

// ---------------------------------------------------------------------------
// AccountWorker – tracks the runtime state of a single account's worker
// ---------------------------------------------------------------------------

export interface WorkerState {
  accountId: string;
  status: 'idle' | 'running' | 'stopped' | 'crashed';
  engine: BrowserEngine | null;
  error: string | null;
  startedAt: string | null;
  stoppedAt: string | null;
  warmupBaseSec?: number;
}

export class AccountWorker {
  readonly accountId: string;
  engine: BrowserEngine | null = null;
  state: WorkerState['status'] = 'idle';
  error: string | null = null;
  startedAt: string | null = null;
  stoppedAt: string | null = null;
  warmupBaseSec: number = 0;

  /** The real action-loop worker (likes/comments/DMs). */
  private engineWorker: EngineWorker | null = null;
  /** Background promise of the action loop; not awaited by start(). */
  private loop: Promise<void> | null = null;

  constructor(accountId: string) {
    this.accountId = accountId;
  }

  async start(): Promise<void> {
    this.state = 'running';
    this.error = null;
    this.startedAt = new Date().toISOString();
    this.stoppedAt = null;
    try {
      // Load this account's OWN config from data/accounts/<id>/state.json.
      // Previously this class only launched a browser and returned, so the
      // account never liked, commented or answered a single DM.
      const fileRegistry = FileRegistry.getInstance();
      fileRegistry.discover();
      const acc = fileRegistry.get(this.accountId);

      const safetyProfile = acc?.safetyProfile || config.safety.profile;
      const accountContext = acc?.targeting?.accountContext ?? config.targeting.accountContext;
      const hashtags = acc?.targeting?.hashtags?.length
        ? acc.targeting.hashtags
        : config.targeting.hashtags;

      // Per-account identity so account B's offer never leaks into account A.
      const brain = new AIBrain({
        accountId: this.accountId,
        accountContext,
      });

      const logger = new Logger(this.accountId);

      // Per-account stats file; a shared one made every account's counters lie.
      const storage = new Storage(
        path.join(config.paths.dataDir, 'accounts', this.accountId, 'stats.json')
      );

      this.engine = new BrowserEngine(this.accountId, acc?.proxy, acc?.deviceProfile);

      // Keep SQLite in step with disk so FK-bound quota writes succeed.
      upsertAccountRow({
        id: this.accountId,
        username: acc?.username || this.accountId,
        label: acc?.label,
        safetyProfile,
        authenticated: true,
        enabled: true,
        status: 'RUNNING',
        accountContext,
        targetHashtags: hashtags,
        proxy: acc?.proxy,
        deviceProfile: acc?.deviceProfile,
        totpSecret: acc?.totpSecret,
        warmupEnabled: acc?.warmupEnabled,
        warmupStartedAt: acc?.warmupStartedAt,
      });
      this.warmupBaseSec = markAccountSessionStart(this.accountId, this.startedAt!);
      telemetryBus.publish('worker_status', { accountId: this.accountId, status: 'running' });

      this.engineWorker = new EngineWorker(
        this.accountId,
        this.engine,
        storage,
        logger,
        brain,
        safetyProfile,
        hashtags,
        acc?.totpSecret,
        acc?.modules ?? []
      );

      // The action loop runs until stop(); don't await it or startAccount()
      // would block forever and the dashboard request would never return.
      this.loop = this.engineWorker.start().catch((err: any) => {
        this.state = 'crashed';
        this.error = err?.message || String(err);
        Logger.error(`Worker for account "${this.accountId}" crashed: ${this.error}`);
      });

      Logger.success(`Worker for account "${this.accountId}" started (profile=${safetyProfile})`);
    } catch (err: any) {
      this.state = 'crashed';
      this.error = err.message;
      Logger.error(`Worker for account "${this.accountId}" crashed: ${err.message}`);
      throw err;
    }
  }

  async stop(): Promise<void> {
    // Ask the action loop to exit before tearing the browser down, otherwise
    // the loop keeps driving a dead page and throws.
    if (this.engineWorker) {
      try {
        await this.engineWorker.stop();
      } catch (err: any) {
        Logger.warn(`Worker "${this.accountId}" stop() reported: ${err.message}`);
      }
      this.engineWorker = null;
    }
    this.loop = null;

    if (this.engine) {
      await this.engine.stop();
      this.engine = null;
    }
    this.state = 'stopped';
    this.stoppedAt = new Date().toISOString();
    try {
      const row = getDb().prepare('SELECT status FROM accounts WHERE id = ?').get(this.accountId) as { status?: string } | undefined;
      if (row?.status === 'RUNNING') updateAccountStatus(this.accountId, 'IDLE');
    } catch (_) {}
    telemetryBus.clearWorkerActivity(this.accountId);
    telemetryBus.publish('worker_status', { accountId: this.accountId, status: 'stopped' });
    Logger.info(`Worker for account "${this.accountId}" stopped`);
  }

  getState(): WorkerState {
    return {
      accountId: this.accountId,
      status: this.state,
      engine: this.engine,
      error: this.error,
      startedAt: this.startedAt,
      stoppedAt: this.stoppedAt,
      warmupBaseSec: this.warmupBaseSec,
    };
  }
}

// ---------------------------------------------------------------------------
// AccountRegistry – checks account state before starting workers
// ---------------------------------------------------------------------------

export class AccountRegistry {
  /** Return the AccountRow for a given accountId, or null if not found */
  static getAccount(accountId: string): AccountRow | null {
    const db = getDb();
    const row = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId) as AccountRow | undefined;
    return row ?? null;
  }

  /** Return all account rows that are enabled AND authenticated */
  static getEnabledAccounts(): AccountRow[] {
    const db = getDb();
    return db.prepare(
      'SELECT * FROM accounts WHERE enabled = 1 AND authenticated = 1'
    ).all() as AccountRow[];
  }

  static isEnabled(accountId: string): boolean {
    const acc = this.getAccount(accountId);
    return acc ? acc.enabled === 1 : false;
  }

  static isAuthenticated(accountId: string): boolean {
    const acc = this.getAccount(accountId);
    return acc ? acc.authenticated === 1 : false;
  }
}

// ---------------------------------------------------------------------------
// WorkerManager – central orchestrator for all account workers
// ---------------------------------------------------------------------------

export class WorkerManager {
  private workers: Map<string, AccountWorker> = new Map();

  /**
   * Start a worker for the given accountId.
   * Idempotent: if a worker is already running for this account, do nothing.
   * Checks AccountRegistry first (must be enabled + authenticated).
   */
  async startAccount(accountId: string): Promise<AccountWorker> {
    const existing = this.workers.get(accountId);
    if (existing && existing.state === 'running') {
      Logger.warn(`startAccount("${accountId}"): worker already running — skipping (idempotent)`);
      return existing;
    }
    if (existing && (existing.state === 'idle' || existing.state === 'stopped')) {
      Logger.info(`startAccount("${accountId}"): restarting existing worker`);
      await existing.stop();
    }

    // Check account state via AccountRegistry
    if (!AccountRegistry.isEnabled(accountId)) {
      throw new Error(`Account "${accountId}" is not enabled`);
    }
    if (!AccountRegistry.isAuthenticated(accountId)) {
      throw new Error(`Account "${accountId}" is not authenticated`);
    }

    const worker = new AccountWorker(accountId);
    this.workers.set(accountId, worker);

    try {
      await worker.start();
    } catch (err: any) {
      // Keep the worker in crashed state for recoverAfterFailure
      Logger.error(`startAccount("${accountId}") failed: ${err.message}`);
      throw err;
    }

    return worker;
  }

  /** Stop the worker for the given accountId. No-op if no worker exists. */
  async stopAccount(accountId: string): Promise<void> {
    const worker = this.workers.get(accountId);
    if (!worker) {
      Logger.warn(`stopAccount("${accountId}"): no worker found`);
      return;
    }
    await worker.stop();
  }

  /** Start all enabled + authenticated accounts. Returns list of started workers. */
  async startAll(): Promise<AccountWorker[]> {
    const accounts = AccountRegistry.getEnabledAccounts();
    const started: AccountWorker[] = [];

    for (const acc of accounts) {
      try {
        const worker = await this.startAccount(String(acc.id));
        started.push(worker);
      } catch (err: any) {
        Logger.error(`startAll: failed to start account ${acc.id}: ${err.message}`);
      }
    }

    Logger.info(`startAll: started ${started.length}/${accounts.length} workers`);
    return started;
  }

  /** Stop all running workers. */
  async stopAll(): Promise<void> {
    const promises = Array.from(this.workers.values()).map(w => w.stop());
    await Promise.all(promises);
    Logger.info(`stopAll: stopped ${promises.length} workers`);
  }

  /** Get the current WorkerState for an account, or null if no worker exists. */
  getWorkerStatus(accountId: string): WorkerState | null {
    const worker = this.workers.get(accountId);
    return worker ? worker.getState() : null;
  }

  /** Return array of states for all managed workers. */
  listWorkers(): WorkerState[] {
    return Array.from(this.workers.values()).map(w => w.getState());
  }

  /**
   * Recover a crashed worker: stop the old one and start a fresh worker.
   * Only acts if the worker is in 'crashed' state.
   */
  async recoverAfterFailure(accountId: string): Promise<AccountWorker> {
    const existing = this.workers.get(accountId);
    if (existing && existing.state !== 'crashed') {
      Logger.warn(`recoverAfterFailure("${accountId}"): worker not crashed (state=${existing.state}) — calling startAccount instead`);
      return this.startAccount(accountId);
    }

    Logger.info(`recoverAfterFailure("${accountId}"): restarting crashed worker`);
    if (existing) {
      try { await existing.stop(); } catch {}
    }

    return this.startAccount(accountId);
  }

  /** Return a snapshot of all workers as [accountId, WorkerState] pairs. */
  getAllStatuses(): [string, WorkerState][] {
    return Array.from(this.workers.entries()).map(([id, w]) => [id, w.getState()]);
  }

  /** Number of tracked workers. */
  get size(): number {
    return this.workers.size;
  }
}
