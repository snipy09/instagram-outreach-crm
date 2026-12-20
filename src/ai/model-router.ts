import axios, { AxiosRequestConfig } from 'axios';
import { config } from '../config';
import { getAiRouterConfig, type FallbackProviderEntry } from '../storage/db';
import { Logger } from '../utils/logger';
import { telemetryBus } from '../utils/event-bus';

export const PROVIDER_CHAT_ENDPOINTS: Record<string, string> = {
  openclaw: `${process.env.OPENCLAW_BASE_URL || 'http://127.0.0.1:18789/v1'}/chat/completions`,
  openai: 'https://api.openai.com/v1/chat/completions',
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  groq: 'https://api.groq.com/openai/v1/chat/completions',
  ollama: 'http://localhost:11434/v1/chat/completions',
};

export interface DiscoveredModel {
  id: string;
  provider: string;
  displayName?: string;
  rank: number;
}

export interface AICallTelemetry {
  timestamp: string;
  provider: string;
  model: string;
  keyMask: string;
  latencyMs: number;
  ok: boolean;
  fallbackUsed: boolean;
  error?: string;
}

export interface ModelCompletionRequest {
  system: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
}

export interface ModelCompletionResult {
  text: string | null;
  provider: string;
  model: string;
  latencyMs: number;
  fallbackUsed: boolean;
  attempts: number;
  lastError?: string;
}

interface Candidate {
  provider: string;
  endpoint: string;
  apiKey: string;
  model: string;
  isPrimary: boolean;
}

function maskKey(k: string): string {
  if (!k) return '(none)';
  if (k.length <= 10) return `${k.slice(0, 2)}...${k.slice(-2)}`;
  return `${k.slice(0, 6)}...${k.slice(-4)}`;
}

function scoreModelRank(provider: string, id: string, primaryModel: string): number {
  const lower = id.toLowerCase();
  if (primaryModel && lower === primaryModel.toLowerCase()) return 1000;

  if (provider === 'gemini') {
    let score = 100;
    if (lower.includes('gemini-3')) score += 400;
    else if (lower.includes('gemini-2.5')) score += 320;
    else if (lower.includes('gemini-2.0')) score += 240;
    else if (lower.includes('gemini-1.5')) score += 160;
    if (lower.includes('flash-lite')) score += 60;
    else if (lower.includes('flash')) score += 90;
    else if (lower.includes('pro')) score += 45;
    if (lower.includes('exp') || lower.includes('preview')) score -= 5;
    return score;
  }

  if (provider === 'openai') {
    if (lower.includes('gpt-4.1-mini')) return 520;
    if (lower.includes('gpt-4o-mini')) return 510;
    if (lower.includes('gpt-4o')) return 480;
    if (lower.includes('gpt-4.1')) return 470;
    return 150;
  }

  if (provider === 'groq') {
    if (lower.includes('llama-3.3-70b')) return 520;
    if (lower.includes('llama-3.1-8b')) return 490;
    if (lower.includes('mixtral')) return 450;
    return 150;
  }

  return 200;
}

function isSuitableChatModel(provider: string, id: string, methods?: string[]): boolean {
  const lower = id.toLowerCase();
  if (/(embedding|embed|imagen|-image|veo|tts|whisper|audio|realtime|robotics|aqa|moderation|dall-e|sora|computer-use)/i.test(lower)) {
    return false;
  }
  if (provider === 'gemini' && Array.isArray(methods) && !methods.includes('generateContent')) {
    return false;
  }
  if (provider === 'openai' && !/(gpt|o1|o3|o4|chatgpt)/i.test(lower)) {
    return false;
  }
  return true;
}

class SmartModelRouter {
  private discoveredCache: Map<string, { fetchedAt: number; models: DiscoveredModel[] }> = new Map();
  private cooldownUntil: Map<string, number> = new Map();
  private recentCalls: AICallTelemetry[] = [];
  private counters = {
    totalCalls: 0,
    successCalls: 0,
    fallbackSuccesses: 0,
    failedCalls: 0,
  };
  private lastWorking: { provider: string; model: string; timestamp: string } | null = null;

  // Hook for deterministic unit tests without network calls
  public httpPostImpl: (url: string, data: any, cfg: AxiosRequestConfig) => Promise<any> =
    (url, data, cfg) => axios.post(url, data, cfg);
  public httpGetImpl: (url: string, cfg: AxiosRequestConfig) => Promise<any> =
    (url, cfg) => axios.get(url, cfg);

