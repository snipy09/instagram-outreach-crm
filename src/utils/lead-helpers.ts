export const BRAND_OR_NON_NAME_WORDS = new Set([
  'the', 'your', 'my', 'our', 'we', 'you', 'her', 'his', 'their', 'she', 'he', 'they',
  'team', 'club', 'studio', 'coaching', 'coach', 'clinic',
  'fitness', 'fit', 'wellness', 'wellbeing', 'health', 'healthy', 'therapy', 'therapeutic',
  'mindset', 'mind', 'minds', 'soul', 'soulistic', 'body', 'life', 'inner', 'aligned',
  'creative', 'curating', 'curated', 'vibrant', 'strength', 'midlife', 'project', 'collective',
  'foundation', 'network', 'publishing', 'clear', 'skin', 'nonprofit', 'generation', 'generational',
  'natural', 'organic', 'official', 'real', 'verified', 'entrepreneur', 'business', 'marketing',
  'digital', 'nutrition', 'nutrionist', 'nutritionist', 'pilates', 'yoga', 'pt', 'stori', 'cymru',
  'elysium', 'bright', 'white', 'kindred', 'compassion', 'epic', 'epichealth', 'quantum', 'high',
  'priestess', 'uncoachy', 'pumped', 'with', 'by', 'for', 'and', 'from', 'just', 'beyond',
  'online', 'training', 'mentor', 'mentorship', 'consulting', 'consultant', 'agency', 'academy',
  'school', 'house', 'lab', 'labs', 'works', 'space', 'haven', 'edge', 'curious', 'spark',
  'glow', 'recreate', 'authentic', 'authenticity', 'happiest', 'hour', 'imagine', 'media', 'podcast',
  'ribble', 'valley', 'soulful', 'divorce', 'menopause', 'pink', 'lips', 'protein', 'joy', 'based',
  'parent', 'parenting', 'hair', 'blonde', 'monica', 'self', 'love', 'wings', 'instagram', 'user',
  'personal', 'trainer', 'lifestyle', 'recovery', 'healing', 'holistic', 'psychic', 'witch',
  'nlp', 'icf', 'cbt', 'eft', 'adhd', 'lcsw', 'ifbb', 'ai', 'ceo', 'founder', 'therapist',
  'counsellor', 'counselor', 'practitioner', 'specialist', 'guide', 'author', 'speaker', 'educator',
  'wealth', 'creation', 'trinity', 'arete', 'essex', 'braintree', 'prep', 'posing', 'burnout',
  'relationship', 'relationships', 'somatic', 'nervous', 'system', 'men', 'mens', 'women', 'womens', 'tarot', 'longevity',
  'dr', 'mr', 'ms', 'mrs', 'prof', 'pastor', 'chef', 'rev',
]);

export const COACH_CATEGORIES = [
  'Fitness & Nutrition',
  'Life & Mindset',
  'Health & Wellness',
  'Business & Executive',
  'Relationships & Family',
  'Therapy & ADHD',
  'Podcast & Media',
  'General Coaching',
] as const;

export type CoachCategory = (typeof COACH_CATEGORIES)[number];

export function normalizeAlpha(val: string): string {
  return String(val || '')
    .toLowerCase()
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z]/g, '');
}

/**
 * Extract a clean human first name (TitleCase) from an Instagram header display name.
 * Rejects handles, concatenated usernames, and business/brand/studio words -> returns null
 * so callers safely fall back to "hey there".
 */
