import type { Page } from 'patchright';
import axios from 'axios';
import { AIBrain } from '../ai/brain';
import { Humanizer } from './humanizer';
import { Logger } from '../utils/logger';
import {
  listProspects,
  updateProspect,
  getPipelineConfig,
  type ProspectRow,
} from '../storage/db';
import { extractHumanFirstName, segregateCoachCategory } from '../utils/lead-helpers';

export { extractHumanFirstName };

export interface ProfileInspection {
  unavailable: boolean;
  isPrivate: boolean;
  fullName: string | null;
  bio: string;
  category?: string | null;
  followers: string;
  website: string | null;
  websiteSummary: string | null;
  hasActiveStory: boolean;
  hasHighlights: boolean;
  ctaHint: string | null;
  recentPosts: string[];
}

export class ProspectResearcher {
  /**
   * One-pass profile inspection on an already-open Playwright page.
   * Never opens external websites in V2B fast mode.
   */
  static async inspectProfile(
    page: Page,
    username: string,
    mode: '2A' | '2B' = '2B',
    depth: 'QUICK' | 'STANDARD' | 'DEEP' = 'QUICK'
  ): Promise<ProfileInspection> {
    // ~65% of the time, navigate via Instagram's Search bar like a real human
    // instead of jumping straight to the profile URL.
    let navigatedViaSearch = false;
    if (Math.random() < 0.65 && page.url().includes('instagram.com')) {
      try {
        const searchNav = page.locator('a[href="#"]:has-text("Search"), svg[aria-label="Search"]').first();
        if (await searchNav.isVisible({ timeout: 2500 }).catch(() => false)) {
          await Humanizer.humanClick(page, searchNav);
          await Humanizer.randomPause(0.8, 1.8);
          const searchInput = page.locator('input[aria-label="Search input"], input[placeholder="Search"]').first();
          if (await searchInput.isVisible({ timeout: 3000 }).catch(() => false)) {
            await searchInput.click();
            for (const ch of username) {
              await page.keyboard.type(ch, { delay: Humanizer.keystrokeDelay() });
            }
            await Humanizer.randomPause(1.5, 3.0);
            const resultLink = page.locator(`a[href="/${username}/"]`).first();
            if (await resultLink.isVisible({ timeout: 4000 }).catch(() => false)) {
              await Humanizer.humanClick(page, resultLink);
              await Humanizer.randomPause(2.0, 4.0);
              navigatedViaSearch = true;
            }
          }
        }
      } catch (_) {}
    }

    if (!navigatedViaSearch) {
      await page.goto(`https://www.instagram.com/${username}/`, {
        waitUntil: 'domcontentloaded',
        timeout: 35000,
      });
      await Humanizer.randomPause(2.0, 4.8);
    }

    // Organic human scroll-and-glance on profile before reading
    if (Math.random() < 0.75) {
      await Humanizer.humanScroll(page);
      await Humanizer.randomPause(1.0, 2.8);
      if (Math.random() < 0.45) {
        await page.mouse.wheel(0, -(Math.floor(Math.random() * 240) + 120));
        await Humanizer.randomPause(0.6, 1.5);
      }
    }

    const postSlice = mode === '2A' ? (depth === 'DEEP' ? 6 : 4) : 3;
    const data = await page.evaluate(({ maxPosts, targetUser }: { maxPosts: number; targetUser: string }) => {
      const bodyText = (document.body.innerText || '').trim();
      const unavailable =
        /Sorry, this page isn't available|The link you followed may be broken|Page Not Found/i.test(bodyText);
      const isPrivate = /This account is private/i.test(bodyText);
      const header = document.querySelector('header');
      const headerText = header ? (header as HTMLElement).innerText : '';
      const hLines = headerText.split('\n').map(s => s.trim()).filter(Boolean);
      const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
      const targetNorm = norm(targetUser);

      // Extract the circled Display Name line strictly BETWEEN the username line and the stats ("X posts"/"X followers")
      const postsIdx = hLines.findIndex(l =>
        /^[\d.,]+[KkMm]?\s+posts?$/i.test(l) || /^[\d.,]+[KkMm]?\s+followers?$/i.test(l)
      );
      let headerDisplayName: string | null = null;
      const startIdx = hLines.length > 0 && norm(hLines[0]) === targetNorm ? 1 : 0;
      const endIdx = postsIdx > startIdx ? postsIdx : Math.min(hLines.length, startIdx + 3);
      for (let idx = startIdx; idx < endIdx; idx++) {
        const line = hLines[idx];
        if (!line) continue;
        if (norm(line) === targetNorm) continue;
        if (/^(verified|follow|following|requested|message|edit profile|share profile|view archive|posts?|followers?)$/i.test(line)) continue;
        if (/^[\d.,]+[KkMm]?\s+(posts?|followers?|following)$/i.test(line)) continue;
        headerDisplayName = line;
        break;
      }

      // Only trust document.title / og:title when it matches the exact profile handle we just opened
      let titleName: string | null = null;
      const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '';
      for (const src of [document.title || '', ogTitle]) {
        const m = src.match(/^(.+?)\s*\(@([A-Za-z0-9._]+)\)/);
        if (m && norm(m[2]) === targetNorm && m[1].trim() && norm(m[1]) !== targetNorm) {
          titleName = m[1].trim();
          break;
        }
      }

      const nameCandidate = headerDisplayName || titleName || null;
      const followersMatch = headerText.match(/([\d.,]+[KkMm]?)\s*followers?/i);
      const hasActiveStory = !!document.querySelector('header canvas, header div[role="button"] img[alt*="profile picture" i]');
      const hasHighlights = !!document.querySelector('ul li div[role="menuitem"], section ul li img');

      let website: string | null = null;
      if (header) {
        const anchors = Array.from(header.querySelectorAll('a[href]'));
        for (const a of anchors) {
          let href = (a.getAttribute('href') || '').trim();
          if (href.includes('l.instagram.com') && href.includes('u=')) {
            try {
              const u = new URL(href).searchParams.get('u');
              if (u) href = u;
            } catch (_) {}
          }
          if (/^https?:\/\//i.test(href) && !/instagram\.com|threads\.com|threads\.net|facebook\.com/i.test(href)) {
            website = href;
            break;
          }
        }
      }

      const postImgs = Array.from(document.querySelectorAll('main a[href*="/p/"] img, main a[href*="/reel/"] img'))
        .slice(0, maxPosts)
        .map(img => (img.getAttribute('alt') || '').trim())
        .filter(Boolean);

      const ctaMatch = headerText.match(/(?:DM|comment|message)\s+["'“”]?([A-Z0-9]{2,20})["'“”]?/i);

      return {
        unavailable,
        isPrivate,
        fullName: nameCandidate,
        bio: headerText.slice(0, 600),
        followers: followersMatch ? followersMatch[1] : '',
        website,
        websiteSummary: null as string | null,
        hasActiveStory,
        hasHighlights,
        ctaHint: ctaMatch ? ctaMatch[0] : null,
        recentPosts: postImgs,
      };
    }, { maxPosts: postSlice, targetUser: username });

    // V2A DEEP Research: fetch public website title/meta snippet via HTTP (no extra tab, 6s cap)
    if (mode === '2A' && depth === 'DEEP' && !data.unavailable && data.website && /^https?:\/\//i.test(data.website)) {
      try {
        const resp = await axios.get(data.website, {
          timeout: 6000,
          maxRedirects: 3,
          headers: { 'User-Agent': 'Mozilla/5.0' },
        });
        const html = String(resp.data || '').slice(0, 12000);
        const title = html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim() || '';
        const desc = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)?.[1]?.trim() || '';
        const summary = [title, desc].filter(Boolean).join(' — ').slice(0, 260);
        if (summary) data.websiteSummary = summary;
      } catch (_) {
        // Ignore slow/blocked websites without stalling the pipeline
      }
    }

    const category = segregateCoachCategory(null, data.bio, data.fullName);
    return { ...data, category };
  }

  /**
   * Background async lookahead: pre-qualifies and drafts openers for upcoming
   * NEW prospects (that already have CSV bio/niche) without touching the browser.
   */
  static async prewarmUpcomingProspects(brain: AIBrain, logger?: Logger, limit = 3): Promise<number> {
    const cfg = getPipelineConfig();
    const candidates = listProspects({ stage: 'NEW', limit });
    let prepared = 0;

    for (const p of candidates) {
      try {
        updateProspect(p.id, { stage: 'RESEARCHING' });
        const res = await brain.qualifyAndDraftOutreach(
          {
            username: p.username,
            fullName: p.full_name,
            niche: p.niche,
            bio: p.bio,
            entryPoint: 'STANDARD_DM',
          },
          cfg.mode
        );

        const nextStage = res.priority === 'NOT_QUALIFIED' ? 'CLOSED' : 'READY_FOR_OUTREACH';
        updateProspect(p.id, {
          priority: res.priority,
          score: res.score,
          verified_facts: JSON.stringify(res.verifiedFacts),
          assumptions: JSON.stringify(res.assumptions),
          opportunity: res.opportunity,
          draft_message: res.opener,
          stage: nextStage,
        });
        prepared++;
      } catch (err: any) {
        updateProspect(p.id, { stage: 'NEW', last_error: err.message });
        logger?.warn(`[Prewarm] Failed for @${p.username}: ${err.message}`);
      }
    }

    return prepared;
  }
}
