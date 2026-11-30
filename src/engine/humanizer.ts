import type { Page, Locator } from 'playwright'; 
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
            const box = await locator.boundingBox();
            if (!box) {
                await locator.click();
                return true;
            }

            // Click within element box avoiding exact center
            const offsetX = box.width * (0.3 + Math.random() * 0.4);
            const offsetY = box.height * (0.3 + Math.random() * 0.4);
            const targetX = box.x + offsetX;
            const targetY = box.y + offsetY;

            await this.humanMove(page, targetX, targetY);
            await this.randomPause(0.08, 0.25);
            await page.mouse.down();
            await this.randomPause(0.04, 0.12);
            await page.mouse.up();
            await this.randomPause(0.1, 0.3);
            return true;
        } catch {
            return false;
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

        for (let i = 0; i < text.length; i++) {
            await page.keyboard.type(text[i], { delay: Humanizer.keystrokeDelay() });

            // Occasional "thinking" pause mid-sentence, like a real typist.
            if (Math.random() < 0.06) {
                await this.randomPause(0.3, 1.1);
            }
        }
        await this.randomPause(0.5, 1.5);
    }
    
    /**
     * Simulate human scrolling (short spurts, occasionally stopping).
     */
    static async humanScroll(page: Page) {
        for(let i = 0; i < 3; i++) {
            await page.mouse.wheel(0, Math.floor(Math.random() * 500) + 200);
            await this.randomPause(0.5, 2.0);
        }
    }

    /** Per-character typing delay in ms, scaled by IG_PACING_SCALE. */
    static keystrokeDelay(): number {
        return Math.floor((Math.random() * 110 + 40) * PACING_SCALE);
    }

    static async cooldownPause() {
        const limits = getActiveLimits();
        await this.randomPause(limits.jitterMinSec, limits.jitterMaxSec);
    }
}