  public resetRuntimeState(): void {
    this.discoveredCache.clear();
    this.cooldownUntil.clear();
    this.recentCalls = [];
    this.counters = { totalCalls: 0, successCalls: 0, fallbackSuccesses: 0, failedCalls: 0 };
    this.lastWorking = null;
  }

  private cooldownKey(c: Candidate): string {
    return `${c.provider}:${c.model}:${c.apiKey.slice(-6)}`;
  }

  private isOnCooldown(c: Candidate): boolean {
    const until = this.cooldownUntil.get(this.cooldownKey(c));
    if (!until) return false;
    if (Date.now() >= until) {
      this.cooldownUntil.delete(this.cooldownKey(c));
      return false;
    }
    return true;
  }

  private markCooldown(c: Candidate, status?: number): void {
    let durationMs = 60_000;
    if (status === 404) durationMs = 30 * 60_000; // Missing/deprecated model
    else if (status === 401 || status === 403) durationMs = 30 * 60_000; // Invalid key
    else if (status === 429) durationMs = 120_000; // Rate/quota limit
    else if (status && status >= 500) durationMs = 45_000;
    this.cooldownUntil.set(this.cooldownKey(c), Date.now() + durationMs);
  }

  private recordCall(entry: AICallTelemetry): void {
    this.recentCalls.unshift(entry);
    if (this.recentCalls.length > 40) this.recentCalls.length = 40;
    telemetryBus.publish('ai_call', entry);
  }

  public getDiagnostics() {
    const discovered: Record<string, DiscoveredModel[]> = {};
    for (const [prov, val] of this.discoveredCache.entries()) {
      discovered[prov] = val.models;
    }
    const activeCooldowns: Array<{ target: string; remainingSec: number }> = [];
    const now = Date.now();
    for (const [k, until] of this.cooldownUntil.entries()) {
      if (until > now) {
        activeCooldowns.push({ target: k, remainingSec: Math.ceil((until - now) / 1000) });
      }
    }
    return {
      primaryProvider: config.ai.provider,
      primaryModel: config.ai.model,
      keysConfigured: this.getPrimaryKeys().length,
      lastWorking: this.lastWorking,
      counters: { ...this.counters },
      discoveredModels: discovered,
      activeCooldowns,
      recentCalls: this.recentCalls.slice(0, 20),
    };
  }

  private getPrimaryKeys(): string[] {
    const list = config.ai.apiKeys?.length
      ? config.ai.apiKeys
      : config.ai.apiKey
      ? [config.ai.apiKey]
      : [];
    return Array.from(new Set(list.filter(Boolean)));
  }

  public getCachedModels(provider: string): DiscoveredModel[] {
    const cached = this.discoveredCache.get(provider.toLowerCase());
    if (!cached) return [];
    // Cache TTL 30 minutes
    if (Date.now() - cached.fetchedAt > 30 * 60_000) return [];
    return cached.models;
  }

