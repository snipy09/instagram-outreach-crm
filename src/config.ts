
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';

dotenv.config();

const parsedApiKeys = Array.from(new Set(
    [
        process.env.AI_API_KEY || '',
        ...(process.env.AI_API_KEYS || '').split(','),
    ]
        .map(k => k.trim())
        .filter(Boolean)
));

export const config = {
    ai: {
        provider: process.env.AI_PROVIDER || 'openclaw', // openclaw, openai, gemini, openrouter, none
        apiKey: parsedApiKeys[0] || '',
        apiKeys: parsedApiKeys,
        model: process.env.AI_MODEL_NAME || 'gpt-4o-mini',
        tone: process.env.AI_TONE_INSTRUCTION || 'Act as a friendly, supportive creator. Keep comments short (1-2 sentences), genuine.'
    },
    safety: {
        profile: process.env.SAFETY_PROFILE || 'balanced', // safe, balanced, active
        respectSleepWindow: process.env.RESPECT_SLEEP_WINDOW === 'true',
        sleepStart: parseInt(process.env.SLEEP_START_HOUR || '23', 10),
        sleepEnd: parseInt(process.env.SLEEP_END_HOUR || '8', 10),
        // When true the worker opens a visible browser and waits for the operator
        // to clear a challenge by hand instead of parking the account immediately.
        challengeHandoff: process.env.CHALLENGE_HANDOFF === 'true',
        challengeHandoffTimeoutMin: parseInt(process.env.CHALLENGE_HANDOFF_TIMEOUT_MIN || '30', 10)
    },
    targeting: {
        hashtags: (process.env.TARGET_HASHTAGS || 'tech,coding,software').split(',').map(h => h.trim()),
        accountContext: process.env.ACCOUNT_CONTEXT || '',
    },
    filtering: {
        strictRelevance: process.env.STRICT_RELEVANCE_CHECK === 'true'
    },
    modules: {
        feedLike: process.env.ENABLE_AUTO_LIKE_FEED !== 'false',
        feedComment: process.env.ENABLE_AUTO_COMMENT_FEED === 'true',
        hashtagLike: process.env.ENABLE_AUTO_LIKE_HASHTAGS !== 'false',
        hashtagComment: process.env.ENABLE_AUTO_COMMENT_HASHTAGS === 'true',
        dmReply: process.env.ENABLE_DM_AUTO_REPLY === 'true'
    },
    dashboard: {
        port: parseInt(process.env.DASHBOARD_PORT || '3456', 10)
    },
    dm: {
        // Max threads inspected per inbox sweep (keeps a sweep bounded).
        maxThreadsPerSweep: parseInt(process.env.DM_MAX_THREADS_PER_SWEEP || '5', 10),
        // Skip threads whose last inbound message is older than this.
        maxThreadAgeHours: parseInt(process.env.DM_MAX_THREAD_AGE_HOURS || '48', 10),
        // Never send more than one reply to the same thread within this window.
        replyCooldownMinutes: parseInt(process.env.DM_REPLY_COOLDOWN_MINUTES || '180', 10),
        // Require the AI to classify intent before replying.
        qualifyLeads: process.env.DM_QUALIFY_LEADS !== 'false',
        // Hand off to a human instead of replying when intent is high-value.
        handoffOnHotLead: process.env.DM_HANDOFF_ON_HOT_LEAD !== 'false',
        // Never auto-reply to these intents (comma separated).
        neverReplyIntents: (process.env.DM_NEVER_REPLY_INTENTS || 'SPAM,ABUSE,SALES_PITCH')
            .split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
    },
    paths: {
        // NOTE: resolves to <projectRoot>/data from BOTH src/ (ts-node) and dist/ (compiled).
        // Supports IG_DATA_DIR override for standalone .exe / AppData deployments.
        userDataDir: process.env.IG_DATA_DIR
            ? path.join(path.resolve(process.env.IG_DATA_DIR), 'browser_profile')
            : path.join(__dirname, '../data/browser_profile'),
        dataDir: process.env.IG_DATA_DIR
            ? path.resolve(process.env.IG_DATA_DIR)
            : path.join(__dirname, '../data'),
        statsFile: process.env.IG_DATA_DIR
            ? path.join(path.resolve(process.env.IG_DATA_DIR), 'stats.json')
            : path.join(__dirname, '../data/stats.json'),
        authFile: process.env.IG_DATA_DIR
            ? path.join(path.resolve(process.env.IG_DATA_DIR), 'auth.json')
            : path.join(__dirname, '../data/auth.json'),
        logsFile: process.env.IG_DATA_DIR
            ? path.join(path.resolve(process.env.IG_DATA_DIR), 'app.log')
            : path.join(__dirname, '../data/app.log'),
        challengesDir: process.env.IG_DATA_DIR
            ? path.join(path.resolve(process.env.IG_DATA_DIR), 'challenges')
            : path.join(__dirname, '../data/challenges')
    }
};

export interface LimitSet {
    dailyLikes: number;
    hourlyLikes: number;
    dailyComments: number;
    hourlyComments: number;
    dailyDMs: number;
    hourlyDMs: number;
    jitterMinSec: number;
    jitterMaxSec: number;
}

