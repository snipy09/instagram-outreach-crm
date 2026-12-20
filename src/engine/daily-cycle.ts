import {
  getDailyCycleStateRaw,
  saveDailyCycleStateRaw,
  WorkspaceSettings,
} from '../storage/db';
import { getIstWindowStatus } from '../utils/time';
import { computePayloadChecksum } from '../utils/runtime-integrity';

const IST_OFFSET_MS = 330 * 60_000; // Asia/Kolkata UTC+05:30 (fixed, no DST)

export interface DailyCycleAccountState {
  sessionStartedAt?: number | null;
  sessionEndsAt?: number | null;
  offlineUntilAt?: number | null;
  sessionsCompleted: number;
  completedToday?: boolean;
}

export interface DailyCycleState {
  dayKey: string;
  baseStartHour: number;
  baseEndHour: number;
  windowStartMs: number;
  windowEndMs: number;
  startLabel: string;
  endLabel: string;
  paused: boolean;
  lastStartAtMs: number;
  nextStartStaggerMs: number;
  integrityChecksum?: string;
  accounts: Record<string, DailyCycleAccountState>;
}

export interface DailyCycleAccountInput {
  id: string;
  enabled: boolean;
  authenticated: boolean;
  hasProxy: boolean;
  status: string;
  todayElapsedSec: number;
  hasColdDmBudget: boolean;
  isRunning: boolean;
}

export interface DailyCycleTickPlan {
  stopIds: string[];
  startIds: string[];
  updatedCycle: DailyCycleState;
  inWindow: boolean;
  reason: string;
}

function randInt(min: number, max: number): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.floor(Math.random() * (hi - lo + 1)) + lo;
}

