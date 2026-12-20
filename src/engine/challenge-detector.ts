import type { Page } from 'patchright';

/**
 * Challenge detection for the automation engine.
 *
 * Identification rules come from the local field guide at
 * `../../challenge-guide/docs/challenges/*.md` (vendor iframes and scripts,
 * hidden response fields, interstitial copy) plus Instagram's own walls
 * (`/challenge/`, `/accounts/suspended/`, `/accounts/login/`, 2FA checkpoints).
 *
 * The module never tries to solve anything. Its only job is to name what
 * stopped a worker so the account can be parked, alerted on, and inspected by a
 * human instead of hammering the wall until it gets banned.
 */

export type ChallengeKind =
    | 'instagram-checkpoint'
    | 'instagram-suspended'
    | 'instagram-login'
    | 'instagram-2fa'
    | 'cloudflare-edge'
    | 'datadome'
    | 'arkose'
    | 'turnstile'
    | 'recaptcha'
    | 'hcaptcha'
    | 'geetest'
    | 'friendly'
    | 'altcha'
    | 'unknown';

export interface ChallengeSignal {
    kind: ChallengeKind;
    /** high = URL or DOM proof, medium = text-only heuristic */
    confidence: 'high' | 'medium';
    url: string;
    evidence: string[];
    /** All currently known challenges are treated as blocking. */
    blocking: boolean;
}

export interface PageSnapshot {
    url: string;
    title: string;
    /** Trimmed visible body text (first 4000 chars). */
    text: string;
    /** src attributes of iframes and scripts on the page. */
    srcs: string[];
    /** Markers found by selector probes, e.g. "recaptcha", "turnstile". */
    markers: string[];
}

/** Query priority when a page shows more than one kind of wall. */
const KIND_PRIORITY: ChallengeKind[] = [
    'instagram-suspended',
    'instagram-checkpoint',
    'instagram-2fa',
    'instagram-login',
    'cloudflare-edge',
    'datadome',
    'arkose',
    'turnstile',
    'recaptcha',
    'hcaptcha',
    'geetest',
    'friendly',
    'altcha',
    'unknown',
];

