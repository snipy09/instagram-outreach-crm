import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config';
import { Logger } from '../utils/logger';

export type AccountStatus = 'IDLE' | 'RUNNING' | 'SLEEPING' | 'ERROR' | 'AUTH_REQUIRED' | 'CHALLENGE';

/** Recurring actions implemented by the multi-account worker. */
export const AUTOMATION_MODULES = ['hashtagLike', 'hashtagComment', 'dmReply', 'coldDm'] as const;
export type AutomationModule = typeof AUTOMATION_MODULES[number];

export function defaultAutomationModules(): AutomationModule[] {
    return (['hashtagLike', 'hashtagComment', 'dmReply'] as const).filter(module => config.modules[module]);
}

export interface ProxyConfig {
    server: string;
    username?: string;
    password?: string;
}

export interface DeviceProfile {
    userAgent?: string;
    viewport?: { width: number; height: number };
    locale?: string;
    timezoneId?: string;
    hardwareConcurrency?: number;
    deviceMemory?: number;
    webglVendor?: string;
    webglRenderer?: string;
}

export interface Account {
    id: string;
    username: string;
    label: string;
    enabled: boolean;
    authenticated: boolean;
    status: AccountStatus;
    safetyProfile: 'safe' | 'balanced' | 'active';
    timezone: string;
    modules: string[];
    targeting: {
        hashtags: string[];
        accountContext: string;
        competitors?: string[];
    };
    proxy?: ProxyConfig;
    deviceProfile?: DeviceProfile;
    totpSecret?: string;
    warmupEnabled?: boolean;
    warmupStartedAt?: string;
    warmupOnly?: boolean;
    warmupOnlyUntil?: string | null;
    customLimits?: {
        dailyLikes?: number;
        dailyComments?: number;
        dailyDMs?: number;
        dailyReels?: number;
    };
    createdAt?: string;
}

/** Accounts locked strictly to Warmup-Only (zero DMs, zero outreach follows/unfollows). */
export function isWarmupOnlyAccount(acc?: Pick<Account, 'id' | 'username' | 'warmupOnly' | 'warmupOnlyUntil'> | null): boolean {
    if (!acc) return false;
    if (acc.warmupOnly) return true;
    if (acc.warmupOnlyUntil) {
        const untilMs = Date.parse(acc.warmupOnlyUntil);
        if (!isNaN(untilMs) && untilMs > Date.now()) return true;
    }
    return false;
}

export class AccountRegistry {
    private static instance: AccountRegistry;
    private accounts: Map<string, Account> = new Map();

    private constructor() {}

    public static getInstance(): AccountRegistry {
        if (!AccountRegistry.instance) {
            AccountRegistry.instance = new AccountRegistry();
        }
        return AccountRegistry.instance;
    }

    /**
     * File-based account discovery reading from data/accounts/ directory.
     * Uses config.paths.dataDir to build the target path.
     */
    public discover(): Account[] {
        this.accounts.clear();
        const accountsDir = path.join(config.paths.dataDir, 'accounts');

        if (!fs.existsSync(accountsDir)) {
            Logger.info(`Accounts directory does not exist: ${accountsDir}`);
            return [];
        }

        const entries = fs.readdirSync(accountsDir, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isDirectory()) {
                try {
                    const account = this.loadAccountFromDir(accountsDir, entry.name);
                    if (account) {
                        this.ensureNoDuplicateUsername(account.username, account.id);
                        const resolved = this.resolveDeviceProfile(account);
                        if (!account.deviceProfile) {
                            account.deviceProfile = resolved;
                            this.persistAccount(account);
                        }
                        this.accounts.set(account.id, account);
                    }
                } catch (e: any) {
                    Logger.error(`Failed loading account from directory "${entry.name}": ${e.message || e}`);
                }
            }
        }

