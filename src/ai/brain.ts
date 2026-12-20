
import { config } from '../config';
import { Logger } from '../utils/logger';
import { modelRouter } from './model-router';
import { getWorkspaceSettings } from '../storage/db';
import {
  extractHumanFirstName,
  getDefaultCallSlots,
  renderAppointmentScript,
  segregateCoachCategory,
} from '../utils/lead-helpers';

/**
 * Universal AI client — delegates completions and fallback routing to SmartModelRouter.
 */

/** Classified intent of an inbound DM. Drives reply vs escalate vs ignore. */
export type DMIntent =
    | 'HOT_LEAD'
    | 'WARM_LEAD'
    | 'QUESTION'
    | 'COMPLIMENT'
    | 'SPAM'
    | 'ABUSE'
    | 'SALES_PITCH'
    | 'OTHER'
    | 'UNKNOWN';

export interface DMClassificationResult {
    intent: DMIntent;
    confidence?: number;
    extractedBudget?: string;
    summary?: string;
}

export interface CloserReplyResult {
    action: 'SEND_REPLY' | 'NEEDS_HUMAN' | 'STOP_CONTACT' | 'SKIP';
    reply: string | null;
    reason?: string;
}

/**
 * Per-account AI overrides. When omitted the global .env values are used, so
 * single-account setups keep working unchanged.
 *
 * This exists because AIBrain previously read ONLY the global config, which
 * meant every account in a multi-account run shared one identity, one offer
 * and one tone — the model would pitch account B's offer in account A's DMs.
 */
export interface BrainContext {
    accountId?: string;
    tone?: string;
    accountContext?: string;
}

export class AIBrain {
    private customTone?: string;
    private accountContext: string;
    private accountId: string;
    public lastExecutionMeta: { provider: string; model: string; latencyMs: number; fallbackUsed: boolean } | null = null;

    constructor(ctx: BrainContext = {}) {
        // Per-account values win; fall back dynamically to runtime config.ai defaults.
        this.customTone = ctx.tone;
        this.accountContext = ctx.accountContext ?? config.targeting.accountContext;
        this.accountId = ctx.accountId || 'global';
    }

    private get tone(): string {
        return this.customTone || config.ai.tone;
    }

    /** The business/offer context this brain is grounded in. */
    public getAccountContext(): string {
        return this.accountContext;
    }

    /**
     * Generate a contextual, human-sounding comment for a post.
     * @param postCaption - The text caption of the Instagram post.
     * @param username    - Person who posted it.
     */
    async generateComment(postCaption: string, username: string): Promise<string> {
        const systemPrompt = `${this.tone}
        
Rules:
1. Never say "nice post", "great content", or "amazing photo". Mention one real thing in the post or caption.
2. Keep it under 9 words, lowercase, no hashtags, at most 1 emoji.
3. Never use AI buzzwords (elevate, leverage, game-changer, streamlined) or em-dashes.
4. If there is no caption, write a short friendly reaction a real person would type.
5. Never repeat the same phrasing twice.`;

        const userPrompt = `Post by @${username}: "${postCaption || '(no caption — reply about the vibe/image)'}"

Generate a single short, natural-sounding Instagram comment.`;

        return this.callLLM(systemPrompt, userPrompt) as Promise<string>;
    }


    /**
     * Relevancy check to ensure we only interact with potential leads or peers.
     */
    async isPostRelevant(postCaption: string, username: string): Promise<boolean> {
        if (!config.filtering.strictRelevance) return true;
        if (!this.accountContext) return true;

        const systemPrompt = `You are a strict filtering AI for an Instagram account.
Account Context: "${this.accountContext}"

Analyze the post. Is it relevant to this account (e.g., a potential client, a lead, a peer in the exact same niche, or relevant industry news)?
If it is unrelated to the account's niche, personal noise, or random spam, reject it.
Respond ONLY with the word YES or NO.`;

        const userPrompt = `Post by @${username}: "${postCaption || '(no caption)'}"`;

        const response = await this.callLLM(systemPrompt, userPrompt, { allowFallback: false });
        // Fail closed: if the relevance model is unavailable we skip the post
        // rather than engaging blind. Strict mode is opt-in and should stay strict.
        if (!response) {
            Logger.warn('Relevance check unavailable — skipping post (fail-closed)');
            return false;
        }
        return response.toUpperCase().includes('YES');
    }

