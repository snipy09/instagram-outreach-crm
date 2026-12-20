import type { Page } from 'patchright';
import { Humanizer } from './humanizer';
import { Logger } from '../utils/logger';
import { QuotaLedger } from '../storage/quota-ledger';
import { ActionQueue } from '../queue/scheduler';

export interface SiphonResult {
  competitor: string;
  postsInspected: number;
  prospectsDiscovered: string[];
  jobsEnqueued: number;
}

export class CompetitorSiphon {
  private accountId: string;
  private logger: Logger;

  constructor(accountId: string, logger: Logger) {
    this.accountId = accountId;
    this.logger = logger;
  }

  /**
   * Siphon active prospects commenting on a competitor's recent posts.
   * Discovered prospects are automatically enqueued for story viewing and engagement.
   */
  async siphonProspects(
    page: Page,
    competitorUsername: string,
    options: { maxPosts?: number; maxProspects?: number; autoEnqueue?: boolean } = {}
  ): Promise<SiphonResult> {
    const maxPosts = options.maxPosts || 2;
    const maxProspects = options.maxProspects || 12;
    const autoEnqueue = options.autoEnqueue !== false;

    const result: SiphonResult = {
      competitor: competitorUsername,
      postsInspected: 0,
      prospectsDiscovered: [],
      jobsEnqueued: 0,
    };

    try {
      this.logger.action('CompetitorSiphon', `Siphoning prospects from @${competitorUsername}`);
      await page.goto(`https://www.instagram.com/${competitorUsername}/`, {
        waitUntil: 'domcontentloaded',
        timeout: 35000,
      });

      await Humanizer.randomPause(2, 5);

      const postSelector = 'article a[href^="/p/"], a[href^="/p/"]';
      await page.waitForSelector(postSelector, { timeout: 15000 }).catch(() => null);

      const postElements = await page.$$(postSelector);
      if (postElements.length === 0) {
        this.logger.warn(`No posts found on @${competitorUsername}'s profile`);
        return result;
      }

      const postsToScan = postElements.slice(0, maxPosts);
      const discoveredSet = new Set<string>();

      for (const postEl of postsToScan) {
        result.postsInspected++;
        try {
          await postEl.click();
          await Humanizer.randomPause(2, 5);

          // Extract commenters from modal comment list
          const commenters = await page.evaluate((excluded: string[]) => {
            const out: string[] = [];
            const links = Array.from(document.querySelectorAll('[role="dialog"] ul li a[role="link"], article ul li a[role="link"]'));
            for (const a of links) {
              const href = a.getAttribute('href') || '';
              const m = href.match(/^\/([a-zA-Z0-9._]+)\/?$/);
              if (m) {
                const handle = m[1].toLowerCase();
                if (!excluded.includes(handle) && !out.includes(handle)) {
                  out.push(handle);
                }
              }
            }
            return out;
          }, [competitorUsername.toLowerCase(), this.accountId.toLowerCase(), 'explore', 'reels', 'stories']);

          for (const handle of commenters) {
            if (discoveredSet.size >= maxProspects) break;
            // Check deduplication
            if (!QuotaLedger.hasInteracted(this.accountId, `prospect_${handle}`)) {
              discoveredSet.add(handle);
            }
          }

          // Close modal
          await page.keyboard?.press('Escape').catch(() => null);
          await Humanizer.randomPause(1, 2.5);

          if (discoveredSet.size >= maxProspects) break;
        } catch (e: any) {
          this.logger.warn(`Failed reading post on @${competitorUsername}: ${e.message}`);
          await page.keyboard?.press('Escape').catch(() => null);
        }
      }

      result.prospectsDiscovered = Array.from(discoveredSet);

      // Enqueue discovered prospects into ActionQueue
      if (autoEnqueue && result.prospectsDiscovered.length > 0) {
        for (const prospect of result.prospectsDiscovered) {
          ActionQueue.enqueue('STORY_VIEW', { username: prospect, source: competitorUsername });
          QuotaLedger.recordInteraction(this.accountId, `prospect_${prospect}`, 'SIPHONED');
          result.jobsEnqueued++;
        }
      }

      this.logger.success(
        `[CompetitorSiphon] Siphoned ${result.prospectsDiscovered.length} active prospect(s) from @${competitorUsername} (${result.jobsEnqueued} enqueued)`
      );
      return result;
    } catch (err: any) {
      this.logger.error(`Competitor siphon failed for @${competitorUsername}: ${err.message}`);
      return result;
    }
  }
}
