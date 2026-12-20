import { chromium, type BrowserContext, type Page } from 'patchright';
import path from 'path';
import fs from 'fs';
import { Logger } from '../utils/logger';
import { config } from '../config';
import type { ProxyConfig, DeviceProfile } from '../accounts/registry';
import { detectChallenge, type ChallengeSignal } from './challenge-detector';

export class BrowserEngine {
    private context: BrowserContext | null = null;
    private page: Page | null = null;
    private readonly accountId: string;
    private readonly userDataDir: string;
    private readonly proxyConfig?: ProxyConfig;
    private readonly deviceProfile?: DeviceProfile;

    constructor(
        accountId: string = 'default',
        proxyConfig?: ProxyConfig,
        deviceProfile?: DeviceProfile
    ) {
        this.accountId = accountId;
        this.proxyConfig = proxyConfig;
        this.deviceProfile = deviceProfile;
        this.userDataDir = path.join(process.cwd(), 'data', 'accounts', accountId, 'profile');
    }

    async launch(headless: boolean = true): Promise<Page> {
        try {
            // Ensure account-specific profile dir exists
            if (!fs.existsSync(this.userDataDir)) {
                fs.mkdirSync(this.userDataDir, { recursive: true });
            }

            Logger.info(`Launching BrowserEngine for account "${this.accountId}" (profile: ${this.userDataDir})`);
            if (this.proxyConfig?.server) {
                Logger.info(`Using proxy for account "${this.accountId}": ${this.proxyConfig.server}`);
            }

            const viewport = this.deviceProfile?.viewport || { width: 1920, height: 1080 };
            const userAgent = this.deviceProfile?.userAgent ||
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

            const contextOptions: any = {
                headless,
                viewport,
                userAgent,
                args: [
                    `--window-size=${viewport.width},${viewport.height}`,
                ],
            };

            // Patchright strongly recommends genuine Chrome binary (`channel: 'chrome'`)
            // so TLS fingerprint, media codecs, and runtime internals match a real Chrome install
            // without CDP `Runtime.enable` / `Console.enable` leaks. Allow override via env.
            const requestedChannel = process.env.IG_BROWSER_CHANNEL !== undefined
                ? process.env.IG_BROWSER_CHANNEL.trim()
                : 'chrome';
            if (requestedChannel && requestedChannel !== 'chromium') {
                contextOptions.channel = requestedChannel;
            }

            if (this.deviceProfile?.locale) {
                contextOptions.locale = this.deviceProfile.locale;
            }
            if (this.deviceProfile?.timezoneId) {
                contextOptions.timezoneId = this.deviceProfile.timezoneId;
            }

            if (this.proxyConfig?.server) {
                contextOptions.proxy = {
                    server: this.proxyConfig.server,
                    username: this.proxyConfig.username,
                    password: this.proxyConfig.password,
                };
            }

            // Launch persistent context with account-isolated userDataDir via Patchright
            try {
                this.context = await chromium.launchPersistentContext(this.userDataDir, contextOptions);
            } catch (launchErr: any) {
                if (contextOptions.channel) {
                    Logger.warn(`Patchright channel "${contextOptions.channel}" launch failed for "${this.accountId}" (${launchErr?.message}); falling back to default Chromium`);
                    const fallbackOpts = { ...contextOptions };
                    delete fallbackOpts.channel;
                    this.context = await chromium.launchPersistentContext(this.userDataDir, fallbackOpts);
                } else {
                    throw launchErr;
                }
            }

            // Deep stealth and per-account deterministic device fingerprint spoofing
            let seedHash = 2166136261;
            for (let i = 0; i < this.accountId.length; i++) {
                seedHash ^= this.accountId.charCodeAt(i);
                seedHash = Math.imul(seedHash, 16777619);
            }
            const accountSeed = seedHash >>> 0;
            const isMac = /Macintosh|Mac OS X/i.test(userAgent);
            const chromeMatch = userAgent.match(/Chrome\/(\d+)/i);
            const chromeMajor = chromeMatch ? chromeMatch[1] : '131';
            const spoofCfg = {
                width: viewport.width,
                height: viewport.height,
                hardwareConcurrency: this.deviceProfile?.hardwareConcurrency,
                deviceMemory: this.deviceProfile?.deviceMemory,
                webglVendor: this.deviceProfile?.webglVendor,
                webglRenderer: this.deviceProfile?.webglRenderer,
                platform: isMac ? 'MacIntel' : 'Win32',
                uaPlatform: isMac ? 'macOS' : 'Windows',
                chromeMajor,
                canvasDelta: (accountSeed % 2 === 0 ? 1 : -1) * (1 + (accountSeed % 3)),
                audioEpsilon: ((accountSeed % 97) + 1) * 1e-9,
            };
            await this.context.addInitScript((cfg: typeof spoofCfg) => {
                // Patchright already removes CDP Runtime.enable & keeps native navigator.webdriver = false
                // and genuine window.chrome; avoid overriding them with JS getters that antibots flag.

                // 1b. Per-account OS, platform, Client Hints, outer window & hardware spoofing
                try {
                    const navProto = (globalThis as any).Navigator?.prototype || navigator;
                    Object.defineProperty(navProto, 'platform', { get: () => cfg.platform, configurable: true });
                    const brands = [
                        { brand: 'Chromium', version: cfg.chromeMajor },
                        { brand: 'Google Chrome', version: cfg.chromeMajor },
                        { brand: 'Not_A Brand', version: '24' },
                    ];
                    const fakeUaData = {
                        brands,
                        mobile: false,
                        platform: cfg.uaPlatform,
                        getHighEntropyValues: async (hints: string[]) => {
                            const out: Record<string, any> = {
                                brands,
                                mobile: false,
                                platform: cfg.uaPlatform,
                            };
                            if (Array.isArray(hints)) {
                                if (hints.includes('architecture')) out.architecture = cfg.uaPlatform === 'macOS' ? 'arm' : 'x86';
                                if (hints.includes('bitness')) out.bitness = '64';
                                if (hints.includes('platformVersion')) out.platformVersion = cfg.uaPlatform === 'macOS' ? '14.5.0' : '15.0.0';
                                if (hints.includes('uaFullVersion')) out.uaFullVersion = `${cfg.chromeMajor}.0.0.0`;
                                if (hints.includes('fullVersionList')) out.fullVersionList = brands.map(b => ({ brand: b.brand, version: `${b.version}.0.0.0` }));
                            }
                            return out;
                        },
                        toJSON() {
                            return { brands, mobile: false, platform: cfg.uaPlatform };
                        },
                    };
                    Object.defineProperty(navProto, 'userAgentData', { get: () => fakeUaData, configurable: true });
                    if (cfg.hardwareConcurrency) {
                        Object.defineProperty(navProto, 'hardwareConcurrency', { get: () => cfg.hardwareConcurrency, configurable: true });
                    }
                    if (cfg.deviceMemory) {
                        Object.defineProperty(navProto, 'deviceMemory', { get: () => cfg.deviceMemory, configurable: true });
                    }
                    Object.defineProperty(screen, 'width', { get: () => cfg.width, configurable: true });
                    Object.defineProperty(screen, 'height', { get: () => cfg.height, configurable: true });
                    Object.defineProperty(screen, 'availWidth', { get: () => cfg.width, configurable: true });
                    Object.defineProperty(screen, 'availHeight', { get: () => Math.max(400, cfg.height - 40), configurable: true });
                    if (window.outerHeight === window.innerHeight) {
                        Object.defineProperty(window, 'outerWidth', { get: () => cfg.width, configurable: true });
                        Object.defineProperty(window, 'outerHeight', { get: () => cfg.height + 88, configurable: true });
                    }
                    if (typeof Notification !== 'undefined' && Notification.permission === 'denied') {
                        Object.defineProperty(Notification, 'permission', { get: () => 'default', configurable: true });
                    }
                } catch (_) {}

                // 1c. Per-account WebGL vendor & renderer spoofing
                try {
                    if (cfg.webglVendor || cfg.webglRenderer) {
                        const patchWebGL = (proto: any) => {
                            if (!proto || !proto.getParameter) return;
                            const orig = proto.getParameter;
                            proto.getParameter = function (param: number) {
                                if (param === 37445 && cfg.webglVendor) return cfg.webglVendor;
                                if (param === 37446 && cfg.webglRenderer) return cfg.webglRenderer;
                                return orig.apply(this, [param]);
                            };
                        };
                        patchWebGL((globalThis as any).WebGLRenderingContext?.prototype);
                        patchWebGL((globalThis as any).WebGL2RenderingContext?.prototype);
                    }
                } catch (_) {}

                // 2. Clean CDP and Playwright artifacts
                try {
                    delete (window as any).__playwright;
                    delete (window as any).__pw_manual;
                } catch (_) {}

                // 3. AudioContext deterministic per-account fingerprint offset
                try {
                    const origGetChannelData = AudioBuffer.prototype.getChannelData;
                    AudioBuffer.prototype.getChannelData = function (channel: number) {
                        const data = origGetChannelData.apply(this, [channel]);
                        if (data && data.length > 100 && !(data as any).__ovAudioPatched) {
                            data[100] = data[100] + cfg.audioEpsilon;
                            (data as any).__ovAudioPatched = true;
                        }
                        return data;
                    };
                } catch (_) {}

                // 4. Deterministic per-account Canvas fingerprint offset
                try {
                    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
                    HTMLCanvasElement.prototype.toDataURL = function (type?: string, quality?: any) {
                        const ctx = this.getContext('2d');
                        if (ctx && this.width > 10 && this.height > 10) {
                            const imgData = ctx.getImageData(0, 0, 1, 1);
                            const origVal = imgData.data[0];
                            const nextVal = origVal >= 128 ? origVal - Math.abs(cfg.canvasDelta) : origVal + Math.abs(cfg.canvasDelta);
                            imgData.data[0] = Math.min(255, Math.max(0, nextVal));
                            ctx.putImageData(imgData, 0, 0);
                            const out = origToDataURL.apply(this, [type, quality]);
                            imgData.data[0] = origVal;
                            ctx.putImageData(imgData, 0, 0);
                            return out;
                        }
                        return origToDataURL.apply(this, [type, quality]);
                    };
                } catch (_) {}
            }, spoofCfg);

            // If auth.json exists (per-account or global) and context has cookies, import them
            const accountAuthFile = path.join(config.paths.dataDir, 'accounts', this.accountId, 'auth.json');
            const targetAuthFile = fs.existsSync(accountAuthFile) ? accountAuthFile : config.paths.authFile;
            if (fs.existsSync(targetAuthFile)) {
                try {
                    const raw = fs.readFileSync(targetAuthFile, 'utf8');
                    const state = JSON.parse(raw);
                    if (Array.isArray(state.cookies) && state.cookies.length > 0) {
                        const normalized = state.cookies
                            .filter((c: any) => c && c.name && c.value !== undefined)
                            .map((c: any) => {
                                const rawSameSite = typeof c.sameSite === 'string' ? c.sameSite.toLowerCase() : '';
                                const sameSite =
                                    rawSameSite === 'no_restriction' || rawSameSite === 'none'
                                        ? 'None'
                                        : rawSameSite === 'strict'
                                            ? 'Strict'
                                            : 'Lax';
                                const expires =
                                    typeof c.expires === 'number'
                                        ? c.expires
                                        : (typeof c.expirationDate === 'number' ? Math.floor(c.expirationDate) : undefined);
                                const cookie: any = {
                                    name: String(c.name),
                                    value: String(c.value),
                                    domain: c.domain || '.instagram.com',
                                    path: c.path || '/',
                                    httpOnly: Boolean(c.httpOnly),
                                    secure: c.secure !== false,
                                    sameSite,
                                };
                                if (expires && expires > 0) cookie.expires = expires;
                                return cookie;
                            });
                        if (normalized.length > 0) {
                            await this.context.addCookies(normalized);
                        }
                    }
                } catch (_) {}
            }

            const pages = this.context.pages();
            this.page = pages.length > 0 ? pages[0] : await this.context.newPage();

            Logger.info(`BrowserEngine for account "${this.accountId}" launched successfully`);
            return this.page;
        } catch (err: any) {
            Logger.error(`Browser launch failed for account "${this.accountId}": ${err.message}`);
            throw err;
        }
    }

