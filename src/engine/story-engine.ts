import type { Page } from 'patchright';
import { Humanizer } from './humanizer';
import { Logger } from '../utils/logger';
import { QuotaLedger } from '../storage/quota-ledger';

export interface StoryViewResult {
  viewed: boolean;
  username: string;
  likedStory?: boolean;
  reason?: string;
}

export class StoryEngine {
  private accountId: string;
  private logger: Logger;

  constructor(accountId: string, logger: Logger) {
    this.accountId = accountId;
    this.logger = logger;
  }

  /**
   * View a target prospect's story tray and optionally leave a story like.
   */
  async viewUserStory(page: Page, username: string, autoLikeStory: boolean = false): Promise<StoryViewResult> {
    const today = new Date().toISOString().slice(0, 10);
    const dedupeKey = `story_${username.toLowerCase()}_${today}`;

    // Skip if already viewed today
    if (QuotaLedger.hasInteracted(this.accountId, dedupeKey, 'STORY_VIEW')) {
      return { viewed: false, username, reason: 'ALREADY_VIEWED_TODAY' };
    }

    try {
      this.logger.action('StoryView', `Checking active stories for @${username}`);
      await page.goto(`https://www.instagram.com/stories/${username}/`, {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
      });

      await Humanizer.randomPause(2, 4);

      // Detect if user has active stories (Instagram redirects or renders dialog)
      const currentUrl = page.url();
      if (!currentUrl.includes('/stories/')) {
        return { viewed: false, username, reason: 'NO_ACTIVE_STORIES' };
      }

      // Check for unavailable story notice
      const unavailable = await page.locator('text="Story unavailable", text="This story is unavailable"').count();
      if (unavailable > 0) {
        return { viewed: false, username, reason: 'STORY_UNAVAILABLE' };
      }

      // Simulate human watch time (3 to 6 seconds)
      await Humanizer.randomPause(3, 6);

      let liked = false;
      if (autoLikeStory) {
        try {
          const likeSvg = page.locator('svg[aria-label="Like"], span:has(svg[aria-label="Like"])').first();
          if (await likeSvg.count() > 0 && await likeSvg.isVisible()) {
            await Humanizer.humanClick(page, likeSvg);
            liked = true;
            this.logger.success(`Liked story of @${username}`);
          }
        } catch (_) {}
      }

      // Record interaction so we don't repeat the same user today
      QuotaLedger.recordInteraction(this.accountId, dedupeKey, 'STORY_VIEW');
      this.logger.success(`[StoryView] Watched story of @${username}`);

      // Press Escape to cleanly close the story overlay
      await page.keyboard?.press('Escape').catch(() => null);
      return { viewed: true, username, likedStory: liked };
    } catch (err: any) {
      this.logger.warn(`[StoryView] Failed viewing @${username}: ${err.message}`);
      return { viewed: false, username, reason: err.message };
    }
  }
}