const URL_RULES: Array<{ pattern: RegExp; kind: ChallengeKind; label: string }> = [
    { pattern: /\/accounts\/suspended\//i, kind: 'instagram-suspended', label: '/accounts/suspended/' },
    { pattern: /\/challenge\//i, kind: 'instagram-checkpoint', label: '/challenge/' },
    { pattern: /\/checkpoint\//i, kind: 'instagram-checkpoint', label: '/checkpoint/' },
    { pattern: /\/auth_platform\//i, kind: 'instagram-checkpoint', label: '/auth_platform/' },
    { pattern: /\/accounts\/login\//i, kind: 'instagram-login', label: '/accounts/login/' },
];

/**
 * Selector probes. Each marker maps to the vendor whose identification
 * checklist lists that element (see the field guide chapter per vendor).
 */
export const SELECTOR_MARKERS: Array<{ marker: string; selector: string }> = [
    {
        marker: 'recaptcha',
        selector: '#g-recaptcha-response, textarea[name="g-recaptcha-response"], .g-recaptcha, iframe[src*="/recaptcha/"]',
    },
    {
        marker: 'hcaptcha',
        selector: '.h-challenge, #h-challenge-response, textarea[name="h-captcha-response"], iframe[src*="hcaptcha.com"]',
    },
    {
        marker: 'turnstile',
        selector: '#cf-turnstile, .cf-turnstile, input[name="cf-turnstile-response"], iframe[src*="challenges.cloudflare.com"]',
    },
    {
        marker: 'cloudflare-edge',
        selector: '#challenge-running, #challenge-stage, #cf-challenge-running, #cf-please-wait',
    },
    {
        marker: 'arkose',
        selector: 'input[name="fc-token"], #fc-token, #FunCaptcha-Token, iframe[src*="arkoselabs.com"], iframe[src*="funcaptcha.com"]',
    },
    {
        marker: 'datadome',
        selector: 'iframe[src*="challenge-delivery.com"], iframe[src*="datadome"], script[src*="js.datadome.co"]',
    },
    {
        marker: 'geetest',
        selector: '.geetest_holder, .geetest_panel, script[src*="geetest.com"]',
    },
    {
        marker: 'friendly',
        selector: '.frc-challenge, input[name="frc-challenge-response"], script[src*="frcapi.com"]',
    },
    {
        marker: 'altcha',
        selector: 'altcha-widget, script[src*="altcha"]',
    },
    {
        marker: 'instagram-2fa',
        selector: 'input[name="verificationCode"], input[name="security_code"]',
    },
];

const MARKER_KINDS: Record<string, ChallengeKind> = {
    recaptcha: 'recaptcha',
    hcaptcha: 'hcaptcha',
    turnstile: 'turnstile',
    'cloudflare-edge': 'cloudflare-edge',
    arkose: 'arkose',
    datadome: 'datadome',
    geetest: 'geetest',
    friendly: 'friendly',
    altcha: 'altcha',
    'instagram-2fa': 'instagram-2fa',
};

/** Embedded asset hosts that identify a vendor even when its DOM probe misses. */
const SRC_RULES: Array<{ pattern: RegExp; kind: ChallengeKind; label: string }> = [
    { pattern: /google\.com\/recaptcha|recaptcha\.net/i, kind: 'recaptcha', label: 'google.com/recaptcha' },
    { pattern: /hcaptcha\.com/i, kind: 'hcaptcha', label: 'hcaptcha.com' },
    { pattern: /challenges\.cloudflare\.com\/turnstile/i, kind: 'turnstile', label: 'challenges.cloudflare.com/turnstile' },
    { pattern: /\/cdn-cgi\/challenge-platform\//i, kind: 'cloudflare-edge', label: '/cdn-cgi/challenge-platform/' },
    { pattern: /arkoselabs\.com|funcaptcha\.com/i, kind: 'arkose', label: 'arkoselabs.com / funcaptcha.com' },
    { pattern: /challenge-delivery\.com|js\.datadome\.co/i, kind: 'datadome', label: 'challenge-delivery.com' },
    { pattern: /geetest\.com|geetest\.com\/v4/i, kind: 'geetest', label: 'geetest.com' },
    { pattern: /frcapi\.com|friendly-challenge/i, kind: 'friendly', label: 'frcapi.com' },
    { pattern: /altcha/i, kind: 'altcha', label: 'altcha' },
];

const IG_TEXT_RULES: string[] = [
    'unusual traffic',
    'suspicious activity',
    'we detected unusual activity',
    "confirm it's you",
    'confirm your identity',
    'verify your identity',
    'help us confirm',
    'your account has been temporarily locked',
    'we suspended your account',
];

const VENDOR_TEXT_RULES: Array<{ needle: string; kind: ChallengeKind }> = [
    { needle: 'just a moment', kind: 'cloudflare-edge' },
    { needle: 'checking your browser', kind: 'cloudflare-edge' },
    { needle: 'press & hold', kind: 'datadome' },
    { needle: 'verify you are human', kind: 'unknown' },
    { needle: "verify you're human", kind: 'unknown' },
    { needle: 'please verify you are a human', kind: 'unknown' },
    { needle: 'are you a robot', kind: 'unknown' },
];

/** Text-only hits are only trusted on short interstitial pages. */
const TEXT_ONLY_MAX_CHARS = 1500;

export function isInstagramUrl(url: string): boolean {
    try {
        const host = new URL(url).hostname.toLowerCase();
        return host === 'instagram.com' || host.endsWith('.instagram.com');
    } catch {
        return false;
    }
}

/** Pure, testable classification of a URL. */
export function classifyUrl(url: string): ChallengeKind | null {
    for (const rule of URL_RULES) {
        if (rule.pattern.test(url)) return rule.kind;
    }
    return null;
}

/** Pure, testable evaluation of a captured page snapshot. */
export function evaluateSnapshot(snapshot: PageSnapshot): ChallengeSignal | null {
    const evidenceByKind = new Map<ChallengeKind, string[]>();
    const add = (kind: ChallengeKind, note: string) => {
        const list = evidenceByKind.get(kind) || [];
        if (!list.includes(note)) list.push(note);
        evidenceByKind.set(kind, list);
    };

    for (const rule of URL_RULES) {
        if (rule.pattern.test(snapshot.url)) add(rule.kind, `url ${rule.label}`);
    }

    for (const marker of snapshot.markers) {
        const kind = MARKER_KINDS[marker];
        if (kind) add(kind, `dom marker "${marker}"`);
    }

    for (const src of snapshot.srcs) {
        for (const rule of SRC_RULES) {
            if (rule.pattern.test(src)) add(rule.kind, `embedded asset ${rule.label}`);
        }
    }

    let domProof = false;
    let urlProof = false;

    const text = `${snapshot.title}\n${snapshot.text}`.toLowerCase();
    const shortPage = text.length <= TEXT_ONLY_MAX_CHARS;

    if (isInstagramUrl(snapshot.url)) {
        for (const needle of IG_TEXT_RULES) {
            if (text.includes(needle)) add('instagram-checkpoint', `page text "${needle}"`);
        }
    }

    for (const rule of VENDOR_TEXT_RULES) {
        if (text.includes(rule.needle)) add(rule.kind, `page text "${rule.needle}"`);
    }

    if (evidenceByKind.size === 0) return null;

    // Text-only verdicts must come from a short interstitial page: a full feed
    // can legitimately contain the phrase "verify your identity" in settings.
    const hasStructuredProof = snapshot.markers.length > 0 || snapshot.srcs.length > 0 || classifyUrl(snapshot.url) !== null;
    if (!hasStructuredProof && !shortPage) return null;

    const kind = KIND_PRIORITY.find((k) => evidenceByKind.has(k)) || 'unknown';
    const evidence = evidenceByKind.get(kind) || [];

    urlProof = URL_RULES.some((r) => r.kind === kind && r.pattern.test(snapshot.url));
    domProof =
        snapshot.markers.some((m) => MARKER_KINDS[m] === kind) ||
        snapshot.srcs.some((s) => SRC_RULES.some((r) => r.kind === kind && r.pattern.test(s)));

    return {
        kind,
        confidence: urlProof || domProof ? 'high' : 'medium',
        url: snapshot.url,
        evidence,
        blocking: true,
    };
}

function safeUrl(page: Page): string {
    try {
        return page.url();
    } catch {
        return '';
    }
}

/** Capture title, visible text, embedded asset URLs and selector hits in one round-trip. */
export async function captureSnapshot(page: Page): Promise<PageSnapshot> {
    const url = safeUrl(page);
    try {
        if (page.isClosed()) return { url, title: '', text: '', srcs: [], markers: [] };

        const raw = await page.evaluate((selectors: Array<[string, string]>) => {
            const markers: string[] = [];
            for (const [marker, selector] of selectors) {
                try {
                    if (document.querySelector(selector)) markers.push(marker);
                } catch (_) {
                    /* invalid selector should never break detection */
                }
            }

            const srcs: string[] = [];
            document.querySelectorAll('iframe[src], script[src]').forEach((el) => {
                const src = el.getAttribute('src') || '';
                if (src && srcs.length < 200) srcs.push(src);
            });

            return {
                title: document.title || '',
                text: (document.body?.innerText || '').slice(0, 4000),
                srcs,
                markers,
            };
        }, SELECTOR_MARKERS.map(({ marker, selector }) => [marker, selector] as [string, string]));

        return { url, ...raw };
    } catch {
        return { url, title: '', text: '', srcs: [], markers: [] };
    }
}

/** Inspect the live page. Returns null when nothing challenge-shaped is on screen. */
export async function detectChallenge(page: Page): Promise<ChallengeSignal | null> {
    const snapshot = await captureSnapshot(page);
    return evaluateSnapshot(snapshot);
}

export class ChallengeDetectedError extends Error {
    readonly signal: ChallengeSignal;

    constructor(signal: ChallengeSignal) {
        super(`Challenge detected (${signal.kind}) at ${signal.url}`);
        this.name = 'ChallengeDetectedError';
        this.signal = signal;
    }
}

/** Throws ChallengeDetectedError instead of letting a doomed action run. */
export async function assertNoChallenge(page: Page): Promise<void> {
    const signal = await detectChallenge(page);
    if (signal) throw new ChallengeDetectedError(signal);
}
