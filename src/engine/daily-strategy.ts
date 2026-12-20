export type SessionActionCard =
  | 'DM_SWEEP'
  | 'WARM_TOUCH_1'
  | 'COLD_OUTREACH'
  | 'FOLLOW_UP'
  | 'SLOW_UNFOLLOW'
  | 'REELS'
  | 'FEED'
  | 'EXPLORE'
  | 'STORIES'
  | 'MICRO_BREAK';

export interface StrategyBuildContext {
  warmupOnly: boolean;
  inOutreachWindow: boolean;
  hasColdDmModule: boolean;
  hasDmReplyModule: boolean;
  hasFollowUpDue: boolean;
  hasUnfollowEligible: boolean;
  hasWaitingReplies: boolean;
  hasColdDmBudget: boolean;
  hasEngageBudget: boolean;
  hasTouch1Budget?: boolean;
  hasTouch2Ready?: boolean;
}

export interface SessionMoodProfile {
  label: 'relaxed_browser' | 'engaged_scrambler' | 'inbox_focused' | 'casual_discovery';
  interCardDelayMinSec: number;
  interCardDelayMaxSec: number;
  misclickProb: number;
  typoRate: number;
}

function randBetween(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function shuffle<T>(arr: T[]): T[] {
  const copy = arr.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Generates an unpredictable, non-linear session deck & behavioral mood for a worker
 * so no two sessions or two accounts ever follow the same robotic execution order.
 */
export class DailyStrategyPlanner {
  static createMoodProfile(): SessionMoodProfile {
    const moods: SessionMoodProfile['label'][] = [
      'relaxed_browser',
      'engaged_scrambler',
      'inbox_focused',
      'casual_discovery',
    ];
    const label = moods[Math.floor(Math.random() * moods.length)];
    return {
      label,
      interCardDelayMinSec: Math.round(randBetween(4, 11)),
      interCardDelayMaxSec: Math.round(randBetween(14, 34)),
      misclickProb: Number((0.07 + Math.random() * 0.08).toFixed(2)), // 7% - 15%
      typoRate: Number((0.025 + Math.random() * 0.035).toFixed(3)), // 2.5% - 6%
    };
  }

  static buildSessionDeck(ctx: StrategyBuildContext): SessionActionCard[] {
    const deck: SessionActionCard[] = [];
    const deckSize = 7 + Math.floor(Math.random() * 5); // 7-11 cards per deck

    // Warmup pool always dominates organic presence
    const warmupPool: SessionActionCard[] = ['REELS', 'REELS', 'FEED', 'STORIES', 'EXPLORE'];

    if (ctx.warmupOnly) {
      for (let i = 0; i < deckSize; i++) {
        deck.push(warmupPool[Math.floor(Math.random() * warmupPool.length)]);
      }
      if (Math.random() < 0.65) deck.push('MICRO_BREAK');
      return shuffle(deck);
    }

    // Active outreach deck: mix replies, cold outreach, follow-up, optional 1 unfollow, and organic warmup
    if (ctx.hasDmReplyModule) {
      const replyCards = ctx.hasWaitingReplies ? 2 : 1;
      for (let i = 0; i < replyCards; i++) deck.push('DM_SWEEP');
    }

    if (ctx.inOutreachWindow && ctx.hasColdDmModule && ctx.hasColdDmBudget) {
      deck.push('COLD_OUTREACH');
      if (ctx.hasTouch2Ready || Math.random() < 0.65) deck.push('COLD_OUTREACH');
    }

    // Queue Day-0 Warm Touch 1 (Follow + Post/Story engage without DMing yet) so leads mature 18-26h before Message 1
    if (ctx.hasColdDmModule && ctx.hasTouch1Budget && Math.random() < 0.85) {
      deck.push('WARM_TOUCH_1');
      if (Math.random() < 0.45) deck.push('WARM_TOUCH_1');
    }

    if (ctx.inOutreachWindow && ctx.hasColdDmModule && ctx.hasFollowUpDue && Math.random() < 0.85) {
      deck.push('FOLLOW_UP');
    }

    // Never put more than 1 slow-unfollow card in a deck, and skip ~30% of decks randomly
    if (ctx.hasUnfollowEligible && Math.random() < 0.70) {
      deck.push('SLOW_UNFOLLOW');
    }

    if (Math.random() < 0.75) {
      deck.push('MICRO_BREAK');
    }

    while (deck.length < deckSize) {
      const roll = Math.random();
      if (roll < 0.50) deck.push('REELS');
      else if (roll < 0.74) deck.push('FEED');
      else if (roll < 0.88) deck.push('EXPLORE');
      else deck.push('STORIES');
    }

    return shuffle(deck);
  }
}