    async stop(): Promise<void> {
        if (this.context) {
            Logger.info(`Closing BrowserEngine context for account "${this.accountId}"`);
            await this.context.close();
            this.context = null;
            this.page = null;
        }
    }

    getPage(): Page | null {
        return this.page;
    }

    /**
     * Inspect the current page for a challenge wall (vendor widget, Cloudflare
     * interstitial, Instagram checkpoint). Returns null when the page is clean.
     */
    async detectChallenge(): Promise<ChallengeSignal | null> {
        if (!this.page) return null;
        return detectChallenge(this.page);
    }

    /**
     * Session health check: navigates to instagram.com and detects whether
     * the session is still valid. A session is INVALID if:
     *   - the page URL redirects to /accounts/login/, OR
     *   - an input[name='username'] element is present on the page.
     * Returns true if the session appears valid (user is logged in).
     */
    async checkSessionHealth(): Promise<boolean> {
        if (!this.page) {
            Logger.warn(`Session health check failed for account "${this.accountId}": no active page`);
            return false;
        }

        try {
            await this.page.goto('https://www.instagram.com', { waitUntil: 'domcontentloaded', timeout: 30000 });

            const currentUrl = this.page.url();

            // A challenge wall means the session cannot be used, even when a
            // sessionid cookie is still present (Meta suspends first, asks later).
            const challenge = await detectChallenge(this.page);
            if (challenge) {
                Logger.warn(
                    `Session health check: account "${this.accountId}" hit ${challenge.kind} ` +
                    `(${challenge.confidence} confidence) at ${challenge.url} — ${challenge.evidence.join('; ')}`
                );
                return false;
            }

            // Detect login/challenge redirect
            if (
                currentUrl.includes('/accounts/login/') ||
                currentUrl.includes('/challenge/') ||
                currentUrl.includes('/accounts/suspended/')
            ) {
                Logger.info(`Session health check: account "${this.accountId}" redirected to ${currentUrl} — session invalid`);
                return false;
            }

            // Detect login input field (supports both classic username and Meta email forms)
            const loginInput = await this.page.$("input[name='username'], input[name='email']");
            if (loginInput) {
                Logger.info(`Session health check: account "${this.accountId}" login input found — session invalid`);
                return false;
            }

            // Require an actual Instagram sessionid cookie before claiming the session is valid.
            const cookies = this.context ? await this.context.cookies('https://www.instagram.com') : [];
            const hasSessionId = cookies.some(c => c.name === 'sessionid' && Boolean(c.value));
            if (!hasSessionId) {
                Logger.info(`Session health check: account "${this.accountId}" missing sessionid cookie — session invalid`);
                return false;
            }

            Logger.info(`Session health check: account "${this.accountId}" session valid`);
            await this.saveSessionCookies().catch(() => {});
            return true;
        } catch (err: any) {
            Logger.error(`Session health check error for account "${this.accountId}": ${err.message}`);
            return false;
        }
    }

    /**
     * Extract active session cookies from the browser context and persist to disk.
     */
    async saveSessionCookies(): Promise<any[]> {
        if (!this.context) return [];
        try {
            const cookies = await this.context.cookies('https://www.instagram.com');
            const accountDir = path.join(config.paths.dataDir, 'accounts', this.accountId);
            const authFile = path.join(accountDir, 'auth.json');

            let authState: any = { authenticated: true, username: this.accountId };
            if (fs.existsSync(authFile)) {
                try {
                    authState = JSON.parse(fs.readFileSync(authFile, 'utf8'));
                } catch (_) {}
            }

            authState.authenticated = true;
            authState.cookies = cookies;
            authState.savedAt = new Date().toISOString();

            fs.mkdirSync(accountDir, { recursive: true });
            fs.writeFileSync(authFile, JSON.stringify(authState, null, 2));
            return cookies;
        } catch (e: any) {
            Logger.warn(`Failed extracting cookies for account "${this.accountId}": ${e.message}`);
            return [];
        }
    }
}