export function formatIstTimeLabel(utcMs: number): string {
  const d = new Date(utcMs + IST_OFFSET_MS);
  const h24 = d.getUTCHours();
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${min} ${ampm} IST`;
}

function getCycleBaseAnchor(startHour: number, endHour: number, nowMs: number): {
  dayKey: string;
  baseStartMs: number;
  baseEndMs: number;
  s: number;
  e: number;
} {
  const s = ((Math.floor(startHour) % 24) + 24) % 24;
  const e = ((Math.floor(endHour) % 24) + 24) % 24;

  const istNow = new Date(nowMs + IST_OFFSET_MS);
  const istHour = istNow.getUTCHours();

  let anchorUtcMidnight =
    Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate(), 0, 0, 0) - IST_OFFSET_MS;

  // Overnight window (e.g., 20..02): early morning belongs to yesterday's cycle dayKey.
  if (s > e && istHour <= e) {
    anchorUtcMidnight -= 86_400_000;
  }

  const anchorIst = new Date(anchorUtcMidnight + IST_OFFSET_MS);
  const dayKey = `${anchorIst.getUTCFullYear()}-${String(anchorIst.getUTCMonth() + 1).padStart(2, '0')}-${String(anchorIst.getUTCDate()).padStart(2, '0')}`;
  const baseStartMs = anchorUtcMidnight + s * 3_600_000;
  const endHourOffset = s <= e ? e + 1 : e + 25;
  const baseEndMs = anchorUtcMidnight + endHourOffset * 3_600_000;

  return { dayKey, baseStartMs, baseEndMs, s, e };
}

/**
 * Load today's persisted randomized cycle window from SQLite, or generate & save
 * a fresh randomized schedule when a new IST day (or new hour setting) begins.
 * Because the schedule is persisted by `dayKey`, PC restarts/reboots resume
 * the exact same window and per-account break/session state.
 */
export function ensureTodayDailyCycle(ws: WorkspaceSettings, nowMs: number = Date.now()): DailyCycleState {
  const startH = ws.outreachStartHourIst ?? 18;
  const endH = ws.outreachEndHourIst ?? 23;
  const { dayKey, baseStartMs, baseEndMs, s, e } = getCycleBaseAnchor(startH, endH, nowMs);

  const saved = getDailyCycleStateRaw<DailyCycleState>();
  if (
    saved &&
    saved.dayKey === dayKey &&
    saved.baseStartHour === s &&
    saved.baseEndHour === e &&
    typeof saved.windowStartMs === 'number' &&
    typeof saved.windowEndMs === 'number'
  ) {
    return {
      ...saved,
      accounts: saved.accounts || {},
      paused: !!saved.paused,
      lastStartAtMs: saved.lastStartAtMs || 0,
      nextStartStaggerMs: saved.nextStartStaggerMs || 45_000,
    };
  }

  const jitter = Math.max(0, Math.min(90, Number(ws.dailyCycleJitterMinutes ?? 30)));
  const startOffsetMs = jitter > 0 ? randInt(-jitter, jitter) * 60_000 : 0;
  const endOffsetMs = jitter > 0 ? randInt(-jitter, jitter) * 60_000 : 0;

  const windowStartMs = baseStartMs + startOffsetMs;
  const windowEndMs = Math.max(windowStartMs + 60 * 60_000, baseEndMs + endOffsetMs);

  const fresh: DailyCycleState = {
    dayKey,
    baseStartHour: s,
    baseEndHour: e,
    windowStartMs,
    windowEndMs,
    startLabel: formatIstTimeLabel(windowStartMs),
    endLabel: formatIstTimeLabel(windowEndMs),
    paused: false,
    lastStartAtMs: 0,
    nextStartStaggerMs: randInt(30, 120) * 1000,
    accounts: {},
  };
  fresh.integrityChecksum = computePayloadChecksum({
    dayKey: fresh.dayKey,
    windowStartMs: fresh.windowStartMs,
    windowEndMs: fresh.windowEndMs,
  });
  return saveDailyCycleStateRaw(fresh);
}

/**
 * Evaluate whether `nowMs` is inside today's active outreach/DM cycle window.
 */
export function isNowInDailyCycleWindow(
  ws: WorkspaceSettings,
  nowMs: number = Date.now(),
): {
  inWindow: boolean;
  minutesUntilOpen: number;
  minutesRemaining: number;
  cycle: DailyCycleState;
} {
  const cycle = ensureTodayDailyCycle(ws, nowMs);

  if (ws.outreachWindowEnabled === false) {
    return { inWindow: true, minutesUntilOpen: 0, minutesRemaining: 360, cycle };
  }

  if (ws.dailyCycleEnabled === false) {
    const istWin = getIstWindowStatus(ws.outreachStartHourIst, ws.outreachEndHourIst, new Date(nowMs));
    return {
      inWindow: istWin.inWindow,
      minutesUntilOpen: istWin.minutesUntilOpen,
      minutesRemaining: istWin.minutesRemaining,
      cycle,
    };
  }

  const inWindow = nowMs >= cycle.windowStartMs && nowMs <= cycle.windowEndMs;
  const minutesUntilOpen = inWindow
    ? 0
    : nowMs < cycle.windowStartMs
      ? Math.max(1, Math.ceil((cycle.windowStartMs - nowMs) / 60_000))
      : Math.max(1, Math.ceil((cycle.windowStartMs + 86_400_000 - nowMs) / 60_000));
  const minutesRemaining = inWindow
    ? Math.max(0, Math.floor((cycle.windowEndMs - nowMs) / 60_000))
    : 0;

  return { inWindow, minutesUntilOpen, minutesRemaining, cycle };
}

export function setDailyCyclePaused(paused: boolean, ws: WorkspaceSettings, nowMs: number = Date.now()): DailyCycleState {
  const cycle = ensureTodayDailyCycle(ws, nowMs);
  cycle.paused = paused;
  return saveDailyCycleStateRaw(cycle);
}

/**
 * Pure planner for one daily-cycle scheduler tick.
 * - Stops accounts whose randomized session ended or hit daily active time cap (or if window closed).
 * - Starts at most 1 waiting account per tick, spaced by randomized 30-120s stagger,
 *   respecting `maxConcurrentPerIp` for proxy-less accounts and persisted break timers.
 */
export function planDailyCycleTick(params: {
  cycle: DailyCycleState;
  ws: WorkspaceSettings;
  accounts: DailyCycleAccountInput[];
  nowMs?: number;
}): DailyCycleTickPlan {
  const nowMs = params.nowMs ?? Date.now();
  const ws = params.ws;
  const cycle: DailyCycleState = {
    ...params.cycle,
    accounts: { ...(params.cycle.accounts || {}) },
  };

  const inWindow =
    ws.outreachWindowEnabled === false
      ? true
      : nowMs >= cycle.windowStartMs && nowMs <= cycle.windowEndMs;

  const sessionMin = Math.max(10, Number(ws.dailyCycleSessionMinMinutes ?? 25));
  const sessionMax = Math.max(sessionMin, Number(ws.dailyCycleSessionMaxMinutes ?? 45));
  const breakMin = Math.max(10, Number(ws.dailyCycleBreakMinMinutes ?? 45));
  const breakMax = Math.max(breakMin, Number(ws.dailyCycleBreakMaxMinutes ?? 95));
  const maxActiveSec = Math.max(30, Number(ws.dailyCycleMaxActiveMinutes ?? 150)) * 60;
  const maxPerIp = Math.max(1, Number(ws.maxConcurrentPerIp ?? 4));

  const stopIds: string[] = [];
  const startIds: string[] = [];

  if (cycle.paused) {
    return { stopIds, startIds, updatedCycle: cycle, inWindow, reason: 'PAUSED' };
  }

  // Outside window: stop any running workers cleanly at window close
  if (!inWindow) {
    if (nowMs > cycle.windowEndMs) {
      for (const acc of params.accounts) {
        if (acc.isRunning) {
          stopIds.push(acc.id);
          const cur = cycle.accounts[acc.id] || { sessionsCompleted: 0 };
          cycle.accounts[acc.id] = {
            ...cur,
            sessionStartedAt: null,
            sessionEndsAt: null,
            sessionsCompleted: cur.sessionsCompleted + 1,
            completedToday: true,
          };
        }
      }
    }
    return {
      stopIds,
      startIds,
      updatedCycle: cycle,
      inWindow: false,
      reason: stopIds.length > 0 ? 'WINDOW_CLOSED_STOP' : 'OUTSIDE_WINDOW',
    };
  }

  // Inside window: check running accounts for session end or daily active time cap
  for (const acc of params.accounts) {
    if (!acc.isRunning) continue;
    const cur = cycle.accounts[acc.id] || { sessionsCompleted: 0 };
    if (!cur.sessionEndsAt) {
      // Account was started manually or before cycle tracking — assign a session end now
      cycle.accounts[acc.id] = {
        ...cur,
        sessionStartedAt: cur.sessionStartedAt || nowMs,
        sessionEndsAt: nowMs + randInt(sessionMin, sessionMax) * 60_000,
      };
      continue;
    }

    if (acc.todayElapsedSec >= maxActiveSec) {
      stopIds.push(acc.id);
      cycle.accounts[acc.id] = {
        ...cur,
        sessionStartedAt: null,
        sessionEndsAt: null,
        offlineUntilAt: null,
        sessionsCompleted: cur.sessionsCompleted + 1,
        completedToday: true,
      };
    } else if (nowMs >= cur.sessionEndsAt) {
      stopIds.push(acc.id);
      const breakMs = randInt(breakMin, breakMax) * 60_000;
      cycle.accounts[acc.id] = {
        ...cur,
        sessionStartedAt: null,
        sessionEndsAt: null,
        offlineUntilAt: nowMs + breakMs,
        sessionsCompleted: cur.sessionsCompleted + 1,
      };
    }
  }

  // Count remaining active proxy-less accounts after stops
  const stopSet = new Set(stopIds);
  const activeProxyless = params.accounts.filter(
    a => a.isRunning && !stopSet.has(a.id) && !a.hasProxy,
  ).length;

  const staggerReady = nowMs - (cycle.lastStartAtMs || 0) >= (cycle.nextStartStaggerMs || 45_000);

  if (staggerReady) {
    const eligible = params.accounts.filter(acc => {
      if (acc.isRunning || stopSet.has(acc.id)) return false;
      if (!acc.enabled || !acc.authenticated) return false;
      if (acc.status === 'CHALLENGE' || acc.status === 'AUTH_REQUIRED') return false;
      if (!acc.hasProxy && activeProxyless >= maxPerIp) return false;

      const cur = cycle.accounts[acc.id];
      if (cur?.completedToday) return false;
      if (acc.todayElapsedSec >= maxActiveSec) return false;
      if (cur?.offlineUntilAt && nowMs < cur.offlineUntilAt) return false;
      return true;
    });

    // Prioritize accounts with Cold DM budget, then fewest sessions today, then least elapsed warmup
    eligible.sort((a, b) => {
      if (a.hasColdDmBudget !== b.hasColdDmBudget) return a.hasColdDmBudget ? -1 : 1;
      const sa = cycle.accounts[a.id]?.sessionsCompleted || 0;
      const sb = cycle.accounts[b.id]?.sessionsCompleted || 0;
      if (sa !== sb) return sa - sb;
      return a.todayElapsedSec - b.todayElapsedSec;
    });

    if (eligible.length > 0) {
      const chosen = eligible[0];
      const cur = cycle.accounts[chosen.id] || { sessionsCompleted: 0 };
      const sessionMs = randInt(sessionMin, sessionMax) * 60_000;
      startIds.push(chosen.id);
      cycle.accounts[chosen.id] = {
        ...cur,
        sessionStartedAt: nowMs,
        sessionEndsAt: nowMs + sessionMs,
        offlineUntilAt: null,
      };
      cycle.lastStartAtMs = nowMs;
      cycle.nextStartStaggerMs = randInt(30, 120) * 1000;
    }
  }

  return {
    stopIds,
    startIds,
    updatedCycle: cycle,
    inWindow: true,
    reason: startIds.length > 0 ? 'START_SESSION' : stopIds.length > 0 ? 'END_SESSION' : 'ACTIVE',
  };
}