export function extractHumanFirstName(
  rawDisplayName: string | null | undefined,
  username: string,
  bio?: string | null
): string | null {
  const normUser = normalizeAlpha(username);

  const tryExtractSegment = (segmentRaw: string): string | null => {
    const seg = (segmentRaw || '').normalize('NFKC').trim();
    if (!seg) return null;

    const isSingleTokenHandle = !/\s/.test(seg) && normalizeAlpha(seg) === normUser;
    if (isSingleTokenHandle) return null;

    const tokens = seg
      .replace(/_/g, ' ')
      .split(/\s+/)
      .map(t => t.replace(/(?:['’]s)$/i, ''))
      .map(t => t.replace(/^[^A-Za-zÀ-ÖØ-öø-ÿ]+|[^A-Za-zÀ-ÖØ-öø-ÿ'-]+$/g, ''))
      .filter(Boolean);

    while (tokens.length > 1 && /^(dr|mr|ms|mrs|prof|coach|pastor|chef|rev)\.?$/i.test(tokens[0])) {
      tokens.shift();
    }
    if (tokens.length === 0) return null;

    const hyphenPart = tokens[0].split('-')[0] || tokens[0];
    const firstRaw = hyphenPart.replace(/[^A-Za-zÀ-ÖØ-öø-ÿ]/g, '');
    if (firstRaw.length < 2 || firstRaw.length > 15) return null;

    const firstLowerAscii = normalizeAlpha(firstRaw);
    if (!firstLowerAscii || firstLowerAscii.length < 2) return null;
    if (firstLowerAscii === normUser) return null;
    if (normUser && normUser.includes(firstLowerAscii) && firstLowerAscii.length > 10) return null;
    if (BRAND_OR_NON_NAME_WORDS.has(firstLowerAscii)) return null;

    if (tokens.length >= 2) {
      const secondAscii = normalizeAlpha(tokens[1]);
      if (new Set(['healing', 'clinic', 'studio', 'coaching', 'club', 'edge', 'health', 'wellness', 'creation', 'foundation', 'collective', 'network', 'media']).has(secondAscii)) {
        return null;
      }
    }

    return firstRaw.charAt(0).toUpperCase() + firstRaw.slice(1).toLowerCase();
  };

  const tryExtractFromLine = (line: string | null | undefined): string | null => {
    if (!line) return null;
    const strippedEmoji = line
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{200D}]/gu, '|')
      .trim();
    const segments = strippedEmoji
      .split(/[|•·◆◇♦★✨:\/—–\-(\[,@⪢]+/)
      .map(s => s.trim())
      .filter(Boolean);

    for (const seg of segments) {
      if (/\b(?:trainer|coach|mentor|therapist|psychotherapist|specialist|practitioner|counsellor|counselor|athlete|educator|founder)\b/i.test(seg) && seg.split(/\s+/).length >= 3) {
        const isFirstSeg = seg === segments[0];
        if (!isFirstSeg) continue;
      }
      const hit = tryExtractSegment(seg);
      if (hit) return hit;
    }
    return null;
  };

  const fromHeader = tryExtractFromLine(rawDisplayName);
  if (fromHeader) return fromHeader;

  if (bio) {
    const bioMatch = bio.match(/(?:^|\n|\.\s*)(?:i'm|im|i am|my name is|hey!?\s+i'm|founder[:\s]+)\s+([A-Z][a-z]{1,14})\b/);
    if (bioMatch && bioMatch[1]) {
      const candidate = tryExtractSegment(bioMatch[1]);
      if (candidate) return candidate;
    }
  }

  return null;
}

/**
 * Strip directory scraper artifacts (ratings like "8.9", "0 reviewsSee Full Profile →")
 * from imported niche strings.
 */
export function cleanRawNiche(rawNiche: string | null | undefined): string {
  if (!rawNiche) return '';
  let s = String(rawNiche)
    .replace(/\d+\s+reviews?\s*See Full Profile\s*→?/gi, '')
    .replace(/See Full Profile\s*→?/gi, '')
    .replace(/\d+\.\d+\b/g, '')
    .replace(/\binstagram_coach\b/gi, 'Personal Coach')
    .replace(/\s*,\s*,+/g, ',')
    .replace(/^[,\s]+|[,\s]+$/g, '')
    .trim();
  if (/^0\s*reviews?$/i.test(s)) s = '';
  return s;
}

/**
 * Deterministically segregate every lead into a clean coach category based on niche,
 * bio text, and display name.
 */
export function segregateCoachCategory(
  rawNiche?: string | null,
  bio?: string | null,
  fullName?: string | null
): CoachCategory {
  const hay = `${cleanRawNiche(rawNiche)} ${bio || ''} ${fullName || ''}`.toLowerCase();

  if (/\b(adhd|neurodivers[a-z]*|autis[a-z]*|therap[a-z]*|psychotherap[a-z]*|cbt|counsell?[a-z]*|somatic|trauma|nervous system|nlp|mental health|grief|anxiety|regulation)\b/.test(hay)) {
    return 'Therapy & ADHD';
  }
  if (/\b(fitness|fat loss|physique|personal trainer|\bpt\b|strength|muscle|gym|workout|pilates|yoga|nutrition[a-z]*|nutrionist|dietit[a-z]*|macro|protein|marathon|running|athlete|bodybuilding|ifbb|weight loss|glutes)\b/.test(hay)) {
    return 'Fitness & Nutrition';
  }
  if (/\b(relationship|dating|marriage|divorce|parenting|co-?parent|mums?|moms?|mother[a-z]*|family coach|intimacy|couple)\b/.test(hay)) {
    return 'Relationships & Family';
  }
  if (/\b(menopause|perimenopause|hormone|period|cycle|breathwork|wellness|wellbeing|holistic|sobriety|recovery|alcohol|sleep coach|naturopath|skin|health|fasting|blood sugar|energy coach|pain)\b/.test(hay)) {
    return 'Health & Wellness';
  }
  if (/\b(executive|leadership|career coach|business coach|entrepreneur|founder|b2b|startup|bookkeeping|money coach|wealth|finance|sales coach|obm|marketing coach)\b/.test(hay)) {
    return 'Business & Executive';
  }
  if (/\b(podcast|public speaking|speaker|storytelling|personal brand|content creator|visibility|media)\b/.test(hay)) {
    return 'Podcast & Media';
  }
  if (/\b(life coach|mindset|transformation|confidence|empowerment|purpose|midlife|habit|manifest|accountability|high performance|burnout|self love|embodiment)\b/.test(hay)) {
    return 'Life & Mindset';
  }
  return 'General Coaching';
}

/**
 * Parse Instagram formatted follower strings ("23.9K", "1.2M", "1,407", "430") into an integer.
 */
export function parseFollowerCount(raw: string | number | null | undefined): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 0;
  const s = String(raw || '').trim().replace(/,/g, '').toUpperCase();
  if (!s) return 0;
  const m = s.match(/([\d.]+)\s*([KM])?/);
  if (!m) return 0;
  const num = parseFloat(m[1]);
  if (!Number.isFinite(num)) return 0;
  if (m[2] === 'M') return Math.round(num * 1_000_000);
  if (m[2] === 'K') return Math.round(num * 1_000);
  return Math.round(num);
}

/**
 * Format clean two-day call slots for Appointment Setter Message 2.
 */
export function getDefaultCallSlots(): { slot1: string; slot2: string } {
  const now = new Date();
  const nextWeekday = (daysOffset: number): Date => {
    const d = new Date(now.getTime() + daysOffset * 86400000);
    if (d.getDay() === 0) return new Date(d.getTime() + 86400000);
    if (d.getDay() === 6) return new Date(d.getTime() + 2 * 86400000);
    return d;
  };
  const d1 = nextWeekday(1);
  const d2 = d1.getDay() === 5 ? new Date(d1.getTime() + 3 * 86400000) : new Date(d1.getTime() + 86400000);
  const fmt = (d: Date, t: string) => `${d.toLocaleDateString('en-US', { weekday: 'long' }).toLowerCase()} around ${t}`;
  return {
    slot1: fmt(d1, '2pm'),
    slot2: fmt(d2, '4pm'),
  };
}

/**
 * Extract a concise content detail phrase from bio/category/opportunity for Message 1.
 */
export function buildSpecificDetailPhrase(prospect: {
  niche?: string | null;
  category?: string | null;
  bio?: string | null;
  opportunity?: string | null;
}): string {
  const rawNiche = cleanRawNiche(prospect.niche);
  if (rawNiche && rawNiche.toLowerCase() !== 'personal coach' && rawNiche.length <= 55) {
    return `around ${rawNiche.toLowerCase()}`;
  }
  const bioLines = String(prospect.bio || '')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 10 && !/^(?:\d+\s+(?:posts?|followers?|following)|follow|message|@\S+)$/i.test(l));
  const snippet = bioLines.find(l => /help|coach|support|guide|teach|trainer|therapist|mums|women|men|clients|business/i.test(l));
  if (snippet) {
    const clean = snippet.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '').replace(/\s+/g, ' ').trim();
    if (clean.length >= 12 && clean.length <= 75) {
      return `about ${clean.charAt(0).toLowerCase() + clean.slice(1).replace(/[.!]+$/, '')}`;
    }
  }
  if (prospect.category && prospect.category !== 'General Coaching') {
    return `in ${prospect.category.toLowerCase()}`;
  }
  return '';
}

/**
 * Deterministic renderer for all 3 Appointment Setter messages using workspace templates
 * and strict human first-name extraction (never leaks @username).
 */
export function renderAppointmentScript(
  step: 1 | 2 | 3,
  prospect: {
    username: string;
    full_name?: string | null;
    niche?: string | null;
    category?: string | null;
    bio?: string | null;
    opportunity?: string | null;
  },
  templates: {
    sequenceMessage1: string;
    sequenceMessage2: string;
    sequenceMessage3: string;
  },
  specificDetailOverride?: string
): { firstName: string; text: string } {
  const humanFirst = extractHumanFirstName(prospect.full_name, prospect.username, prospect.bio);
  const firstName = humanFirst || 'there';

  if (step === 2) {
    const { slot1, slot2 } = getDefaultCallSlots();
    const tpl = templates.sequenceMessage2 || '';
    const text = tpl
      .replace(/\{\{\s*firstName\s*\}\}/gi, firstName)
      .replace(/\{\{\s*slot1\s*\}\}/gi, slot1)
      .replace(/\{\{\s*slot2\s*\}\}/gi, slot2)
      .trim();
    return { firstName, text };
  }

  if (step === 3) {
    const tpl = templates.sequenceMessage3 || '';
    const text = tpl
      .replace(/\{\{\s*firstName\s*\}\}/gi, firstName)
      .trim();
    return { firstName, text };
  }

  const detail = (specificDetailOverride !== undefined ? specificDetailOverride : buildSpecificDetailPhrase(prospect)).trim();
  const tpl = templates.sequenceMessage1 || '';
  const text = tpl
    .replace(/\{\{\s*firstName\s*\}\}/gi, firstName)
    .replace(/[^\S\n]*\{\{\s*specificDetail\s*\}\}/gi, detail ? ` ${detail}` : '')
    .replace(/[^\S\n]{2,}/g, ' ')
    .replace(/ +\n/g, '\n')
    .trim();
  return { firstName, text };
}
