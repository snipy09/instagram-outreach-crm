import type { Page, Locator } from 'patchright'; 
import { getActiveLimits } from '../config';

export interface Point {
    x: number;
    y: number;
}

/**
 * Multiplier applied to every human-pacing delay.
 *
 * Production keeps 1 (full human delays — this IS the anti-ban budget).
 * Tests set IG_PACING_SCALE=0 to exercise logic without minutes of sleeping.
 * Read once at module load so nothing can shorten delays mid-run.
 */
const PACING_SCALE = (() => {
    const raw = process.env.IG_PACING_SCALE;
    if (raw === undefined) return 1;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : 1;
})();

const QWERTY_NEIGHBORS: Record<string, string> = {
    a: 'sqwz', b: 'vghn', c: 'xdfv', d: 'sfce', e: 'wrsd', f: 'dgcv',
    g: 'fhvb', h: 'gjbn', i: 'ujko', j: 'hkmn', k: 'jlm', l: 'kpo',
    m: 'njk', n: 'bmhj', o: 'iklp', p: 'ol', q: 'wa', r: 'etfd',
    s: 'adwx', t: 'ryfg', u: 'yihj', v: 'cfgb', w: 'qesa', x: 'zsdc',
    y: 'tuhg', z: 'asx',
};

export class Humanizer {
    private static currentMousePos: Point = { x: 100, y: 100 };

    /**
     * Pauses execution for a random number of seconds between min and max (simulating a human reading/looking).
     *
     * Scaled by IG_PACING_SCALE (default 1 = full human delays). Tests set it
     * to 0 to exercise logic without burning wall clock on sleeps. Read once at
     * module load so live runtime code can never speed up a real account.
     */
    static async randomPause(minSec: number, maxSec: number): Promise<void> {
        const ms = Math.floor((Math.random() * (maxSec - minSec) + minSec) * 1000 * PACING_SCALE);
        if (ms <= 0) return;
        return new Promise(r => setTimeout(r, ms));
    }

    /**
     * Generate natural Cubic Bézier points modeling human movement and acceleration (Fitts's Law).
     */
    static generateBezierCurve(start: Point, end: Point, steps: number = 25): Point[] {
        const points: Point[] = [];
        const distance = Math.hypot(end.x - start.x, end.y - start.y);
        if (distance < 5 || steps <= 1) return [end];

        // Random control points creating a natural human arc
        const deviation = Math.min(100, distance * 0.25);
        const cp1: Point = {
            x: start.x + (end.x - start.x) * (0.25 + (Math.random() * 0.1 - 0.05)) + (Math.random() * deviation * 2 - deviation),
            y: start.y + (end.y - start.y) * 0.25 + (Math.random() * deviation * 2 - deviation),
        };
        const cp2: Point = {
            x: start.x + (end.x - start.x) * (0.75 + (Math.random() * 0.1 - 0.05)) + (Math.random() * deviation - deviation * 0.5),
            y: start.y + (end.y - start.y) * 0.75 + (Math.random() * deviation - deviation * 0.5),
        };

        for (let i = 1; i <= steps; i++) {
            // Non-linear t parameter mimicking acceleration and deceleration
            const rawT = i / steps;
            const t = rawT < 0.5
                ? 2 * rawT * rawT
                : -1 + (4 - 2 * rawT) * rawT; // Ease-in-out quadratic

            const u = 1 - t;
            const tt = t * t;
            const uu = u * u;
            const uuu = uu * u;
            const ttt = tt * t;

            let x = uuu * start.x + 3 * uu * t * cp1.x + 3 * u * tt * cp2.x + ttt * end.x;
            let y = uuu * start.y + 3 * uu * t * cp1.y + 3 * u * tt * cp2.y + ttt * end.y;

            // Micro hand-tremor jitter (< 1.5px)
            if (i < steps) {
                x += (Math.random() - 0.5) * 1.5;
                y += (Math.random() - 0.5) * 1.5;
            }

            points.push({ x: Math.round(x), y: Math.round(y) });
        }

        return points;
    }

    /**
     * Move the mouse along a realistic curved trajectory towards a target point.
     */
    static async humanMove(page: Page, targetX: number, targetY: number): Promise<void> {
        const start = this.currentMousePos;
        const end: Point = { x: targetX, y: targetY };
        const steps = Math.max(10, Math.min(35, Math.floor(Math.hypot(end.x - start.x, end.y - start.y) / 25)));
        const trajectory = this.generateBezierCurve(start, end, steps);

        for (const pt of trajectory) {
            await page.mouse.move(pt.x, pt.y);
            this.currentMousePos = pt;
            if (PACING_SCALE > 0) {
                await new Promise(r => setTimeout(r, Math.random() * 8 + 4));
            }
        }
    }