    /**
     * Generate a contextual DM reply, grounded in the business context so the
     * model cannot invent offers, pricing or availability.
     *
     * `history` is the recent thread transcript (oldest first) so replies stay
     * coherent across a multi-message conversation instead of answering the
     * last line in isolation.
     */
    async generateDMReply(
        incomingMessage: string,
        senderName: string,
        opts: { history?: string[]; intent?: DMIntent } = {}
    ): Promise<string | null> {
        const businessContext = this.accountContext
            ? `Your business context: ${this.accountContext}`
            : 'You have no specific business context — stay generic and friendly.';

        const systemPrompt = `${this.tone}

You are replying to an Instagram DM. Keep it warm, casual, human. Max 2 sentences.
${businessContext}

Hard rules:
1. NEVER invent prices, discounts, delivery times, guarantees or features.
2. If asked something you cannot know, say you will check and follow up. Do not guess.
3. Sound like a normal person texting. Never use corporate/AI words (streamline, elevate, leverage, tailor, comprehensive), bullet points, or em-dashes. Max 1 emoji.
4. Do not paste links unless the incoming message explicitly asked for one.
5. Never repeat the sender's message back to them verbatim.${
            opts.intent ? `\n6. The sender's detected intent is ${opts.intent}. Reply appropriately.` : ''
        }`;

        const transcript = (opts.history && opts.history.length)
            ? `Recent conversation (oldest first):\n${opts.history.join('\n')}\n\n`
            : '';

        // Always honor the user's configured Message 2 script whenever a lead responds with interest
        const isProspectPositiveReply =
            opts.intent === 'WARM_LEAD' ||
            opts.intent === 'HOT_LEAD' ||
            /\b(sure|yes|yeah|yep|tell me more|open to|interested|sounds good|let'?s do it|how does it work|would love|send it)\b/i.test(incomingMessage);

        if (isProspectPositiveReply) {
            const ws = getWorkspaceSettings();
            const first = extractHumanFirstName(senderName, senderName) || 'there';
            return renderAppointmentScript(
                2,
                { username: senderName, full_name: first },
                ws
            ).text;
        }

        const userPrompt = `${transcript}Latest DM from @${senderName}: "${incomingMessage}"

Write a natural DM reply.`;

        // No silent template fallback for DMs: a canned "Love this 🔥" sent into
        // someone's inbox is worse than staying silent. Null means "skip".
        return this.callLLM(systemPrompt, userPrompt, { allowFallback: false });
    }

    /**
     * Script-First Adaptive Sales Closer:
     * - Hard decline / hostility -> STOP_CONTACT
     * - Out-of-knowledge-base request (website / portfolio / examples / links / credentials) -> NEEDS_HUMAN (pause + alert)
     * - Positive interest -> Message 2 (exact Appointment Setter script with call slots)
     * - Common objections (price/catch, busy/time, already have editor/team) -> casual objection script bridging to Message 2
     * - Anything else -> grounded LLM closer that returns [NEEDS_HUMAN] if outside knowledge base.
     */
    async generateAdaptiveSalesReply(
        incomingMessage: string,
        senderName: string,
        opts: { history?: string[]; intent?: DMIntent; stage?: string | null; sentMessage?: string | null } = {}
    ): Promise<CloserReplyResult> {
        const msg = String(incomingMessage || '').trim();
        const ws = getWorkspaceSettings();
        const first = extractHumanFirstName(senderName, senderName) || 'there';
        const { slot1, slot2 } = getDefaultCallSlots();

        // 1. Hard declines / hostility -> stop immediately
        if (
            /\b(not interested|no thanks|no thank you|stop messaging|stop dm|leave me alone|fuck off|unsubscribe|don't message|dont message|remove me)\b/i.test(msg)
        ) {
            return {
                action: 'STOP_CONTACT',
                reply: null,
                reason: 'Lead declined or asked to stop outreach',
            };
        }

        // 2. Out-of-KB questions (website, portfolio, case studies, proof, links) -> PAUSE & alert human
        if (
            /\b(website|site link|your link|url|portfolio|case stud|examples|past work|previous work|clients you'?ve helped|proof|testimonials|send me your ig|where can i see)\b/i.test(msg)
        ) {
            return {
                action: 'NEEDS_HUMAN',
                reply: null,
                reason: `Asked for website / portfolio / proof ("${msg.slice(0, 90)}")`,
            };
        }

        // 3. Direct positive signal -> exact Message 2 with call slots
        if (
            opts.intent === 'WARM_LEAD' ||
            opts.intent === 'HOT_LEAD' ||
            /\b(sure|yes|yeah|yep|tell me more|open to|interested|sounds good|let'?s do it|how does it work|would love|send it|more info|what times|when are you free|book a call|let'?s chat)\b/i.test(msg)
        ) {
            const msg2 = renderAppointmentScript(2, { username: senderName, full_name: first }, ws).text;
            return { action: 'SEND_REPLY', reply: msg2, reason: 'Positive reply -> Message 2' };
        }

        // 4. Standard coaching sales objections -> casual human script bridging to Message 2 / quick call
        if (/\b(catch|why free|is it free|how much|price|pricing|cost|rates|charge|fee|budget)\b/i.test(msg)) {
            const variants = [
                `no catch or fee at all right now ${first === 'there' ? '' : first.toLowerCase()} — i'm building out 2 real case studies for a testimonial, so the strategy build is 100% free. easiest way to see if it fits is a quick 10-15 min call, would ${slot1} or ${slot2} work?`.replace(/\s{2,}/g, ' '),
                `zero cost right now — i'm purely doing it for a testimonial while building my portfolio. happy to map out a tailored plan for your offer on a quick 10 min call if you want. would ${slot1} or ${slot2} work for you?`,
            ];
            return { action: 'SEND_REPLY', reply: variants[Math.floor(Math.random() * variants.length)], reason: 'Handled price/free objection -> call close' };
        }

        if (/\b(busy|no time|swamped|hectic|crazy week|next week|later|not rn|right now)\b/i.test(msg)) {
            const variants = [
                `totally get it, i'll keep it super brief. it's just a quick 10 min chat so we can figure out your offer & bottlenecks without taking up your week. want me to send a couple relaxed times for ${slot2} or early next week?`,
                `no rush at all! totally respect how busy coaching gets. if next week feels lighter i can save a quick 10-15 min slot to walk through your content strategy — just let me know what day's easiest`,
            ];
            return { action: 'SEND_REPLY', reply: variants[Math.floor(Math.random() * variants.length)], reason: 'Handled busy/time objection -> soft close' };
        }

        if (/\b(already have|have an editor|have a team|doing it myself|do it ourselves|have someone)\b/i.test(msg)) {
            const variants = [
                `love that you've already got pieces moving! i don't replace your team at all — i focus strictly on the content strategy & hook angles so what you put out actually converts into booked calls. open to a quick 10 min chat on ${slot1} or ${slot2} to compare notes?`,
                `that's awesome you already handle it — this is more about tightening the funnel/positioning side so more views turn into booked appointments. happy to share what i'd tweak on a quick 10 min call, would ${slot1} or ${slot2} work?`,
            ];
            return { action: 'SEND_REPLY', reply: variants[Math.floor(Math.random() * variants.length)], reason: 'Handled existing-team objection -> angle close' };
        }

        // 5. Fallback grounded closer: only answer if inside context, otherwise ask human to take over
        const systemPrompt = `${this.tone}

You are replying as a human setter on Instagram DMs.
Your offer context: "${this.accountContext}"
Lead context: username=@${senderName}, stage=${opts.stage || 'INBOUND'}, firstName=${first}.

Rules:
1. Keep replies casual lowercase, warm, max 2 short sentences, zero AI buzzwords or em-dashes.
2. NEVER invent websites, links, prices, numbers, case studies, or guarantees.
3. If they ask for external info/links/proof you do not have or ask a complex specific question outside your offer context, respond with ONLY the exact token: [NEEDS_HUMAN]
4. Otherwise answer briefly and naturally steer toward hopping on a quick 10-15 min call (${slot1} or ${slot2}) so we can send Message 2.`;

        const transcript = (opts.history && opts.history.length)
            ? `Conversation so far:\n${opts.history.join('\n')}\n\n`
            : '';
        const llmRes = await this.callLLM(systemPrompt, `${transcript}Latest message from @${senderName}: "${msg}"`, { allowFallback: false });

        if (!llmRes || /\[NEEDS_HUMAN\]/i.test(llmRes)) {
            return {
                action: 'NEEDS_HUMAN',
                reply: null,
                reason: `Needs human review ("${msg.slice(0, 90)}")`,
            };
        }

        return { action: 'SEND_REPLY', reply: llmRes.trim(), reason: 'Closer LLM reply' };
    }

    /**
     * Classify an inbound DM with structured parsing and detail extraction.
     */
    async classifyDMIntentDetailed(incomingMessage: string, senderName: string): Promise<DMClassificationResult> {
        if (config.ai.provider === 'none') return { intent: 'UNKNOWN' };

        const systemPrompt = `You are a strict intent classifier for inbound Instagram DMs.
${this.accountContext ? `Business context: ${this.accountContext}` : ''}

Reply with EXACTLY ONE of these labels and nothing else:
HOT_LEAD      - explicitly wants to buy, asks price/availability, wants a call
WARM_LEAD     - curious about the offer, asking how it works, soft interest
QUESTION      - genuine non-sales question
COMPLIMENT    - praise, fan message, emoji-only positivity
SPAM          - bot, giveaway, crypto, follow-for-follow, mass blast
ABUSE         - hostile, harassing, sexual or threatening
SALES_PITCH   - they are selling something TO you (agency/SMMA outreach)
OTHER         - none of the above`;

        const userPrompt = `DM from @${senderName}: "${incomingMessage}"\n\nLabel:`;

        const raw = await this.callLLM(systemPrompt, userPrompt, {
            allowFallback: false,
            maxTokens: 30,
            temperature: 0,
        });

        if (!raw) return { intent: 'UNKNOWN' };

        // Try JSON parsing if model emitted structured object
        try {
            const jsonMatch = raw.match(/\{[\s\S]*\}/);
            if (jsonMatch) {
                const parsed = JSON.parse(jsonMatch[0]);
                const validIntents: DMIntent[] = [
                    'HOT_LEAD', 'WARM_LEAD', 'QUESTION', 'COMPLIMENT',
                    'SPAM', 'ABUSE', 'SALES_PITCH', 'OTHER',
                ];
                const matchedIntent = validIntents.find(i => i === (parsed.intent || '').toUpperCase());
                if (matchedIntent) {
                    return {
                        intent: matchedIntent,
                        confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 1.0,
                        extractedBudget: parsed.extractedBudget || undefined,
                        summary: parsed.summary || undefined
                    };
                }
            }
        } catch (_) {}

        const normalized = raw.toUpperCase().replace(/[^A-Z_]/g, '');
        const valid: DMIntent[] = [
            'HOT_LEAD', 'WARM_LEAD', 'QUESTION', 'COMPLIMENT',
            'SPAM', 'ABUSE', 'SALES_PITCH', 'OTHER',
        ];
        const hit = valid.find(v => normalized.includes(v));
        return { intent: hit ?? 'UNKNOWN' };
    }

    /**
     * Classify an inbound DM so the engine can decide whether to auto-reply,
     * escalate to a human, or ignore it entirely.
     */
    async classifyDMIntent(incomingMessage: string, senderName: string): Promise<DMIntent> {
        const res = await this.classifyDMIntentDetailed(incomingMessage, senderName);
        return res.intent;
    }

    /**
     * V2A / V2B Prospect Qualification & Personalized Opener Drafting.
     * Distinguishes verified observations from assumptions and never invents facts.
     */
    async qualifyAndDraftOutreach(
        prospect: {
            username: string;
            fullName?: string | null;
            niche?: string | null;
            bio?: string | null;
            recentPosts?: string[];
            entryPoint?: 'ACTIVE_STORY' | 'RELEVANT_HIGHLIGHT' | 'EXPLICIT_CTA' | 'STANDARD_DM';
            ctaHint?: string | null;
        },
        mode: '2A' | '2B' = '2B'
    ): Promise<{
        priority: 'HIGH' | 'MEDIUM' | 'LOW' | 'NOT_QUALIFIED';
        score: number;
        verifiedFacts: string[];
        assumptions: string[];
        opportunity: string;
        opener: string;
    }> {
        const ws = getWorkspaceSettings();
        const humanFirst = extractHumanFirstName(prospect.fullName, prospect.username, prospect.bio);
        const greeting = humanFirst ? `hey ${humanFirst}` : `hey there`;
        const category = segregateCoachCategory(prospect.niche, prospect.bio, prospect.fullName);
        const scriptSample = renderAppointmentScript(
            1,
            {
                username: prospect.username,
                full_name: prospect.fullName,
                niche: prospect.niche,
                category,
                bio: prospect.bio,
            },
            ws,
            '<1 short detail from their bio/posts>'
        ).text;

        const system = [
            `You are writing a real, casual Instagram DM as a human for: "${this.accountContext}".`,
            `Mode: ${mode === '2A' ? 'Detailed Research & Qualification' : 'Fast Direct Opener'}.`,
            `CRITICAL STYLE & PERSONALIZATION RULES:`,
            `1. Write mostly in casual lowercase (like someone typing a quick direct message on Instagram, never generic template copy).`,
            `2. NEVER use their @username/handle or business/brand name as their name. Start EXACTLY with "${greeting}". Never use em-dashes or corporate buzzwords.`,
            `3. Only cite facts actually present in their bio/posts (never invent anything). In "opportunity", write ONE plain-English observation (under 14 words) about how they get clients right now.`,
            `4. Follow this exact Message 1 script flow verbatim, replacing only <1 short detail from their bio/posts> with a real phrase like "about helping mums rebuild energy" or "around executive burnout recovery" (or empty if nothing specific is visible):`,
            `"${scriptSample}"`,
            `5. Return ONLY valid JSON with keys: priority ("HIGH"|"MEDIUM"|"LOW"|"NOT_QUALIFIED"), score (0-100), verifiedFacts (string[]), assumptions (string[]), opportunity (string), opener (string).`,
        ].join('\n');

        const user = JSON.stringify({
            username: prospect.username,
            fullName: humanFirst || '',
            displayNameRaw: prospect.fullName || '',
            niche: prospect.niche || '',
            category,
            bio: (prospect.bio || '').slice(0, 400),
            recentPosts: (prospect.recentPosts || []).slice(0, 3),
            entryPoint: prospect.entryPoint || 'STANDARD_DM',
            ctaHint: prospect.ctaHint || '',
        });

        const raw = await this.callLLM(system, user, { allowFallback: false, maxTokens: 1024, temperature: 0.45 });
        if (raw) {
            try {
                const cleaned = raw.replace(/```json|```/gi, '').trim();
                const parsed = JSON.parse(cleaned);
                let opener = String(parsed.opener || '').trim();
                // Deterministic guard: never allow handle/brand salutation to leak into the opener
                if (opener) {
                    opener = opener.replace(/^(?:hey|hi|hello)\s+[^,\n!]+/i, greeting);
                }
                return {
                    priority: ['HIGH', 'MEDIUM', 'LOW', 'NOT_QUALIFIED'].includes(parsed.priority) ? parsed.priority : 'MEDIUM',
                    score: typeof parsed.score === 'number' ? Math.max(0, Math.min(100, Math.round(parsed.score))) : 60,
                    verifiedFacts: Array.isArray(parsed.verifiedFacts) ? parsed.verifiedFacts.slice(0, 5) : [],
                    assumptions: Array.isArray(parsed.assumptions) ? parsed.assumptions.slice(0, 3) : [],
                    opportunity: String(parsed.opportunity || 'Needs consistent content focused on booked appointments'),
                    opener,
                };
            } catch (_) {}
        }

        const fallbackScript = renderAppointmentScript(
            1,
            {
                username: prospect.username,
                full_name: prospect.fullName,
                niche: prospect.niche,
                category,
                bio: prospect.bio,
            },
            ws
        ).text;
        return {
            priority: 'MEDIUM',
            score: 55,
            verifiedFacts: prospect.bio ? [`Bio: ${prospect.bio.slice(0, 120)}`] : [],
            assumptions: ['Could use help planning consistent content and turning views into calls'],
            opportunity: 'Needs consistent content focused on booking calls',
            opener: fallbackScript,
        };
    }

    /**
     * Message 3: Follow-up 2-3 days after Message 1 when left on seen (no reply).
     */
    async generateFollowUp(
        prospect: { username: string; fullName?: string | null; opportunity?: string | null; sentMessage?: string | null },
        followupNumber: number
    ): Promise<string | null> {
        const ws = getWorkspaceSettings();
        if (followupNumber <= 1) {
            return renderAppointmentScript(
                3,
                { username: prospect.username, full_name: prospect.fullName },
                ws
            ).text;
        }
        const system = [
            `Write a brief, natural Instagram DM follow-up (#${followupNumber}) for: "${this.accountContext}".`,
            `Must introduce a NEW angle (never repeat the previous message), stay under 2 sentences, and have zero pushiness.`,
            `Output ONLY the message text.`,
        ].join('\n');
        const user = `Prospect: @${prospect.username} (${prospect.fullName || ''})\nOpportunity: ${prospect.opportunity || ''}\nPrevious message: ${prospect.sentMessage || ''}`;
        return this.callLLM(system, user, { allowFallback: false, maxTokens: 512, temperature: 0.6 });
    }

    /**
     * Single LLM call delegated to SmartModelRouter (supports key rotation,
     * auto-discovered model fallback, and backup provider failover).
     */
    private async callLLM(
        system: string,
        user: string,
        opts: { allowFallback?: boolean; maxTokens?: number; temperature?: number } = {}
    ): Promise<string | null> {
        const allowFallback = opts.allowFallback !== false;

        if (config.ai.provider === 'none') {
            return allowFallback ? this.getFallbackComment() : null;
        }

        const res = await modelRouter.complete({
            system,
            user,
            maxTokens: opts.maxTokens,
            temperature: opts.temperature,
        });

        this.lastExecutionMeta = {
            provider: res.provider,
            model: res.model,
            latencyMs: res.latencyMs,
            fallbackUsed: res.fallbackUsed,
        };

        if (res.text) return res.text;
        return allowFallback ? this.getFallbackComment() : null;
    }

    private getFallbackComment(): string {
        const templates = [
            "needed to hear this today",
            "honestly such a good reminder",
            "saving this one for later",
            "love how simple you kept this",
            "so practical, appreciate you sharing",
            "really well explained",
            "been thinking about this lately too",
            "clean breakdown",
            "always appreciate posts like this",
            "makes total sense",
            "helpful perspective",
            "agree 100% with this"
        ];
        return templates[Math.floor(Math.random() * templates.length)];
    }
}
