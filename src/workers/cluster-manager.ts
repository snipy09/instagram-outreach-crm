import { fork, ChildProcess } from 'child_process';
import path from 'path';
import { Logger } from '../utils/logger';

export interface ClusterWorkerState {
  accountId: string;
  pid: number | null;
  status: 'idle' | 'running' | 'stopped' | 'crashed';
  restarts: number;
  lastError: string | null;
  startedAt: string | null;
  process?: ChildProcess;
}

export class ClusterManager {
  private static instance: ClusterManager;
  private workers: Map<string, ClusterWorkerState> = new Map();
  private maxRestarts = 3;

  private constructor() {}

  static getInstance(): ClusterManager {
    if (!ClusterManager.instance) {
      ClusterManager.instance = new ClusterManager();
    }
    return ClusterManager.instance;
  }

  /**
   * Launch a child process worker for the specified account in an isolated sandbox.
   */
  startWorkerProcess(accountId: string): ClusterWorkerState {
    const existing = this.workers.get(accountId);
    if (existing && existing.status === 'running' && existing.process && !existing.process.killed) {
      Logger.warn(`[Cluster] Worker process for "${accountId}" is already running (PID: ${existing.pid})`);
      return existing;
    }

    const runnerScript = path.join(__dirname, 'worker-runner.ts');
    const isTs = __filename.endsWith('.ts');

    const execArgv = ['--max-old-space-size=512'];
    if (isTs) {
      execArgv.push('-r', 'ts-node/register');
    }

    const scriptPath = isTs ? runnerScript : path.join(__dirname, 'worker-runner.js');

    Logger.info(`[Cluster] Spawning child process for account "${accountId}" (memory cap: 512MB)`);

    const child = fork(scriptPath, ['--account', accountId], {
      execArgv,
      env: { ...process.env, IG_ACCOUNT_ID: accountId },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });

    const state: ClusterWorkerState = {
      accountId,
      pid: child.pid ?? null,
      status: 'running',
      restarts: existing ? existing.restarts : 0,
      lastError: null,
      startedAt: new Date().toISOString(),
      process: child,
    };

    child.on('message', (msg: any) => {
      if (msg?.type === 'STATUS') {
        if (msg.status === 'RUNNING') state.status = 'running';
        if (msg.status === 'STOPPED') state.status = 'stopped';
        if (msg.status === 'CRASHED') {
          state.status = 'crashed';
          state.lastError = msg.error || 'Unknown error';
        }
      }
    });

    child.on('exit', (code, signal) => {
      Logger.warn(`[Cluster] Worker process for "${accountId}" (PID: ${state.pid}) exited with code ${code} / signal ${signal}`);
      state.pid = null;

      if (code !== 0 && state.status !== 'stopped') {
        state.status = 'crashed';
        state.lastError = `Exited with code ${code} (${signal || 'crash'})`;

        // Auto-restart with backoff if below threshold
        if (state.restarts < this.maxRestarts) {
          state.restarts++;
          Logger.info(`[Cluster] Auto-restarting crashed worker for "${accountId}" in 15s (Attempt ${state.restarts}/${this.maxRestarts})...`);
          setTimeout(() => {
            if (state.status === 'crashed') {
              this.startWorkerProcess(accountId);
            }
          }, 15000);
        } else {
          Logger.error(`[Cluster] Worker for "${accountId}" reached maximum restart limit (${this.maxRestarts}). Halting.`);
        }
      } else {
        state.status = 'stopped';
      }
    });

    this.workers.set(accountId, state);
    return state;
  }

  /**
   * Stop an isolated child worker process.
   */
  async stopWorkerProcess(accountId: string): Promise<boolean> {
    const worker = this.workers.get(accountId);
    if (!worker || !worker.process) return false;

    worker.status = 'stopped';
    try {
      worker.process.send({ type: 'STOP' });
    } catch (_) {}

    // Force kill if process doesn't terminate cleanly within 4s
    const killTimeout = setTimeout(() => {
      if (worker.process && !worker.process.killed) {
        Logger.warn(`[Cluster] Worker "${accountId}" did not stop gracefully — sending SIGTERM`);
        worker.process.kill('SIGTERM');
      }
    }, 4000);

    return new Promise(resolve => {
      if (!worker.process) return resolve(true);
      worker.process.on('exit', () => {
        clearTimeout(killTimeout);
        worker.pid = null;
        resolve(true);
      });
    });
  }

  /**
   * Get state for all cluster workers.
   */
  listWorkers(): ClusterWorkerState[] {
    return Array.from(this.workers.values()).map(w => ({
      accountId: w.accountId,
      pid: w.pid,
      status: w.status,
      restarts: w.restarts,
      lastError: w.lastError,
      startedAt: w.startedAt,
    }));
  }

  getWorker(accountId: string): ClusterWorkerState | undefined {
    return this.workers.get(accountId);
  }
}
