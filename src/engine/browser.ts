import { chromium } from 'playwright-extra';
import type { BrowserContext, Page } from 'playwright';
// @ts-ignore
import stealthPlugin from 'puppeteer-extra-plugin-stealth';
import path from 'path';
import fs from 'fs';
import { Logger } from '../utils/logger';
import { config } from '../config';
import type { ProxyConfig, DeviceProfile } from '../accounts/registry';

// Apply the stealth plugin to avoid detection
chromium.use(stealthPlugin());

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
                    '--disable-blink-features=AutomationControlled',
                    '--disable-infobars',
                    '--disable-web-security',
                    '--disable-features=IsolateOrigins,site-per-process',
                    '--no-sandbox',
                    `--window-size=${viewport.width},${viewport.height}`,
                ],
            };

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

            // Launch persistent context with account-isolated userDataDir
            this.context = await chromium.launchPersistentContext(this.userDataDir, contextOptions);

            // Deep stealth and biometric evasion init scripts
            await this.context.addInitScript(() => {
                // 1. Remove automation flags
                Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
                (globalThis as any).window = (globalThis as any).window || {};
                (globalThis as any).window.chrome = { runtime: {}, app: {}, loadTimes: () => ({}) };

                // 2. Clean CDP and Playwright artifacts
                try {
                    delete (window as any).__playwright;
                    delete (window as any).__pw_manual;
                } catch (_) {}

                // 3. AudioContext subtle fingerprint jitter
                try {
                    const origGetChannelData = AudioBuffer.prototype.getChannelData;
                    AudioBuffer.prototype.getChannelData = function (channel: number) {
                        const data = origGetChannelData.apply(this, [channel]);
                        // Add imperceptible noise to one sample to produce unique hash across accounts
                        if (data && data.length > 100) {
                            data[100] = data[100] + 0.0000001;
                        }
                        return data;
                    };
                } catch (_) {}

                // 4. Canvas fingerprint noise
                try {
                    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
                    HTMLCanvasElement.prototype.toDataURL = function (type?: string, quality?: any) {
                        const ctx = this.getContext('2d');
                        if (ctx && this.width > 10 && this.height > 10) {
                            const imgData = ctx.getImageData(0, 0, 1, 1);
                            // Micro-adjust least significant bit
                            imgData.data[0] = Math.min(255, Math.max(0, imgData.data[0] + (Math.random() > 0.5 ? 1 : -1)));
                            ctx.putImageData(imgData, 0, 0);
                        }
                        return origToDataURL.apply(this, [type, quality]);
                    };
                } catch (_) {}
            });

            // If auth.json exists (per-account or global) and context has cookies, import them
            const accountAuthFile = path.join(config.paths.dataDir, 'accounts', this.accountId, 'auth.json');
            const targetAuthFile = fs.existsSync(accountAuthFile) ? accountAuthFile : config.paths.authFile;
            if (fs.existsSync(targetAuthFile)) {
                try {
                    const raw = fs.readFileSync(targetAuthFile, 'utf8');
                    const state = JSON.parse(raw);
                    if (Array.isArray(state.cookies) && state.cookies.length > 0) {
                        await this.context.addCookies(state.cookies);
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

            // Detect login redirect
            if (currentUrl.includes('/accounts/login/')) {
                Logger.info(`Session health check: account "${this.accountId}" redirected to login — session invalid`);
                return false;
            }

            // Detect username input field (login page presence)
            const usernameInput = await this.page.$("input[name='username']");
            if (usernameInput) {
                Logger.info(`Session health check: account "${this.accountId}" username input found — session invalid`);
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
