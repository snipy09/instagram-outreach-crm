import { EventEmitter } from 'events';

export interface WorkerLiveActivity {
  accountId: string;
  phase: string;
  detail: string;
  target?: string;
  updatedAt: string;
  nextActionAt?: string | null;
  nextCooldownAt?: string | null;
}

export type TelemetryEventType =
  | 'worker_activity'
  | 'worker_status'
  | 'log'
  | 'quota'
  | 'prospect_update'
  | 'ai_call'
  | 'alert'
  | 'account_alert'
  | 'human_attention';

export interface TelemetryEvent {
  type: TelemetryEventType;
  timestamp: string;
  payload: any;
}

class TelemetryBus extends EventEmitter {
  private activityByAccount: Map<string, WorkerLiveActivity> = new Map();
  private sessionBreakAtByAccount: Map<string, string | null> = new Map();

  constructor() {
    super();
    this.setMaxListeners(100);
  }

  setSessionBreakAt(accountId: string, iso: string | null): void {
    this.sessionBreakAtByAccount.set(accountId, iso);
  }

  setWorkerActivity(
    accountId: string,
    phase: string,
    detail: string,
    opts?: { target?: string; delaySec?: number }
  ): void {
    const now = new Date();
    const nextActionAt = opts?.delaySec && opts.delaySec > 0
      ? new Date(now.getTime() + opts.delaySec * 1000).toISOString()
      : null;
    const nextCooldownAt = (phase === 'SESSION_BREAK' || phase === 'SLEEPING')
      ? null
      : (this.sessionBreakAtByAccount.get(accountId) || null);

    const activity: WorkerLiveActivity = {
      accountId,
      phase,
      detail,
      target: opts?.target,
      updatedAt: now.toISOString(),
      nextActionAt,
      nextCooldownAt,
    };
    this.activityByAccount.set(accountId, activity);
    this.publish('worker_activity', activity);
  }

  clearWorkerActivity(accountId: string): void {
    this.sessionBreakAtByAccount.delete(accountId);
    const idle: WorkerLiveActivity = {
      accountId,
      phase: 'IDLE',
      detail: 'Worker stopped',
      updatedAt: new Date().toISOString(),
      nextActionAt: null,
      nextCooldownAt: null,
    };
    this.activityByAccount.set(accountId, idle);
    this.publish('worker_activity', idle);
  }

  getWorkerActivity(accountId: string): WorkerLiveActivity | null {
    return this.activityByAccount.get(accountId) || null;
  }

  getAllWorkerActivities(): Record<string, WorkerLiveActivity> {
    const out: Record<string, WorkerLiveActivity> = {};
    for (const [k, v] of this.activityByAccount.entries()) out[k] = v;
    return out;
  }

  publish(type: TelemetryEventType, payload: any): void {
    const evt: TelemetryEvent = {
      type,
      timestamp: new Date().toISOString(),
      payload,
    };
    this.emit('telemetry', evt);
  }
}

export const telemetryBus = new TelemetryBus();