export const profiles: Record<string, LimitSet> = {
    safe: {
        dailyLikes: 30, hourlyLikes: 8,
        dailyComments: 10, hourlyComments: 3,
        dailyDMs: 15, hourlyDMs: 4,
        jitterMinSec: 90, jitterMaxSec: 240
    },
    balanced: {
        dailyLikes: 70, hourlyLikes: 15,
        dailyComments: 25, hourlyComments: 6,
        dailyDMs: 30, hourlyDMs: 8,
        jitterMinSec: 30, jitterMaxSec: 90
    },
    active: {
        dailyLikes: 150, hourlyLikes: 25,
        dailyComments: 50, hourlyComments: 12,
        dailyDMs: 60, hourlyDMs: 15,
        jitterMinSec: 15, jitterMaxSec: 45
    }
};

export const warmupPhases: Record<string, LimitSet> = {
    phase1: { // Days 1-3: Organic Reels & light variable engagement (never a tiny fixed 5/5 wall)
        dailyLikes: 24, hourlyLikes: 8,
        dailyComments: 3, hourlyComments: 2,
        dailyDMs: 0, hourlyDMs: 0,
        jitterMinSec: 60, jitterMaxSec: 150
    },
    phase2: { // Days 4-7: Moderate variable engagement
        dailyLikes: 40, hourlyLikes: 10,
        dailyComments: 8, hourlyComments: 3,
        dailyDMs: 3, hourlyDMs: 1,
        jitterMinSec: 45, jitterMaxSec: 120
    },
    phase3: { // Days 8-14: Safe ramp
        dailyLikes: 60, hourlyLikes: 14,
        dailyComments: 14, hourlyComments: 4,
        dailyDMs: 10, hourlyDMs: 3,
        jitterMinSec: 35, jitterMaxSec: 90
    }
};

export function getWarmupLimits(daysOld: number, baseProfile: string = 'balanced'): LimitSet {
    if (daysOld <= 3) return warmupPhases.phase1;
    if (daysOld <= 7) return warmupPhases.phase2;
    if (daysOld <= 14) return warmupPhases.phase3;
    return profiles[baseProfile] || profiles.balanced;
}

/** Deterministic integer in [min, max] seeded by accountId + IST dayKey so each account gets unique daily targets. */
function seededRange(seedStr: string, min: number, max: number): number {
    let h = 2166136261;
    for (let i = 0; i < seedStr.length; i++) {
        h ^= seedStr.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    const norm = (h >>> 0) / 4294967296;
    return min + Math.floor(norm * (max - min + 1));
}

/**
 * Per-account, per-day randomized engagement limits across warmup phases (25-100 range).
 * Same account keeps a consistent daily ceiling throughout the IST day, while every account
 * gets different numbers each day so no two accounts stop at identical counts.
 */
export function getRandomizedWarmupLimits(
    accountId: string,
    dayKey: string,
    daysOld: number,
    baseProfile: string = 'balanced'
): LimitSet {
    const base = getWarmupLimits(daysOld, baseProfile);
    if (daysOld <= 3) {
        return {
            ...base,
            dailyLikes: seededRange(`${accountId}:${dayKey}:likes:p1`, 25, 42),
            hourlyLikes: seededRange(`${accountId}:${dayKey}:hlikes:p1`, 7, 12),
            dailyComments: seededRange(`${accountId}:${dayKey}:comm:p1`, 2, 6),
            hourlyComments: seededRange(`${accountId}:${dayKey}:hcomm:p1`, 2, 3),
        };
    }
    if (daysOld <= 7) {
        return {
            ...base,
            dailyLikes: seededRange(`${accountId}:${dayKey}:likes:p2`, 40, 68),
            hourlyLikes: seededRange(`${accountId}:${dayKey}:hlikes:p2`, 10, 15),
            dailyComments: seededRange(`${accountId}:${dayKey}:comm:p2`, 5, 11),
            hourlyComments: seededRange(`${accountId}:${dayKey}:hcomm:p2`, 3, 4),
        };
    }
    if (daysOld <= 14) {
        return {
            ...base,
            dailyLikes: seededRange(`${accountId}:${dayKey}:likes:p3`, 60, 96),
            hourlyLikes: seededRange(`${accountId}:${dayKey}:hlikes:p3`, 13, 19),
            dailyComments: seededRange(`${accountId}:${dayKey}:comm:p3`, 9, 18),
            hourlyComments: seededRange(`${accountId}:${dayKey}:hcomm:p3`, 4, 6),
        };
    }
    return {
        ...base,
        dailyLikes: seededRange(`${accountId}:${dayKey}:likes:grad`, 55, 100),
        hourlyLikes: seededRange(`${accountId}:${dayKey}:hlikes:grad`, 12, 20),
        dailyComments: seededRange(`${accountId}:${dayKey}:comm:grad`, 10, 24),
        hourlyComments: seededRange(`${accountId}:${dayKey}:hcomm:grad`, 4, 8),
    };
}

export function getActiveLimits() {
    return profiles[config.safety.profile as keyof typeof profiles] || profiles.balanced;
}