        Logger.info(`Discovered ${this.accounts.size} account(s) from ${accountsDir}`);
        return this.list();
    }

    private loadAccountFromDir(accountsDir: string, dirName: string): Account | null {
        const accountDir = path.join(accountsDir, dirName);
        const stateFile = path.join(accountDir, 'state.json');
        const authFile = path.join(accountDir, 'auth.json');

        let accountData: Partial<Account> = {};

        // Read state.json if present
        if (fs.existsSync(stateFile)) {
            try {
                const raw = fs.readFileSync(stateFile, 'utf8');
                accountData = JSON.parse(raw);
            } catch (e: any) {
                Logger.warn(`Failed reading state.json for ${dirName}: ${e.message || e}`);
            }
        }

        // Check auth.json for authentication status
        let isAuth = false;
        if (fs.existsSync(authFile)) {
            try {
                const authRaw = fs.readFileSync(authFile, 'utf8');
                const authParsed = JSON.parse(authRaw);
                isAuth = !!authParsed.authenticated;
            } catch (e: any) {
                Logger.warn(`Failed reading auth.json for ${dirName}: ${e.message || e}`);
            }
        }

        const account: Account = {
            id: accountData.id || dirName,
            username: accountData.username || dirName,
            label: accountData.label || dirName,
            enabled: accountData.enabled !== undefined ? accountData.enabled : true,
            authenticated: isAuth || !!accountData.authenticated,
            status: accountData.status || (isAuth ? 'IDLE' : 'AUTH_REQUIRED'),
            safetyProfile: accountData.safetyProfile || 'balanced',
            timezone: accountData.timezone || 'UTC',
            // Preserve an explicit empty list (all recurring actions off), while
            // older account records inherit the current global defaults once.
            modules: Array.isArray(accountData.modules)
                ? accountData.modules.filter((module): module is AutomationModule => AUTOMATION_MODULES.includes(module as AutomationModule))
                : defaultAutomationModules(),
            targeting: {
                hashtags: accountData.targeting?.hashtags || [],
                accountContext: accountData.targeting?.accountContext || '',
                competitors: accountData.targeting?.competitors || []
            },
            proxy: accountData.proxy,
            deviceProfile: accountData.deviceProfile,
            totpSecret: accountData.totpSecret,
            warmupEnabled: !!accountData.warmupEnabled,
            warmupStartedAt: accountData.warmupStartedAt,
            warmupOnly: accountData.warmupOnly,
            warmupOnlyUntil: accountData.warmupOnlyUntil ?? null,
            customLimits: accountData.customLimits,
            createdAt: accountData.createdAt,
        };

        const isPermanentWarmupOnly = !!account.warmupOnly;
        if (isPermanentWarmupOnly) {
            account.warmupOnly = true;
            account.modules = account.modules.filter(m => m !== 'coldDm' && m !== 'dmReply');
        }

        this.validateAccount(account);
        return account;
    }

    /**
     * Add a new account to the registry and persist to disk.
     * Automatically restores the old DeviceProfile if the account existed before,
     * or allocates a brand-new unique DeviceProfile if it is new.
     */
    public add(account: Account): Account {
        this.validateAccount(account);
        this.ensureNoDuplicateUsername(account.username, account.id);
        const withDevice: Account = {
            ...account,
            deviceProfile: this.resolveDeviceProfile(account),
        };
        this.accounts.set(withDevice.id, { ...withDevice });
        this.persistAccount(withDevice);
        Logger.info(`Account added: ${withDevice.username} (${withDevice.id}) [device: ${withDevice.deviceProfile?.viewport?.width}x${withDevice.deviceProfile?.viewport?.height} / ${withDevice.deviceProfile?.webglRenderer}]`);
        return { ...withDevice };
    }

    /**
     * List all registered accounts.
     */
    public list(): Account[] {
        return Array.from(this.accounts.values()).map(a => ({ ...a }));
    }

    /**
     * Get account by ID.
     */
    public get(id: string): Account | undefined {
        const acc = this.accounts.get(id);
        return acc ? { ...acc } : undefined;
    }

    /**
     * Update existing account fields and persist.
     */
    public update(id: string, updates: Partial<Omit<Account, 'id'>>): Account {
        const existing = this.getAccountOrThrow(id);
        if (updates.username !== undefined && updates.username !== existing.username) {
            this.ensureNoDuplicateUsername(updates.username, id);
        }

        const updated: Account = {
            ...existing,
            ...updates,
            deviceProfile: updates.deviceProfile || existing.deviceProfile || this.resolveDeviceProfile(existing),
            id // Ensure ID remains immutable
        };

        const isPermanentWarmupOnly = !!updated.warmupOnly;
        if (isPermanentWarmupOnly) {
            updated.warmupOnly = true;
            updated.modules = (updated.modules || []).filter(m => m !== 'coldDm' && m !== 'dmReply');
        }
        this.validateAccount(updated);
        if (updated.deviceProfile) {
            this.saveDeviceToVault(updated.id, updated.username, updated.deviceProfile);
        }
        this.accounts.set(id, updated);
        this.persistAccount(updated);
        Logger.info(`Account updated: ${id}`);
        return { ...updated };
    }

    /**
     * Enable an account.
     */
    public enable(id: string): Account {
        return this.update(id, { enabled: true });
    }

    /**
     * Disable an account.
     */
    public disable(id: string): Account {
        return this.update(id, { enabled: false });
    }

    /**
     * Remove an account from registry and delete disk directory.
     */
    public remove(id: string): boolean {
        const existing = this.getAccountOrThrow(id);
        this.accounts.delete(id);

        const accountsDir = path.join(config.paths.dataDir, 'accounts');
        const accountDir = path.join(accountsDir, id);

        if (fs.existsSync(accountDir)) {
            fs.rmSync(accountDir, { recursive: true, force: true });
        }

        Logger.info(`Account removed: ${id} (${existing.username})`);
        return true;
    }

    /**
     * Check if account is authenticated (reading from auth.json dynamically if available).
     */
    public checkAuthentication(id: string): boolean {
        const account = this.getAccountOrThrow(id);
        const accountsDir = path.join(config.paths.dataDir, 'accounts');
        const authFile = path.join(accountsDir, id, 'auth.json');

        if (fs.existsSync(authFile)) {
            try {
                const raw = fs.readFileSync(authFile, 'utf8');
                const auth = JSON.parse(raw);
                const isAuth = !!auth.authenticated;
                if (account.authenticated !== isAuth) {
                    this.update(id, { authenticated: isAuth });
                }
                return isAuth;
            } catch (e) {
                return account.authenticated;
            }
        }
        return account.authenticated;
    }

    /**
     * Get account state including refreshed authentication status.
     */
    public getAccountState(id: string): Account | undefined {
        const account = this.get(id);
        if (!account) return undefined;

        const authenticated = this.checkAuthentication(id);
        return {
            ...account,
            authenticated
        };
    }

    // --- Helper & Validation Methods ---

    private validateAccount(account: Account): void {
        if (!account.id || typeof account.id !== 'string' || account.id.trim() === '') {
            throw new Error('Account id is required and must be a non-empty string');
        }
        if (!account.username || typeof account.username !== 'string' || account.username.trim() === '') {
            throw new Error(`Account ${account.id}: username is required and must be a non-empty string`);
        }
        const validStatuses: AccountStatus[] = ['IDLE', 'RUNNING', 'SLEEPING', 'ERROR', 'AUTH_REQUIRED', 'CHALLENGE'];
        if (account.status && !validStatuses.includes(account.status)) {
            throw new Error(`Account ${account.id}: invalid status "${account.status}"`);
        }
    }

    private ensureNoDuplicateUsername(username: string, excludeId: string): void {
        for (const [id, acc] of this.accounts.entries()) {
            if (id !== excludeId && acc.username.toLowerCase() === username.toLowerCase()) {
                throw new Error(`Duplicate username "${username}" detected (already used by account ${id})`);
            }
        }
    }

    private getAccountOrThrow(id: string): Account {
        const acc = this.accounts.get(id);
        if (!acc) {
            throw new Error(`Account not found with id: ${id}`);
        }
        return acc;
    }

    private persistAccount(account: Account): void {
        const accountsDir = path.join(config.paths.dataDir, 'accounts');
        const accountDir = path.join(accountsDir, account.id);
        fs.mkdirSync(accountDir, { recursive: true });

        const stateFile = path.join(accountDir, 'state.json');
        fs.writeFileSync(stateFile, JSON.stringify(account, null, 2));

        const authFile = path.join(accountDir, 'auth.json');
        let existingAuth: Record<string, any> = {};
        if (fs.existsSync(authFile)) {
            try {
                existingAuth = JSON.parse(fs.readFileSync(authFile, 'utf8'));
            } catch (_) {}
        }
        fs.writeFileSync(authFile, JSON.stringify({
            ...existingAuth,
            authenticated: account.authenticated,
            username: account.username
        }, null, 2));
    }

    // --- Device Lock Vault (1 permanent unique device per account, preserved across delete/re-add) ---

    private getDeviceVaultPath(): string {
        return path.join(config.paths.dataDir, 'device-vault.json');
    }

    private readDeviceVault(): { byUsername: Record<string, DeviceProfile>; byId: Record<string, DeviceProfile> } {
        const vaultPath = this.getDeviceVaultPath();
        if (fs.existsSync(vaultPath)) {
            try {
                const parsed = JSON.parse(fs.readFileSync(vaultPath, 'utf8'));
                return {
                    byUsername: parsed?.byUsername || {},
                    byId: parsed?.byId || {},
                };
            } catch (_) {}
        }
        return { byUsername: {}, byId: {} };
    }

    private saveDeviceToVault(accountId: string, username: string, device: DeviceProfile): void {
        const vaultPath = this.getDeviceVaultPath();
        fs.mkdirSync(path.dirname(vaultPath), { recursive: true });
        const vault = this.readDeviceVault();
        vault.byId[accountId] = device;
        if (username) {
            vault.byUsername[username.toLowerCase()] = device;
        }
        fs.writeFileSync(vaultPath, JSON.stringify(vault, null, 2));
    }

    private deviceSignature(d: DeviceProfile): string {
        return `${d.userAgent}|${d.viewport?.width || 0}x${d.viewport?.height || 0}|${d.hardwareConcurrency || 0}|${d.deviceMemory || 0}|${d.webglRenderer || ''}`;
    }

    private resolveDeviceProfile(account: Account): DeviceProfile {
        const vault = this.readDeviceVault();
        const unameKey = (account.username || '').toLowerCase();

        // 1. Account already has a locked device -> keep it and ensure it is in the vault
        if (account.deviceProfile) {
            this.saveDeviceToVault(account.id, account.username, account.deviceProfile);
            return account.deviceProfile;
        }

        // 2. Old account re-added -> restore its exact previous device from the vault
        const restored = (unameKey && vault.byUsername[unameKey]) || vault.byId[account.id];
        if (restored) {
            this.saveDeviceToVault(account.id, account.username, restored);
            Logger.info(`Restored locked device profile for returning account "${account.username}" (${account.id})`);
            return restored;
        }

        // 3. Brand new account -> allocate a unique device not used by any existing or vaulted account
        const usedSignatures = new Set<string>();
        for (const acc of this.accounts.values()) {
            if (acc.deviceProfile) usedSignatures.add(this.deviceSignature(acc.deviceProfile));
        }
        for (const d of Object.values(vault.byId)) {
            usedSignatures.add(this.deviceSignature(d));
        }
        for (const d of Object.values(vault.byUsername)) {
            usedSignatures.add(this.deviceSignature(d));
        }

        const userAgents = process.platform === 'darwin'
            ? [
                'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
                'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6_1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
            ]
            : [
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
            ];
        const viewports = [
            { width: 1366, height: 768 },
            { width: 1440, height: 900 },
            { width: 1536, height: 864 },
            { width: 1600, height: 900 },
            { width: 1680, height: 1050 },
            { width: 1280, height: 800 },
            { width: 1920, height: 1080 },
            { width: 1280, height: 720 },
            { width: 1470, height: 956 },
            { width: 1728, height: 1117 },
        ];
        const gpus = process.platform === 'darwin'
            ? [
                { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, Apple M1, OpenGL 4.1)' },
                { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, Apple M2, OpenGL 4.1)' },
                { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, Apple M3 Pro, OpenGL 4.1)' },
            ]
            : [
                { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0)' },
                { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0)' },
                { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 770 Direct3D11 vs_5_0 ps_5_0)' },
                { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0)' },
                { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 Ti Direct3D11 vs_5_0 ps_5_0)' },
                { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Direct3D11 vs_5_0 ps_5_0)' },
                { vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11 vs_5_0 ps_5_0)' },
                { vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0)' },
            ];
        const cpuChoices = [4, 6, 8, 10, 12, 16];
        const memChoices = [8, 16];

        let chosen: DeviceProfile | null = null;
        for (const vp of viewports) {
            for (const gpu of gpus) {
                for (const ua of userAgents) {
                    const isMac = ua.includes('Macintosh');
                    if (isMac && !gpu.renderer.includes('Apple')) continue;
                    if (!isMac && gpu.renderer.includes('Apple')) continue;
                    for (const cores of cpuChoices) {
                        for (const mem of memChoices) {
                            const candidate: DeviceProfile = {
                                userAgent: ua,
                                viewport: vp,
                                locale: 'en-US',
                                timezoneId: 'Asia/Kolkata',
                                hardwareConcurrency: cores,
                                deviceMemory: mem,
                                webglVendor: gpu.vendor,
                                webglRenderer: gpu.renderer,
                            };
                            if (!usedSignatures.has(this.deviceSignature(candidate))) {
                                chosen = candidate;
                                break;
                            }
                        }
                        if (chosen) break;
                    }
                    if (chosen) break;
                }
                if (chosen) break;
            }
            if (chosen) break;
        }

        if (!chosen) {
            chosen = {
                userAgent: userAgents[0],
                viewport: { width: 1512, height: 982 },
                locale: 'en-US',
                timezoneId: 'Asia/Kolkata',
                hardwareConcurrency: 8,
                deviceMemory: 16,
                webglVendor: gpus[0].vendor,
                webglRenderer: gpus[0].renderer,
            };
        }

        this.saveDeviceToVault(account.id, account.username, chosen);
        Logger.info(`Allocated new locked device profile for "${account.username}" (${account.id})`);
        return chosen;
    }
}

export const accountRegistry = AccountRegistry.getInstance();