  /**
   * Live query the provider's model directory and rank compatible fast/chat models.
   */
  public async discoverModels(opts?: {
    provider?: string;
    apiKey?: string;
    baseUrl?: string;
    force?: boolean;
  }): Promise<{ provider: string; models: DiscoveredModel[]; fromCache: boolean; error?: string }> {
    const provider = (opts?.provider || config.ai.provider || 'gemini').toLowerCase();
    if (provider === 'none') {
      return { provider, models: [], fromCache: false };
    }

    if (!opts?.force) {
      const cached = this.getCachedModels(provider);
      if (cached.length > 0) {
        return { provider, models: cached, fromCache: true };
      }
    }

    const keys = opts?.apiKey ? [opts.apiKey] : this.getPrimaryKeys();
    const apiKey = keys[0] || '';
    let discovered: DiscoveredModel[] = [];

    try {
      if (provider === 'gemini') {
        const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
        const resp = await this.httpGetImpl(url, { timeout: 9000 });
        const rawList = Array.isArray(resp.data?.models) ? resp.data.models : [];
        discovered = rawList
          .map((m: any) => ({
            id: String(m.name || '').replace(/^models\//, ''),
            displayName: m.displayName || undefined,
            methods: m.supportedGenerationMethods,
          }))
          .filter((m: any) => m.id && isSuitableChatModel('gemini', m.id, m.methods))
          .map((m: any) => ({
            id: m.id,
            provider: 'gemini',
            displayName: m.displayName,
            rank: scoreModelRank('gemini', m.id, config.ai.model),
          }))
          .sort((a: DiscoveredModel, b: DiscoveredModel) => b.rank - a.rank);
      } else if (provider === 'ollama') {
        const base = (opts?.baseUrl || 'http://localhost:11434').replace(/\/v1\/?$/, '').replace(/\/$/, '');
        const resp = await this.httpGetImpl(`${base}/api/tags`, { timeout: 6000 });
        const rawList = Array.isArray(resp.data?.models) ? resp.data.models : [];
        discovered = rawList.map((m: any, idx: number) => ({
          id: String(m.name || m.model || ''),
          provider: 'ollama',
          rank: 300 - idx,
        })).filter((m: DiscoveredModel) => Boolean(m.id));
      } else {
        const chatUrl = opts?.baseUrl
          ? `${opts.baseUrl.replace(/\/$/, '')}/models`
          : (PROVIDER_CHAT_ENDPOINTS[provider] || PROVIDER_CHAT_ENDPOINTS.openai).replace(/\/chat\/completions$/, '/models');
        const resp = await this.httpGetImpl(chatUrl, {
          timeout: 9000,
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        });
        const rawList = Array.isArray(resp.data?.data) ? resp.data.data : [];
        discovered = rawList
          .map((m: any) => String(m.id || ''))
          .filter((id: string) => id && isSuitableChatModel(provider, id))
          .map((id: string) => ({
            id,
            provider,
            rank: scoreModelRank(provider, id, config.ai.model),
          }))
          .sort((a: DiscoveredModel, b: DiscoveredModel) => b.rank - a.rank);
      }

      if (discovered.length > 0) {
        this.discoveredCache.set(provider, { fetchedAt: Date.now(), models: discovered });
      }
      return { provider, models: discovered, fromCache: false };
    } catch (err: any) {
      return { provider, models: [], fromCache: false, error: err?.message || String(err) };
    }
  }

  /**
   * Build prioritized execution chain:
   * 1. Primary provider + configured model across all API keys
   * 2. Discovered & ranked fallback models on the primary provider
   * 3. Configured backup providers (OpenRouter / Groq / OpenAI / custom)
   */
  private async buildCandidates(): Promise<Candidate[]> {
    const routerCfg = getAiRouterConfig();
    const primaryProvider = (config.ai.provider || 'openclaw').toLowerCase();
    const primaryEndpoint = PROVIDER_CHAT_ENDPOINTS[primaryProvider] || PROVIDER_CHAT_ENDPOINTS.openclaw;
    const primaryModel = config.ai.model;
    const primaryKeys = this.getPrimaryKeys();
    const keysToTry = primaryKeys.length > 0 ? primaryKeys : [''];

    const candidates: Candidate[] = [];
    const seen = new Set<string>();
    const pushCandidate = (c: Candidate) => {
      const sig = `${c.provider}|${c.endpoint}|${c.model}|${c.apiKey.slice(-6)}`;
      if (seen.has(sig)) return;
      seen.add(sig);
      candidates.push(c);
    };

    // Tier 1: Configured primary model across all configured keys
    for (const k of keysToTry) {
      pushCandidate({
        provider: primaryProvider,
        endpoint: primaryEndpoint,
        apiKey: k,
        model: primaryModel,
        isPrimary: true,
      });
    }

    if (!routerCfg.autoFallback) {
      return candidates;
    }

    // Tier 2: Auto-discover or use cached fallback models on primary provider
    let modelFallbacks: string[] = [];
    if (routerCfg.autoDiscover) {
      let cached = this.getCachedModels(primaryProvider);
      if (cached.length === 0 && primaryProvider !== 'none' && primaryProvider !== 'openclaw') {
        const res = await this.discoverModels({ provider: primaryProvider });
        cached = res.models;
      }
      modelFallbacks.push(...cached.slice(0, 6).map(m => m.id));
    }
    const configuredList = routerCfg.preferredModelsByProvider?.[primaryProvider] || [];
    modelFallbacks.push(...configuredList);

    for (const m of modelFallbacks) {
      if (!m || m === primaryModel) continue;
      for (const k of keysToTry) {
        pushCandidate({
          provider: primaryProvider,
          endpoint: primaryEndpoint,
          apiKey: k,
          model: m,
          isPrimary: false,
        });
      }
    }

    // Tier 3: Configured backup providers from SQLite Settings
    const activeBackups: FallbackProviderEntry[] = (routerCfg.fallbackProviders || []).filter(p => p.enabled);
    for (const bp of activeBackups) {
      const prov = bp.provider.toLowerCase();
      const baseEp = bp.baseUrl
        ? `${bp.baseUrl.replace(/\/$/, '')}/chat/completions`
        : PROVIDER_CHAT_ENDPOINTS[prov] || PROVIDER_CHAT_ENDPOINTS.openai;
      const key = bp.apiKey || '';
      const models = [bp.model, ...(routerCfg.preferredModelsByProvider?.[prov] || [])].filter(Boolean);
      for (const m of models) {
        pushCandidate({
          provider: prov,
          endpoint: baseEp,
          apiKey: key,
          model: m,
          isPrimary: false,
        });
      }
    }

    return candidates;
  }

  public async complete(req: ModelCompletionRequest): Promise<ModelCompletionResult> {
    const primaryProvider = (config.ai.provider || 'openclaw').toLowerCase();
    if (primaryProvider === 'none') {
      return {
        text: null,
        provider: 'none',
        model: config.ai.model,
        latencyMs: 0,
        fallbackUsed: false,
        attempts: 0,
      };
    }

    this.counters.totalCalls++;
    const allCandidates = await this.buildCandidates();
    const healthy = allCandidates.filter(c => !this.isOnCooldown(c));
    const candidates = healthy.length > 0 ? healthy : allCandidates.slice(0, 3);

    let lastError = '';
    let attempts = 0;

    for (const cand of candidates) {
      attempts++;
      const t0 = Date.now();
      try {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (cand.apiKey) headers['Authorization'] = `Bearer ${cand.apiKey}`;
        if (cand.provider === 'openrouter') {
          headers['HTTP-Referer'] = 'https://instagram-autopilot.local';
          headers['X-Title'] = 'Outreach Studio CRM';
        }

        const isGemini = cand.provider === 'gemini' || cand.model.toLowerCase().includes('gemini');
        const maxTokens = isGemini ? Math.max(req.maxTokens ?? 60, 1024) : (req.maxTokens ?? 60);

        const resp = await this.httpPostImpl(
          cand.endpoint,
          {
            model: cand.model,
            messages: [
              { role: 'system', content: req.system },
              { role: 'user', content: req.user },
            ],
            max_tokens: maxTokens,
            temperature: req.temperature ?? 0.85,
          },
          { headers, timeout: 25000 }
        );

        const rawText = resp.data?.choices?.[0]?.message?.content?.trim();
        const latencyMs = Date.now() - t0;

        if (!rawText) {
          lastError = 'empty completion';
          this.recordCall({
            timestamp: new Date().toISOString(),
            provider: cand.provider,
            model: cand.model,
            keyMask: maskKey(cand.apiKey),
            latencyMs,
            ok: false,
            fallbackUsed: !cand.isPrimary,
            error: lastError,
          });
          this.markCooldown(cand, 500);
          continue;
        }

        const fallbackUsed = !cand.isPrimary;
        this.counters.successCalls++;
        if (fallbackUsed) this.counters.fallbackSuccesses++;
        this.lastWorking = {
          provider: cand.provider,
          model: cand.model,
          timestamp: new Date().toISOString(),
        };
        this.recordCall({
          timestamp: new Date().toISOString(),
          provider: cand.provider,
          model: cand.model,
          keyMask: maskKey(cand.apiKey),
          latencyMs,
          ok: true,
          fallbackUsed,
        });

        return {
          text: rawText.replace(/^["']|["']$/g, ''),
          provider: cand.provider,
          model: cand.model,
          latencyMs,
          fallbackUsed,
          attempts,
        };
      } catch (err: any) {
        const latencyMs = Date.now() - t0;
        const status = err?.response?.status;
        lastError = err?.message || String(err);

        this.recordCall({
          timestamp: new Date().toISOString(),
          provider: cand.provider,
          model: cand.model,
          keyMask: maskKey(cand.apiKey),
          latencyMs,
          ok: false,
          fallbackUsed: !cand.isPrimary,
          error: status ? `HTTP ${status}: ${lastError}` : lastError,
        });

        this.markCooldown(cand, status);
        Logger.warn(
          `[AIRouter] ${cand.provider}/${cand.model} (key ${maskKey(cand.apiKey)}) failed (${status || 'ERR'}): ${lastError} — trying fallback...`
        );
      }
    }

    this.counters.failedCalls++;
    Logger.error(`[AIRouter] All ${attempts} model/key candidate(s) failed. Last error: ${lastError}`);
    return {
      text: null,
      provider: primaryProvider,
      model: config.ai.model,
      latencyMs: 0,
      fallbackUsed: false,
      attempts,
      lastError,
    };
  }
}

export const modelRouter = new SmartModelRouter();
