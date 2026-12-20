export const DEFAULT_OPERATOR_TIMEZONE = 'Asia/Kolkata';

/**
 * Extract date/time components in a specific IANA timezone cleanly using Intl.
 */
function getZonedParts(date: Date = new Date(), timeZone: string = DEFAULT_OPERATOR_TIMEZONE) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hourNum = Number(map.hour || '0') % 24;
  return {
    year: map.year || '1970',
    month: map.month || '01',
    day: map.day || '01',
    hour: String(hourNum).padStart(2, '0'),
    minute: map.minute || '00',
    second: map.second || '00',
    hourNum,
    minuteNum: Number(map.minute || '0'),
  };
}

/** YYYY-MM-DD in IST (Asia/Kolkata), eliminating UTC midnight rollover drift. */
export function getIstDayKey(date: Date = new Date()): string {
  const p = getZonedParts(date, DEFAULT_OPERATOR_TIMEZONE);
  return `${p.year}-${p.month}-${p.day}`;
}

/** YYYY-MM-DDTHH in IST (Asia/Kolkata). */
export function getIstHourKey(date: Date = new Date()): string {
  const p = getZonedParts(date, DEFAULT_OPERATOR_TIMEZONE);
  return `${p.year}-${p.month}-${p.day}T${p.hour}`;
}

/** SQLite expression shifting a UTC datetime column (`datetime('now')`) into an IST calendar day string YYYY-MM-DD. */
export function sqlIstDayExpr(column: string): string {
  return `date(${column}, '+5 hours', '+30 minutes')`;
}

/** SQLite expression shifting a UTC datetime column into an IST hour bucket string YYYY-MM-DDTHH. */
export function sqlIstHourExpr(column: string): string {
  return `strftime('%Y-%m-%dT%H', datetime(${column}, '+5 hours', '+30 minutes'))`;
}

/** Normalize an ISO or SQLite UTC datetime string to ISO-8601 UTC (`...Z`). */
export function toUtcIso(sqlOrIso: string): string {
  if (!sqlOrIso) return new Date(0).toISOString();
  const s = sqlOrIso.trim();
  if (s.includes('T')) return s.endsWith('Z') || /[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`;
  return `${s.replace(' ', 'T')}Z`;
}

/** Return an ordered array of the past `hours` IST hour keys YYYY-MM-DDTHH (oldest first, current hour last). */
export function getRecentIstHourKeys(hours: number = 24, endDate: Date = new Date()): string[] {
  const out: string[] = [];
  const baseMs = endDate.getTime();
  const count = Math.max(1, hours);
  for (let i = count - 1; i >= 0; i--) {
    out.push(getIstHourKey(new Date(baseMs - i * 3600000)));
  }
  return out;
}

/** Return an ordered array of the past `days` IST day keys (oldest first, today last). */
export function getRecentIstDayKeys(days: number = 14, endDate: Date = new Date()): string[] {
  const out: string[] = [];
  const baseMs = endDate.getTime();
  for (let i = Math.max(1, days) - 1; i >= 0; i--) {
    out.push(getIstDayKey(new Date(baseMs - i * 86400000)));
  }
  return out;
}

/** Check whether an IST hour window `[startHour, endHour]` (inclusive of hour integers 0..23) is currently open. */
export function getIstWindowStatus(startHour: number = 18, endHour: number = 23, now: Date = new Date()) {
  const p = getZonedParts(now, DEFAULT_OPERATOR_TIMEZONE);
  const s = ((Math.floor(startHour) % 24) + 24) % 24;
  const e = ((Math.floor(endHour) % 24) + 24) % 24;

  const inWindow = s <= e
    ? p.hourNum >= s && p.hourNum <= e
    : p.hourNum >= s || p.hourNum <= e;

  const currentMin = p.hourNum * 60 + p.minuteNum;
  const startMin = s * 60;
  const endMinExclusive = (e + 1) * 60;
  let minutesUntilOpen = 0;
  let minutesRemaining = 0;
  if (!inWindow) {
    minutesUntilOpen = currentMin < startMin ? startMin - currentMin : 1440 - currentMin + startMin;
  } else {
    minutesRemaining = s <= e
      ? Math.max(0, endMinExclusive - currentMin)
      : currentMin >= s * 60
        ? (1440 - currentMin) + endMinExclusive
        : Math.max(0, endMinExclusive - currentMin);
  }

  return {
    dayKey: `${p.year}-${p.month}-${p.day}`,
    hourKey: `${p.year}-${p.month}-${p.day}T${p.hour}`,
    istHour: p.hourNum,
    istMinute: p.minuteNum,
    formattedTime: `${p.hour}:${p.minute}:${p.second} IST`,
    inWindow,
    startHour: s,
    endHour: e,
    minutesUntilOpen,
    minutesRemaining,
  };
}