    /**
     * Move cursor with natural curved movement to element, and click with human timing and bounded offset.
     */
    static async humanClick(page: Page, target: Locator | string): Promise<boolean> {
        const locator = typeof target === 'string' ? page.locator(target).first() : target;
        try {
            await locator.waitFor({ state: 'visible', timeout: 10000 });
            await locator.scrollIntoViewIfNeeded().catch(() => {});
            const box = await locator.boundingBox();
            if (!box) {
                await locator.click();
                return true;
            }

            // Click within element box avoiding exact center, with occasional human overshoot + hover hesitation
            const offsetX = box.width * (0.22 + Math.random() * 0.56);
            const offsetY = box.height * (0.22 + Math.random() * 0.56);
            const targetX = box.x + offsetX;
            const targetY = box.y + offsetY;

            if (PACING_SCALE > 0 && Math.random() < 0.22) {
                const overX = targetX + (Math.random() < 0.5 ? -1 : 1) * (14 + Math.random() * 24);
                const overY = targetY + (Math.random() < 0.5 ? -1 : 1) * (10 + Math.random() * 20);
                await this.humanMove(page, Math.max(5, overX), Math.max(5, overY));
                await this.randomPause(0.12, 0.35);
            }

            await this.humanMove(page, targetX, targetY);
            await this.randomPause(0.08, 0.30);
            await page.mouse.down();
            await this.randomPause(0.045, 0.155);
            await page.mouse.up();
            await this.randomPause(0.1, 0.35);
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Simulate harmless human micro-imperfections (misclick on whitespace, scroll overshoot,
     * mute toggle peek, or hover hesitation) so session interaction traces stay organic.
     */
    static async maybeHumanMisclick(page: Page, probability: number = 0.12): Promise<void> {
        if (PACING_SCALE === 0 || Math.random() >= probability) return;
        try {
            const roll = Math.random();
            if (roll < 0.35) {
                // Scroll past slightly then correct back
                const downY = 140 + Math.floor(Math.random() * 260);
                await page.mouse.wheel(0, downY);
                await this.randomPause(0.4, 1.3);
                await page.mouse.wheel(0, -Math.floor(downY * (0.55 + Math.random() * 0.45)));
                await this.randomPause(0.3, 1.1);
            } else if (roll < 0.70) {
                // Harmless cursor wander + tap on empty right-edge margin
                const vp = page.viewportSize() || { width: 1280, height: 800 };
                const safeX = Math.max(20, vp.width - 24 - Math.floor(Math.random() * 30));
                const safeY = 120 + Math.floor(Math.random() * Math.max(100, vp.height - 240));
                await this.humanMove(page, safeX, safeY);
                await page.mouse.click(safeX, safeY).catch(() => {});
                await this.randomPause(0.4, 1.4);
            } else {
                // Brief hover hesitation across page body as if deciding where to click
                const vp = page.viewportSize() || { width: 1280, height: 800 };
                await this.humanMove(page, 220 + Math.floor(Math.random() * Math.max(200, vp.width - 440)), 180 + Math.floor(Math.random() * Math.max(160, vp.height - 360)));
                await this.randomPause(0.7, 2.2);
            }
        } catch (_) {}
    }

    /**
     * Type a multi-line or single-line message safely so embedded newlines NEVER
     * trigger an unintended Enter/Send keystroke on Instagram.
     * - When `allowShiftEnter` is true (DM composer / textarea), newlines are entered via Shift+Enter
     *   so the entire message stays in ONE single message bubble.
     * - When `allowShiftEnter` is false (single-line inputs like Story reply), newlines are collapsed to spaces.
     * - Injects occasional adjacent-key typo + Backspace correction so typing rhythms look human while producing exact text.
     */
    static async typeSingleMessage(
        page: Page,
        text: string,
        opts: { allowShiftEnter?: boolean; typoRate?: number } = {},
    ): Promise<void> {
        const allowShiftEnter = opts.allowShiftEnter ?? true;
        const typoRate = opts.typoRate ?? (PACING_SCALE > 0 ? 0.035 : 0);
        let normalized = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
        if (!allowShiftEnter) {
            normalized = normalized.replace(/\s*\n+\s*/g, ' ');
        } else {
            normalized = normalized.replace(/\n{3,}/g, '\n\n');
        }

        for (const ch of normalized) {
            if (ch === '\n') {
                await page.keyboard.down('Shift');
                await page.keyboard.press('Enter');
                await page.keyboard.up('Shift');
                await this.randomPause(0.08, 0.25);
                continue;
            }
            const lower = ch.toLowerCase();
            if (typoRate > 0 && ch === lower && QWERTY_NEIGHBORS[lower] && Math.random() < typoRate) {
                const pool = QWERTY_NEIGHBORS[lower];
                const wrong = pool[Math.floor(Math.random() * pool.length)];
                await page.keyboard.type(wrong, { delay: Humanizer.keystrokeDelay() });
                await this.randomPause(0.16, 0.42);
                await page.keyboard.press('Backspace');
                await this.randomPause(0.08, 0.22);
            }
            await page.keyboard.type(ch, { delay: Humanizer.keystrokeDelay() });
            if (Math.random() < 0.06) {
                await this.randomPause(0.3, 1.3);
            }
        }
    }

    /**
     * Human-like typing with micro delays.
     */
    static async humanType(page: Page, selector: string, text: string) {
        const el = page.locator(selector).first();
        await el.waitFor({ state: 'visible', timeout: 15000 });
        await this.humanClick(page, el);
        await this.randomPause(0.2, 0.6);

        await this.typeSingleMessage(page, text, { allowShiftEnter: true });
        await this.randomPause(0.5, 1.5);
    }
    
    /**
     * Simulate human scrolling (short spurts, occasionally stopping).
     */
    static async humanScroll(page: Page) {
        const bursts = 1 + Math.floor(Math.random() * 4);
        for (let i = 0; i < bursts; i++) {
            const deltaY = Math.floor(Math.random() * 480) + 180;
            await page.mouse.wheel(0, deltaY);
            await this.randomPause(0.4, 2.2);
        }
    }

    /** Per-character typing delay in ms, scaled by IG_PACING_SCALE. */
    static keystrokeDelay(): number {
        return Math.floor((Math.random() * 110 + 40) * PACING_SCALE);
    }

    static async cooldownPause(onStart?: (delaySec: number) => void) {
        const limits = getActiveLimits();
        const delaySec = Math.random() * (limits.jitterMaxSec - limits.jitterMinSec) + limits.jitterMinSec;
        const ms = Math.floor(delaySec * 1000 * PACING_SCALE);
        if (ms <= 0) return;
        if (onStart) onStart(Math.ceil(delaySec * PACING_SCALE));
        return new Promise(r => setTimeout(r, ms));
    }
}
